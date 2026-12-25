#!/usr/bin/env node
/**
 * Local model-config restore (docs/model-gateway-design.zh.md §7.5): undo everything the
 * model-config module wrote, from the state ledger and the baseline backups — no Control Plane
 * needed. Usage: model-config restore [--agent codex-cli|claude-code|pi]… ; exit 1 on failure.
 */
import pino from "pino";
import type { ModelConfigAgent } from "@agent-bridge/protocol";
import { ModelConfigManager } from "./model-config/index.js";

const log = pino({ name: "bridge-model-config-cli" });

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0] === "--revert" ? "restore" : argv[0] ?? "restore";
  if (command !== "restore") {
    console.error("usage: bridge-model-config restore [--agent codex-cli|claude-code|pi]...");
    process.exit(2);
  }
  const agents: ModelConfigAgent[] = [];
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--agent") {
      const value = argv[++i] as ModelConfigAgent | undefined;
      if (value !== "codex-cli" && value !== "claude-code" && value !== "pi") {
        console.error(`unknown agent: ${String(value)}`);
        process.exit(2);
      }
      agents.push(value);
    }
  }
  const manager = new ModelConfigManager({ log });
  const all = await manager.restore(agents.length > 0 ? agents : undefined);
  const results = agents.length > 0 ? all.filter((result) => agents.includes(result.agent)) : all;
  if (results.every((result) => result.status === "unchanged")) {
    console.log("没有本模块写过的模型配置，无需还原。");
    return;
  }
  for (const result of results) {
    const mark = result.status === "reverted" ? "已还原" : result.status === "unchanged" ? "无需改动" : result.status === "failed" ? "失败" : result.status;
    console.log(`${result.agent}: ${mark}${result.error ? ` — ${result.error}` : ""}${result.restartRequired ? "（需重启该 agent 进程）" : ""}`);
  }
  process.exit(results.some((result) => result.status === "failed") ? 1 : 0);
}

main().catch((error) => {
  log.error({ error }, "model-config restore crashed");
  process.exit(1);
});
