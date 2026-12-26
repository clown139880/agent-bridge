import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { explain } from "./api/client";
import {
  segment, type ModelUsageBilling, type ModelUsageRequest, type ModelUsageTotals, type SessionModelUsage,
} from "./api/types";
import type { ControlState } from "./state";

/** How often an open session refreshes its model usage while the page is visible (no push). */
export const MODEL_USAGE_POLL_MS = 12_000;

const number = (value: number) => value.toLocaleString("zh-CN");
const shortId = (value: string) => value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
const time = (value: number | null) => value === null ? "" : new Date(value).toLocaleString("zh-CN",
  { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** Compact token counts: 8.98M instead of 8,980,467. Exact values stay in title attributes. */
export function compactNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const abs = Math.abs(value);
  const scaled = (divisor: number) => (value / divisor).toFixed(2).replace(/\.?0+$/, "");
  if (abs >= 1e12) return `${scaled(1e12)}T`;
  if (abs >= 1e9) return `${scaled(1e9)}B`;
  if (abs >= 1e6) return `${scaled(1e6)}M`;
  if (abs >= 1e3) return `${(value / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  return number(value);
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

/** Currency amount from TokensAPI's own quota settings; never a local price table. */
export function moneyText(quota: number, billing?: ModelUsageBilling): string | undefined {
  if (!billing || billing.displayType === "TOKENS" || !(billing.quotaPerUnit > 0)) return undefined;
  const amount = (quota / billing.quotaPerUnit) * (billing.usdToCurrency > 0 ? billing.usdToCurrency : 1);
  if (!Number.isFinite(amount)) return undefined;
  if (amount === 0) return `${billing.symbol}0.00`;
  const digits = amount >= 10 ? 2 : amount >= 1 ? 3 : amount >= 0.01 ? 4 : amount >= 0.0001 ? 5 : 7;
  const fixed = amount.toFixed(digits).replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
  return `${billing.symbol}${fixed}`;
}

export function cachePercent(cacheTokens: number, inputTokens: number): string | undefined {
  if (!(inputTokens > 0) || !(cacheTokens > 0)) return undefined;
  const pct = Math.min(100, Math.max(0, (cacheTokens / inputTokens) * 100));
  return `${pct >= 10 ? pct.toFixed(1) : pct.toFixed(2)}%`;
}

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

function Metric({ label, value, detail, title }: { label: string; value: string; detail?: string; title?: string }) {
  return <span className="model-metric" title={title}>
    <span className="model-metric-label">{label}</span>
    <span className="model-metric-value">{value}</span>
    {detail && <span className="model-metric-detail">{detail}</span>}
  </span>;
}

function UsageMetrics({ totals, billing, compact = false }: { totals: ModelUsageTotals; billing?: ModelUsageBilling; compact?: boolean }) {
  const cache = cachePercent(totals.cacheTokens, totals.inputTokens);
  const money = moneyText(totals.quota, billing);
  const exact = `输入 ${number(totals.inputTokens)} · 输出 ${number(totals.completionTokens)} · 缓存 ${number(totals.cacheTokens)} · 原始 quota ${number(totals.quota)}`;
  if (compact) {
    const parts = [
      `输入 ${compactNumber(totals.inputTokens)}`,
      `输出 ${compactNumber(totals.completionTokens)}`,
      `缓存 ${compactNumber(totals.cacheTokens)}${cache ? ` (${cache})` : ""}`,
      money ? `花费 ${money}` : `quota ${number(totals.quota)}`,
    ];
    return <span className="model-request-metrics" title={exact}>{parts.join(" · ")}</span>;
  }
  return <div className="model-usage-metrics" title={exact}>
    <Metric label="输入" value={compactNumber(totals.inputTokens)} />
    <Metric label="输出" value={compactNumber(totals.completionTokens)} />
    <Metric label="缓存" value={compactNumber(totals.cacheTokens)} detail={cache} />
    {money
      ? <Metric label="花费" value={money} title={`原始 quota ${number(totals.quota)}`} />
      : <Metric label="quota" value={number(totals.quota)} />}
  </div>;
}

function AttemptLine({ attempt }: { attempt: ModelUsageRequest["attempts"][number] }) {
  const target = <span className="model-attempt-target">{[attempt.provider, attempt.model].filter(Boolean).join("/")}</span>;
  if (attempt.skipped === "cooldown") {
    return <li>{target}<span className="model-badge">冷却跳过</span>
      {attempt.cooldownMs !== undefined && attempt.cooldownMs > 0 && <span className="hint">剩余 {Math.ceil(attempt.cooldownMs / 1000)}s</span>}
      {attempt.cooldownTriggerRequestId && <span className="hint" title={attempt.cooldownTriggerRequestId}>触发请求 {shortId(attempt.cooldownTriggerRequestId)}</span>}
    </li>;
  }
  if (attempt.skipped === "protocol") return <li>{target}<span className="hint">协议不支持</span></li>;
  const failed = Boolean(attempt.error) || (attempt.status !== undefined && attempt.status >= 400);
  return <li>{target}
    <span className={failed ? "model-error" : "hint"}>{attempt.status ?? "失败"}</span>
    {attempt.ms !== undefined && <span className="hint">{formatDuration(attempt.ms)}</span>}
    {attempt.cooldownMs !== undefined && attempt.cooldownMs > 0 && <span className="hint">冷却 {formatDuration(attempt.cooldownMs)}</span>}
    {attempt.error && <span className="model-error">{attempt.error}</span>}
    {failed && attempt.tokensApiRequestId && <span className="hint" title={attempt.tokensApiRequestId}>TokensAPI {shortId(attempt.tokensApiRequestId)}</span>}
  </li>;
}

function requestTitle(request: ModelUsageRequest): string {
  const requested = request.requestedModel ?? "未知模型";
  if (!request.servedModel) return `${requested} → 未成功`;
  if (request.requestedModel === request.servedModel) return request.servedModel;
  return `${requested} → ${request.servedModel}`;
}

function errorLogText(log: ModelUsageRequest["usage"]["logs"][number]): string {
  const head = [
    log.modelName,
    log.status ? `HTTP ${log.status}` : undefined,
    log.errorType ?? (log.errorCode ? "错误" : undefined),
    log.errorCode ? `(${log.errorCode})` : undefined,
  ].filter(Boolean).join(" ");
  const content = log.content
    ?.replace(/^status_code=\d+[,;]?\s*/i, "")
    .replace(/^upstream error:\s*/i, "")
    .trim();
  return [head, content].filter(Boolean).join(" · ") || "计费错误";
}

function RequestRow({ request, backfillEnabled, billing }: {
  request: ModelUsageRequest; backfillEnabled: boolean; billing?: ModelUsageBilling;
}) {
  const usage = request.usage;
  const errorLogs = usage.logs.filter((log) => log.type === 5);
  const upstreamModels = [...new Set(usage.logs
    .filter((log) => log.type === 2)
    .map((log) => log.upstreamModelName ?? (log.modelName && log.modelName !== request.servedModel ? log.modelName : undefined))
    .filter((value): value is string => Boolean(value)))];
  const hasUsage = Boolean(usage.totals && (usage.logs.length > 0
    || usage.totals.inputTokens > 0 || usage.totals.completionTokens > 0 || usage.totals.quota > 0));
  const showAttempts = request.fallback || request.attempts.length > 1
    || request.attempts.some((attempt) => attempt.skipped || attempt.error || (attempt.status !== undefined && attempt.status >= 400));
  return <li className="model-request">
    <div className="model-request-head">
      <span className="model-request-model">{requestTitle(request)}</span>
      <span className="hint">{request.finalStatus ?? "—"}{request.totalMs !== null ? ` · ${formatDuration(request.totalMs)}` : ""}</span>
    </div>
    <div className="model-badges">
      {request.fallback && <span className="model-badge">fallback</span>}
      {request.clientAborted && <span className="model-badge warn">客户端中断</span>}
      {request.startedAt !== null && <span className="hint">{time(request.startedAt)}</span>}
    </div>
    {showAttempts && <ol className="model-attempts">
      {request.attempts.map((attempt, index) => <AttemptLine key={`${attempt.provider}/${attempt.model}:${index}`} attempt={attempt} />)}
    </ol>}
    <div className="model-request-usage">
      {usage.status !== "done" && <span className={`model-usage-state ${usage.status}`}>{usageLabel(usage.status, backfillEnabled)}</span>}
      {hasUsage && usage.totals && <UsageMetrics totals={usage.totals} billing={billing} compact />}
      {upstreamModels.length > 0 && <span className="hint">TokensAPI 上游模型 {upstreamModels.join(" / ")}</span>}
      {usage.missing.length > 0 && usage.status !== "pending" && <span className="hint">未找到 {usage.missing.length} 条计费日志</span>}
      {usage.lastError && <span className="hint">最近错误 {usage.lastError}</span>}
    </div>
    {errorLogs.map((log) => <p key={`${log.tokensApiRequestId}:${log.errorCode ?? log.content ?? "err"}`} className="model-error-line">
      {errorLogText(log)}
    </p>)}
  </li>;
}

/** Pure presentation, exported so root tests can render the honest states without a browser. */
export function ModelUsageView({ data, error }: { data?: SessionModelUsage; error?: string }) {
  if (error) return <section className="model-usage"><div className="model-usage-head"><strong>模型与用量</strong><span className="model-error">{error}</span></div></section>;
  if (!data) return <section className="model-usage" aria-busy="true"><div className="model-usage-head"><strong>模型与用量</strong><span className="hint">正在读取…</span></div></section>;
  const summary = data.summary;
  const usage = summary.usage;
  const usageTitle = usageLabel(usage.status, usage.backfillEnabled);
  const hasUsage = usage.resolvedRequests > 0 && usage.status !== "none" && usage.status !== "pending" && usage.status !== "unavailable";
  if (summary.requestCount === 0) {
    return <section className="model-usage">
      <div className="model-usage-head"><strong>模型与用量</strong><span className="hint">暂无模型请求</span></div>
      <p className="hint">会话通过中央模型网关发起请求后，这里会显示实际模型、fallback 与计费同步状态。</p>
    </section>;
  }
  const multipleModels = summary.actualModels.length > 1;
  const modelNames = summary.actualModels.length > 0
    ? summary.actualModels.map((item) => multipleModels ? `${item.model} ${number(item.count)} 次` : item.model).join(" / ")
    : "未知";
  const hasExceptions = summary.failedCount > 0 || summary.clientAbortedCount > 0
    || summary.fallbackCount > 0 || summary.cooldownSkipCount > 0;
  return <section className="model-usage">
    <div className="model-usage-head">
      <strong>模型与用量</strong>
      <span className={`model-usage-state ${usage.status}`}>{usageTitle}</span>
      {usage.status === "partial" && hasUsage && <span className="hint">部分请求仍在同步</span>}
    </div>
    <p className="model-usage-models">实际 <strong>{modelNames}</strong>
      <span className="hint"> · {number(summary.requestCount)} 次请求</span></p>
    {hasExceptions && <div className="model-usage-flags">
      {summary.failedCount > 0 && <span className="model-error">失败 {number(summary.failedCount)}</span>}
      {summary.clientAbortedCount > 0 && <span>客户端中断 {number(summary.clientAbortedCount)}</span>}
      {summary.fallbackCount > 0 && <span className="model-badge">fallback {number(summary.fallbackCount)}</span>}
      {summary.cooldownSkipCount > 0 && <span>冷却跳过 {number(summary.cooldownSkipCount)}</span>}
    </div>}
    {hasUsage && <UsageMetrics totals={usage.totals} billing={data.billing} />}
    {usage.status === "pending" && <p className="hint">计费日志会在后台异步同步。</p>}
    {usage.status === "unavailable" && !hasUsage && <p className="hint">没有可用的计费日志，因此不显示用量。</p>}
    <ol className="model-requests">
      {data.requests.map((request) => <RequestRow key={request.requestId} request={request}
        backfillEnabled={usage.backfillEnabled} billing={data.billing} />)}
    </ol>
  </section>;
}

/** One-line summary kept in the bottom dock, so the actual model is visible without scrolling up. */
export function ModelUsageBarView({ data, error }: { data?: SessionModelUsage; error?: string }) {
  if (error) return <button type="button" className="model-usage-bar">
    <span className="model-usage-bar-title">模型</span>
    <span className="model-error">{error}</span><span className="model-usage-bar-more">›</span></button>;
  if (!data) return <button type="button" className="model-usage-bar" aria-busy="true">
    <span className="model-usage-bar-title">模型</span>
    <span className="hint">正在读取…</span><span className="model-usage-bar-more">›</span></button>;
  const summary = data.summary;
  const usage = summary.usage;
  if (summary.requestCount === 0) return <button type="button" className="model-usage-bar">
    <span className="model-usage-bar-title">模型</span>
    <span className="hint">暂无模型请求</span><span className="model-usage-bar-more">›</span></button>;
  const actual = summary.actualModels.map((item) => item.model).join(" / ") || "未知";
  const money = usage.resolvedRequests > 0 ? moneyText(usage.totals.quota, data.billing) : undefined;
  return <button type="button" className="model-usage-bar">
    <span className="model-usage-bar-title">模型</span>
    <span className="model-usage-bar-main">实际 {actual} · {compactNumber(summary.requestCount)} 次{money ? ` · ${money}` : ""}</span>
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
