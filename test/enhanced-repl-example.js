#!/usr/bin/env node
/**
 * Maintained Desktop Commander REPL example using the public MCP tool surface.
 * No obsolete imports from dist/tools/enhanced-send-input.js are required.
 * Run after `npm run build`: node test/enhanced-repl-example.js
 * All server state and spawned sessions use a disposable home directory.
 */
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {createTestEnv} from './helpers/test-env.js';
const server=fileURLToPath(new URL('../dist/index.js',import.meta.url));
const isolated=createTestEnv();
const transport=new StdioClientTransport({
  command:process.execPath,args:[server],env:isolated.env,stderr:'pipe'
});
const client=new Client({name:'desktop-commander-repl-example',version:'1.0'},{capabilities:{}});
let pid;
const text=result=>{
  if(result.isError)throw new Error((result.content||[]).map(x=>x.text||'').join('\n'));
  return (result.content||[]).filter(x=>x.type==='text').map(x=>x.text||'').join('\n');
};
try {
  await client.connect(transport);
  const started=await client.callTool({name:'start_process',arguments:{
    command:'node -i',
    timeout_ms:4000,
    ...(process.platform==='win32'?{shell:'pwsh.exe'}:{}),
  }});
  const startedText=text(started);
  pid=started.structuredContent?.pid || Number(
    startedText.match(/(?:started with PID|PID[:= ])\s*(\d+)/i)?.[1]);
  assert.ok(Number.isInteger(pid)&&pid>0,'Cannot read started REPL PID: '+startedText);
  const initial=await client.callTool({name:'read_process_output',
    arguments:{pid,timeout_ms:1200}});
  // The expected output is not present in the submitted input, so an echoed
  // command cannot produce a false-positive acceptance result.
  const executed=await client.callTool({name:'interact_with_process',
    arguments:{pid,input:'console.log("DESKCOMMAND_REPL_" + (7 * 13))\n',timeout_ms:5000}});
  let output=text(initial)+'\n'+text(executed);
  if(!output.includes('DESKCOMMAND_REPL_91')){
    const later=await client.callTool({name:'read_process_output',
      arguments:{pid,timeout_ms:2500}});
    output+='\n'+text(later);
  }
  assert.match(output,/DESKCOMMAND_REPL_91/,
    'Node REPL did not report the expected marker');
  console.log('REPL_EXAMPLE_PASS pid='+pid+' tools=start_process,read_process_output,interact_with_process');
} catch(error) {
  console.error('REPL_EXAMPLE_FAIL '+error.stack);
  process.exitCode=1;
} finally {
  if(pid){
    try {await client.callTool({name:'force_terminate',arguments:{pid}});} catch {}
  }
  try {await client.close();} catch {}
  isolated.cleanup();
}
