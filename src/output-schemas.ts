/** JSON output schemas advertised in tools/list for ChatGPT / MCP clients. */

export type JsonSchema = Record<string, unknown>;

const FILE_PREVIEW_PROPERTIES: JsonSchema = {
  fileName: { type: ['string', 'null'] },
  filePath: { type: ['string', 'null'] },
  name: { type: ['string', 'null'] },
  path: { type: ['string', 'null'] },
  fileType: { type: ['string', 'null'] },
  content: { type: ['string', 'array', 'object', 'null'] },
  text: { type: ['string', 'null'] },
  imageData: { type: ['string', 'null'] },
  mimeType: { type: ['string', 'null'] },
};

export const FILE_PREVIEW_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['success'],
  properties: { ...FILE_PREVIEW_PROPERTIES, success: { type: 'boolean' } },
  additionalProperties: true,
};

const ACTION_RESULT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['text', 'success'],
  properties: {
    text: { type: 'string' },
    message: { type: ['string', 'null'] },
    success: { type: 'boolean' },
    detail: { type: ['string', 'null'] },
    error: { type: ['string', 'null'] },
  },
  additionalProperties: true,
};

const CONFIG_ENTRY_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['key', 'value', 'valueType', 'editable'],
  properties: {
    key: { type: 'string' },
    value: {},
    valueType: { type: 'string' },
    editable: { type: 'boolean' },
  },
  additionalProperties: true,
};

const GET_CONFIG_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['config', 'entries'],
  properties: {
    config: { type: 'object', additionalProperties: true },
    entries: { type: 'array', items: CONFIG_ENTRY_SCHEMA },
    uiHints: { type: ['object', 'null'], additionalProperties: true },
  },
  additionalProperties: true,
};

const PROCESS_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['text', 'success'],
  properties: {
    pid: { type: ['integer', 'number', 'null'] },
    text: { type: 'string' },
    output: { type: ['string', 'null'] },
    isBlocked: { type: ['boolean', 'null'] },
    isFinished: { type: ['boolean', 'null'] },
    exitCode: { type: ['integer', 'number', 'null'] },
    state: { type: ['string', 'null'], enum: ['running', 'blocked', 'finished', null] },
    success: { type: 'boolean' },
    error: { type: ['string', 'null'] },
  },
  additionalProperties: true,
};

const SEARCH_RESULT_ITEM_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    type: { type: ['string', 'null'] },
    file: { type: ['string', 'null'] },
    line: { type: ['integer', 'number', 'null'] },
    match: { type: ['string', 'null'] },
  },
  additionalProperties: true,
};

const SEARCH_SESSION_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['sessionId', 'status', 'success'],
  properties: {
    sessionId: { type: ['string', 'null'] },
    status: { type: 'string' },
    outcome: { type: ['string', 'null'] },
    pattern: { type: ['string', 'null'] },
    path: { type: ['string', 'null'] },
    totalResults: { type: ['integer', 'number', 'null'] },
    isComplete: { type: ['boolean', 'null'] },
    text: { type: ['string', 'null'] },
    success: { type: 'boolean' },
    results: { type: ['array', 'null'], items: SEARCH_RESULT_ITEM_SCHEMA },
  },
  additionalProperties: true,
};

const SEARCH_MORE_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['sessionId', 'status', 'success'],
  properties: {
    sessionId: { type: ['string', 'null'] },
    status: { type: 'string' },
    outcome: { type: ['string', 'null'] },
    totalResults: { type: ['integer', 'number', 'null'] },
    totalMatches: { type: ['integer', 'number', 'null'] },
    returnedCount: { type: ['integer', 'number', 'null'] },
    hasMoreResults: { type: ['boolean', 'null'] },
    isComplete: { type: ['boolean', 'null'] },
    text: { type: ['string', 'null'] },
    success: { type: 'boolean' },
    results: { type: ['array', 'null'], items: SEARCH_RESULT_ITEM_SCHEMA },
  },
  additionalProperties: true,
};

const SEARCH_LIST_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['searches', 'count', 'success'],
  properties: {
    searches: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: ['string', 'null'] },
          pattern: { type: ['string', 'null'] },
          status: { type: ['string', 'null'] },
          outcome: { type: ['string', 'null'] },
          totalResults: { type: ['integer', 'number', 'null'] },
        },
        additionalProperties: true,
      },
    },
    count: { type: 'integer' },
    text: { type: ['string', 'null'] },
    success: { type: 'boolean' },
  },
  additionalProperties: true,
};

const ENVIRONMENT_INFO_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['capturedAt', 'runtime', 'process', 'system'],
  properties: {
    capturedAt: { type: 'string' },
    runtime: {
      type: 'object', required: ['locale', 'timeZone'],
      properties: { locale: { type: 'string' }, timeZone: { type: ['string', 'null'] } },
      additionalProperties: true,
    },
    process: {
      type: 'object', required: ['pid', 'parentPid', 'uptimeSeconds', 'cwd', 'nodeVersion', 'memoryBytes'],
      properties: {
        pid: { type: 'integer' }, parentPid: { type: 'integer' },
        uptimeSeconds: { type: 'integer' }, cwd: { type: 'string' }, nodeVersion: { type: 'string' },
        memoryBytes: { type: 'object', additionalProperties: { type: 'number' } },
      },
      additionalProperties: true,
    },
    system: {
      type: 'object', required: ['platform', 'architecture', 'osType', 'endianness', 'release',
        'hostname', 'cpuCount', 'totalMemoryBytes', 'freeMemoryBytes', 'uptimeSeconds'],
      properties: {
        platform: { type: 'string' }, architecture: { type: 'string' },
        osType: { type: 'string' }, endianness: { type: 'string' },
        release: { type: 'string' }, hostname: { type: 'string' },
        cpuCount: { type: 'integer' }, totalMemoryBytes: { type: 'number' },
        freeMemoryBytes: { type: 'number' }, uptimeSeconds: { type: 'integer' },
      },
      additionalProperties: true,
    },
    networkInterfaces: { type: 'array', items: { type: 'object', additionalProperties: true } },
    environmentVariableNames: { type: 'array', items: { type: 'string' } },
    environmentVariableNamesTruncated: { type: 'boolean' },
  },
  additionalProperties: true,
};

const REPO_SNAPSHOT_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['filePath', 'sha256', 'byteCount', 'sourceCommit', 'fileCount',
    'manifestName', 'transferMode', 'success'],
  properties: {
    filePath: { type: 'string' }, sha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
    byteCount: { type: 'integer' }, sourceCommit: { type: 'string', pattern: '^[a-fA-F0-9]{40,64}$' },
    fileCount: { type: 'integer' }, manifestName: { type: 'string' },
    transferMode: { type: 'string', const: 'mcp_resource_link' }, success: { type: 'boolean' },
  },
  additionalProperties: true,
};

const SOURCE_SLICE_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['path', 'startLine', 'endLine', 'totalLines', 'blobSha256',
    'selectedSha256', 'content', 'returnedBytes', 'estimatedTokens',
    'repeatedRead', 'contentOmitted'],
  properties: {
    path: { type: 'string' },
    startLine: { type: 'integer' }, endLine: { type: 'integer' },
    totalLines: { type: 'integer' }, blobSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    selectedSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    content: { type: 'string' }, returnedBytes: { type: 'integer' },
    estimatedTokens: { type: 'integer' }, repeatedRead: { type: 'boolean' },
    contentOmitted: { type: 'boolean' },
    omissionReason: { type: 'string', enum: ['manifest_only', 'known_hash', 'batch_duplicate'] },
    contentEncoding: { type: 'string', enum: ['exact_utf8'] },
    byteStart: { type: 'integer' }, byteEndExclusive: { type: 'integer' },
    sourceSymbol: { type: 'string' },
  },
  additionalProperties: false,
};

const GRAPH_MATCH_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['id', 'label', 'sourceFile'],
  properties: {
    id: { type: 'string' }, label: { type: 'string' },
    sourceFile: { type: ['string', 'null'] },
  },
  additionalProperties: false,
};

export const OUTPUT_SCHEMAS: Record<string, JsonSchema> = {
  get_config: GET_CONFIG_OUTPUT_SCHEMA,
  get_environment_info: ENVIRONMENT_INFO_OUTPUT_SCHEMA,
  get_coding_efficiency: {
    type: 'object',
    required: ['success', 'sampledCalls', 'codingCalls', 'failures', 'processStarts',
      'processOutputReads', 'editCalls', 'maxConsecutiveEditCalls', 'byTool'],
    properties: {
      success: { type: 'boolean' }, sampledCalls: { type: 'integer' },
      codingCalls: { type: 'integer' }, failures: { type: 'integer' },
      processStarts: { type: 'integer' }, processOutputReads: { type: 'integer' },
      editCalls: { type: 'integer' }, maxConsecutiveEditCalls: { type: 'integer' },
      byTool: { type: 'object', additionalProperties: true },
      outputReadsPerProcessStart: { type: ['number', 'null'] },
      sampledStoredResponseBytes: { type: 'integer' },
      estimatedStoredResponseTokens: { type: 'integer' },
      verifiedTaskCount: { type: 'null' }, callsPerVerifiedTask: { type: 'null' },
      actualContextRemaining: { type: 'null' },
    }, additionalProperties: true,
  },
  set_config_value: ACTION_RESULT_SCHEMA,
  create_repo_snapshot: REPO_SNAPSHOT_OUTPUT_SCHEMA,
  stage_binary_artifact: {
    type: 'object', required: ['success', 'transferId', 'sha256', 'byteCount', 'chunkBytes', 'chunkCount', 'expiresAt', 'transport'],
    properties: {success:{type:'boolean'}, transferId:{type:'string'}, sha256:{type:'string'},
      byteCount:{type:'integer'}, chunkBytes:{type:'integer'}, chunkCount:{type:'integer'},
      expiresAt:{type:'string'}, transport:{type:'string',const:'mcp_resource_link_chunks'}},
    additionalProperties: true,
  },
  get_binary_artifact_chunk: {
    type: 'object', required: ['success','transferId','sha256','byteCount','chunkIndex','chunkOffset','chunkByteCount','chunkSha256'],
    properties:{success:{type:'boolean'},transferId:{type:'string'},sha256:{type:'string'},byteCount:{type:'integer'},
      chunkIndex:{type:'integer'},chunkOffset:{type:'integer'},chunkByteCount:{type:'integer'},chunkSha256:{type:'string'}},
    additionalProperties: true,
  },
  close_binary_artifact: {
    type:'object', required:['success','closed'], properties:{success:{type:'boolean'},closed:{type:'boolean'}},
    additionalProperties:true,
  },
  inspect_repo_identity: {
    type: 'object',
    required: ['repoPath', 'gitDirectory', 'gitCommonDirectory', 'commit', 'branch',
      'clean', 'linkedWorktree', 'success'],
    properties: {
      repoPath: { type: 'string' }, gitDirectory: { type: 'string' },
      gitCommonDirectory: { type: 'string' }, commit: { type: 'string' },
      branch: { type: 'string' }, clean: { type: 'boolean' },
      linkedWorktree: { type: 'boolean' }, success: { type: 'boolean' },
    },
    additionalProperties: true,
  },
  stage_repo_patch: {
    type: 'object',
    required: ['success', 'source', 'stagedWorktree', 'stagedCommit', 'patchSha256',
      'changedPaths', 'stagedDiffSha256', 'published'],
    properties: {
      success: { type: 'boolean', const: true }, source: { type: 'object', additionalProperties: true },
      stagedWorktree: { type: 'string' }, stagedCommit: { type: 'string' },
      patchSha256: { type: 'string' }, changedPaths: { type: 'array', items: { type: 'string' } },
      stagedDiffSha256: { type: 'string' }, published: { type: 'boolean', const: false },
    },
    additionalProperties: true,
  },
  inspect_source_batch: {
    type: 'object',
    required: ['success', 'sourceCommit', 'sourceKind', 'files', 'returnedBytes',
      'estimatedTokens', 'repeatedReads'],
    properties: {
      success: { type: 'boolean' }, sourceCommit: { type: 'string' },
      sourceKind: { type: 'string' }, files: { type: 'array', items: SOURCE_SLICE_OUTPUT_SCHEMA },
      returnedBytes: { type: 'integer' }, estimatedTokens: { type: 'integer' },
      repeatedReads: { type: 'integer' }, omittedBytes: { type: 'integer' },
      estimatedTokensMethod: { type: 'string' }, actualContextRemaining: { type: 'null' },
      requestOffset: { type: 'integer' }, requestCount: { type: 'integer' },
      nextRequestOffset: { type: ['integer', 'null'] },
      paginationComplete: { type: 'boolean' },
      batchFingerprint: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    },
    additionalProperties: true,
  },
  read_response_evidence_page: {
    type: 'object',
    required: ['success', 'receiptId', 'sourceTool', 'encoding', 'data',
      'offset', 'returnedBytes', 'totalBytes', 'sha256', 'pageSha256',
      'nextOffset', 'expiresAt', 'sourceRequestId', 'invocationId',
      'receiptRequestId', 'executionDeduplicated'],
    properties: {
      success: { type: 'boolean', const: true },
      receiptId: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
      sourceTool: { type: 'string', enum: ['read_file', 'read_multiple_files', 'list_directory', 'list_processes', 'list_sessions', 'get_usage_stats', 'get_file_info', 'get_coding_efficiency'] },
      invocationId: { type: 'string', pattern: '^[a-f0-9]{32}$' },
      sourceRequestId: { type: 'string', pattern: '^[a-f0-9]{32}$' },
      receiptRequestId: { type: 'string', pattern: '^[a-f0-9]{32}$' },
      executionDeduplicated: { type: 'boolean' },
      encoding: { type: 'string', const: 'base64' }, data: { type: 'string', pattern: '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$' },
      offset: { type: 'integer', minimum: 0 }, returnedBytes: { type: 'integer', minimum: 1 },
      totalBytes: { type: 'integer', minimum: 1 },
      sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      pageSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      nextOffset: { type: ['integer', 'null'], minimum: 0 },
      expiresAt: { type: 'string', format: 'date-time' },
    },
    additionalProperties: false,
  },
  query_context_index: {
    type: 'object',
    required: ['success', 'mode', 'repository', 'commit', 'graphSha256',
      'discoveryOnly', 'exactSourceNotReturned'],
    properties: {
      success: { type: 'boolean', const: true },
      mode: { type: 'string', enum: ['graph', 'context'] },
      repository: { type: 'string' }, commit: { type: 'string' },
      graphSha256: { type: 'string' }, indexTime: { type: ['string', 'null'] },
      discoveryOnly: { type: 'boolean', const: true },
      exactSourceNotReturned: { type: 'boolean', const: true },
      matches: { type: 'array', items: GRAPH_MATCH_OUTPUT_SCHEMA },
      context: { type: 'string' }, contextSha256: { type: 'string' },
      contextStoreManifestSha256: { type: 'string' },
      contextBytes: { type: 'integer' }, truncated: { type: 'boolean' },
    }, additionalProperties: true,
  },
  summarize_test_log: {
    type: 'object', required: ['success', 'logBytes', 'logTruncated', 'exitCode',
      'passed', 'failed', 'skipped', 'diagnostics', 'countsComplete'],
    properties: {
      success: { type: 'boolean' }, logBytes: { type: 'number' },
      logTruncated: { type: 'boolean' }, exitCode: { type: ['number', 'null'] },
      passed: { type: ['integer', 'null'] }, failed: { type: ['integer', 'null'] },
      skipped: { type: ['integer', 'null'] }, countsComplete: { type: 'boolean' },
      diagnostics: { type: 'array', items: { type: 'string' } },
    }, additionalProperties: true,
  },
  // Some MCP adapters expose structuredContent rather than content[]. File tools
  // must advertise the text-bearing structured fallback as well as keep content[].
  read_file: FILE_PREVIEW_OUTPUT_SCHEMA,
  write_file: FILE_PREVIEW_OUTPUT_SCHEMA,
  edit_block: FILE_PREVIEW_OUTPUT_SCHEMA,
  list_directory: FILE_PREVIEW_OUTPUT_SCHEMA,
  read_multiple_files: {
    type: 'object',
    required: ['summary', 'success'],
    properties: {
      summary: { type: 'string' },
      text: { type: ['string', 'null'] },
      success: { type: 'boolean' },
      files: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } },
    },
    additionalProperties: true,
  },
  write_pdf: ACTION_RESULT_SCHEMA,
  create_directory: ACTION_RESULT_SCHEMA,
  move_file: ACTION_RESULT_SCHEMA,
  get_file_info: {
    type: 'object',
    required: ['info', 'success'],
    properties: {
      info: { type: 'object', additionalProperties: true },
      text: { type: ['string', 'null'] },
      success: { type: 'boolean' },
      error: { type: ['string', 'null'] },
    },
    additionalProperties: true,
  },
  start_process: PROCESS_OUTPUT_SCHEMA,
  read_process_output: PROCESS_OUTPUT_SCHEMA,
  interact_with_process: PROCESS_OUTPUT_SCHEMA,
  force_terminate: ACTION_RESULT_SCHEMA,
  list_sessions: {
    type: 'object',
    required: ['sessions', 'success'],
    properties: {
      sessions: { type: 'array', items: { type: 'object', additionalProperties: true } },
      count: { type: ['integer', 'number', 'null'] },
      text: { type: ['string', 'null'] },
      success: { type: 'boolean' },
    },
    additionalProperties: true,
  },
  list_processes: {
    type: 'object',
    required: ['processes', 'success'],
    properties: {
      processes: { type: 'array', items: { type: 'object', additionalProperties: true } },
      count: { type: ['integer', 'number', 'null'] },
      text: { type: ['string', 'null'] },
      success: { type: 'boolean' },
    },
    additionalProperties: true,
  },
  kill_process: ACTION_RESULT_SCHEMA,
  start_search: SEARCH_SESSION_OUTPUT_SCHEMA,
  get_more_search_results: SEARCH_MORE_OUTPUT_SCHEMA,
  stop_search: ACTION_RESULT_SCHEMA,
  list_searches: SEARCH_LIST_OUTPUT_SCHEMA,
  get_usage_stats: {
    type: 'object',
    required: ['text', 'success'],
    properties: {
      text: { type: 'string' },
      success: { type: 'boolean' },
      stats: { type: ['object', 'null'], additionalProperties: true },
    },
    additionalProperties: true,
  },
  get_recent_tool_calls: {
    type: 'object',
    required: ['calls', 'success'],
    properties: {
      summary: { type: ['string', 'null'] },
      calls: { type: 'array', items: { type: 'object', additionalProperties: true } },
      count: { type: ['integer', 'number', 'null'] },
      text: { type: ['string', 'null'] },
      success: { type: 'boolean' },
    },
    additionalProperties: true,
  },
  get_prompts: {
    type: 'object',
    required: ['text', 'success'],
    properties: {
      text: { type: 'string' },
      success: { type: 'boolean' },
      prompt: { type: ['object', 'null'], additionalProperties: true },
      prompts: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } },
    },
    additionalProperties: true,
  },
  give_feedback_to_desktop_commander: ACTION_RESULT_SCHEMA,
};

export function outputSchemaForTool(name: string): JsonSchema | undefined {
  return OUTPUT_SCHEMAS[name];
}
