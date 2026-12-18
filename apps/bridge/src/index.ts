import { BridgeClient } from "./client.js";
import { config } from "./config.js";

const client = new BridgeClient({
  url: config.controlUrl,
  token: config.bridgeToken,
  machineId: config.machineId,
  machineName: config.machineName,
  hostname: config.hostname,
  platform: config.platform,
  providers: config.providers,
  command: config.codexCommand,
  appServerUrl: config.appServerUrl,
  manageAppServer: config.manageAppServer,
  desktopHome: config.desktopHome,
  desktopIpc: config.desktopIpc,
  desktopShared: config.desktopShared,
  desktopScanIntervalMs: config.desktopScanIntervalMs,
  desktopReplayExisting: config.desktopReplayExisting,
  claudeCommand: config.claudeCommand,
  claudeHome: config.claudeHome,
  claudeScanExisting: config.claudeScanExisting,
  claudeAutoApprove: config.claudeAutoApprove,
  claudeAutoApproveTools: config.claudeAutoApproveTools,
  claudePermissionMode: config.claudePermissionMode,
  claudePermissionAllow: config.claudePermissionAllow,
  claudePermissionDeny: config.claudePermissionDeny,
  claudeAdditionalDirectories: config.claudeAdditionalDirectories,
  piCommand: config.piCommand,
  piProvider: config.piProvider,
  piModel: config.piModel,
  piSessionDir: config.piSessionDir,
  allowedRoots: config.allowedRoots,
  reconnectMs: config.reconnectMs,
  idleSessionTimeoutMs: config.idleSessionTimeoutMs,
  version: config.version,
  updateEnabled: config.updateEnabled,
  updateSource: config.updateSource,
  updateSourceRef: config.updateSourceRef,
  updateInstallRoot: config.updateInstallRoot,
  updateCurrentLink: config.updateCurrentLink,
  updateStatePath: config.updateStatePath,
  actionCachePath: config.actionCachePath,
  actionCacheTtlMs: config.actionCacheTtlMs,
  archiveOutboxPath: config.archiveOutboxPath,
  archiveOutboxLimit: config.archiveOutboxLimit,
  sharedSkillsManifest: config.sharedSkillsManifest,
  conversationMcpConfigured: config.conversationMcpConfigured,
  browserCdpConfigured: config.browserCdpConfigured,
  drainFile: config.drainFile,
  updatePackageManager: config.updatePackageManager,
  updateRestartExecutable: config.updateRestartExecutable,
  updateRestartArgs: config.updateRestartArgs,
});
client.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    client.stop();
    process.exit(0);
  });
}
