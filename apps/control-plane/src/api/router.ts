import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { NOTICE_LEVELS, pendingWire, type Store, type AgentControlStore, type PendingRow, type ActionRow, type NoticeLevel, type ModelRequestStore } from "@agent-bridge/database";
import { parseWorkerId, workerId as buildWorkerId, type AgentType, type ActionKind, type ApprovalChoice, type ControlToBridgeMessage } from "@agent-bridge/protocol";
import { BridgeRegistry } from "../bridge-registry.js";
import type { MemoryReviewRoutes } from "../memory-review.js";
import { CONVERSATION_AGENTS, type ConversationAgent, type Conversations } from "../conversations.js";
import { parseNoticeTarget } from "../notices.js";
import { AutomationError, type Automations } from "../automations.js";
import { JournalError, type Journal } from "../journal.js";
import type { ToolHub } from "../tools.js";
import { AgentControlSse, SseCursorError } from "./sse.js";
import { ActionServiceError, SessionActionService } from "./session-actions.js";
import type { Transcribe } from "../transcribe.js";
import { ApiProblem, integerParam as integer, jsonBody, stringField as string, attachmentsField, uploadRequest } from "./validation.js";
import { buildModelUsagePayload, emptyModelUsagePayload, type ModelUsageBilling } from "../model-usage.js";

/** Longer notices are split by the connector; this only bounds what one request may queue. */
const NOTICE_MAX_CHARS = 20_000;

/** Map a worker-id prefix to an agent type, or undefined for an unknown prefix. */
function agentTypeForWorkerPrefix(prefix: string): AgentType | undefined {
  if (prefix === "codex") return "codex-cli";
  if (prefix === "claude") return "claude-code";
  if (prefix === "pi") return "pi";
  if (prefix === "grok") return "grok";
  return undefined;
}
function capabilityForAgent(agentType: AgentType): string {
  if (agentType === "claude-code") return "claude-code";
  if (agentType === "pi") return "pi";
  if (agentType === "grok") return "grok";
  return "codex-cli";
}

export interface Principal { id: string; read: boolean; write: boolean; }
interface ApiOptions {
  /** CONTROL_API_*: the human's tokens (Control Center, DSH). */
  readToken?: string; writeToken?: string; bridgeToken?: string;
  /** AGENT_TOKENS: each agent drives sessions as `agent:<name>`, recorded on every action it starts. */
  agents?: Array<{ name: string; token: string; role?: "agent" | "project" }>;
  memoryReviews?: MemoryReviewRoutes;
  /** The central tool library's pending approvals (/api/v1/tool-approvals). */
  toolHub?: ToolHub;
  /** A human answered “allow similar”: learn the class of call so the reviewer allows it next time. */
  onAllowSimilar?: (pending: PendingRow, by: string) => void;
  /** Name a session again from its latest conversation (POST /sessions/{id}/title with `{auto:true}`). */
  retitle?: (sessionId: string) => Promise<string>;
  /** A human let the session do anything: its other pending approvals are allowed too. */
  onTrustSession?: (pending: PendingRow, by: string) => void;
  /** Schedules, webhooks and their proposals (/api/v1/automations). */
  automations?: Automations;
  /** The work journal: one day's progress and the open items ledger (/api/v1/journal). */
  journal?: Journal;
  /** How long POST /journal/runs waits before answering 202 (25 s). */
  journalWaitMs?: number;
  /** Whom a notice can ring (call-bridge aliases), for the target picker. */
  callees?: () => Promise<string[]>;
  /** Speech to text for connectors' voice messages (/api/v1/transcriptions). */
  transcribe?: Transcribe;
  /** Chat connectors' room/thread → session bindings (/api/v1/conversations). */
  conversations?: Conversations;
  /** Session-level model gateway observability rows (/api/v1/sessions/:id/model-usage). */
  modelRequests?: ModelRequestStore;
  /** Whether the TokensAPI usage backfill is configured; lets the UI tell "syncing" from "not configured". */
  modelUsageBackfillEnabled?: boolean;
  /** TokensAPI public currency display settings (quota → money), when available. */
  modelBilling?: () => ModelUsageBilling | undefined;
  sseKeepaliveMs: number; ssePollMs: number; sseMaxBackpressure: number; actionTimeoutMs: number; }

function equalSecret(left: string, right: string): boolean {
  const a=Buffer.from(left),b=Buffer.from(right); return a.length===b.length && timingSafeEqual(a,b);
}
function actionJson(action: ActionRow): Record<string,unknown> {
  return {actionId:action.actionId,kind:action.kind,status:action.status,sessionId:action.sessionId,
    turnId:action.turnId,resolvedAction:action.resolvedAction,error:action.error?{error:{...action.error,requestId:action.actionId}}:null,
    createdAt:action.createdAt,updatedAt:action.updatedAt};
}
const pendingJson=pendingWire;
// Resume hint for a turn: lets the bridge revive a session it no longer holds
// (Claude subprocess killed by a restart). workspace is the cwd to relaunch in;
// nativeSessionId is the agent's own resumable id. Only emitted when both the
// agent type and workspace are known.
function resumeContext(session:Record<string,unknown>,syncedAt?:number,memoryScope?:string):{agentType:AgentType;workspace:string;nativeSessionId?:string;syncedAt?:number;memoryScope?:string}|undefined{
  const agent=session.agent,workspace=session.workspace;
  if((agent!=="codex-cli"&&agent!=="claude-code"&&agent!=="pi"&&agent!=="grok")||typeof workspace!=="string"||!workspace)return undefined;
  const nativeSessionId=typeof session.nativeSessionId==="string"?session.nativeSessionId:undefined;
  return {agentType:agent,workspace,nativeSessionId,syncedAt,...(memoryScope?{memoryScope}:{})};
}
function queryScope(name:string,url:URL):string{const entries=[...url.searchParams.entries()].filter(([key])=>key!=="cursor"&&key!=="limit").sort();return `${name}:${createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0,16)}`;}
function pageCursor(scope:string,time:number,id:string):string{return Buffer.from(JSON.stringify({scope,time,id})).toString("base64url");}
function readPageCursor(value:string,scope:string):[number,string]{try{const row=JSON.parse(Buffer.from(value,"base64url").toString()) as any;if(row.scope!==scope||!Number.isFinite(row.time)||typeof row.id!=="string")throw new Error();return[row.time,row.id];}catch{throw new ApiProblem(400,"invalid_cursor","invalid cursor");}}

export class AgentControlApi {
  private readonly sse:AgentControlSse;
  private readonly actions:SessionActionService;
  constructor(private readonly legacy: Store, private readonly store: AgentControlStore,
    private readonly bridges: BridgeRegistry, private readonly options: ApiOptions) {
    this.sse=new AgentControlSse(store,{keepaliveMs:options.sseKeepaliveMs,pollMs:options.ssePollMs,
      maxBackpressure:options.sseMaxBackpressure});
    this.actions=new SessionActionService(store,bridges,options.actionTimeoutMs);
  }

  actionsForBridge():SessionActionService{return this.actions;}

  /**
   * Serves /api/v1. A caller that has already authenticated the request (the
   * Control Center browser entrance) passes its principal and the /api/v1 URL.
   */
  async handle(request: IncomingMessage,response: ServerResponse,
    preauthorized?:{principal:Principal;url:URL}): Promise<boolean> {
    const url=preauthorized?.url??new URL(request.url??"/","http://localhost");
    if(!url.pathname.startsWith("/api/v1/"))return false;
    const requestId=randomUUID();
    try {
      const principal=preauthorized?.principal??this.authenticate(request);
      if(request.method!=="GET"&&!principal.write)throw new ApiProblem(403,"forbidden","write scope is required");
      if(request.method==="GET"&&!principal.read)throw new ApiProblem(403,"forbidden","read scope is required");
      if(request.method==="GET"&&url.pathname==="/api/v1/workers"){this.workers(response);return true;}
      const workerDelete=url.pathname.match(/^\/api\/v1\/workers\/([^/]+)$/);
      if(request.method==="DELETE"&&workerDelete){
        const id=decodeURIComponent(workerDelete[1]!), parsed=parseWorkerId(id);
        const agent=parsed&&agentTypeForWorkerPrefix(parsed.prefix);
        if(!parsed||!agent)throw new ApiProblem(400,'invalid_worker_id','invalid worker id');
        await jsonBody(request);
        // Recheck after the awaited body read; an offline worker may reconnect.
        if(this.bridges.get(parsed.machineId))throw new ApiProblem(409,'worker_online','只能删除离线 worker');
        const machine=this.legacy.listMachines().find(row=>row.id===parsed.machineId);
        if(!machine || (!this.store.workerRemoved(id) && !this.machineWorkers(machine).some(row=>row.id===id)))throw new ApiProblem(404,'worker_not_found','worker not found');
        const deletedSessions=this.store.deleteWorker(id,parsed.machineId,agent);
        this.ok(response,{workerId:id,deleted:true,deletedSessions});return true;
      }
      const workerModels=url.pathname.match(/^\/api\/v1\/workers\/([^/]+)\/models$/);
      if(request.method==="GET"&&workerModels){const workerId=decodeURIComponent(workerModels[1]!);const parsed=parseWorkerId(workerId);const machineId=parsed?.machineId??workerId;
        // A bridge runs several backends with different catalogs, so the worker's
        // agent prefix has to survive the hop or every worker on a machine answers
        // with whichever backend happens to be configured first.
        const agentType=parsed?agentTypeForWorkerPrefix(parsed.prefix):undefined;
        try{this.ok(response,await this.bridges.requestModels(machineId,agentType));}catch(error){throw new ApiProblem(503,'model_catalog_unavailable',error instanceof Error?error.message:String(error));}return true;}
      if(request.method==="GET"&&url.pathname==="/api/v1/snapshot"){this.snapshot(url,response);return true;}
      if(request.method==="GET"&&url.pathname==="/api/v1/session-groups"){this.sessionGroups(url,response);return true;}
      if(request.method==="GET"&&url.pathname==="/api/v1/sessions"){this.sessions(url,response);return true;}
      if(request.method==="POST"&&url.pathname==="/api/v1/sessions"){await this.createSession(request,response,principal);return true;}
      if(request.method==="GET"&&url.pathname==="/api/v1/runs"){this.runs(url,response);return true;}
      if(request.method==="GET"&&url.pathname==="/api/v1/approvals"){this.pendingList("approval",url,response);return true;}
      if(request.method==="GET"&&url.pathname==="/api/v1/user-input"){this.pendingList("user_input",url,response);return true;}
      if(request.method==="GET"&&url.pathname==="/api/v1/stream"){this.sse.open(request,response,url);return true;}
      if(request.method==="POST"&&url.pathname==="/api/v1/attachments"){await this.createAttachment(request,response);return true;}
      if(request.method==="POST"&&url.pathname==="/api/v1/transcriptions"){await this.transcription(request,response);return true;}
      const attachment=url.pathname.match(/^\/api\/v1\/attachments\/([^/]+)$/);
      if(request.method==="GET"&&attachment){this.getAttachment(decodeURIComponent(attachment[1]!),response);return true;}
      const action=url.pathname.match(/^\/api\/v1\/actions\/([^/]+)$/);
      if(request.method==="GET"&&action){const row=this.store.action(decodeURIComponent(action[1]!));
        if(!row)throw new ApiProblem(404,"action_not_found","action not found");this.ok(response,actionJson(row));return true;}
      const detail=url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/detail$/);
      if(request.method==="GET"&&detail){this.sessionDetail(url,response,decodeURIComponent(detail[1]!));return true;}
      const modelUsage=url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/model-usage$/);
      if(request.method==="GET"&&modelUsage){this.sessionModelUsage(url,response,decodeURIComponent(modelUsage[1]!));return true;}
      const view=url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/(view|view\/changes|view\/entries\/[^/]+|events\/[^/]+)$/);
      if(request.method==="GET"&&view){this.sessionView(url,response,decodeURIComponent(view[1]!),view[2]!);return true;}
      const session=url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)(?:\/(runs|events|turns|interrupt|untrust|title))?$/);
      if(session){await this.sessionRoute(request,response,url,principal,decodeURIComponent(session[1]!),session[2]);return true;}
      // Remote targets a workspace may reach (granted by “允许类似的操作” on a call that reached them); the human takes one back with DELETE.
      if(url.pathname==="/api/v1/approval-remotes"&&request.method==="GET"){this.ok(response,{data:this.store.allApprovalRemotes()});return true;}
      if(url.pathname==="/api/v1/approval-remotes"&&request.method==="DELETE"){
        if(!principal.write||!principal.id.startsWith("control:"))throw new ApiProblem(403,"forbidden","only the human changes what a workspace may reach");
        const [machineId,workspace,target]=["machineId","workspace","target"].map(name=>string(url.searchParams.get(name),name,true)!);
        this.store.setApprovalRemote(machineId!,workspace!,target!,null);this.ok(response,{machineId,workspace,target,allowed:false});return true;
      }
      const approval=url.pathname.match(/^\/api\/v1\/approvals\/([^/]+)(?:\/(decision))?$/);
      if(approval){await this.pendingRoute("approval",request,response,principal,decodeURIComponent(approval[1]!),approval[2]);return true;}
      const review=url.pathname.match(/^\/api\/v1\/memory-reviews(?:\/([^/]+)(?:\/(decision))?)?$/);
      if(review&&this.options.memoryReviews){await this.memoryReviewRoute(request,response,url,principal,review[1]&&decodeURIComponent(review[1]),review[2]);return true;}
      const conversation=url.pathname.match(/^\/api\/v1\/conversations(?:\/([a-z][a-z0-9_-]*)(?:\/([^/]+)(?:\/(bind))?)?)?$/);
      if(conversation&&this.options.conversations){await this.conversationRoute(request,response,url,principal,conversation[1],conversation[2]&&decodeURIComponent(conversation[2]),conversation[3]);return true;}
      // Where a notice can go, named for a person: App, the scope-bound chat rooms, and whom call-bridge can ring.
      if(request.method==="GET"&&url.pathname==="/api/v1/notice-targets"){this.ok(response,{data:await this.noticeTargets()});return true;}
      const automation=url.pathname.match(/^\/api\/v1\/automations(?:\/([^/]+)(?:\/([^/]+)(?:\/(decision))?)?)?$/);
      if(automation&&this.options.automations){await this.automationRoute(request,response,url,principal,automation[1]&&decodeURIComponent(automation[1]),automation[2]&&decodeURIComponent(automation[2]),automation[3]);return true;}
      const journal=url.pathname.match(/^\/api\/v1\/journal\/(runs|items)(?:\/([^/]+)\/(close))?$/);
      if(journal&&this.options.journal){await this.journalRoute(request,response,url,principal,journal[1]!,journal[2]&&decodeURIComponent(journal[2]),journal[3]);return true;}
      const toolApproval=url.pathname.match(/^\/api\/v1\/tool-approvals(?:\/([^/]+)(?:\/(decision))?)?$/);
      if(toolApproval&&this.options.toolHub){
        const hub=this.options.toolHub,id=toolApproval[1]&&decodeURIComponent(toolApproval[1]);
        if(request.method==="GET"&&!id){this.ok(response,{data:hub.approvals(url.searchParams.get("status")??undefined)});return true;}
        if(request.method==="GET"&&id&&!toolApproval[2]){const row=hub.approvalRow(id);if(!row)throw new ApiProblem(404,"approval_not_found","approval not found");this.ok(response,row);return true;}
        if(request.method==="POST"&&id&&toolApproval[2]){
          if(!principal.id.startsWith("control:"))throw new ApiProblem(403,"forbidden","only the human decides a tool call for now");
          const body=await jsonBody(request) as Record<string,unknown>;
          if(body.choice!=="allow"&&body.choice!=="deny")throw new ApiProblem(400,"invalid_choice","choice must be allow or deny");
          try{this.ok(response,hub.decide(id,body.choice,principal.id,string(body.reason,"reason")));}
          catch(error){const e=error as {status?:number;code?:string;message?:string};throw new ApiProblem(e.status??500,e.code??"error",e.message??String(error));}
          return true;}
        throw new ApiProblem(404,"not_found","endpoint not found");
      }
      const notice=url.pathname.match(/^\/api\/v1\/notices(?:\/([^/]+))?$/);
      if(notice){await this.noticeRoute(request,response,url,principal,notice[1]&&decodeURIComponent(notice[1]));return true;}
      const input=url.pathname.match(/^\/api\/v1\/user-input\/([^/]+)(?:\/(response))?$/);
      if(input){await this.pendingRoute("user_input",request,response,principal,decodeURIComponent(input[1]!),input[2]);return true;}
      throw new ApiProblem(404,"not_found","endpoint not found");
    } catch(error){this.problem(response,error,requestId);return true;}
  }

  /**
   * GET /conversations/:connector lists bound sessions; GET/PUT …/:room reads or changes one room's
   * thread binding (?threadId=, body {threadId, sessionId, agent}); POST …/:room/bind binds the room to a scope.
   */
  private async conversationRoute(request:IncomingMessage,response:ServerResponse,url:URL,principal:Principal,connector:string|undefined,roomId:string|undefined,sub:string|undefined):Promise<void>{
    const conversations=this.options.conversations!;
    if(!connector)throw new ApiProblem(404,"not_found","endpoint not found");
    if(request.method==="GET"&&!roomId){this.ok(response,{data:conversations.list(connector)});return;}
    if(!roomId)throw new ApiProblem(404,"not_found","endpoint not found");
    if(request.method==="GET"&&!sub){this.ok(response,conversations.get(connector,roomId,url.searchParams.get("threadId")??""));return;}
    const body=await jsonBody(request) as Record<string,unknown>;
    if(request.method==="PUT"&&!sub){
      // "" is the room's main timeline.
      if(body.threadId!==undefined&&typeof body.threadId!=="string")throw new ApiProblem(400,"invalid_parameter","threadId must be a string");
      const threadId=(body.threadId as string|undefined)??"",agent=string(body.agent,"agent");
      if(agent&&!(CONVERSATION_AGENTS as readonly string[]).includes(agent))throw new ApiProblem(400,"invalid_agent",`agent must be one of ${CONVERSATION_AGENTS.join(", ")}`);
      if(body.sessionId!==undefined&&body.sessionId!==null&&(typeof body.sessionId!=="string"||!this.store.session(body.sessionId)))throw new ApiProblem(404,"session_not_found","session not found");
      this.ok(response,conversations.set(connector,roomId,threadId,{sessionId:body.sessionId as string|null|undefined,agent:agent as ConversationAgent|undefined}));return;}
    if(request.method==="POST"&&sub==="bind"){
      const scopeId=string(body.scopeId,"scopeId",true)!,location=string(body.location,"location");
      const at=location?.indexOf(":")??-1;if(location&&at<1)throw new ApiProblem(400,"invalid_location","location must be machine:/path");
      const name=principal.id.replace(/^(agent|control):/,"");
      const role=this.options.agents?.find(agent=>`agent:${agent.name}`===principal.id)?.role??(principal.id.startsWith("control:")?"agent":"project");
      try{this.ok(response,conversations.bind({name,role},connector,roomId,scopeId,location?{machine:location.slice(0,at),path:location.slice(at+1)}:undefined));}
      catch(error){const message=error instanceof Error?error.message:String(error);
        throw new ApiProblem(message.startsWith("unknown_scope")||message.startsWith("invalid_scope")?404:409,message.split(":")[0]!,message);}
      return;}
    throw new ApiProblem(404,"not_found","endpoint not found");
  }

  /**
   * Notices: messages for a chat room that no turn asked for. POST queues one ({target, text, level?, sessionId?};
   * an Idempotency-Key makes it safe to retry); GET lists a connector's (?connector=&roomId=&threadId=&undelivered=1&after=);
   * PUT …/:id {eventId} is the connector reporting it posted the notice.
   */
  private async noticeRoute(request:IncomingMessage,response:ServerResponse,url:URL,principal:Principal,id:string|undefined):Promise<void>{
    if(request.method==="GET"&&!id){
      const connector=url.searchParams.get("connector");
      if(!connector)throw new ApiProblem(400,"invalid_parameter","connector is required");
      const after=url.searchParams.get("after");
      this.ok(response,{data:this.store.notices({connector,roomId:url.searchParams.get("roomId")??undefined,
        threadId:url.searchParams.get("threadId")??undefined,undelivered:url.searchParams.get("undelivered")==="1",
        after:after===null?undefined:integer(after,"after",0,0,Number.MAX_SAFE_INTEGER),limit:integer(url.searchParams.get("limit"),"limit",50,1,200)})});
      return;}
    if(request.method==="GET"&&id){const row=this.store.notice(id);if(!row)throw new ApiProblem(404,"notice_not_found","notice not found");this.ok(response,row);return;}
    const body=await jsonBody(request) as Record<string,unknown>;
    if(request.method==="POST"&&!id){
      const target=parseNoticeTarget(string(body.target,"target",true)!);
      if(!target)throw new ApiProblem(400,"invalid_target","target must be <connector>:<room>[#<thread>]");
      const text=string(body.text,"text",true)!;
      if(!text.trim()||text.length>NOTICE_MAX_CHARS)throw new ApiProblem(400,"invalid_text",`text must be 1..${NOTICE_MAX_CHARS} characters`);
      const sessionId=string(body.sessionId,"sessionId");
      if(sessionId&&!this.store.session(sessionId))throw new ApiProblem(404,"session_not_found","session not found");
      const level=string(body.level,"level");
      if(level&&!(NOTICE_LEVELS as readonly string[]).includes(level))throw new ApiProblem(400,"invalid_level",`level must be one of ${NOTICE_LEVELS.join(", ")}`);
      const key=request.headers["idempotency-key"];
      const noticeId=typeof key==="string"&&key?`n-${createHash("sha256").update(`${principal.id}\n${key}`).digest("hex").slice(0,32)}`:undefined;
      this.ok(response,this.store.createNotice({id:noticeId,...target,text,level:level as NoticeLevel|undefined,source:principal.id,sessionId}),201);return;}
    if(request.method==="PUT"&&id){
      const eventId=string(body.eventId,"eventId",true)!;
      const row=this.store.deliverNotice(id,eventId);
      if(!row)throw new ApiProblem(404,"notice_not_found","notice not found");
      this.ok(response,row);return;}
    throw new ApiProblem(404,"not_found","endpoint not found");
  }

  /**
   * Automations. GET lists tasks, GET …/:id is one with its recent runs, GET …/:id/runs its history;
   * POST …/:id/run, …/pause, …/resume act on a confirmed task. Changes are proposals: anyone may
   * POST /automations/proposals {action, id, scope?, definition?, reason?}; only the human decides
   * POST /automations/proposals/:pid/decision {choice: allow|deny}.
   */
  private async automationRoute(request:IncomingMessage,response:ServerResponse,url:URL,principal:Principal,id:string|undefined,sub:string|undefined,decision:string|undefined):Promise<void>{
    const automations=this.options.automations!;
    try{
      if(id==="proposals"){
        if(request.method==="GET"&&!sub){this.ok(response,{data:automations.proposals(url.searchParams.get("status")??undefined)});return;}
        if(request.method==="GET"&&sub&&!decision){const row=automations.proposal(sub);if(!row)throw new ApiProblem(404,"proposal_not_found","proposal not found");this.ok(response,row);return;}
        const body=await jsonBody(request) as Record<string,unknown>;
        if(request.method==="POST"&&!sub){
          if(body.action!=="create"&&body.action!=="update"&&body.action!=="delete")throw new ApiProblem(400,"invalid_action","action must be create, update or delete");
          this.ok(response,await automations.proposeReviewed({action:body.action,id:string(body.id,"id",true)!,scope:string(body.scope,"scope"),
            definition:body.definition,reason:string(body.reason,"reason")},principal.id),201);return;}
        if(request.method==="POST"&&sub&&decision){
          if(!principal.id.startsWith("control:"))throw new ApiProblem(403,"forbidden","only the human confirms an automation change");
          if(body.choice!=="allow"&&body.choice!=="deny")throw new ApiProblem(400,"invalid_choice","choice must be allow or deny");
          this.ok(response,automations.decide(sub,body.choice,principal.id));return;}
        throw new ApiProblem(404,"not_found","endpoint not found");
      }
      if(request.method==="GET"&&!id){this.ok(response,{data:automations.list()});return;}
      if(!id||decision)throw new ApiProblem(404,"not_found","endpoint not found");
      if(request.method==="GET"&&!sub){const row=automations.get(id);if(!row)throw new ApiProblem(404,"automation_not_found","automation not found");this.ok(response,row);return;}
      if(request.method==="GET"&&sub==="runs"){this.ok(response,{data:automations.runs(id,integer(url.searchParams.get("limit"),"limit",50,1,200))});return;}
      if(request.method==="POST"&&sub==="run"){const body=await jsonBody(request) as Record<string,unknown>;
        this.ok(response,{runId:automations.runNow(id,body.payload&&typeof body.payload==="object"?body.payload as Record<string,unknown>:{})},202);return;}
      if(request.method==="POST"&&(sub==="pause"||sub==="resume")){await jsonBody(request);this.ok(response,automations.setPaused(id,sub==="pause"));return;}
      // The human editing or deleting a task directly; agents still propose (POST /automations/proposals).
      if(request.method==="POST"&&sub==="deliver"){
        if(!principal.write||!principal.id.startsWith("control:"))throw new ApiProblem(403,"forbidden","only the human edits a task directly; agents propose");
        const body=await jsonBody(request) as Record<string,unknown>;
        if(!Array.isArray(body.deliver)||body.deliver.some(item=>typeof item!=="string"))throw new ApiProblem(400,"invalid_parameter","deliver must be a list of targets");
        this.ok(response,automations.setDeliver(id,body.deliver as string[],principal.id));return;}
      if(request.method==="POST"&&(sub==="edit"||sub==="delete")){
        if(!principal.write||!principal.id.startsWith("control:"))throw new ApiProblem(403,"forbidden","only the human edits a task directly; agents propose");
        const body=await jsonBody(request) as Record<string,unknown>;
        this.ok(response,automations.change(id,sub==="edit"?"update":"delete",string(body.yaml,"yaml",sub==="edit"),principal.id));return;}
      throw new ApiProblem(404,"not_found","endpoint not found");
    }catch(error){if(error instanceof AutomationError)throw new ApiProblem(error.status,error.code,error.message);throw error;}
  }

  /** Memory reviews: anyone may read them; only the human decides one the reviewer handed over. */
  private async memoryReviewRoute(request:IncomingMessage,response:ServerResponse,url:URL,principal:Principal,id:string|undefined,sub:string|undefined):Promise<void>{
    const reviews=this.options.memoryReviews!;
    if(request.method==="GET"&&!id){const status=url.searchParams.get("status")??undefined;
      this.ok(response,{data:reviews.list({status,limit:integer(url.searchParams.get("limit"),"limit",50,1,200)})});return;}
    if(request.method==="GET"&&id&&!sub){const row=reviews.get(id);if(!row)throw new ApiProblem(404,"review_not_found","memory review not found");this.ok(response,row);return;}
    if(request.method==="POST"&&id&&sub==="decision"){
      if(!principal.id.startsWith("control:"))throw new ApiProblem(403,"forbidden","only the human decides a memory review");
      const body=await jsonBody(request) as Record<string,unknown>;
      if(body.choice!=="allow"&&body.choice!=="deny")throw new ApiProblem(400,"invalid_choice","choice must be allow or deny");
      const reason=typeof body.reason==="string"?body.reason:undefined;
      try{this.ok(response,await reviews.decide(id,body.choice,reason));}
      catch(error){const code=error instanceof Error?error.message:String(error);
        if(code==="review_not_found")throw new ApiProblem(404,code,"memory review not found");
        throw new ApiProblem(409,code,"memory review is not waiting for a human decision");}
      return;}
    throw new ApiProblem(404,"not_found","endpoint not found");
  }

  private authenticate(request:IncomingMessage):Principal {
    const principal=this.principalFor(request.headers.authorization);
    if(!principal)throw new ApiProblem(401,"unauthorized","valid bearer token required");
    return principal;
  }

  /**
   * POST /journal/runs {date?, tz?} reads one day (yesterday by default) and returns it with the open items, or 202 while it still runs;
   * GET /journal/items?open=1&scope=&date= lists the ledger; POST /journal/items/:id/close marks one done.
   */
  private async journalRoute(request:IncomingMessage,response:ServerResponse,url:URL,principal:Principal,kind:string,id:string|undefined,close:string|undefined):Promise<void>{
    const journal=this.options.journal!;
    try{
      if(kind==="items"&&request.method==="GET"&&!id){
        this.ok(response,{data:journal.items({open:url.searchParams.get("open")==="1",scope:url.searchParams.get("scope")??undefined,date:url.searchParams.get("date")??undefined})});return;}
      if(request.method!=="POST"||(kind==="runs")===Boolean(id))throw new ApiProblem(405,"method_not_allowed","method not allowed");
      if(!principal.write)throw new ApiProblem(403,"forbidden","read-only token");
      const body=await jsonBody(request);
      // A day takes minutes: past the wait the caller gets 202 and asks again; the same day's run is joined, not restarted.
      if(kind==="runs"){const job=journal.run({date:string(body.date,"date"),tz:string(body.tz,"tz")});
        const result=await Promise.race([job,delay(this.options.journalWaitMs??25_000,undefined,{ref:false})]);
        if(result)this.ok(response,result);else{job.catch(()=>undefined);this.ok(response,{state:"running"},202);}return;}
      if(close)this.ok(response,journal.close(id!));
    }catch(error){if(error instanceof JournalError)throw new ApiProblem(error.status,error.code,error.message);throw error;}
  }

  /** The principal an Authorization header grants on /api/v1, if any. */
  principalFor(header:string|undefined):Principal|undefined {
    if(!header?.startsWith("Bearer "))return undefined;
    const token=header.slice(7);
    if(this.options.writeToken&&equalSecret(token,this.options.writeToken))return{id:"control:write",read:true,write:true};
    if(this.options.readToken&&equalSecret(token,this.options.readToken))return{id:"control:read",read:true,write:false};
    const agent=this.options.agents?.find(item=>equalSecret(token,item.token));
    if(agent)return{id:`agent:${agent.name}`,read:true,write:true};
    // The bridge authenticates with its registration token to fetch attachment bytes.
    if(this.options.bridgeToken&&equalSecret(token,this.options.bridgeToken))return{id:"bridge",read:true,write:false};
    return undefined;
  }

  private workerJson(machine:ReturnType<Store["listMachines"]>[number],agentType:AgentType,label:string):Record<string,unknown>{
    const bridge=this.bridges.get(machine.id);const workspaces=this.legacy.listAllProjectPaths(machine.id);
    // Every workspace the machine ever used is indexed for search; the quick buttons stay on the recent few.
    const recent=workspaces.slice(0,8).map(path=>{const row=this.store.db.prepare("SELECT MAX(updated_at) AS t,COUNT(*) AS n FROM sessions WHERE machine_id=? AND project_path=?").get(machine.id,path) as {t:number;n:number};return{path,name:path.replace(/[\\/]$/,"").split(/[\\/]/).at(-1)||path,lastUsedAt:Number(row.t),sessionCount:Number(row.n)};});
    const active=Number((this.store.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE machine_id=? AND activity_status IN ('active','waiting_for_approval','waiting_for_input')").get(machine.id) as {n:number}).n);
    const sessionCount=Number((this.store.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE machine_id=? AND agent_type=?').get(machine.id,agentType) as {n:number}).n);
    return{id:buildWorkerId(agentType,machine.id),machineId:machine.id,machineName:machine.name,agentType,sessionCount,name:`${label} @ ${machine.name}`,status:bridge?"online":"offline",
      platform:machine.platform,hostname:machine.hostname,capabilities:[...new Set([...machine.capabilities,...(bridge?.features??[])])],
      workspaces,recentWorkspaces:recent,lastSeenAt:machine.lastSeenAt,bridgeVersion:bridge?.bridgeVersion??null,activeSessionCount:active};
  }
  private machineWorkers(machine:ReturnType<Store["listMachines"]>[number]):Record<string,unknown>[]{
    // Codex is always listed for backward compatibility; Claude/Pi/Grok appear when the bridge advertises them.
    const rows=[this.workerJson(machine,"codex-cli","Codex")];
    if(machine.capabilities.includes(capabilityForAgent("claude-code")))rows.push(this.workerJson(machine,"claude-code","Claude"));
    if(machine.capabilities.includes(capabilityForAgent("pi")))rows.push(this.workerJson(machine,"pi","Pi"));
    if(machine.capabilities.includes(capabilityForAgent("grok")))rows.push(this.workerJson(machine,"grok","Grok"));
    return rows.filter(row=>row.status==='online'||!this.store.workerRemoved(String(row.id)));
  }
  private workers(response:ServerResponse):void{this.ok(response,{workers:this.legacy.listMachines().flatMap(m=>this.machineWorkers(m)),streamCursor:this.store.streamCursor()});}
  private snapshot(url:URL,response:ServerResponse):void{
    const limit=integer(url.searchParams.get("sessionLimit"),"sessionLimit",100,1,200);
    this.store.db.exec("BEGIN");try{const sessions=this.store.listSessions({sort:"updatedAt",order:"desc",limit});
      const approvals=this.store.listPending("approval",{statuses:["pending"],limit:200});
      const inputs=this.store.listPending("user_input",{statuses:["pending"],limit:200});
      const body={workers:this.legacy.listMachines().flatMap(m=>this.machineWorkers(m)),sessions:sessions.data,
        approvals:approvals.data.map(pendingJson),userInput:inputs.data.map(pendingJson),streamCursor:this.store.streamCursor(),
        truncated:{sessions:sessions.hasMore}};this.store.db.exec("COMMIT");this.ok(response,body);
    }catch(error){this.store.db.exec("ROLLBACK");throw error;}}
  private sessions(url:URL,response:ServerResponse):void{
    const workerId=url.searchParams.get("workerId")??undefined,machineId=url.searchParams.get("machineId")??undefined;
    const parsedWorker=workerId?parseWorkerId(workerId):undefined;
    if(workerId&&(!parsedWorker||!agentTypeForWorkerPrefix(parsedWorker.prefix)||Boolean(machineId&&parsedWorker.machineId!==machineId)))throw new ApiProblem(400,"invalid_worker_id","workerId and machineId must agree");
    const sort=url.searchParams.get("sort")??"updatedAt";if(!["updatedAt","createdAt","lastPromptAt"].includes(sort))throw new ApiProblem(400,"invalid_parameter","invalid sort");
    const order=url.searchParams.get("order")??"desc";if(!["asc","desc"].includes(order))throw new ApiProblem(400,"invalid_parameter","invalid order");
    const active=url.searchParams.get("active");if(active!==null&&!['true','false'].includes(active))throw new ApiProblem(400,"invalid_parameter","active must be boolean");
    const automations=url.searchParams.get("automations");if(automations!==null&&!['true','false'].includes(automations))throw new ApiProblem(400,"invalid_parameter","automations must be boolean");
    const statuses=url.searchParams.getAll("status"),validStatuses=new Set(["creating","active","waiting_for_approval","waiting_for_input","idle","offline","error","unknown"]);
    if(statuses.some(value=>!validStatuses.has(value)))throw new ApiProblem(400,"invalid_parameter","invalid session status");
    const updatedAfter=url.searchParams.get("updatedAfter");if(updatedAfter!==null&&!Number.isFinite(Number(updatedAfter)))throw new ApiProblem(400,"invalid_parameter","updatedAfter must be epoch milliseconds");
    const segment=url.searchParams.get("segment")??"all";if(!["recent","history","all"].includes(segment))throw new ApiProblem(400,"invalid_parameter","invalid segment");
    const dayStart=url.searchParams.get("dayStart");if(dayStart!==null&&!Number.isFinite(Number(dayStart)))throw new ApiProblem(400,"invalid_parameter","dayStart must be epoch milliseconds");
    if(segment!=="all"&&dayStart===null)throw new ApiProblem(400,"invalid_parameter","dayStart is required for segmented session lists");
    try{const page=this.store.listSessions({statuses,agents:url.searchParams.getAll("agent"),workerId,machineId,
      workspace:url.searchParams.get("workspace")??undefined,taskId:url.searchParams.get("taskId")??undefined,
      conversationId:url.searchParams.get("conversationId")??undefined,active:active===null?undefined:active==="true",
      automations:automations===null?undefined:automations==="true",
      updatedAfter:updatedAfter!==null?Number(updatedAfter):undefined,
      dayStart:dayStart!==null?Number(dayStart):undefined,segment:segment as "recent"|"history"|"all",
      q:url.searchParams.get("q")??undefined,sort:sort as "updatedAt"|"createdAt"|"lastPromptAt",order:order as "asc"|"desc",
      limit:integer(url.searchParams.get("limit"),"limit",50,1,200),cursor:url.searchParams.get("cursor")??undefined});
      this.ok(response,{...page,streamCursor:this.store.streamCursor()});}catch(error){this.cursorError(error);}
  }

  private sessionGroups(url:URL,response:ServerResponse):void{
    const limit=integer(url.searchParams.get("limit"),"limit",50,1,200);
    try{
      // ?changedAfter=<streamCursor>: only what changed since the catalog a client holds (docs/agent-control-api.md).
      const changedAfter=url.searchParams.get("changedAfter")??undefined;
      const streamCursor=this.store.streamCursor();
      const changed=changedAfter?this.store.changedSessionGroups(this.store.parseStreamCursor(changedAfter)):undefined;
      const page=changed?{data:changed.data,hasMore:false,nextCursor:null}
        :this.store.listSessionGroups({limit,cursor:url.searchParams.get("cursor")??undefined});
      const machines=new Map(this.legacy.listMachines().map(machine=>[machine.id,machine]));
      const byId=new Map([...machines.values()].flatMap(machine=>this.machineWorkers(machine)).map(worker=>[String(worker.id),worker]));
      const data=page.data.map(group=>({...group,executionLocations:(group.executionLocations as Record<string,unknown>[]).map(location=>{
        const worker=byId.get(String(location.workerId));
        const machine=machines.get(String(location.machineId));
        const online=worker?.status==="online";
        return{...location,workerName:String(worker?.name??location.workerId),machineName:machine?.name??String(location.machineId),
          online,available:online&&Array.isArray(worker?.capabilities)&&worker.capabilities.includes("session-actions")};
      })}));
      this.ok(response,{...page,data,streamCursor,...(changed?{changedAfter,deletedSessionIds:changed.deletedSessionIds}:{})});
    }catch(error){this.cursorError(error);}
  }

  private requireKey(request:IncomingMessage):string {
    const value=request.headers["idempotency-key"];
    if(typeof value!=="string"||value.length<1||value.length>128||!/^[\x20-\x7e]+$/.test(value))
      throw new ApiProblem(400,"idempotency_key_required","a printable 1..128 character Idempotency-Key is required");
    return value;
  }

  private createAction(principal:Principal,key:string,path:string,body:unknown,kind:ActionKind,machineId:string,
    sessionId?:string,method:"POST"|"DELETE"="POST"):{action:ActionRow;existing:boolean}{
    return this.actions.create({principal:principal.id,key,path,body,kind,machineId,sessionId,method});
  }
  private existingAction(principal:Principal,key:string,path:string,body:unknown,method:"POST"|"DELETE"="POST"):ActionRow|undefined{
    return this.actions.existing(principal.id,key,method,path,body);
  }

  private dispatch(action:ActionRow,message:ControlToBridgeMessage):void {
    this.actions.dispatch(action,message);
  }
  private requireActionBridge(machineId:string):void{
    this.actions.requireBridge(machineId);
  }

  private async createSession(request:IncomingMessage,response:ServerResponse,principal:Principal):Promise<void>{
    const key=this.requireKey(request),body=await jsonBody(request),workerId=string(body.workerId,"workerId",true)!;
    const prior=this.existingAction(principal,key,"/api/v1/sessions",body);if(prior){this.ok(response,actionJson(prior),202);return;}
    const parsed=parseWorkerId(workerId);const agentType=parsed?agentTypeForWorkerPrefix(parsed.prefix):undefined;
    if(!parsed||!agentType)throw new ApiProblem(400,"invalid_worker_id","workerId must be <codex|claude|pi>@machine");
    const machineId=parsed.machineId,workspace=string(body.workspace,"workspace",true)!,input=string(body.input,"input"),
      model=string(body.model,"model"),reasoningEffort=string(body.reasoningEffort,"reasoningEffort"),attachments=attachmentsField(body.attachments),
      memoryScope=string(body.memoryScope,"memoryScope");
    if(memoryScope&&!this.options.conversations?.validScope(memoryScope))throw new ApiProblem(400,"invalid_memory_scope","memoryScope must name an active memory scope");
    this.requireActionBridge(machineId);
    const created=this.createAction(principal,key,"/api/v1/sessions",body,"create_session",machineId);
    if(!created.existing)this.dispatch(created.action,{type:"action.create_session",actionId:created.action.actionId,agentType,projectPath:workspace,input,model,reasoningEffort,attachments,memoryScope});
    this.ok(response,actionJson(this.store.action(created.action.actionId)!),202);
  }

  private async createAttachment(request:IncomingMessage,response:ServerResponse):Promise<void>{
    const body=await jsonBody(request);
    const {filename,mimeType,bytes}=uploadRequest(body);
    const ref=this.store.putAttachment(bytes,mimeType,filename);
    this.ok(response,{...ref,previewUrl:`/api/v1/attachments/${ref.id}`},201);
  }

  /** A voice message's words: `{filename, mimeType, content(base64), language?}` → `{text}`, empty when nothing was said. */
  private async transcription(request:IncomingMessage,response:ServerResponse):Promise<void>{
    if(!this.options.transcribe)throw new ApiProblem(503,"transcription_unavailable","speech to text is not configured");
    const body=await jsonBody(request),content=string(body.content,"content",true)!,mimeType=string(body.mimeType,"mimeType",true)!;
    if(!/^audio\/[\w.+-]+$/.test(mimeType))throw new ApiProblem(400,"invalid_parameter","mimeType must be audio/*");
    const bytes=Buffer.from(content,"base64");if(!bytes.length)throw new ApiProblem(400,"invalid_parameter","content is empty");
    try{
      const text=await this.options.transcribe({bytes,mimeType,filename:string(body.filename,"filename")??"voice",language:string(body.language,"language")});
      this.ok(response,{text});
    }catch(error){throw new ApiProblem(502,"transcription_failed",error instanceof Error?error.message:String(error),true);}
  }

  private getAttachment(id:string,response:ServerResponse):void{
    const row=this.store.getAttachment(id);
    if(!row){this.problem(response,new ApiProblem(404,"attachment_not_found","attachment not found"),randomUUID());return;}
    response.writeHead(200,{"content-type":row.mimeType,"content-length":String(row.size),
      "cache-control":"private, max-age=31536000, immutable"});
    response.end(Buffer.from(row.bytes));
  }

  private async sessionRoute(request:IncomingMessage,response:ServerResponse,url:URL,principal:Principal,
    sessionId:string,action?:string):Promise<void>{
    if(request.method==="DELETE"&&!action){
      const key=this.requireKey(request),body=await jsonBody(request),path=`/api/v1/sessions/${sessionId}`;
      const prior=this.existingAction(principal,key,path,body,"DELETE");if(prior){this.ok(response,actionJson(prior),202);return;}
      const session=this.store.session(sessionId);if(!session)throw new ApiProblem(404,"session_not_found","session not found");
      // A session shown as waiting_for_approval/waiting_for_input with no pending
      // rows is an inconsistent phantom (e.g. a lost best-effort approval_request):
      // it can never be resolved through the normal approval/interrupt flow, so
      // allow the delete to proceed as the escape hatch. A genuinely active turn,
      // or a waiting state still backed by a pending row, must be resolved first.
      const zombie=["waiting_for_approval","waiting_for_input"].includes(String(session.status))
        && Number(session.pendingApprovalCount)===0 && Number(session.pendingUserInputCount)===0;
      if(!zombie&&["creating","active","waiting_for_approval","waiting_for_input"].includes(String(session.status)))
        throw new ApiProblem(409,"session_active","interrupt or resolve the active session before deleting it");
      // Offline sessions (e.g. a Claude subprocess that died on a bridge restart) are
      // no longer owned by any adapter, so a bridge-routed delete fails with
      // "No adapter owns session". Remove the record directly instead.
      if(String(session.status)==="offline"){this.store.deleteSession(sessionId);this.ok(response,{sessionId,deleted:true},200);return;}
      const machineId=String(session.machineId);this.requireActionBridge(machineId);
      const created=this.createAction(principal,key,path,body,"delete_session",machineId,sessionId,"DELETE");
      if(!created.existing)this.dispatch(created.action,{type:"action.delete_session",actionId:created.action.actionId,sessionId,agentType:resumeContext(session)?.agentType});
      this.ok(response,actionJson(this.store.action(created.action.actionId)!),202);return;
    }
    const session=this.store.session(sessionId);if(!session)throw new ApiProblem(404,"session_not_found","session not found");
    if(request.method==="GET"&&!action){const bridge=this.bridges.get(String(session.machineId));session.capabilities=[...new Set([...(bridge?.capabilities??[]),...(bridge?.features??[])])];this.ok(response,session);return;}
    if(request.method==="GET"&&action==="runs"){this.sessionRuns(sessionId,url,response);return;}
    if(request.method==="GET"&&action==="events"){
      try{const tail=url.searchParams.get("tail")==="true";const page=tail
        ?this.store.sessionEventsTail(sessionId,url.searchParams.get("before")??undefined,
          integer(url.searchParams.get("limit"),"limit",100,1,500),url.searchParams.getAll("type"))
        :this.store.sessionEvents(sessionId,url.searchParams.get("after")??undefined,
          integer(url.searchParams.get("limit"),"limit",100,1,500),url.searchParams.getAll("type"));
        this.ok(response,{...page,streamCursor:this.store.streamCursor()});}catch(error){this.cursorError(error);}return;
    }
    if(request.method==="POST"&&action==="turns"){await this.submitTurn(request,response,principal,session);return;}
    if(request.method==="POST"&&action==="interrupt"){await this.interrupt(request,response,principal,session);return;}
    // The human renames a session: `{title}` sets it, `{auto:true}` has it named again from the latest conversation, `{title:null}` takes it back.
    if(request.method==="POST"&&action==="title"){
      if(!principal.id.startsWith("control:"))throw new ApiProblem(403,"forbidden","only the human renames a session");
      const body=await jsonBody(request);let title:string|null;
      if(body.auto===true){
        if(!this.options.retitle)throw new ApiProblem(503,"title_unavailable","no title model configured");
        try{title=await this.options.retitle(String(session.sessionId));}catch(error){throw new ApiProblem(502,"title_failed",error instanceof Error?error.message:String(error),true);}
      }else if(body.title===null)title=null;
      else{title=string(body.title,"title",true)!.replace(/\s+/g," ").trim().slice(0,80);if(!title)throw new ApiProblem(400,"invalid_parameter","title is empty");this.store.setManualTitle(String(session.sessionId),title);}
      if(title===null)this.store.setManualTitle(String(session.sessionId),null);
      this.ok(response,this.store.session(String(session.sessionId)));return;
    }
    // Take back “allow everything in this session” (granted by answering an approval with allow-session-all).
    if(request.method==="POST"&&action==="untrust"){
      if(!principal.write||!principal.id.startsWith("control:"))throw new ApiProblem(403,"forbidden","only the human changes a session's trust");
      this.store.setSessionTrust(sessionId,null);this.ok(response,{sessionId,trusted:false});return;
    }
    throw new ApiProblem(404,"not_found","endpoint not found");
  }

  private async submitTurn(request:IncomingMessage,response:ServerResponse,principal:Principal,
    session:Record<string,unknown>):Promise<void>{
    const key=this.requireKey(request),body=await jsonBody(request),input=string(body.input,"input",true)!;
    const path=`/api/v1/sessions/${session.sessionId}/turns`,prior=this.existingAction(principal,key,path,body);
    if(prior){this.ok(response,actionJson(prior),202);return;}
    const delivery=body.delivery??"auto";if(!["auto","steer","start_turn"].includes(String(delivery)))throw new ApiProblem(400,"invalid_parameter","invalid delivery");
    const expected=string(body.expectedTurnId,"expectedTurnId"),model=string(body.model,"model"),reasoningEffort=string(body.reasoningEffort,"reasoningEffort"),
      attachments=attachmentsField(body.attachments),
      active=typeof session.activeTurnId==="string"?session.activeTurnId:undefined;
    if(Number(session.pendingApprovalCount)>0)throw new ApiProblem(409,"approval_pending","resolve pending approval first");
    if(Number(session.pendingUserInputCount)>0)throw new ApiProblem(409,"user_input_pending","resolve pending user input first");
    if(expected&&expected!==active)throw new ApiProblem(409,"turn_changed","active turn changed",false,{activeTurnId:active??null});
    if(delivery==="steer"&&!active)throw new ApiProblem(409,"no_active_turn","session has no active turn");
    if(delivery==="start_turn"&&active)throw new ApiProblem(409,"turn_already_active","session already has an active turn",false,{activeTurnId:active});
    if((model||reasoningEffort)&&active)throw new ApiProblem(409,"model_not_applicable","model and reasoning effort cannot be changed while steering an active turn");
    const machineId=String(session.machineId);this.requireActionBridge(machineId);
    const created=this.createAction(principal,key,path,body,"submit_turn",machineId,String(session.sessionId));
    if(!created.existing)this.dispatch(created.action,{type:"action.submit_turn",actionId:created.action.actionId,
      sessionId:String(session.sessionId),input,delivery:delivery as "auto"|"steer"|"start_turn",expectedTurnId:expected,model,reasoningEffort,attachments,
      resume:resumeContext(session,this.store.lastEventAt(String(session.sessionId)),this.options.conversations?.scopeForSession(String(session.sessionId)))});
    this.ok(response,actionJson(this.store.action(created.action.actionId)!),202);
  }

  private async interrupt(request:IncomingMessage,response:ServerResponse,principal:Principal,
    session:Record<string,unknown>):Promise<void>{
    const key=this.requireKey(request),body=await jsonBody(request),expected=string(body.expectedTurnId,"expectedTurnId");
    const path=`/api/v1/sessions/${session.sessionId}/interrupt`,prior=this.existingAction(principal,key,path,body);
    if(prior){this.ok(response,actionJson(prior),202);return;}
    const active=typeof session.activeTurnId==="string"?session.activeTurnId:undefined;
    if(!active)throw new ApiProblem(409,"no_active_turn","session has no active turn");
    if(expected&&expected!==active)throw new ApiProblem(409,"turn_changed","active turn changed",false,{activeTurnId:active});
    const machineId=String(session.machineId);this.requireActionBridge(machineId);
    const created=this.createAction(principal,key,path,body,"interrupt_turn",machineId,String(session.sessionId));
    if(!created.existing)this.dispatch(created.action,{type:"action.interrupt_turn",actionId:created.action.actionId,
      sessionId:String(session.sessionId),expectedTurnId:expected});
    this.ok(response,actionJson(this.store.action(created.action.actionId)!),202);
  }

  private sessionRuns(sessionId:string,url:URL,response:ServerResponse):void{
    const limit=integer(url.searchParams.get("limit"),"limit",50,1,200),scope=`session-runs:${sessionId}`;let before:undefined|[number,string];
    const cursor=url.searchParams.get("cursor");if(cursor)before=readPageCursor(cursor,scope);
    const rows=this.store.db.prepare(`SELECT * FROM worker_runs WHERE session_id=? ${before?"AND (created_at<? OR (created_at=? AND id<?))":""} ORDER BY created_at DESC,id DESC LIMIT ?`)
      .all(...(before?[sessionId,before[0],before[0],before[1],limit+1]:[sessionId,limit+1])) as Record<string,unknown>[];
    const hasMore=rows.length>limit;if(hasMore)rows.pop();const data=rows.map(row=>this.runJson(row));const last=rows.at(-1);
    this.ok(response,{data,hasMore,nextCursor:hasMore&&last?pageCursor(scope,Number(last.created_at),String(last.id)):null,streamCursor:this.store.streamCursor()});
  }

  private runs(url:URL,response:ServerResponse):void{
    const limit=integer(url.searchParams.get("limit"),"limit",50,1,200),where:string[]=[],params:any[]=[];
    const fields:[[string,string],...Array<[string,string]>]=[["sessionId","session_id"],["taskId","task_id"],["conversationId","conversation_id"],["machineId","machine_id"]];
    for(const [query,column] of fields){const value=url.searchParams.get(query);if(value){where.push(`${column}=?`);params.push(value);}}
    const workerId=url.searchParams.get("workerId");if(workerId){const parsed=parseWorkerId(workerId);if(!parsed)throw new ApiProblem(400,"invalid_worker_id","invalid workerId");where.push("machine_id=?");params.push(parsed.machineId);}
    const statuses=url.searchParams.getAll("status"),valid=new Set(["starting","update_waiting","update_required","update_failed","working","waiting","blocked","completed","failed","stopped","unknown"]);
    if(statuses.some(value=>!valid.has(value)))throw new ApiProblem(400,"invalid_parameter","invalid run status");
    if(statuses.length){where.push(`status IN (${statuses.map(()=>"?").join(",")})`);params.push(...statuses);}
    const after=url.searchParams.get("createdAfter");if(after){const value=Number(after);
      if(!Number.isFinite(value))throw new ApiProblem(400,"invalid_parameter","createdAfter must be epoch milliseconds");
      where.push("created_at>?");params.push(value);}
    const scope=queryScope("runs",url);let before:undefined|[number,string];const cursor=url.searchParams.get("cursor");if(cursor){before=readPageCursor(cursor,scope);where.push("(created_at<? OR (created_at=? AND id<?))");params.push(before[0],before[0],before[1]);}
    const rows=this.store.db.prepare(`SELECT * FROM worker_runs ${where.length?`WHERE ${where.join(" AND ")}`:""} ORDER BY created_at DESC,id DESC LIMIT ?`).all(...params,limit+1) as Record<string,unknown>[];
    const hasMore=rows.length>limit;if(hasMore)rows.pop();const data=rows.map(row=>this.runJson(row));const last=rows.at(-1);
    this.ok(response,{data,hasMore,nextCursor:hasMore&&last?pageCursor(scope,Number(last.created_at),String(last.id)):null,streamCursor:this.store.streamCursor()});
  }

  private runJson(row:Record<string,unknown>):Record<string,unknown>{return{runId:String(row.id),taskId:row.task_id?String(row.task_id):null,
    conversationId:row.conversation_id?String(row.conversation_id):null,workerId:buildWorkerId(String(row.agent_type) as AgentType,String(row.machine_id)),machineId:String(row.machine_id),
    agent:String(row.agent_type),workspace:String(row.project_path),sessionId:row.session_id?String(row.session_id):null,status:String(row.status),
    error:row.error?String(row.error):null,createdAt:Number(row.created_at),updatedAt:Number(row.updated_at)};}

  private pendingList(kind:"approval"|"user_input",url:URL,response:ServerResponse):void{
    const statuses=url.searchParams.getAll("status").length?url.searchParams.getAll("status"):["pending"],valid=new Set(["pending","accepted","denied","resolved_elsewhere","expired"]);
    if(statuses.some(value=>!valid.has(value)))throw new ApiProblem(400,"invalid_parameter","invalid pending status");
    const workerId=url.searchParams.get("workerId"),machineId=url.searchParams.get("machineId");
    const parsedWorker=workerId?parseWorkerId(workerId):undefined;
    if(workerId&&(!parsedWorker||Boolean(machineId&&parsedWorker.machineId!==machineId)))
      throw new ApiProblem(400,"invalid_worker_id","workerId and machineId must agree");
    try{const page=this.store.listPending(kind,{statuses,
      sessionId:url.searchParams.get("sessionId")??undefined,runId:url.searchParams.get("runId")??undefined,
      machineId:machineId??parsedWorker?.machineId,
      limit:integer(url.searchParams.get("limit"),"limit",50,1,200),cursor:url.searchParams.get("cursor")??undefined});
      this.ok(response,{data:page.data.map(pendingJson),nextCursor:page.nextCursor,hasMore:page.hasMore,streamCursor:this.store.streamCursor()});
    }catch(error){this.cursorError(error);}}

  private async noticeTargets(): Promise<Array<{ target: string; name: string; kind: string }>> {
    const callees=await this.options.callees?.().catch(()=>[])??[];
    return [{target:"app",name:"App 推送",kind:"app"},
      ...(this.options.conversations?.rooms()??[]).map(room=>({target:room.target,name:room.name,kind:room.target.split(":",1)[0]!})),
      ...callees.map(alias=>({target:`call:${alias}`,name:`电话 · ${alias}`,kind:"call"}))];
  }

  private async pendingRoute(kind:"approval"|"user_input",request:IncomingMessage,response:ServerResponse,
    principal:Principal,id:string,action?:string):Promise<void>{
    const pending=this.store.pending(id);if(!pending||pending.kind!==kind)throw new ApiProblem(404,kind==="approval"?"approval_not_found":"user_input_not_found","pending request not found");
    if(request.method==="GET"&&!action){this.ok(response,pendingJson(pending));return;}
    if(request.method!=="POST"||(kind==="approval"&&action!=="decision")||(kind==="user_input"&&action!=="response"))
      throw new ApiProblem(404,"not_found","endpoint not found");
    const key=this.requireKey(request),body=await jsonBody(request);
    const path=kind==="approval"?`/api/v1/approvals/${id}/decision`:`/api/v1/user-input/${id}/response`;
    const existing=this.existingAction(principal,key,path,body);if(existing){this.ok(response,actionJson(existing),202);return;}
    if(pending.status!=="pending")throw new ApiProblem(409,kind==="approval"?"approval_already_resolved":"user_input_already_resolved","request was already resolved",false,{status:pending.status,resolvedAt:pending.resolvedAt});
    this.requireActionBridge(pending.machineId);
    if(kind==="approval"){
      let choice=string(body.choice,"choice",true)!;const choices=pending.request.choices;
      if(choice==="allow-similar"&&pending.request.similar){this.options.onAllowSimilar?.(pending,principal.id);choice="allow";}
      if(choice==="allow-session-all"){
        if(!principal.id.startsWith("control:"))throw new ApiProblem(403,"forbidden","only the human lets a session do anything");
        this.store.setSessionTrust(pending.sessionId,principal.id);this.options.onTrustSession?.(pending,principal.id);choice="allow";
      }
      if(!Array.isArray(choices)||!choices.includes(choice))throw new ApiProblem(400,"invalid_choice","choice is not offered",false,{choices});
      const created=this.createAction(principal,key,path,body,"resolve_approval",pending.machineId,pending.sessionId);
      if(!this.store.reservePending(id,created.action.actionId)){
        if(!created.existing)this.store.completeAction({type:"action.result",actionId:created.action.actionId,kind:"resolve_approval",status:"failed",sessionId:pending.sessionId,error:{code:"approval_already_resolved",message:"approval resolution is already in progress",retryable:false},timestamp:Date.now()});
        throw new ApiProblem(409,"approval_already_resolved","approval resolution is already in progress");
      }
      if(!created.existing)this.dispatch(created.action,{type:"action.resolve_approval",actionId:created.action.actionId,
        sessionId:pending.sessionId,approvalId:id,choice:choice as ApprovalChoice});
      this.ok(response,actionJson(this.store.action(created.action.actionId)!),202);return;
    }
    const questions=Array.isArray(pending.request.questions)?pending.request.questions as Array<Record<string,unknown>>:[];
    if(questions.some(question=>question.isSecret===true))throw new ApiProblem(409,"secret_input_unsupported","secret input must be answered locally");
    const answers=body.answers;if(!answers||typeof answers!=="object"||Array.isArray(answers))throw new ApiProblem(400,"invalid_parameter","answers object is required");
    const answerRecord=answers as Record<string,{answers?:unknown}>;
    if(Object.keys(answerRecord).length!==questions.length||questions.some(question=>{
      const value=answerRecord[String(question.id)];return !value||!Array.isArray(value.answers)||value.answers.length<1||value.answers.some(item=>typeof item!=="string"||!item.trim());
    }))throw new ApiProblem(400,"invalid_parameter","each question requires non-empty answers");
    for(const question of questions){const options=Array.isArray(question.options)?question.options as Array<Record<string,unknown>>:[];
      if(options.length&&question.isOther!==true){const labels=new Set(options.map(option=>String(option.label)));
        if((answerRecord[String(question.id)]!.answers as string[]).some(answer=>!labels.has(answer)))
          throw new ApiProblem(400,"invalid_parameter",`answer for ${String(question.id)} must use an offered label`);}}
    const created=this.createAction(principal,key,path,body,"resolve_user_input",pending.machineId,pending.sessionId);
    if(!this.store.reservePending(id,created.action.actionId)){
      if(!created.existing)this.store.completeAction({type:"action.result",actionId:created.action.actionId,kind:"resolve_user_input",status:"failed",sessionId:pending.sessionId,error:{code:"user_input_already_resolved",message:"user input resolution is already in progress",retryable:false},timestamp:Date.now()});
      throw new ApiProblem(409,"user_input_already_resolved","user input resolution is already in progress");
    }
    if(!created.existing)this.dispatch(created.action,{type:"action.resolve_user_input",actionId:created.action.actionId,
      sessionId:pending.sessionId,requestId:id,answers:answerRecord as Record<string,{answers:string[]}>});
    this.ok(response,actionJson(this.store.action(created.action.actionId)!),202);
  }

  /** A detail page in one request: the session, its pending requests and the conversation (changes after `since`, else the latest page). */
  private sessionDetail(url:URL,response:ServerResponse,sessionId:string):void{
    const max=Number.MAX_SAFE_INTEGER,since=url.searchParams.get("since");
    try{
      const detail=this.store.sessionDetail(sessionId,{limit:integer(url.searchParams.get("limit"),"limit",20,1,100),
        since:since===null?undefined:integer(since,"since",0,0,max),rawAfter:integer(url.searchParams.get("rawAfter"),"rawAfter",0,0,max)});
      const bridge=this.bridges.get(String(detail.session.machineId));
      this.ok(response,{...detail,session:{...detail.session,capabilities:[...new Set([...(bridge?.capabilities??[]),...(bridge?.features??[])])]},
        approvals:detail.approvals.map(pendingJson),userInput:detail.userInput.map(pendingJson),
        workers:this.legacy.listMachines().flatMap(m=>this.machineWorkers(m))});
    }catch(error){
      if(error instanceof Error&&error.message==="session_not_found")throw new ApiProblem(404,"session_not_found","session not found");
      throw error;
    }
  }
  /** Session-level model gateway usage: aggregate summary + the most recent request details (metadata only). */
  private sessionModelUsage(url:URL,response:ServerResponse,sessionId:string):void{
    if(!this.store.session(sessionId))throw new ApiProblem(404,"session_not_found","session not found");
    const enabled=this.options.modelUsageBackfillEnabled===true;
    const limit=integer(url.searchParams.get("limit"),"limit",20,1,100);
    const billing=this.options.modelBilling?.();
    this.ok(response,this.options.modelRequests
      ? buildModelUsagePayload(this.options.modelRequests,sessionId,limit,enabled,billing)
      : emptyModelUsagePayload(sessionId,enabled,billing));
  }
  /** The conversation view (packages/database/src/view.ts): snapshot pages, changes since a revision, older items, whole events. */
  private sessionView(url:URL,response:ServerResponse,sessionId:string,path:string):void{
    const max=Number.MAX_SAFE_INTEGER;
    try{
      if(path==="view"){this.ok(response,this.store.viewPage(sessionId,integer(url.searchParams.get("limit"),"limit",20,1,100),url.searchParams.get("before")??undefined));return;}
      if(path==="view/changes"){this.ok(response,this.store.viewChanges(sessionId,integer(url.searchParams.get("since"),"since",0,0,max),
        integer(url.searchParams.get("rawAfter"),"rawAfter",0,0,max)));return;}
      if(path.startsWith("view/entries/")){
        const page=this.store.viewEntryItems(sessionId,decodeURIComponent(path.slice(13)),integer(url.searchParams.get("before"),"before",max,1,max));
        if(!page)throw new ApiProblem(404,"entry_not_found","view entry not found");this.ok(response,page);return;}
      const event=this.store.eventById(sessionId,decodeURIComponent(path.slice(7)));
      if(!event)throw new ApiProblem(404,"event_not_found","event not found");this.ok(response,event);
    }catch(error){
      if(error instanceof Error&&error.message==="session_not_found")throw new ApiProblem(404,"session_not_found","session not found");
      this.cursorError(error);
    }
  }
  private cursorError(error:unknown):never {
    if(error instanceof Error&&error.message==="invalid_cursor")throw new ApiProblem(400,"invalid_cursor","invalid cursor");
    if(error instanceof Error&&error.message==="cursor_expired")throw new ApiProblem(410,"cursor_expired","cursor is outside the replay window");
    throw error;
  }
  private ok(response:ServerResponse,body:unknown,status=200):void{response.writeHead(status,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});response.end(JSON.stringify(body));}
  private problem(response:ServerResponse,error:unknown,requestId:string):void{
    const problem=error instanceof ApiProblem?error:error instanceof ActionServiceError
      ?new ApiProblem(error.status,error.code,error.message,error.retryable,error.details):error instanceof SseCursorError
      ?new ApiProblem(error.code==="cursor_expired"?410:400,error.code,error.message):new ApiProblem(500,"internal_error","internal error",true);
    if(!response.headersSent)this.ok(response,{error:{code:problem.code,message:problem.message,requestId,details:problem.details,retryable:problem.retryable}},problem.status);
    else response.end();
  }
}
