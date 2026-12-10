import assert from 'node:assert/strict';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createTestEnv } from './helpers/test-env.js';
import { getEnvironmentInfo } from '../dist/tools/environment.js';

const sample = getEnvironmentInfo();
assert.ok(sample.system.cpuCount > 0);
assert.ok(sample.system.totalMemoryBytes > 0);
assert.ok(sample.process.pid > 0);
assert.equal(sample.process.parentPid, process.ppid);
assert.equal('executablePath' in sample.process, false);
assert.equal(sample.system.osType, os.type());
assert.equal(sample.system.endianness, os.endianness());
assert.equal('temporaryDirectory' in sample.system, false);
assert.equal('homeDirectory' in sample.system, false);
const expandedPaths = getEnvironmentInfo({includePaths: true});
assert.equal(expandedPaths.process.executablePath, process.execPath);
assert.equal(expandedPaths.system.temporaryDirectory, os.tmpdir());
assert.equal(expandedPaths.system.homeDirectory, os.homedir());
assert.equal(sample.runtime.locale, Intl.DateTimeFormat().resolvedOptions().locale);
assert.ok(sample.runtime.timeZone === null || typeof sample.runtime.timeZone === 'string');
assert.equal(typeof sample.process.uptimeSeconds, 'number');
assert.equal(typeof sample.system.platform, 'string');
assert.equal(typeof sample.process.memoryBytes.rss, 'number');
assert.equal('argv' in sample.process, false);
assert.equal('userInfo' in sample.system, false);
assert.equal('environmentVariables' in sample.system, false);
assert.doesNotThrow(() => JSON.stringify(sample));
assert.equal('networkInterfaces' in sample, false);
assert.equal('env' in sample, false);
assert.equal('hardware' in sample.system, false);
assert.equal('runtimeVersions' in sample.process, false);
const expandedHardware = getEnvironmentInfo({includeHardware: true, includeRuntimeVersions: true});
assert.equal(expandedHardware.system.hardware.cpuModel, os.cpus()[0]?.model ?? null);
assert.equal(expandedHardware.system.hardware.logicalProcessorCount, os.cpus().length);
assert.ok(expandedHardware.system.hardware.cpuSample.length <= 32);
assert.equal(expandedHardware.system.hardware.cpuSampleTruncated, os.cpus().length > 32);
assert.equal(expandedHardware.system.hardware.loadAverage.supported, process.platform !== 'win32');
assert.equal(expandedHardware.system.hardware.loadAverage.values.length, 3);
assert.equal(expandedHardware.process.runtimeVersions.node, process.versions.node);
const selectedLegacy = getEnvironmentInfo({
  includeProcessArguments:true,includeUserInfo:true,includeEnvironmentVariableNames:true,
});
assert.deepEqual(selectedLegacy.process.argv,
  process.argv.slice(0,16).map(value => value.slice(0,256)));
assert.deepEqual(selectedLegacy.process.execArgv,
  process.execArgv.slice(0,16).map(value => value.slice(0,256)));
assert.equal(selectedLegacy.process.title,process.title);
assert.equal(typeof selectedLegacy.process.argumentsTruncated,'boolean');
assert.ok(selectedLegacy.system.userInfo);
assert.equal('homedir' in selectedLegacy.system.userInfo,false);
assert.ok(Array.isArray(selectedLegacy.environmentVariableNames));
assert.ok(selectedLegacy.environmentVariableNames.length<=128);
assert.deepEqual(selectedLegacy.environmentVariableNames,
  [...selectedLegacy.environmentVariableNames].sort());
assert.equal(typeof selectedLegacy.environmentVariableNamesTruncated,'boolean');
assert.equal('environmentVariables' in selectedLegacy.system,false);
const expanded = getEnvironmentInfo({includeNetwork:true});
assert.ok(Array.isArray(expanded.networkInterfaces));
assert.ok(expanded.networkInterfaces.length <= 32 * 8);

const env = createTestEnv();
env.env.DESKCOMMAND_TEST_SECRET = 'NEVER_DISCLOSE_ENV_SECRET_20261128';
const serverFile = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const transport = new StdioClientTransport({
  command: process.execPath, args:[serverFile], env:env.env, stderr:'pipe'
});
const client = new Client({name:'environment-info-test',version:'1.0.0'}, {capabilities:{}});
try {
  await client.connect(transport,{timeout:30000});
  const listed = (await client.listTools()).tools;
  for (const advertised of listed) {
    assert.equal(advertised.outputSchema?.type, 'object',
      `Advertised tool ${advertised.name} is missing a JSON-object outputSchema`);
  }
  const tool = listed.find(item => item.name === 'get_environment_info');
  assert.ok(tool,'new environment tool must be discoverable via tools/list');
  assert.deepEqual(tool.outputSchema.required, ['capturedAt', 'runtime', 'process', 'system']);
  assert.equal(tool.outputSchema.properties.runtime.type, 'object');
  assert.equal(tool.outputSchema.properties.process.type, 'object');
  assert.equal(tool.outputSchema.properties.system.type, 'object');
  assert.ok(tool.inputSchema?.properties?.includePaths,
    'sensitive diagnostic paths must be behind the explicit includePaths option');
  assert.ok(tool.inputSchema?.properties?.includeHardware);
  assert.ok(tool.inputSchema?.properties?.includeRuntimeVersions);
  assert.ok(tool.inputSchema?.properties?.includeProcessArguments);
  assert.ok(tool.inputSchema?.properties?.includeUserInfo);
  assert.ok(tool.inputSchema?.properties?.includeEnvironmentVariableNames);
  const result = await client.callTool({name:'get_environment_info',arguments:{}});
  assert.equal(result.isError,undefined,'environment tool should succeed');
  const text = result.content.find(item => item.type === 'text')?.text ?? '';
  assert.doesNotMatch(text,/NEVER_DISCLOSE_ENV_SECRET_20261128/);
  const parsed = JSON.parse(text);
  assert.deepEqual(result.structuredContent, parsed,
    'environment structuredContent must match its text fallback');
  for (const field of tool.outputSchema.required) {
    assert.ok(Object.hasOwn(result.structuredContent, field),
      `environment response is missing outputSchema field ${field}`);
  }
  assert.ok(parsed.process.pid > 0);
  assert.ok(parsed.system.cpuCount > 0);
  assert.ok(parsed.process.parentPid > 0);
  assert.equal('executablePath' in parsed.process, false);
  assert.equal('temporaryDirectory' in parsed.system, false);
  assert.equal('homeDirectory' in parsed.system, false);
  assert.ok(parsed.system.osType);
  assert.ok(parsed.system.endianness === 'LE' || parsed.system.endianness === 'BE');
  assert.ok(parsed.runtime.locale);
  assert.ok(parsed.runtime.timeZone === null || typeof parsed.runtime.timeZone === 'string');
  assert.equal('argv' in parsed.process, false);
  assert.equal('userInfo' in parsed.system, false);
  assert.equal('environmentVariables' in parsed.system, false);
  assert.equal('networkInterfaces' in parsed,false);
  const withPathsResult = await client.callTool({name:'get_environment_info',
    arguments:{includePaths:true}});
  assert.equal(withPathsResult.isError,undefined);
  const withPaths = JSON.parse(withPathsResult.content[0].text);
  assert.equal(withPaths.system.homeDirectory, env.home);
  assert.equal(typeof withPaths.process.executablePath, 'string');
  assert.equal(typeof withPaths.system.temporaryDirectory, 'string');
  assert.doesNotMatch(JSON.stringify(withPaths),/NEVER_DISCLOSE_ENV_SECRET_20261128/);
  const withNet = await client.callTool({name:'get_environment_info',
    arguments:{includeNetwork:true}});
  assert.equal(withNet.isError,undefined);
  const parsedWithNet = JSON.parse(withNet.content[0].text);
  assert.ok(Array.isArray(parsedWithNet.networkInterfaces));
  assert.ok(parsedWithNet.networkInterfaces.length <= 32 * 8);
  const withHardware = await client.callTool({name:'get_environment_info',
    arguments:{includeHardware:true,includeRuntimeVersions:true}});
  assert.equal(withHardware.isError,undefined);
  const hardwareInfo = JSON.parse(withHardware.content[0].text);
  assert.equal(hardwareInfo.system.hardware.logicalProcessorCount, os.cpus().length);
  assert.equal(hardwareInfo.process.runtimeVersions.node, process.versions.node);
  assert.doesNotMatch(JSON.stringify(hardwareInfo),/NEVER_DISCLOSE_ENV_SECRET_20261128/);
  assert.equal('argv' in hardwareInfo.process, false);
  const withLegacy = await client.callTool({name:'get_environment_info',arguments:{
    includeProcessArguments:true,includeUserInfo:true,includeEnvironmentVariableNames:true,
  }});
  assert.equal(withLegacy.isError,undefined);
  const legacyInfo = JSON.parse(withLegacy.content[0].text);
  assert.ok(Array.isArray(legacyInfo.process.argv));
  assert.ok(legacyInfo.process.argv.length<=16);
  assert.equal(typeof legacyInfo.process.title,'string');
  assert.ok(legacyInfo.system.userInfo);
  const injectedIndex = Object.keys(env.env).sort().indexOf('DESKCOMMAND_TEST_SECRET');
  if (injectedIndex >= 0 && injectedIndex < 128) {
    assert.ok(legacyInfo.environmentVariableNames.includes('DESKCOMMAND_TEST_SECRET'));
  } else {
    assert.equal(legacyInfo.environmentVariableNamesTruncated,true);
  }
  assert.doesNotMatch(JSON.stringify(legacyInfo),/NEVER_DISCLOSE_ENV_SECRET_20261128/);
  assert.equal('environmentVariables' in legacyInfo.system,false);
  console.log('PASS: environment tool MCP, opt-in hardware/runtime, bounded legacy diagnostics and no environment values');
} finally {
  await client.close().catch(()=>{});
  env.cleanup();
}
