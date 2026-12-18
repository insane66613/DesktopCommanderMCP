#!/usr/bin/env node
/** Native read-only managed MCP release check: two ports, exact tools, pinned runtime.
 * Default expected cwd is derived from the Portal's independent release-integrity
 * attestation of the installed compiled files, not from the server's own claim.
 * Override DESKCOMMAND_LIVE_EXPECTED_CWD when intentionally changing releases.
 * Usage: npm run test:live-mcp [-- http://127.0.0.1:3020/mcp ...]
 */
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const targets = process.argv.length > 2 ? process.argv.slice(2) : [
  'http://127.0.0.1:3020/mcp', 'http://127.0.0.1:3022/mcp',
];
const override = process.env.DESKCOMMAND_LIVE_EXPECTED_CWD;
function attestInstalledRoot() {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    // Resolve the independently pinned *deployed* Portal verifier; the mutable
    // source checkout does not resolve the runtime trust-catalog deployment root.
    "$r = & 'X:/Deployments/SanityCloudPortal/portal-0e49ad0/scripts/Assert-DesktopCommanderReleaseIntegrity.ps1' -InstallDir 'X:/Code/DesktopCommanderMCP' -ReleaseRoot 'X:/MCP/releases'",
    "if ($r.Verified -ne $true) { throw 'Installed release not verified' }",
    '[Console]::Out.Write([string]$r.ReleaseDirectory)',
  ].join('; ');
  return execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', windowsHide: true, timeout: 90_000,
  }).trim();
}
let expectedRoot;
try {
  expectedRoot = override === undefined
    ? (process.platform === 'win32' ? attestInstalledRoot() : '')
    : override.trim();
} catch (error) {
  console.error('FAIL: independent installed-release attestation: ' + String(error));
  process.exit(1);
}
const expected = new Set([
  'get_environment_info', 'get_config', 'set_config_value',
  'read_file', 'read_multiple_files', 'write_file', 'receive_file',
  'export_project_file', 'create_repo_snapshot', 'write_pdf', 'create_directory',
  'list_directory', 'move_file', 'start_search',
  'get_more_search_results', 'stop_search', 'list_searches',
  'get_file_info', 'edit_block', 'start_process',
  'read_process_output', 'interact_with_process', 'force_terminate',
  'list_sessions', 'list_processes', 'kill_process', 'get_usage_stats',
  'get_recent_tool_calls', 'give_feedback_to_desktop_commander', 'get_prompts',
  'inspect_repo_identity', 'stage_repo_patch', 'inspect_source_batch',
  'summarize_test_log', 'get_coding_efficiency',
  // Native PR96 b05 adds five tool capabilities beyond the original 35.
  // An outdated discovery canary is a false negative, not a release defect.
  'stage_binary_artifact', 'get_binary_artifact_chunk', 'close_binary_artifact',
  'read_response_evidence_page', 'query_context_index',
]);

function localMcpUrl(raw) {
  const url = new URL(raw);
  const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
  if (!local || url.protocol !== 'http:' || url.pathname !== '/mcp' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Only credential-free loopback HTTP /mcp endpoints are supported');
  }
  return url;
}
const normalizeCwd = value => process.platform === 'win32'
  ? path.resolve(value).toLowerCase() : path.resolve(value);
async function boundedCleanup(name, fn) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(name + ' exceeded 5s')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
let failures = 0;
if (!expectedRoot || !path.isAbsolute(expectedRoot)) {
  console.error('FAIL: expected release root must be an absolute path; source=' +
    (override === undefined ? 'Portal installed-release attestation' : 'DESKCOMMAND_LIVE_EXPECTED_CWD override'));
  process.exit(1);
}
console.log('EXPECTED_MANAGED_RELEASE=' + normalizeCwd(expectedRoot) +
  ' source=' + (override === undefined ? 'Portal installed-release attestation' : 'environment override'));
for (const rawTarget of targets) {
  let label = '(rejected endpoint)';
  let transport;
  const client = new Client({ name: 'deskcommand-managed-live-check', version: '1.0.0' },
    { capabilities: {} });
  try {
    const url = localMcpUrl(rawTarget);
    label = url.origin + url.pathname;
    transport = new StreamableHTTPClientTransport(url);
    await client.connect(transport, { timeout: 15000 });
    const listed = await client.listTools(undefined, { timeout: 15000 });
    // The managed release has a fixed complete tool inventory. Never mistake
    // a valid first page for the exact complete expected-tool inventory.
    if (listed.nextCursor) {
      throw new Error('tool discovery was paginated; refusing incomplete inventory');
    }
    const names = listed.tools.map(tool => tool.name);
    const unique = new Set(names);
    const missing = [...expected].filter(name => !unique.has(name));
    const unexpected = [...unique].filter(name => !expected.has(name));
    if (unique.size !== names.length || missing.length || unexpected.length) {
      throw new Error('tool identity mismatch: unique=' + unique.size +
        ' total=' + names.length + ' missing=' + missing.join(',') +
        ' unexpected=' + unexpected.join(','));
    }
    const environment = await client.callTool({ name: 'get_environment_info', arguments: {} },
      undefined, { timeout: 15000 });
    const identity = environment.structuredContent?.process;
    if (environment.isError || !Number.isSafeInteger(identity?.pid) ||
        identity.pid <= 0 || typeof identity.cwd !== 'string' ||
        normalizeCwd(identity.cwd) !== normalizeCwd(expectedRoot)) {
      throw new Error('managed process identity mismatch: expected cwd=' + expectedRoot);
    }
    console.log('PASS ' + label + ': ' + expected.size + ' distinct tools, pid=' + identity.pid +
      ', cwd=' + identity.cwd);
  } catch (error) {
    failures++;
    console.error('FAIL ' + label + ': ' + (error instanceof Error ? error.message : String(error)));
  } finally {
    if (transport?.sessionId) {
      try { await boundedCleanup('session DELETE', () => transport.terminateSession()); }
      catch (error) {
        failures++; console.error('FAIL ' + label + ' cleanup: ' + String(error));
      }
    }
    try { await boundedCleanup('client close', () => client.close()); }
    catch (error) {
      failures++; console.error('FAIL ' + label + ' close: ' + String(error));
    }
  }
}
console.log('MCP_LIVE_ACCEPTANCE=' + (failures === 0 ? 'PASS' : 'FAIL'));
if (failures) process.exit(1);
