import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONFIG_FIELD_DEFINITIONS } from '../dist/config-field-definitions.js';
import { compactInitialProcessOutput } from '../dist/tools/improved-process-tools.js';
import { listUiResources } from '../dist/ui/resources.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

assert.equal(compactInitialProcessOutput('', 25), '(no output)');
assert.equal(compactInitialProcessOutput('one\ntwo', 25), 'one\ntwo');
assert.equal(compactInitialProcessOutput('one\ntwo', 0), '', 'zero disables the initial process output preview');

const sixtyLines = Array.from({ length: 60 }, (_, index) => `line-${index + 1}`).join('\n');
const preview = compactInitialProcessOutput(sixtyLines, 25);
const previewLines = preview.split(/\r?\n/);
assert.equal(previewLines.length, 25, 'preview must honor the configured line limit');
assert.match(preview, /lines omitted from initial preview/);
assert.equal(previewLines[0], 'line-1');
assert.equal(previewLines.at(-1), 'line-60');

assert.equal(CONFIG_FIELD_DEFINITIONS.processStartOutputLineLimit.valueType, 'number');
assert.equal(CONFIG_FIELD_DEFINITIONS.mcpUiPreviewsEnabled.valueType, 'boolean');
assert.equal(CONFIG_FIELD_DEFINITIONS.filePreviewsEnabled.valueType, 'boolean');
const resourceUris = listUiResources().map((resource) => resource.uri);
assert.ok(resourceUris.includes('ui://desktop-commander/config-editor'));

const builtServer = fs.readFileSync(path.join(repoRoot, 'dist', 'server.js'), 'utf8');
const getConfigStart = builtServer.indexOf('name: "get_config"');
const setConfigStart = builtServer.indexOf('name: "set_config_value"', getConfigStart);
assert.ok(getConfigStart >= 0 && setConfigStart > getConfigStart);
const getConfigDefinition = builtServer.slice(getConfigStart, setConfigStart);
// The config editor resource is advertised only for an effective per-tool
// opt-in. A static no-resource assertion predates the grouped configuration UI.
assert.match(getConfigDefinition,
  /buildUiToolMeta\(CONFIG_EDITOR_RESOURCE_URI, true, showGetConfigPreview\)/,
  'get_config must gate its editor metadata behind the effective opt-in');
assert.ok(!getConfigDefinition.includes('openai/outputTemplate'));

const builtConfigTool = fs.readFileSync(path.join(repoRoot, 'dist', 'tools', 'config.js'), 'utf8');
assert.match(builtConfigTool, /processStartOutputLineLimit/);
assert.match(builtConfigTool, /zero \(disabled\) or between 5 and 500 lines/);
assert.match(builtServer, /showFilePreviews/);
assert.match(builtServer, /File preview UI is disabled by configuration/);

const builtMcpUiDecision = fs.readFileSync(path.join(repoRoot, 'dist', 'utils', 'mcp-ui-ab-test.js'), 'utf8');
assert.match(builtMcpUiDecision, /mcpUiPreviewsEnabled/);
assert.match(builtMcpUiDecision, /legacyEnabled === false/,
  'legacy false must still disable previews');
assert.match(builtMcpUiDecision, /mcpUiPreviewMode/);
assert.match(builtMcpUiDecision, /mode === 'on'/);
assert.match(builtMcpUiDecision, /mode === 'off'/);

console.log('quiet-output regression checks passed');
