import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DesktopRouter, LineSplitter, endpointFile, findNativeCodex, isDesktopInitialize, isStdioAppServer,
  nativeEnvironment, packageFamily, readEndpoint, removeEndpoint, writeEndpoint, type RpcMessage,
} from '../apps/bridge/src/codex-desktop-host.js';

const DESKTOP_ARGS = ['--disable', 'apps_mcp_path_override', '-c', 'features.windows_sandbox_service=true',
  'app-server', '--analytics-default-enabled', '--mcp-launch-cwd', 'a', 'b', 'c'];

test('only the Desktop stdio App Server is hosted; other CLI uses pass through', () => {
  assert.equal(isStdioAppServer(DESKTOP_ARGS), true);
  assert.equal(isStdioAppServer(['app-server', '--listen', 'stdio://']), true);
  assert.equal(isStdioAppServer(['app-server', '--listen', 'ws://127.0.0.1:0']), false);
  assert.equal(isStdioAppServer(['app-server', 'generate-ts']), false);
  assert.equal(isStdioAppServer(['--version']), false);
  assert.equal(isStdioAppServer(['exec', 'hi']), false);
  assert.equal(isStdioAppServer(['-c', 'app-server', 'mcp']), false);
  assert.equal(isStdioAppServer([]), false);
});

test('the Desktop is recognised by its initialize client info', () => {
  const init = (clientInfo: object) => JSON.stringify({ id: 0, method: 'initialize', params: { clientInfo } });
  assert.equal(isDesktopInitialize(init({ name: 'codex_desktop', title: 'Codex Desktop' })), true);
  assert.equal(isDesktopInitialize(init({ name: 'node_repl' })), false);
  assert.equal(isDesktopInitialize('{"id":1,"method":"thread/list"}'), false);
  assert.equal(isDesktopInitialize('not json'), false);
});

test('the bundled CLI is found beside the calling Desktop, never in the launcher directory', () => {
  const root = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.5555.0_x64__2p2nqsd0c76g0\\app';
  const files = new Set([`${root}\\resources\\codex.exe`, `${root}\\resources\\codex-command-runner.exe`]);
  const exists = (path: string) => files.has(path.replaceAll('/', '\\'));
  const found = findNativeCodex({ AGENT_BRIDGE_CODEX_CALLER: `${root}\\Codex.exe` }, 'C:\\launcher\\codex.exe', exists);
  assert.equal(found?.replaceAll('/', '\\'), `${root}\\resources\\codex.exe`);
  assert.equal(findNativeCodex({}, 'C:\\launcher\\codex.exe', exists), undefined);
  assert.equal(packageFamily(`${root}\\resources\\codex.exe`), 'OpenAI.Codex_2p2nqsd0c76g0');
  const env = nativeEnvironment({ AGENT_BRIDGE_CODEX_CALLER: 'x', CODEX_CLI_PATH: 'shim' }, `${root}\\resources\\codex.exe`, DESKTOP_ARGS);
  assert.equal(env.CODEX_CLI_PATH, `${root}\\resources\\codex.exe`);
  assert.equal(env.CODEX_APP_RUNTIME_CLI_PATH, env.CODEX_CLI_PATH);
  assert.equal(env.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY, 'OpenAI.Codex_2p2nqsd0c76g0');
  assert.equal(env.CODEX_WINDOWS_REGISTERED_CORE, '1');
  assert.equal(env.AGENT_BRIDGE_CODEX_CALLER, undefined);
});

test('the endpoint file is replaced atomically and removed only by its owner', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-desktop-host-'));
  try {
    const file = endpointFile(home);
    writeEndpoint(file, { version: 1, url: 'ws://127.0.0.1:1', token: 't', pid: 10, startedAt: 1 });
    assert.equal(readEndpoint(file)?.pid, 10);
    removeEndpoint(file, 11);
    assert.equal(readEndpoint(file)?.pid, 10);
    removeEndpoint(file, 10);
    assert.equal(readEndpoint(file), undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function harness() {
  const native: RpcMessage[] = [];
  const desktop: RpcMessage[] = [];
  const bridge: RpcMessage[] = [];
  const router = new DesktopRouter(line => native.push(JSON.parse(line)), line => desktop.push(JSON.parse(line)));
  router.connect('1', message => bridge.push(message));
  return { router, native, desktop, bridge };
}

test('Bridge requests share the Desktop connection without colliding with Desktop ids', () => {
  const { router, native, desktop, bridge } = harness();
  router.fromClient('1', { id: 0, method: 'initialize', params: {} });
  assert.equal(bridge.pop()?.error?.code, -32002);

  router.fromDesktop({ id: 0, method: 'initialize', params: { clientInfo: { name: 'codex_desktop' } } });
  router.fromNative({ id: 0, result: { userAgent: 'codex' } });
  assert.deepEqual(desktop.pop(), { id: 0, result: { userAgent: 'codex' } });
  assert.equal(router.initialized, true);

  router.fromClient('1', { id: 0, method: 'initialize', params: {} });
  assert.deepEqual(bridge.pop(), { id: 0, result: { userAgent: 'codex' } });
  router.fromClient('1', { method: 'initialized' });
  assert.equal(native.length, 1, 'the Bridge never re-runs the handshake on the Desktop connection');

  router.fromClient('1', { id: 1, method: 'thread/list', params: {} });
  const forwarded = native.pop()!;
  assert.match(String(forwarded.id), /^agent-bridge:1:/);
  router.fromDesktop({ id: 1, method: 'thread/list', params: {} });
  assert.equal(native.pop()?.id, 1);

  router.fromNative({ id: forwarded.id, result: { data: ['bridge'] } });
  router.fromNative({ id: 1, result: { data: ['desktop'] } });
  assert.deepEqual(bridge.pop(), { id: 1, result: { data: ['bridge'] } });
  assert.deepEqual(desktop.pop(), { id: 1, result: { data: ['desktop'] } });
  assert.equal(bridge.length, 0);
});

test('notifications reach both sides and the first answer to a server request wins', () => {
  const { router, native, desktop, bridge } = harness();
  router.fromNative({ method: 'turn/started', params: { threadId: 't' } });
  assert.equal(desktop.pop()?.method, 'turn/started');
  assert.equal(bridge.pop()?.method, 'turn/started');

  router.fromNative({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 't' } });
  assert.equal(desktop.pop()?.id, 7);
  assert.equal(bridge.pop()?.id, 7);
  router.fromClient('1', { id: 7, result: { decision: 'accept' } });
  router.fromDesktop({ id: 7, result: { decision: 'decline' } });
  assert.deepEqual(native, [{ id: 7, result: { decision: 'accept' } }]);

  router.fromNative({ id: 8, method: 'item/commandExecution/requestApproval', params: { threadId: 't' } });
  router.fromNative({ method: 'serverRequest/resolved', params: { threadId: 't', requestId: 8 } });
  router.fromClient('1', { id: 8, result: { decision: 'accept' } });
  assert.equal(native.length, 1, 'an answer after serverRequest/resolved is dropped');
});

test('a closed App Server fails the Bridge requests still in flight', () => {
  const { router, bridge } = harness();
  router.fromClient('1', { id: 3, method: 'thread/read', params: {} });
  router.close('gone');
  assert.deepEqual(bridge.pop(), { id: 3, error: { code: -32000, message: 'gone' } });
});

test('stdio lines are split across chunks', () => {
  const lines: string[] = [];
  const splitter = new LineSplitter(line => lines.push(line));
  splitter.push('{"a":1}\r\n{"b"');
  splitter.push(':2}\n\n');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
  assert.equal(splitter.rest(), '');
});
