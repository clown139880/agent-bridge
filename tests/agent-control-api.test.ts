import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { WebSocket } from "ws";
import { AgentControlStore, Store } from "../packages/database/src/index.js";
import { ControlPlane } from "../apps/control-plane/src/server.js";
import { CodexAppServerAdapter } from "../apps/bridge/src/app-server.js";
import type { BridgeToControlMessage, ControlToBridgeMessage } from "../packages/protocol/src/index.js";

type Internals={http:HttpServer;bridges:Map<string,{machineId:string;name:string;capabilities:string[];features?:string[];bridgeVersion?:string;socket:WebSocket}>;
  controlStore:AgentControlStore;handleBridgeMessage(machineId:string,message:BridgeToControlMessage):Promise<void>};

async function fixture(tokens: { read?: string; write?: string } = { read: "read", write: "write" }) {
  const path=join(tmpdir(),`agent-control-api-${randomUUID()}.sqlite`),store=new Store(path);
  store.upsertMachine({id:"dev",name:"Workstation",platform:"linux",hostname:"dev.local",capabilities:["codex-cli","codex-app-server"]});
  const sent:ControlToBridgeMessage[]=[];const socket={readyState:WebSocket.OPEN,OPEN:WebSocket.OPEN,
    send(value:string){sent.push(JSON.parse(value) as ControlToBridgeMessage);},close(){}} as unknown as WebSocket;
  const control=new ControlPlane(store, {host:"127.0.0.1",port:0,version:"9.9.9",
    controlApiReadToken:tokens.read,controlApiWriteToken:tokens.write,
    sse:{keepaliveMs:50,pollMs:5,maxBackpressure:3}});
  const internals=control as unknown as Internals;internals.bridges.set("dev",{machineId:"dev",name:"Workstation",
    capabilities:["codex-cli","codex-app-server"],features:["session-actions","session-events"],bridgeVersion:"0.4.2",socket});
  await control.start();const address=internals.http.address();assert.ok(address&&typeof address==="object");
  const base=`http://127.0.0.1:${address.port}/api/v1`,headers={authorization:"Bearer write","content-type":"application/json"};
  await internals.handleBridgeMessage("dev",{type:"state.snapshot",generation:"one",complete:true,approvals:[],userInputs:[],sessions:[{
    sessionId:"thread-1",nativeSessionId:"thread-1",agentType:"codex-cli",projectPath:"/work/repo",projectName:"repo",
    projectIdentity:"git@github.com:Example/Repo.git",
    title:"Control me",activityStatus:"idle",lastTurnStatus:"completed",createdAt:1000,updatedAt:2000,
    source:"app-server",historyCompleteness:"full"},{sessionId:"thread-older",nativeSessionId:"thread-older",agentType:"codex-cli",
    projectPath:"/work/old",projectName:"old",activityStatus:"idle",createdAt:500,updatedAt:1500,
    source:"app-server",historyCompleteness:"loaded-only"}]});
  await internals.handleBridgeMessage("dev",{type:"session.event",eventId:"initial-reply",eventType:"message.completed",
    sessionId:"thread-1",turnId:"initial-turn",itemId:"initial-answer",timestamp:2000,
    payload:{role:"assistant",text:"Initial answer"}});
  return {path,store,control,internals,sent,base,headers,async close(){await control.stop();store.db.close();rmSync(path,{force:true});}};
}

test("Control Center shares the listener without swallowing API, assets or health", async () => {
  const f = await fixture();
  try {
    const origin = f.base.replace(/\/api\/v1$/, "");
    const health = await fetch(`${origin}/health`);
    assert.equal(health.status, 200); await health.arrayBuffer();
    const page = await fetch(`${origin}/control/login`);
    assert.ok([200, 503].includes(page.status));
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    await page.arrayBuffer();
    const asset = await fetch(`${origin}/control/assets/missing.js`);
    assert.equal(asset.status, 404); await asset.arrayBuffer();
    const unauthorized = await fetch(`${f.base}/sessions`);
    assert.equal(unauthorized.status, 401); await unauthorized.arrayBuffer();
    const missing = await fetch(`${f.base}/missing`, { headers: f.headers });
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get("content-type")!, /application\/json/);
    await missing.arrayBuffer();
  } finally { await f.close(); }
});

test("browser entrance keeps credentials server-side, preserves Bearer API, blocks cross-origin and limits operations", async () => {
  const f = await fixture();
  try {
    const origin = f.base.replace(/\/api\/v1$/, ""), browser = `${origin}/control/api/v1`;
    const headers = { "X-Control-Center": "1" };
    const access = await fetch(`${browser}/access`, { headers });
    assert.deepEqual(await access.json(), { writable: true, version: "9.9.9" });
    const snapshot = await fetch(`${browser}/snapshot`, { headers });
    assert.equal(snapshot.status, 200);
    const snap = await snapshot.json() as any;
    assert.ok(snap.sessions.some((s: any) => s.sessionId === "thread-1"));
    assert.equal((await fetch(`${f.base}/snapshot`)).status, 401);
    assert.equal((await fetch(`${f.base}/snapshot`, { headers: { authorization: "Bearer read" } })).status, 200);
    assert.equal((await fetch(`${browser}/snapshot`)).status, 403);
    for (const extra of [{ origin: "https://evil.example" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) {
      const blocked = await fetch(`${browser}/snapshot`, { headers: { ...headers, ...extra } });
      assert.equal(blocked.status, 403); assert.equal(blocked.headers.get("access-control-allow-origin"), null);
    }
    assert.equal((await fetch(`${browser}/snapshot`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-headers": "x-control-center" } })).status, 403);
    assert.equal((await fetch(`${browser}/missing`, { headers })).status, 404);
    // The detail page reads the conversation view through the browser entrance.
    for (const path of ["/sessions/thread-1/detail", "/sessions/thread-1/model-usage", "/sessions/thread-1/view", "/sessions/thread-1/view/changes?since=0&rawAfter=0",
      `/sessions/thread-1/view/entries/${encodeURIComponent("t:initial-turn")}`, "/sessions/thread-1/events/initial-reply"])
      assert.equal((await fetch(`${browser}${path}`, { headers })).status, 200, path);
    assert.equal((await fetch(`${browser}/workers/codex%40dev`, { method: "DELETE", headers })).status, 404);
    assert.equal((await fetch(`${browser}/sessions/thread-1`, { method: "DELETE", headers })).status, 404);
    const postHeaders = { ...headers, "content-type": "application/json", "idempotency-key": "browser-turn", origin };
    // Pending resolution, uploads and the model catalog pass through to the API handler.
    const decision = await fetch(`${browser}/approvals/any/decision`, { method: "POST", headers: postHeaders, body: JSON.stringify({ choice: "allow" }) });
    assert.equal(decision.status, 404); assert.equal((await decision.json() as any).error.code, "approval_not_found");
    const answer = await fetch(`${browser}/user-input/any/response`, { method: "POST", headers: postHeaders, body: JSON.stringify({ answers: {} }) });
    assert.equal((await answer.json() as any).error.code, "user_input_not_found");
    const upload = await fetch(`${browser}/attachments`, { method: "POST", headers: postHeaders,
      body: JSON.stringify({ filename: "a.png", mimeType: "image/png", content: Buffer.from("png").toString("base64") }) });
    assert.equal(upload.status, 201);
    const body = JSON.stringify({ input: "fixture only", delivery: "start_turn" });
    const submitted = await fetch(`${browser}/sessions/thread-1/turns`, { method: "POST", headers: postHeaders, body });
    assert.equal(submitted.status, 202);
    const action = await submitted.json() as any;
    const replay = await fetch(`${browser}/sessions/thread-1/turns`, { method: "POST", headers: postHeaders, body });
    assert.equal((await replay.json() as any).actionId, action.actionId);
    assert.equal(f.sent.filter(message => message.type === "action.submit_turn").length, 1);
    const abort = new AbortController();
    const stream = await fetch(`${browser}/stream?sessionId=thread-1`, { headers: { ...headers, "Last-Event-ID": snap.streamCursor }, signal: abort.signal });
    try {
      assert.equal(stream.status, 200);
      assert.match(stream.headers.get("content-type")!, /text\/event-stream/);
      assert.equal(stream.headers.get("x-accel-buffering"), "no");
      const reader = stream.body!.getReader();
      const first = await reader.read(); assert.match(new TextDecoder().decode(first.value), /retry: 3000/);
      await f.internals.handleBridgeMessage("dev", { type: "session.event", sessionId: "thread-1", eventId: "browser-stream-test",
        eventType: "message.completed", timestamp: Date.now(), payload: { role: "assistant", text: "fixture SSE" } });
      let text = "";
      const timeout = setTimeout(() => abort.abort(), 2000);
      try { while (!text.includes("browser-stream-test")) { const part = await reader.read(); if (part.done) break; text += new TextDecoder().decode(part.value); } }
      finally { clearTimeout(timeout); }
      assert.match(text, /browser-stream-test/);
    } finally { abort.abort(); }
  } finally { await f.close(); }
});

test("browser entrance uses read-only configuration and never falls back to legacy credentials", async () => {
  for (const tokens of [{ read: "read" }, {}]) {
    const f = await fixture(tokens);
    try {
      const browser = f.base.replace("/api/v1", "/control/api/v1"), headers = { "X-Control-Center": "1" };
      const access = await fetch(`${browser}/access`, { headers });
      if (tokens.read) {
        assert.deepEqual(await access.json(), { writable: false, version: "9.9.9" });
        assert.equal((await fetch(`${browser}/snapshot`, { headers })).status, 200);
        assert.equal((await fetch(`${browser}/sessions`, { method: "POST", headers, body: "{}" })).status, 403);
      } else assert.equal(access.status, 503);
      assert.equal(f.sent.filter(message => message.type.startsWith("action.")).length, 0);
    } finally { await f.close(); }
  }
});

test("orphaned archive replay records a gap and is acknowledged instead of retrying forever", async () => {
  const f = await fixture();
  try {
    await f.internals.handleBridgeMessage("dev", { type: "session.event", eventId: "orphan-event",
      eventType: "message.completed", sessionId: "missing-session", timestamp: Date.now(),
      payload: { role: "assistant", text: "orphaned original" } });
    assert.deepEqual(f.sent.at(-1), { type: "archive.ack", eventId: "orphan-event" });
    const gap = f.store.db.prepare(`SELECT source_instance,first_event_id,last_event_id,dropped_count,reason
      FROM conversation_collection_gaps WHERE gap_id=?`).get("missing-session:dev:orphan-event") as Record<string, unknown>;
    assert.deepEqual({ ...gap }, { source_instance: "dev", first_event_id: "orphan-event", last_event_id: "orphan-event",
      dropped_count: 1, reason: "session-metadata-missing" });
  } finally { await f.close(); }
});

test('offline worker deletion is scoped, durable, and rejects online workers',async()=>{
  const f=await fixture();try{
    const remove=()=>fetch(`${f.base}/workers/codex%40dev`,{method:'DELETE',headers:f.headers,body:'{}'});
    assert.equal((await remove()).status,409);
    assert.equal((await fetch(`${f.base}/workers/codex%40dev`,{method:'DELETE',headers:{...f.headers,authorization:'Bearer read'},body:'{}'})).status,403);
    f.store.upsertMachine({id:'dev',name:'Workstation',platform:'linux',hostname:'dev.local',capabilities:['codex-cli','claude-code']});
    f.store.createSession({id:'claude-retain',machineId:'dev',agentType:'claude-code',projectName:'repo',projectPath:'/work/repo',matrixRoomId:'',matrixThreadId:null,nativeSessionId:'claude-retain',status:'idle',createdAt:1,updatedAt:1});
    f.internals.bridges.delete('dev');
    const receipt=await (await remove()).json() as any;
    assert.equal(receipt.deletedSessions,2);
    assert.ok(f.store.getSession('claude-retain'));
    assert.equal(f.internals.controlStore.session('thread-1'),undefined);
    assert.equal(f.internals.controlStore.isSessionDeleted('thread-1'),true);
    const workers=await fetch(`${f.base}/workers`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.deepEqual(workers.workers.map((w:any)=>w.id),['claude@dev']);
    assert.equal((await (await remove()).json() as any).deletedSessions,0);
    f.internals.controlStore.updateMachineConnection('dev','0.6.38',1,[]);
    assert.equal(f.internals.controlStore.workerRemoved('codex@dev'),false);
    assert.equal(f.internals.controlStore.isSessionDeleted('thread-1'),true);
    const restored=await fetch(`${f.base}/workers`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.deepEqual(restored.workers.map((w:any)=>w.id),['codex@dev','claude@dev']);
  }finally{await f.close();}
});

test("Agent Control REST exposes snapshot, pagination, actions, idempotency and pending CAS",async()=>{
  const f=await fixture();try{
    const snapshot=await fetch(`${f.base}/snapshot`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.equal(snapshot.sessions[0].sessionId,"thread-1");assert.match(snapshot.streamCursor,/^c:\d+:\d+$/);
    const first=await fetch(`${f.base}/sessions?limit=1`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.equal(first.data.length,1);assert.equal(first.hasMore,true);assert.ok(first.nextCursor);
    assert.equal(first.data[0].projectIdentity,"github.com/example/repo");
    const second=await fetch(`${f.base}/sessions?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.equal(second.data[0].sessionId,"thread-older");
    const groups=await fetch(`${f.base}/session-groups?limit=1`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.equal(groups.data.length,1);assert.equal(groups.hasMore,true);assert.ok(groups.nextCursor);
    assert.equal(groups.data[0].kind,"repository");assert.equal(groups.data[0].projectIdentity,"github.com/example/repo");
    assert.deepEqual(groups.data[0].sessions.map((row:any)=>row.sessionId),["thread-1"]);
    assert.deepEqual(groups.data[0].executionLocations[0],{workerId:"codex@dev",agent:"codex-cli",machineId:"dev",workspace:"/work/repo",
      workerName:"Codex @ Workstation",machineName:"Workstation",online:true,available:true});
    const groupNext=await fetch(`${f.base}/session-groups?limit=1&cursor=${encodeURIComponent(groups.nextCursor)}`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.deepEqual(groupNext.data[0].sessions.map((row:any)=>row.sessionId),["thread-older"]);
    const detail=await fetch(`${f.base}/sessions/thread-1`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.equal(detail.workerId,"codex@dev");assert.equal(detail.machineId,"dev");assert.equal(detail.workspace,"/work/repo");
    assert.equal(detail.groupId,groups.data[0].groupId);
    const recent=await fetch(`${f.base}/sessions?segment=recent&dayStart=1750&limit=10`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.deepEqual(recent.data.map((row:any)=>row.sessionId),["thread-1"]);
    const history=await fetch(`${f.base}/sessions?segment=history&dayStart=1750&limit=10`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.deepEqual(history.data.map((row:any)=>row.sessionId),["thread-older"]);
    const workers=await fetch(`${f.base}/workers`,{headers:{authorization:"Bearer read"}}).then(r=>r.json()) as any;
    assert.equal(workers.workers[0].bridgeVersion,"0.4.2");assert.ok(Array.isArray(workers.workers[0].recentWorkspaces));
    const forbidden=await fetch(`${f.base}/sessions/thread-1/turns`,{method:"POST",headers:{authorization:"Bearer read","content-type":"application/json","idempotency-key":"read-cannot-write"},body:'{"input":"x"}'});
    assert.equal(forbidden.status,403);

    const create=await fetch(`${f.base}/sessions`,{method:"POST",headers:{...f.headers,"idempotency-key":"create-model"},
      body:JSON.stringify({workerId:"codex@dev",workspace:"/work/repo",input:"hello",model:"deepseek-chat"})});
    assert.equal(create.status,202);assert.equal((f.sent.at(-1) as any).type,"action.create_session");
    assert.equal((f.sent.at(-1) as any).model,"deepseek-chat");

    const turn=await fetch(`${f.base}/sessions/thread-1/turns`,{method:"POST",headers:{...f.headers,"idempotency-key":"turn-one"},body:JSON.stringify({input:"continue",delivery:"auto",model:"deepseek-v3"})});
    assert.equal(turn.status,202);const receipt=await turn.json() as any;assert.equal(receipt.status,"accepted");
    assert.equal((f.sent.at(-1) as any).type,"action.submit_turn");
    assert.equal((f.sent.at(-1) as any).model,"deepseek-v3");
    const repeat=await fetch(`${f.base}/sessions/thread-1/turns`,{method:"POST",headers:{...f.headers,"idempotency-key":"turn-one"},body:JSON.stringify({input:"continue",delivery:"auto",model:"deepseek-v3"})}).then(r=>r.json()) as any;
    assert.equal(repeat.actionId,receipt.actionId);assert.equal(f.sent.filter(item=>item.type==="action.submit_turn").length,1);
    await f.internals.handleBridgeMessage("dev",{type:"action.result",actionId:receipt.actionId,kind:"submit_turn",status:"succeeded",
      sessionId:"thread-1",turnId:"turn-1",resolvedAction:"start_turn",timestamp:Date.now()});
    assert.equal((await fetch(`${f.base}/actions/${receipt.actionId}`,{headers:f.headers}).then(r=>r.json()) as any).resolvedAction,"start_turn");

    await f.internals.handleBridgeMessage("dev",{type:"session.event",eventId:"turn-start",eventType:"turn.started",
      sessionId:"thread-1",turnId:"turn-1",timestamp:Date.now(),payload:{status:"in_progress"}});
    await f.internals.handleBridgeMessage("dev",{type:"session.event",eventId:"context-42",eventType:"context.updated",
      sessionId:"thread-1",turnId:"turn-1",timestamp:Date.now(),payload:{usedTokens:42,contextWindow:128000}});
    const latestEvents=await fetch(`${f.base}/sessions/thread-1/events?tail=true&limit=1`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.equal(latestEvents.data[0].eventId,"context-42");assert.equal(latestEvents.hasMore,true);assert.match(latestEvents.nextCursor,/^e:\d+$/);
    const earlierEvents=await fetch(`${f.base}/sessions/thread-1/events?tail=true&limit=1&before=${encodeURIComponent(latestEvents.nextCursor)}`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.equal(earlierEvents.data[0].eventId,"turn-start");assert.equal(earlierEvents.hasMore,true);
    const firstReply=await fetch(`${f.base}/sessions/thread-1/events?tail=true&limit=1&before=${encodeURIComponent(earlierEvents.nextCursor)}`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.equal(firstReply.data[0].eventId,"initial-reply");assert.equal(firstReply.hasMore,false);
    assert.notEqual(earlierEvents.data[0].eventId,latestEvents.data[0].eventId);
    const sessionDetail=await fetch(`${f.base}/sessions/thread-1`,{headers:f.headers}).then(r=>r.json()) as any;
    assert.deepEqual(sessionDetail.context,{usedTokens:42,contextWindow:128000});
    assert.equal(sessionDetail.updatedAt,2000);assert.equal(sessionDetail.lastResponseAt,2000);
    const repeatAfterStateChange=await fetch(`${f.base}/sessions/thread-1/turns`,{method:"POST",
      headers:{...f.headers,"idempotency-key":"turn-one"},body:JSON.stringify({input:"continue",delivery:"auto",model:"deepseek-v3"})});
    assert.equal(repeatAfterStateChange.status,202);
    assert.equal((await repeatAfterStateChange.json() as any).actionId,receipt.actionId);
    const stale=await fetch(`${f.base}/sessions/thread-1/turns`,{method:"POST",headers:{...f.headers,"idempotency-key":"stale"},
      body:JSON.stringify({input:"race",expectedTurnId:"old"})});assert.equal(stale.status,409);
    assert.equal((await stale.json() as any).error.code,"turn_changed");

    await f.internals.handleBridgeMessage("dev",{type:"user_input_request",sessionId:"thread-1",requestId:"secret-1",
      turnId:"turn-1",requestedAt:Date.now(),questions:[{id:"token",header:"Token",question:"Enter token",
        isOther:true,isSecret:true,options:null}]});
    const secret=await fetch(`${f.base}/user-input/secret-1/response`,{method:"POST",headers:{...f.headers,"idempotency-key":"secret-answer"},
      body:JSON.stringify({answers:{token:{answers:["never-persist"]}}})});
    assert.equal(secret.status,409);assert.equal((await secret.json() as any).error.code,"secret_input_unsupported");
    await f.internals.handleBridgeMessage("dev",{type:"user_input_resolved",sessionId:"thread-1",requestId:"secret-1",resolvedAt:Date.now()});

    await f.internals.handleBridgeMessage("dev",{type:"approval_request",sessionId:"thread-1",approvalId:"approval-1",
      turnId:"turn-1",kind:"command",summary:"run tests",choices:["allow","deny"],requestedAt:Date.now()});
    const decision=await fetch(`${f.base}/approvals/approval-1/decision`,{method:"POST",headers:{...f.headers,"idempotency-key":"approve-one"},body:'{"choice":"allow"}'});
    assert.equal(decision.status,202);const action=await decision.json() as any;
    const racing=await fetch(`${f.base}/approvals/approval-1/decision`,{method:"POST",headers:{...f.headers,"idempotency-key":"approve-two"},body:'{"choice":"deny"}'});
    assert.equal(racing.status,409);assert.equal((await racing.json() as any).error.code,"approval_already_resolved");
    await f.internals.handleBridgeMessage("dev",{type:"action.result",actionId:action.actionId,kind:"resolve_approval",status:"succeeded",sessionId:"thread-1",timestamp:Date.now()});
    await f.internals.handleBridgeMessage("dev",{type:"approval_resolved",sessionId:"thread-1",approvalId:"approval-1",choice:"allow",resolvedAt:Date.now()});
    const approvalReplay=await fetch(`${f.base}/approvals/approval-1/decision`,{method:"POST",
      headers:{...f.headers,"idempotency-key":"approve-one"},body:'{"choice":"allow"}'});
    assert.equal(approvalReplay.status,202);
    assert.equal((await approvalReplay.json() as any).actionId,action.actionId);
    const lost=await fetch(`${f.base}/approvals/approval-1/decision`,{method:"POST",headers:{...f.headers,"idempotency-key":"approve-three"},body:'{"choice":"deny"}'});
    assert.equal(lost.status,409);assert.equal((await lost.json() as any).error.code,"approval_already_resolved");

    f.internals.bridges.get("dev")!.features=[];
    const unsupported=await fetch(`${f.base}/sessions/thread-1/interrupt`,{method:"POST",
      headers:{...f.headers,"idempotency-key":"old-bridge"},body:JSON.stringify({expectedTurnId:"turn-1"})});
    assert.equal(unsupported.status,409);
    assert.equal((await unsupported.json() as any).error.code,"capability_unavailable");

    const noContentType=await fetch(`${f.base}/sessions/thread-1/interrupt`,{method:"POST",
      headers:{authorization:"Bearer write","idempotency-key":"missing-content-type"},body:"{}"});
    assert.equal(noContentType.status,415);
    assert.equal((await noContentType.json() as any).error.code,"unsupported_media_type");
  }finally{await f.close();}
});

test("complete worker inventory clears a vanished live turn and its approval", async () => {
  const f = await fixture();
  try {
    f.internals.controlStore.updateSessionActivity('thread-1','waiting_for_approval','old-turn');
    await f.internals.handleBridgeMessage('dev',{type:'state.snapshot',generation:'restart',complete:false,sessions:[],approvals:[],userInputs:[]});
    assert.equal(f.internals.controlStore.session('thread-1')?.activeTurnId,'old-turn');
    await f.internals.handleBridgeMessage('dev',{type:'state.snapshot',generation:'restart',complete:true,sessions:[],approvals:[],userInputs:[]});
    const session=f.internals.controlStore.session('thread-1');
    assert.equal(session?.activeTurnId,null);
    assert.equal(session?.status,'idle');
    assert.equal(session?.lastTurnStatus,'interrupted');
  } finally { await f.close(); }
});

test("a reconnecting worker brings its resumable sessions back from offline", async () => {
  const f = await fixture();
  try {
    const store=f.internals.controlStore;
    store.updateSessionActivity('thread-1','waiting_for_approval','live-turn');
    store.markMachineOffline('dev');
    assert.equal(store.session('thread-1')?.status,'offline');
    // A turn that was running is left for the complete snapshot to settle.
    store.updateMachineConnection('dev','1.0.0',2,[]);
    assert.equal(store.session('thread-1')?.status,'offline');
    store.updateSessionActivity('thread-1','idle');
    store.markMachineOffline('dev');
    store.updateMachineConnection('dev','1.0.0',2,[]);
    assert.equal(store.session('thread-1')?.status,'idle');
  } finally { await f.close(); }
});

test("complete worker inventory closes runs whose session the restarted worker no longer holds", async () => {
  const f = await fixture();
  try {
    const run=(id:string,sessionId:string|null,status:"starting"|"working"|"blocked"|"waiting"|"completed"|"update_failed")=>f.store.createWorkerRun({id,
      taskId:id,conversationId:null,machineId:"dev",agentType:"codex-cli",projectPath:"/work/repo",sessionId,status,error:null,
      createdAt:1000,updatedAt:1000});
    run("interrupted","thread-older","working");
    run("held","thread-1","working");
    run("never-started",null,"starting");
    run("lost-update",null,"update_failed");
    run("waiting-input",null,"waiting");
    run("done",null,"completed");
    await f.internals.handleBridgeMessage("dev",{type:"state.snapshot",generation:"before",complete:false,approvals:[],userInputs:[],
      sessions:[{sessionId:"thread-queued",nativeSessionId:"thread-queued",agentType:"codex-cli",projectPath:"/work/repo",projectName:"repo",
        activityStatus:"idle",createdAt:1000,updatedAt:1000,source:"app-server",historyCompleteness:"full"}]});
    run("queued-turn","thread-queued","blocked");
    const queued=await fetch(`${f.base}/sessions/thread-queued/turns`,{method:"POST",
      headers:{...f.headers,"idempotency-key":"post-deploy-turn"},body:JSON.stringify({input:"continue"})});
    assert.equal(queued.status,202,await queued.text());
    f.internals.bridges.get("dev")!.registeredAt=Date.now();
    await f.internals.handleBridgeMessage("dev",{type:"state.snapshot",generation:"restart",complete:true,approvals:[],userInputs:[],
      sessions:[{sessionId:"thread-1",nativeSessionId:"thread-1",agentType:"codex-cli",projectPath:"/work/repo",projectName:"repo",
        activityStatus:"idle",createdAt:1000,updatedAt:2000,source:"app-server",historyCompleteness:"full"}]});
    const status=(id:string)=>f.store.getWorkerRun(id)?.status;
    assert.equal(status("interrupted"),"failed");
    assert.match(f.store.getWorkerRun("interrupted")?.error??"",/no longer holds/);
    assert.equal(status("never-started"),"failed");
    assert.equal(status("lost-update"),"failed");
    assert.equal(status("held"),"working");
    assert.equal(status("queued-turn"),"blocked");
    assert.equal(status("waiting-input"),"waiting");
    assert.equal(status("done"),"completed");
  } finally { await f.close(); }
});

test("a session snapshot repairs a replay timestamp newer than the real thread activity", async () => {
  const f = await fixture();
  try {
    await f.internals.handleBridgeMessage("dev", { type: "session.event", eventId: "bad-replay-time",
      eventType: "message.completed", sessionId: "thread-1", turnId: "old-turn", itemId: "old-answer",
      timestamp: 9_000, payload: { role: "assistant", text: "Old replayed answer" } });
    await f.internals.handleBridgeMessage("dev", { type: "state.snapshot", generation: "repair", complete: true,
      approvals: [], userInputs: [], sessions: [{ sessionId: "thread-1", nativeSessionId: "thread-1",
        agentType: "codex-cli", projectPath: "/work/repo", projectName: "repo", title: "Control me",
        activityStatus: "idle", lastTurnStatus: "completed", createdAt: 1_000, updatedAt: 2_000,
        source: "app-server", historyCompleteness: "full" }] });

    const repaired = f.internals.controlStore.session("thread-1") as { updatedAt: number; lastResponseAt: number };
    assert.equal(repaired.updatedAt, 2_000);
    assert.equal(repaired.lastResponseAt, 2_000);
  } finally {
    await f.close();
  }
});

test("an external Codex session is active and streams tools before its turn completes", { timeout: 10_000 }, async () => {
  const f = await fixture();
  let ingestion = Promise.resolve();
  const adapter = new CodexAppServerAdapter({ command: "codex", url: "ws://127.0.0.1:4500",
    allowedRoots: [process.cwd()], manageServer: false, reconnectMs: 3_000 }, message => {
    ingestion = ingestion.then(() => f.internals.handleBridgeMessage("dev", message));
  });
  const internals = adapter as unknown as {
    handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
    syncActiveTurns(ids: Iterable<string>): Promise<void>;
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
  };
  const thread = { id: "external-codex", cwd: process.cwd(), status: { type: "idle" }, createdAt: 100, updatedAt: 100 };
  const turn = { id: "external-turn", status: "inProgress", startedAt: 101, items: [
    { id: "question", type: "userMessage", content: [{ type: "text", text: "Diagnose this machine" }] },
    { id: "earlier-tool", type: "mcpToolCall", server: "diagnostics", tool: "read", status: "completed" },
    { id: "already-running", type: "commandExecution", command: "vmstat", status: "inProgress" },
    { id: "unfinished-answer", type: "agentMessage", text: "Partial" },
  ] };
  let subscribed = false, resumes = 0;
  internals.request = async (method, params) => {
    assert.equal(params.threadId, thread.id);
    if (method === "thread/resume") {
      resumes++;
      // The remote client has already started its turn. Resume also emits a
      // thread/started notification; that echo must not loop or reset state.
      await internals.handleNotification("thread/started", { thread });
      subscribed = true;
      return { thread: { ...thread, status: { type: "active" }, turns: [turn] } };
    }
    assert.equal(method, "thread/read");
    return { thread: { ...thread, status: { type: "active" }, turns: [turn] } };
  };
  const get = async (path: string) => {
    await ingestion;
    const response = await fetch(`${f.base}${path}`, { headers: f.headers });
    assert.equal(response.status, 200);
    return response.json() as Promise<any>;
  };
  const notify = async (method: string, params: Record<string, unknown>) => {
    assert.equal(subscribed, true, "turn/item events require a real subscription");
    await internals.handleNotification(method, { threadId: thread.id, ...params });
  };
  try {
    await internals.handleNotification("thread/started", { thread });
    assert.equal(resumes, 1);
    const active = await get("/sessions?active=true");
    assert.ok(active.data.some((s: any) => s.sessionId === thread.id && s.activeTurnId === turn.id));
    const recovered = await get(`/sessions/${thread.id}/events?tail=true&limit=20`);
    assert.ok(recovered.data.some((e: any) => e.type === "message.completed" && e.payload.role === "user"));
    assert.ok(recovered.data.some((e: any) => e.type === "tool.completed" && e.itemId === "earlier-tool"));
    assert.ok(recovered.data.some((e: any) => e.type === "tool.started" && e.itemId === "already-running"));
    assert.equal(recovered.data.some((e: any) => e.type === "command.completed" && e.itemId === "already-running"), false);
    assert.equal(recovered.data.some((e: any) => e.itemId === "unfinished-answer"), false);

    await notify("item/started", { turnId: turn.id, item: { id: "shell", type: "commandExecution", command: "uptime" } });
    await notify("item/completed", { turnId: turn.id, item: { id: "shell", type: "commandExecution", command: "uptime", status: "completed", exitCode: 0 } });
    const events = await get(`/sessions/${thread.id}/events?tail=true&limit=20`);
    assert.ok(events.data.some((e: any) => e.type === "tool.started"));
    assert.ok(events.data.some((e: any) => e.type === "command.completed" && e.turnId === turn.id));
    assert.equal(events.data.some((e: any) => e.type === "turn.completed"), false);

    await internals.syncActiveTurns([thread.id]);
    await internals.handleNotification("thread/started", { thread });
    assert.equal(resumes, 1);
    assert.equal((await get(`/sessions/${thread.id}`)).activeTurnId, turn.id);
    await notify("turn/completed", { turn: { ...turn, status: "completed", items: [] } });
    // A delayed read must not publish another turn.started after completion.
    await internals.syncActiveTurns([thread.id]);
    assert.equal((await get(`/sessions/${thread.id}`)).status, "idle");
    const finalEvents = await get(`/sessions/${thread.id}/events?tail=true&limit=20`);
    assert.equal(finalEvents.data.filter((e: any) => e.type === "turn.started").length, 1);
    assert.equal(finalEvents.data.filter((e: any) => e.type === "turn.completed").length, 1);
  } finally {
    adapter.stop();
    await ingestion;
    await f.close();
  }
});

test("thread/updated asynchronously refreshes the persisted session title", async () => {
  const f = await fixture();
  try {
    const pending: Promise<void>[] = [];
    const adapter = new CodexAppServerAdapter({ command: "codex", url: "ws://127.0.0.1:4500",
      allowedRoots: [process.cwd()], manageServer: false, reconnectMs: 3_000 }, (message) => {
      pending.push(f.internals.handleBridgeMessage("dev", message));
    });
    const internals = adapter as unknown as {
      handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
      threadsById: Map<string, { id: string; cwd: string; name?: string; updatedAt?: number }>;
    };
    internals.threadsById.set("thread-1", { id: "thread-1", cwd: process.cwd(), name: "Control me" });

    await internals.handleNotification("thread/updated", {
      thread: { id: "thread-1", name: "Asynchronous title", updatedAt: 3 },
    });
    await Promise.all(pending);

    assert.equal(f.internals.controlStore.session("thread-1")?.title, "Asynchronous title");
    assert.equal(f.internals.controlStore.session("thread-1")?.updatedAt, 3_000);
  } finally {
    await f.close();
  }
});

test("thread/name/updated replaces the first-prompt title with Codex's name", async () => {
  const f = await fixture();
  try {
    const pending: Promise<void>[] = [];
    const adapter = new CodexAppServerAdapter({ command: "codex", url: "ws://127.0.0.1:4500",
      allowedRoots: [process.cwd()], manageServer: false, reconnectMs: 3_000 }, (message) => {
      pending.push(f.internals.handleBridgeMessage("dev", message));
    });
    const internals = adapter as unknown as {
      handleNotification(method: string, params: Record<string, unknown>): Promise<void>;
      threadsById: Map<string, { id: string; cwd: string; name?: string | null; preview?: string }>;
    };
    internals.threadsById.set("thread-1", { id: "thread-1", cwd: process.cwd(), name: null, preview: "a long first prompt" });

    await internals.handleNotification("thread/name/updated", { threadId: "thread-1", threadName: "Short name" });
    await internals.handleNotification("thread/name/updated", { threadId: "thread-1", threadName: null });
    await Promise.all(pending);

    assert.equal(f.internals.controlStore.session("thread-1")?.title, "Short name");
    assert.equal(internals.threadsById.get("thread-1")?.name, "Short name");
  } finally {
    await f.close();
  }
});

test("deleting an idle session clears retained data and prevents inventory resurrection", async () => {
  const f = await fixture();
  try {
    await f.internals.handleBridgeMessage("dev", { type:"session.event", eventId:"old-event", eventType:"message.completed",
      sessionId:"thread-older", turnId:"old-turn", itemId:"old-message", timestamp:1600,
      payload:{role:"user",text:"remove me"} });
    f.internals.controlStore.updateSessionActivity("thread-1", "active", "turn-live");
    const active = await fetch(`${f.base}/sessions/thread-1`, { method:"DELETE",
      headers:{...f.headers,"idempotency-key":"delete-active"}, body:"{}" });
    assert.equal(active.status, 409);
    assert.equal((await active.json() as any).error.code, "session_active");

    const response = await fetch(`${f.base}/sessions/thread-older`, { method:"DELETE",
      headers:{...f.headers,"idempotency-key":"delete-idle"}, body:"{}" });
    assert.equal(response.status, 202);
    const receipt = await response.json() as any;
    assert.equal(receipt.kind, "delete_session");
    assert.equal(receipt.status, "accepted");
    assert.deepEqual(f.sent.at(-1), { type:"action.delete_session", actionId:receipt.actionId,
      sessionId:"thread-older", agentType:"codex-cli" });
    await f.internals.handleBridgeMessage("dev", { type:"action.result", actionId:receipt.actionId,
      kind:"delete_session", status:"succeeded", sessionId:"thread-older", timestamp:Date.now() });
    assert.equal(f.internals.controlStore.session("thread-older"), undefined);
    assert.equal((f.store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE session_id=?").get("thread-older") as {n:number}).n, 0);
    assert.equal(f.internals.controlStore.isSessionDeleted("thread-older"), true);

    f.internals.controlStore.upsertSession("dev", { sessionId:"thread-older", nativeSessionId:"thread-older",
      agentType:"codex-cli", projectPath:"/work/old", projectName:"old", activityStatus:"idle",
      createdAt:500, updatedAt:1700, source:"app-server", historyCompleteness:"full" });
    assert.equal(f.internals.controlStore.session("thread-older"), undefined);
  } finally { await f.close(); }
});

test("snapshot cursor followed by SSE does not miss a committed session event",async()=>{
  const f=await fixture();try{
    const snapshot=await fetch(`${f.base}/snapshot`,{headers:f.headers}).then(r=>r.json()) as any;
    const abort=new AbortController();const streamPromise=fetch(`${f.base}/stream?cursor=${encodeURIComponent(snapshot.streamCursor)}`,
      {headers:{authorization:"Bearer read"},signal:abort.signal});
    const stream=await streamPromise;assert.equal(stream.status,200);const reader=stream.body!.getReader();
    await f.internals.handleBridgeMessage("dev",{type:"session.event",eventId:"message-after-snapshot",eventType:"message.completed",
      sessionId:"thread-1",turnId:"turn-x",itemId:"item-x",timestamp:Date.now(),payload:{role:"assistant",text:"hello"}});
    let text="";const deadline=Date.now()+2000;while(!text.includes("message-after-snapshot")&&Date.now()<deadline){const part=await reader.read();if(part.done)break;text+=Buffer.from(part.value).toString();}
    assert.match(text,/message-after-snapshot/);assert.match(text,/event: bridge\.event/);abort.abort();
  }finally{await f.close();}
});

test("SSE delivers each appended event and one current state per changed resource; stale cursors fail before streaming",async()=>{
  const f=await fixture();try{
    const from=f.internals.controlStore.streamCursor();
    for(const [eventId,eventType] of [["t9-start","turn.started"],["t9-reply","message.completed"],["t9-end","turn.completed"]])
      await f.internals.handleBridgeMessage("dev",{type:"session.event",eventId,eventType,sessionId:"thread-1",turnId:"turn-9",
        timestamp:Date.now(),payload:eventType==="message.completed"?{role:"assistant",text:"done"}:{status:"completed"}});
    const {items}=f.internals.controlStore.streamAfter(f.internals.controlStore.parseStreamCursor(from));
    assert.deepEqual(items.filter(item=>item.type==="session.event.appended").map(item=>(item.payload as any).eventId),
      ["t9-start","t9-reply","t9-end"]);
    const updates=items.filter(item=>item.type==="session.updated");
    assert.equal(updates.length,1);assert.equal((updates[0]!.payload as any).status,"idle");
    assert.ok(items.every((item,index)=>index===0||item.cursor!==items[index-1]!.cursor));
    const expired=await fetch(`${f.base}/stream?cursor=g:1`,{headers:{authorization:"Bearer read"}});
    assert.equal(expired.status,410);assert.equal((await expired.json() as any).error.code,"cursor_expired");
    const ahead=await fetch(`${f.base}/stream?cursor=c:999999:0`,{headers:{authorization:"Bearer read"}});
    assert.equal((await ahead.json() as any).error.code,"invalid_cursor");
  }finally{await f.close();}
});

test("a replayed turn.started does not resurrect a completed turn", async () => {
  const f = await fixture();
  try {
    await f.internals.handleBridgeMessage("dev", { type: "session.event", eventId: "t1-start",
      eventType: "turn.started", sessionId: "thread-1", turnId: "turn-1", timestamp: 3000, payload: { status: "in_progress" } });
    let session = f.internals.controlStore.session("thread-1") as { status: string; activeTurnId: string | null };
    assert.equal(session.status, "active");
    assert.equal(session.activeTurnId, "turn-1");

    await f.internals.handleBridgeMessage("dev", { type: "session.event", eventId: "t1-done",
      eventType: "turn.completed", sessionId: "thread-1", turnId: "turn-1", timestamp: 3100, payload: { status: "completed" } });
    session = f.internals.controlStore.session("thread-1") as { status: string; activeTurnId: string | null };
    assert.equal(session.status, "idle");
    assert.equal(session.activeTurnId, null);

    // Durable archive replay of the same turn.started (missed ack / reconnect) must not reopen the turn.
    await f.internals.handleBridgeMessage("dev", { type: "session.event", eventId: "t1-start",
      eventType: "turn.started", sessionId: "thread-1", turnId: "turn-1", timestamp: 3000, payload: { status: "in_progress" } });
    session = f.internals.controlStore.session("thread-1") as { status: string; activeTurnId: string | null };
    assert.equal(session.status, "idle");
    assert.equal(session.activeTurnId, null);
  } finally { await f.close(); }
});

test("a durable approval.requested event alone never marks a session waiting", async () => {
  const f = await fixture();
  try {
    await f.internals.handleBridgeMessage("dev", { type: "session.event", eventId: "appr-evt",
      eventType: "approval.requested", sessionId: "thread-1", turnId: "turn-1", timestamp: 4000,
      payload: { approvalId: "a-1", kind: "command", summary: "$ ls", choices: ["allow", "deny"] } });
    const session = f.internals.controlStore.session("thread-1") as { status: string; pendingApprovalCount: number };
    // Waiting states are owned by the pending-request lifecycle, so the durable
    // event on its own leaves neither a "waiting" status nor a pending row.
    assert.notEqual(session.status, "waiting_for_approval");
    assert.equal(session.pendingApprovalCount, 0);
  } finally { await f.close(); }
});

test("a phantom waiting session with no pending rows can be deleted", async () => {
  const f = await fixture();
  try {
    f.internals.controlStore.updateSessionActivity("thread-1", "waiting_for_approval", "stale-turn");
    const zombie = f.internals.controlStore.session("thread-1") as { status: string; pendingApprovalCount: number };
    assert.equal(zombie.status, "waiting_for_approval");
    assert.equal(zombie.pendingApprovalCount, 0);
    const response = await fetch(`${f.base}/sessions/thread-1`, { method: "DELETE",
      headers: { ...f.headers, "idempotency-key": "delete-zombie" }, body: "{}" });
    assert.equal(response.status, 202);
    assert.equal((await response.json() as any).kind, "delete_session");
  } finally { await f.close(); }
});

test("conversation view: snapshot, changes woken by session.updated, entry windows and whole events", async () => {
  const f = await fixture();
  try {
    const get = async (path: string) => { const r = await fetch(`${f.base}${path}`, { headers: f.headers }); return { status: r.status, body: await r.json() as Record<string, any> }; };
    const snap = await get("/sessions/thread-1/view");
    assert.equal(snap.status, 200);
    assert.deepEqual(snap.body.entries.map((e: any) => e.key), ["t:initial-turn"]);
    assert.equal(snap.body.projectionVersion, 1); assert.match(snap.body.streamCursor, /^c:/);
    const stream = new AbortController();
    const response = await fetch(`${f.base}/stream?sessionId=thread-1`, { headers: { ...f.headers, "last-event-id": snap.body.streamCursor }, signal: stream.signal });
    const reader = response.body!.getReader();
    await f.internals.handleBridgeMessage("dev", { type: "session.event", eventId: "late", eventType: "command.completed",
      sessionId: "thread-1", turnId: "initial-turn", itemId: "c", timestamp: 3000, payload: { command: "ls", output: "x".repeat(5000) } });
    let text = "";
    while (!/"viewRevision":(\d+)/.test(text) || Number(/"viewRevision":(\d+)/.exec(text)![1]) <= snap.body.viewRevision) text += new TextDecoder().decode((await reader.read()).value);
    stream.abort();
    const changes = await get(`/sessions/thread-1/view/changes?since=${snap.body.viewRevision}&rawAfter=${snap.body.rawHigh}`);
    assert.equal(changes.body.raw.count, 1); assert.equal(changes.body.hasMore, false);
    const item = changes.body.entries[0].items.at(-1);
    assert.equal(item.truncated, true);
    const whole = await get(`/sessions/thread-1/events/${encodeURIComponent(item.event.eventId)}`);
    assert.equal(String(whole.body.payload.output).length, 5000);
    assert.equal((await get(`/sessions/thread-1/view/entries/${encodeURIComponent("t:initial-turn")}?before=1`)).status, 200);
    assert.equal((await get(`/sessions/thread-1/view/entries/${encodeURIComponent("t:none")}`)).status, 404);
    assert.equal((await get(`/sessions/thread-1/view/changes?since=999999`)).body.error.code, "invalid_cursor");
    // The detail page's single read: session, pending requests, and changes after the held revision or the latest page.
    const detail = await get(`/sessions/thread-1/detail?since=${snap.body.viewRevision}&rawAfter=${snap.body.rawHigh}`);
    assert.equal(detail.body.session.sessionId, "thread-1"); assert.ok(Array.isArray(detail.body.session.capabilities));
    assert.deepEqual(detail.body.approvals, []); assert.deepEqual(detail.body.userInput, []); assert.ok(detail.body.workers.length);
    assert.equal(detail.body.changes.raw.count, 1); assert.equal(detail.body.view, undefined); assert.match(detail.body.streamCursor, /^c:/);
    assert.equal(detail.body.changes.toRevision, detail.body.session.viewRevision);
    const unknown = await get(`/sessions/thread-1/detail?since=999999&rawAfter=0&limit=5`);
    assert.equal(unknown.body.changes, undefined, "a revision from another server reloads the page");
    assert.deepEqual(unknown.body.view.entries.map((e: any) => e.key), ["t:initial-turn"]);
    assert.equal((await get(`/sessions/missing/detail`)).status, 404);
    assert.equal((await get(`/sessions/missing/view`)).status, 404);
    assert.equal((await get(`/sessions/thread-1/view?before=v:9:1`)).status, 410);
  } finally { await f.close(); }
});

test("the journal: a read token lists items, only a writer runs a day or closes one", async () => {
  const f = await fixture();
  try {
    const read = { authorization: "Bearer read", "content-type": "application/json" };
    assert.equal((await fetch(`${f.base}/journal/runs`, { method: "POST", headers: read, body: "{}" })).status, 403);
    const run = await fetch(`${f.base}/journal/runs`, { method: "POST", headers: f.headers, body: JSON.stringify({ date: "2026-11-10", tz: "Asia/Shanghai" }) });
    assert.equal(run.status, 200);
    const day = await run.json() as { date: string; sessions: unknown[]; items: { open: unknown[] } };
    assert.deepEqual({ date: day.date, sessions: day.sessions.length, open: day.items.open.length }, { date: "2026-11-10", sessions: 0, open: 0 });
    assert.equal((await fetch(`${f.base}/journal/runs`, { method: "POST", headers: f.headers, body: JSON.stringify({ date: "tomorrow" }) })).status, 400);
    const items = await fetch(`${f.base}/journal/items?open=1`, { headers: read });
    assert.deepEqual(await items.json(), { data: [] });
    assert.equal((await fetch(`${f.base}/journal/items/nope/close`, { method: "POST", headers: f.headers, body: "{}" })).status, 404);
  } finally { await f.close(); }
});
