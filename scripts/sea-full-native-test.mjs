import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const input = process.argv[2] || path.resolve('sea-full-probe.cjs');
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dc-wave26-sea-'));
const env = { ...process.env, HOME: home, USERPROFILE: home,
  DESKTOP_COMMANDER_DISABLE_TELEMETRY: '1' };
const isExe = input.toLowerCase().endsWith('.exe');
if (isExe) {
  const windows = process.env.SystemRoot || 'C:\\Windows';
  delete env.Path;
  env.PATH = `${windows}\\System32;${windows}`;
}
const transport = new StdioClientTransport({
  command: isExe ? input : process.execPath,
  args: isExe ? ['--no-onboarding'] : [input, '--no-onboarding'],
  env, stderr: 'pipe',
});
const client = new Client({ name: 'wave26-sea-native-smoke', version: '1.0' }, { capabilities: {} });
let closeTimer;
try {
  await client.connect(transport, { timeout: 16000 });
  const list = (await client.listTools()).tools;
  assert.ok(list.length >= 29, 'Must discover all maintained MCP tools');
  console.log('SEA_TOOLS=' + list.map(t => t.name).join(','));
  const envTool = list.find(t => t.name === 'get_environment_info');
  assert.ok(envTool, 'Environment tool missing');
  const result = await client.callTool({ name: 'get_environment_info', arguments: {} });
  assert.equal(result.isError, undefined);
  const info = JSON.parse(result.content[0].text);
  assert.equal(typeof info.system.platform, 'string');
  const probe = path.join(home, 'wave26-sea-probe.txt');
  await fs.writeFile(probe, 'WAVE26_SEA_FILE_READ_MARKER\n');
  const read = await client.callTool({ name: 'read_file', arguments: { path: probe } });
  assert.equal(read.isError, undefined, 'read_file must work');
  assert.match(JSON.stringify(read.content), /WAVE26_SEA_FILE_READ_MARKER/);
  const write = await client.callTool({ name: 'write_file', arguments: {
    path: path.join(home, 'sea-written.txt'), content: 'WAVE26_WRITE_OK', mode: 'rewrite',
  } });
  assert.equal(write.isError, undefined, 'write_file must work');
  assert.equal((await fs.readFile(path.join(home, 'sea-written.txt'), 'utf8')).trim(), 'WAVE26_WRITE_OK');
  const workbook = path.join(home, 'sea-excel.xlsx');
  const excelWrite = await client.callTool({ name: 'write_file', arguments: {
    path: workbook, content: JSON.stringify([['SEA_EXCEL_WORKER_OK', 56]]), mode: 'rewrite',
  } });
  assert.equal(excelWrite.isError, undefined, JSON.stringify(excelWrite));
  assert.ok((await fs.stat(workbook)).size > 0);
  const excelRead = await client.callTool({ name: 'read_file', arguments: { path: workbook } });
  assert.equal(excelRead.isError, undefined, JSON.stringify(excelRead));
  assert.match(JSON.stringify(excelRead.content), /SEA_EXCEL_WORKER_OK/);
  console.log('SEA_EXCEL_WORKER_PASS');
  const directory = await client.callTool({ name: 'list_directory',
    arguments: { path: home, depth: 1 } });
  assert.equal(directory.isError, undefined, 'list_directory must work');
  assert.match(JSON.stringify(directory.content), /sea-written.txt/);
  const search = await client.callTool({
    name: 'start_search', arguments: { path: home, pattern: 'wave26-sea-probe' },
  });
  if (search.isError) console.error('SEA_SEARCH_ERROR=' + JSON.stringify(search));
  assert.equal(search.isError, undefined, 'start_search must work');
  const sessionId = search.structuredContent?.sessionId ||
    /session: (\\S+)/.exec(search.content[0]?.text || '')?.[1];
  assert.ok(sessionId, 'search must provide a real session ID');
  let page;
  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      page = await client.callTool({ name: 'get_more_search_results',
        arguments: { sessionId, offset: 0, length: 100 } });
      assert.equal(page.isError, undefined, 'search continuation must succeed');
      if (/Status: COMPLETED/.test(page.content[0]?.text || '')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.match(JSON.stringify(page.content), /wave26-sea-probe/, 'a real file hit must be returned');
  } finally {
    await client.callTool({ name: 'stop_search', arguments: { sessionId } });
  }
  const prompts = await client.callTool({ name: 'get_prompts',
    arguments: { action: 'get_prompt', promptId: 'bp_pdf_styling' } });
  if (prompts.isError) console.error('SEA_PROMPTS_ERROR=' + JSON.stringify(prompts));
  assert.equal(prompts.isError, undefined, 'embedded onboarding prompt must load');
  assert.ok(prompts.content[0]?.text?.length > 40, 'prompt response must be populated');
  assert.equal(prompts.structuredContent?.success, true,
    'prompt output must satisfy the advertised structured success contract');
  assert.equal(prompts.structuredContent?.prompt?.id, 'bp_pdf_styling');
  assert.equal(typeof prompts.structuredContent?.text, 'string');
  assert.ok(prompts.structuredContent.text.includes('PDF'),
    'prompt structured output must include the requested material');
  const promptTool = list.find(t => t.name === 'get_prompts');
  assert.ok(promptTool?.outputSchema?.required?.includes('text'));
  assert.ok(promptTool?.outputSchema?.required?.includes('success'));
  const launched = await client.callTool({ name: 'start_process', arguments: {
    command: 'cmd.exe /d /c echo WAVE26_PROCESS_OK', shell: 'cmd.exe', timeout_ms: 1000,
  } });
  assert.equal(launched.isError, undefined, 'start_process must work');
  const pid = launched.structuredContent?.pid;
  assert.ok(pid > 0, 'start_process must return process identity');
  let processText = JSON.stringify(launched.content);
  for (let poll = 0; poll < 6; poll++) {
    const output = await client.callTool({ name: 'read_process_output',
      arguments: { pid, timeout_ms: 500 } });
    assert.equal(output.isError, undefined, 'process output read must work');
    processText += JSON.stringify(output.content);
    if (/WAVE26_PROCESS_OK/.test(processText) && output.structuredContent?.isFinished) break;
  }
  assert.match(processText, /WAVE26_PROCESS_OK/, 'child process output must survive SEA');
  console.log('WAVE26_NATIVE_PASS TOOLS=' + list.length
    + ' NODE=' + info.process.nodeVersion + ' FILE_READ=pass SEARCH=pass');
} finally {
  try {
    await Promise.race([client.close(), new Promise((_, reject) => {
      closeTimer = setTimeout(() => reject(new Error('MCP close deadline exceeded')), 4000);
    })]);
  } finally {
    clearTimeout(closeTimer);
    await fs.rm(home, { recursive: true, force: true });
  }
}
