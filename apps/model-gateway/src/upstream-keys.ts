/**
 * Upstream key resolution for `key_ref` (design §5.1): `env:NAME` reads this process's
 * environment; `openbao:<path>#<FIELD>` reads OpenBao KV v2 through a minimal read-only
 * client (equivalent to the Control Plane's SecretStore, kept local so the gateway stays a
 * standalone process). Resolved values are memory-only: never logged, never returned.
 */

export interface OpenBaoOptions {
  address: string;
  tokenFile: string;
  mount?: string;
  cacheMs?: number;
}

export class UpstreamKeys {
  private readonly cache = new Map<string, { at: number; value: string }>();

  constructor(private readonly openbao?: OpenBaoOptions, private readonly env: NodeJS.ProcessEnv = process.env) {}

  async resolve(ref: string): Promise<string> {
    if (ref.startsWith("env:")) {
      const value = this.env[ref.slice(4)];
      if (!value) throw new Error(`environment variable ${ref.slice(4)} is not set`);
      return value;
    }
    if (!ref.startsWith("openbao:")) throw new Error(`unknown key_ref scheme: ${ref}`);
    if (!this.openbao) throw new Error("registry uses openbao key_refs but OPENBAO_ADDR/OPENBAO_TOKEN_FILE are not configured");
    const body = ref.slice("openbao:".length);
    const at = body.indexOf("#");
    if (at <= 0) throw new Error("openbao key_ref must be openbao:<path>#<FIELD>");
    const path = body.slice(0, at);
    const field = body.slice(at + 1);
    return await this.readField(path, field);
  }

  /** KV v2 data read with a small per-path cache; the token file is re-read on every fetch. */
  private async readField(path: string, field: string): Promise<string> {
    const cacheKey = `${path}#${field}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.at < (this.openbao?.cacheMs ?? 300_000)) return cached.value;
    const { readFileSync } = await import("node:fs");
    const token = readFileSync(this.openbao!.tokenFile, "utf8").trim();
    const url = `${this.openbao!.address.replace(/\/$/, "")}/v1/${this.openbao!.mount ?? "kv"}/data/${path.split("/").map(encodeURIComponent).join("/")}`;
    const response = await fetch(url, { headers: { "x-vault-token": token }, signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`openbao read ${path}: HTTP ${response.status}`);
    const body = await response.json() as { data?: { data?: Record<string, unknown> } };
    const value = body.data?.data?.[field];
    if (typeof value !== "string" || !value) throw new Error(`openbao field ${path}#${field} is missing`);
    this.cache.set(cacheKey, { at: Date.now(), value });
    return value;
  }

  /** Forget cached values (tests, token rotation). */
  clear(): void {
    this.cache.clear();
  }
}
