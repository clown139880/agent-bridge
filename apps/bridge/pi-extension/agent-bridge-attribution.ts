/**
 * pi extension loaded by the Bridge (`pi -e`) for every session: when the Bridge set
 * AGENT_BRIDGE_SESSION_ID for this session, every provider request carries
 * X-Agent-Bridge-Session so the central model gateway can attribute usage to the public
 * Bridge session. Without that env var (e.g. pi run by hand) it is a no-op.
 */
export default function agentBridgeAttribution(pi: any): void {
  const sessionId = process.env.AGENT_BRIDGE_SESSION_ID?.trim();
  if (!sessionId) return;
  if (!pi || typeof pi.on !== "function") return;
  pi.on("before_provider_headers", (event: any) => {
    if (event && event.headers && typeof event.headers === "object") {
      event.headers["X-Agent-Bridge-Session"] = sessionId;
    }
  });
}
