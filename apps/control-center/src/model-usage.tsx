import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { explain } from "./api/client";
import { segment, type ModelUsageRequest, type ModelUsageTotals, type SessionModelUsage } from "./api/types";
import type { ControlState } from "./state";

/** How often an open session refreshes its model usage while the page is visible (no push). */
export const MODEL_USAGE_POLL_MS = 12_000;

const number = (value: number) => value.toLocaleString("zh-CN");
const shortId = (value: string) => value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
const time = (value: number | null) => value === null ? "" : new Date(value).toLocaleString("zh-CN",
  { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** Honest wording: never show a zero total when nothing has been fetched yet. */
export function usageLabel(status: string, backfillEnabled: boolean): string {
  switch (status) {
    case "done": return "已同步";
    case "partial": return "部分同步";
    case "pending": return backfillEnabled ? "同步中" : "未配置计费同步";
    case "unavailable": return "暂无计费记录";
    case "none": return "暂无计费记录";
    default: return "同步中";
  }
}

function totalsText(totals: ModelUsageTotals): string {
  const parts = [
    `输入 ${number(totals.inputTokens)}`,
    `输出 ${number(totals.completionTokens)}`,
    `缓存 ${number(totals.cacheTokens)}`,
    `quota ${number(totals.quota)}`,
  ];
  return parts.join(" · ");
}

function AttemptLine({ attempt }: { attempt: ModelUsageRequest["attempts"][number] }) {
  const target = <span className="model-attempt-target">{attempt.provider}/{attempt.model}</span>;
  if (attempt.skipped === "cooldown") {
    return <li>{target} <span className="model-badge">冷却跳过</span>
      {attempt.cooldownMs !== undefined && attempt.cooldownMs > 0 && <span>剩余 {Math.ceil(attempt.cooldownMs / 1000)}s</span>}
      {attempt.cooldownTriggerRequestId && <span title={attempt.cooldownTriggerRequestId}>触发请求 {shortId(attempt.cooldownTriggerRequestId)}</span>}
    </li>;
  }
  if (attempt.skipped === "protocol") return <li>{target} <span className="hint">协议不支持，跳过</span></li>;
  return <li>{target}
    <span className={attempt.status && attempt.status < 400 ? "hint" : "model-error"}>{attempt.status ?? "失败"}</span>
    {attempt.ms !== undefined && <span className="hint">{attempt.ms}ms</span>}
    {attempt.cooldownMs !== undefined && <span className="hint">冷却 {attempt.cooldownMs}ms</span>}
    {attempt.error && <span className="model-error">{attempt.error}</span>}
    {attempt.tokensApiRequestId && <span className="hint" title={attempt.tokensApiRequestId}>TokensAPI {shortId(attempt.tokensApiRequestId)}</span>}
  </li>;
}

function RequestRow({ request, backfillEnabled }: { request: ModelUsageRequest; backfillEnabled: boolean }) {
  const usage = request.usage;
  const hasLogs = usage.logs.length > 0;
  const errorLogs = usage.logs.filter((log) => log.type === 5);
  const upstreamModels = [...new Set(usage.logs
    .filter((log) => log.type === 2)
    .map((log) => log.upstreamModelName ?? (log.modelName && log.modelName !== request.servedModel ? log.modelName : undefined))
    .filter((value): value is string => Boolean(value)))];
  return <li className="model-request">
    <div className="model-request-head">
      <span className="model-request-model">{request.requestedModel ?? "未知模型"}{request.servedModel ? ` → ${request.servedModel}` : " → 未成功"}</span>
      <span className="hint">{request.finalStatus ?? "—"}{request.totalMs !== null ? ` · ${request.totalMs}ms` : ""}</span>
    </div>
    <div className="model-badges">
      {request.fallback && <span className="model-badge">fallback</span>}
      {request.stream && <span className="model-badge quiet">流式</span>}
      {request.clientAborted && <span className="model-badge warn">客户端中断</span>}
      {request.startedAt !== null && <span className="hint">{time(request.startedAt)}</span>}
    </div>
    <ol className="model-attempts">
      {request.attempts.map((attempt, index) => <AttemptLine key={`${attempt.provider}/${attempt.model}:${index}`} attempt={attempt} />)}
    </ol>
    <div className="model-request-usage">
      <span className={`model-usage-state ${usage.status}`}>{usageLabel(usage.status, backfillEnabled)}</span>
      {hasLogs && usage.totals && <span>{totalsText(usage.totals)}</span>}
      {upstreamModels.length > 0 && <span className="hint">TokensAPI 上游模型 {upstreamModels.join(" / ")}</span>}
      {usage.missing.length > 0 && usage.status !== "pending" && <span className="hint">未找到 {usage.missing.length} 条计费日志</span>}
      {usage.lastError && <span className="hint">最近错误 {usage.lastError}</span>}
    </div>
    {errorLogs.map((log) => <p key={`${log.tokensApiRequestId}:${log.errorCode ?? log.content ?? "err"}`} className="model-error-line">
      {log.errorType ?? "错误"}{log.errorCode ? ` (${log.errorCode})` : ""}{log.status ? ` · HTTP ${log.status}` : ""}{log.content ? ` · ${log.content}` : ""}
    </p>)}
  </li>;
}

/** Pure presentation, exported so root tests can render the honest states without a browser. */
export function ModelUsageView({ data, error }: { data?: SessionModelUsage; error?: string }) {
  if (error) return <section className="model-usage"><div className="model-usage-head"><strong>模型与用量</strong><span className="model-error">{error}</span></div></section>;
  if (!data) return <section className="model-usage" aria-busy="true"><div className="model-usage-head"><strong>模型与用量</strong><span className="hint">正在读取…</span></div></section>;
  const summary = data.summary;
  const usage = summary.usage;
  const hasUsage = usage.resolvedRequests > 0 && usage.status !== "none" && usage.status !== "pending" && usage.status !== "unavailable";
  const usageTitle = usageLabel(usage.status, usage.backfillEnabled);
  if (summary.requestCount === 0) {
    return <section className="model-usage">
      <div className="model-usage-head"><strong>模型与用量</strong><span className="hint">暂无模型请求</span></div>
      <p className="hint">会话通过中央模型网关发起请求后，这里会显示实际模型、fallback 与计费同步状态。</p>
    </section>;
  }
  return <section className="model-usage">
    <div className="model-usage-head">
      <strong>模型与用量</strong>
      <span className="hint">{summary.requestCount} 次请求 · {usageTitle}</span>
    </div>
    <div className="model-usage-summary">
      <span>成功 {summary.servedCount}</span>
      {summary.failedCount > 0 && <span className="model-error">失败 {summary.failedCount}</span>}
      {summary.clientAbortedCount > 0 && <span>客户端中断 {summary.clientAbortedCount}</span>}
      <span>fallback {summary.fallbackCount}</span>
      <span>冷却跳过 {summary.cooldownSkipCount}</span>
      {hasUsage && <span>{totalsText(usage.totals)}</span>}
      {!hasUsage && <span className="model-usage-state">{usageTitle}</span>}
      {usage.status === "partial" && hasUsage && <span className="model-usage-state partial">部分请求仍在同步</span>}
    </div>
    {summary.actualModels.length > 0 && <p className="model-usage-models">实际模型：{summary.actualModels.map((item) =>
      `${item.provider ? `${item.provider}/` : ""}${item.model} ×${item.count}`).join(" · ")}</p>}
    <ol className="model-requests">
      {data.requests.map((request) => <RequestRow key={request.requestId} request={request} backfillEnabled={usage.backfillEnabled} />)}
    </ol>
  </section>;
}

/** One-line summary kept in the bottom dock, so the actual model is visible without scrolling up. */
export function ModelUsageBarView({ data, error }: { data?: SessionModelUsage; error?: string }) {
  if (error) return <button type="button" className="model-usage-bar">
    <span className="model-usage-bar-title">模型与用量</span>
    <span className="model-error">{error}</span><span className="model-usage-bar-more">›</span></button>;
  if (!data) return <button type="button" className="model-usage-bar" aria-busy="true">
    <span className="model-usage-bar-title">模型与用量</span>
    <span className="hint">正在读取…</span><span className="model-usage-bar-more">›</span></button>;
  const summary = data.summary;
  const usage = summary.usage;
  if (summary.requestCount === 0) return <button type="button" className="model-usage-bar">
    <span className="model-usage-bar-title">模型与用量</span>
    <span className="hint">暂无模型请求</span><span className="model-usage-bar-more">›</span></button>;
  const actual = summary.actualModels.map(item =>
    `${item.provider ? `${item.provider}/` : ""}${item.model} ×${item.count}`).join(" · ");
  return <button type="button" className="model-usage-bar">
    <span className="model-usage-bar-title">模型与用量</span>
    <span className="model-usage-bar-main">实际 {actual || "未知"} · {summary.requestCount} 次</span>
    {summary.fallbackCount > 0 && <span className="model-badge">fallback {summary.fallbackCount}</span>}
    <span className={`model-usage-state ${usage.status}`}>{usageLabel(usage.status, usage.backfillEnabled)}</span>
    <span className="model-usage-bar-more">›</span></button>;
}

/**
 * Session-level panel. The compact bar lives in the composer dock; the full details open in a
 * bottom sheet. Fetches when the session opens, then polls gently while the page is visible and
 * pauses while hidden; coming back to the page refreshes immediately.
 */
export function ModelUsagePanel({ control, sessionId }: { control: ControlState; sessionId: string }) {
  const [data, setData] = useState<SessionModelUsage>();
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const latest = useRef(0);
  useEffect(() => {
    let disposed = false;
    let controller: AbortController | undefined;
    const load = async (): Promise<void> => {
      if (document.hidden) return;
      controller?.abort();
      const ac = new AbortController();
      controller = ac;
      const generation = ++latest.current;
      try {
        const result = await control.api.request<SessionModelUsage>(`/sessions/${segment(sessionId)}/model-usage`, { signal: ac.signal });
        if (!disposed && generation === latest.current) { setData(result); setError(""); }
      } catch (caught) {
        if (disposed || generation !== latest.current || (caught as { name?: string })?.name === "AbortError") return;
        setError(explain(caught));
      }
    };
    const timer = window.setInterval(() => { void load(); }, MODEL_USAGE_POLL_MS);
    const onVisibility = (): void => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", onVisibility);
    void load();
    return () => {
      disposed = true;
      window.clearInterval(timer);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [control, sessionId]);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
  return <>
    <div onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}>
      <ModelUsageBarView data={data} error={error || undefined} />
    </div>
    {open && createPortal(<div className="sheet-backdrop" onClick={() => setOpen(false)}>
      <div className="sheet model-usage-sheet" role="dialog" aria-modal="true" aria-label="模型与用量" onClick={e => e.stopPropagation()}>
        <div className="sheet-grip" aria-hidden="true" />
        <ModelUsageView data={data} error={error || undefined} />
        <button type="button" className="sheet-close" onClick={() => setOpen(false)}>关闭</button>
      </div>
    </div>, document.body)}
  </>;
}
