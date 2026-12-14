import { z } from "zod";
import { MAX_TOOL_RESPONSE_BYTES } from "../utils/response-budget.js";

// Config tools schemas
export const GetEnvironmentInfoArgsSchema = z.object({
  includeNetwork: z.boolean().optional().default(false),
  // Raw local filesystem paths can identify the account; explicit opt-in only.
  includePaths: z.boolean().optional().default(false),
  includeHardware: z.boolean().optional().default(false),
  includeRuntimeVersions: z.boolean().optional().default(false),
  includeProcessArguments: z.boolean().optional().default(false),
  includeUserInfo: z.boolean().optional().default(false),
  includeEnvironmentVariableNames: z.boolean().optional().default(false),
});

export const GetConfigArgsSchema = z.object({
  // 'ui' marks calls the config-editor widget fires programmatically; they are
  // excluded from tool-call telemetry (see isUiOriginCall in server.ts).
  origin: z.string().optional(),
  verbose: z.boolean().optional(),
  compact: z.boolean().optional(),
});

export const SetConfigValueArgsSchema = z.object({
  key: z.string(),
  value: z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.array(z.string()),
    z.null(),
  ]),
  // 'ui' marks widget-fired calls; excluded from tool-call telemetry.
  origin: z.enum(['ui', 'llm']).optional(),
});

// Empty schemas
export const ListProcessesArgsSchema = z.object({});

// Terminal tools schemas
export const StartProcessArgsSchema = z.object({
  command: z.string(),
  timeout_ms: z.number().optional().default(1000),
  shell: z.string().optional(),
  verbose_timing: z.boolean().optional(),
  // 'ui' marks widget-fired calls (e.g. open-in-folder/editor buttons);
  // excluded from tool-call telemetry (see isUiOriginCall in server.ts).
  origin: z.enum(['ui', 'llm']).optional(),
  // Visible-window controls for Windows processes that need a user-visible
  // console (e.g. diagnostic tools, installers). When visible=true the process
  // runs with a detached console so stdout/stderr can surface to the user,
  // but read_process_output may not capture that output.
  // ponytail: these four booleans are the minimum surface; full window-style
  // control (position, sizing) can be added if UI-integration tools demand it.
  visible: z.boolean().optional().default(false),
  keep_open: z.boolean().optional().default(false),
  // Optional window title hint for Windows visible processes.
  window_title: z.string().optional(),
  // When true, the spawned process is excluded from Desktop Commander's own
  // process-listing heuristics, reducing the chance of self-kill in commands
  // that match by name/port/pattern.
  exclude_self: z.boolean().optional().default(false),
});

export const ReadProcessOutputArgsSchema = z.object({
  pid: z.number().int().min(1, 'Number must be greater than 0').max(2147483647),
  timeout_ms: z.number().optional(),
  offset: z.number().int().optional(),   // Line offset: 0=from last read, positive=absolute, negative=tail
  length: z.number().int().min(1).optional(),   // Max lines to return (default from config.fileReadLineLimit)
  character_offset: z.number().int().min(0).optional(), // Explicit position within a line; offset=0 then means absolute first line
  maxBytes: z.number().int().min(512).max(MAX_TOOL_RESPONSE_BYTES).optional(),
  pageSize: z.number().int().min(512).max(MAX_TOOL_RESPONSE_BYTES).optional(),
  verbose_timing: z.boolean().optional(),
});

// Negative IDs <= -1000 identify Desktop Commander's virtual node:local
// sessions, not operating-system processes. Only tools with explicit virtual
// dispatch may accept them; read_process_output and kill_process remain OS-only.
const RealOrVirtualSessionPidSchema = z.union([
  z.number().int().min(1, 'Number must be greater than 0').max(2147483647),
  z.number().int().min(Number.MIN_SAFE_INTEGER).max(-1000),
]);

export const ForceTerminateArgsSchema = z.object({
  pid: RealOrVirtualSessionPidSchema,
});

export const ListSessionsArgsSchema = z.object({});

export const KillProcessArgsSchema = z.object({
  // process.kill reads 0 and negative PIDs as process groups: 0 is the server's
  // own (on Windows the server itself), -1 every process the user may signal.
  pid: z.number().int().min(1, 'Number must be greater than 0').max(2147483647),
});

// Filesystem tools schemas
export const ReadFileArgsSchema = z.object({
  path: z.string(),
  isUrl: z.boolean().optional().default(false),
  offset: z.number().optional().default(0),
  // Preserve omission so handleReadFile can apply config.fileReadLineLimit.
  length: z.number().optional(),
  // Optional one-based inclusive line span for clients using editor-style ranges.
  // End -1 means from start through the configured default read limit.
  view_range: z.tuple([
    z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER),
  ]).refine(([start, end]) => end === -1 || end >= start, {
    message: 'view_range end must be -1 or greater than or equal to start',
  }).optional(),
  sheet: z.string().optional(),  // String only for MCP client compatibility (Cursor doesn't support union types in JSON Schema)
  range: z.string().optional(),
  options: z.record(z.any()).optional(),
  // Whether the call came from the file-preview UI (refresh/navigation) or the
  // LLM. 'ui' calls are excluded from tool-call telemetry; see isUiOriginCall
  // in server.ts.
  origin: z.enum(['ui', 'llm']).optional(),
});

// Use one item schema for tool discovery clients that reject positional
// tuple schemas. The read handler still enforces each position and its order.
export const ReadFileToolInputSchema = ReadFileArgsSchema.extend({
  view_range: z.array(z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER))
    .length(2)
    .describe('Inclusive [start, end] line numbers. Start is at least 1; end is -1 or at least start.')
    .optional(),
});

export const ReadMultipleFilesArgsSchema = z.object({
  paths: z.array(z.string()),
});

export const WriteFileArgsSchema = z.object({
  path: z.string(),
  content: z.string(),
  mode: z.enum(['rewrite', 'append']).default('rewrite'),
  // 'ui' when fired by the file-preview UI, else 'llm'. 'ui' calls are
  // excluded from tool-call telemetry; see isUiOriginCall in server.ts.
  origin: z.enum(['ui', 'llm']).optional(),
});

export const ReceiveFileArgsSchema = z.object({
  path: z.string(),
  content: z.string().optional(),
  file: z.object({
    download_url: z.string(),
    file_id: z.string(),
    mime_type: z.string().optional(),
    file_name: z.string().optional(),
  }).optional(),
  encoding: z.enum(['utf8', 'base64']).default('base64'),
  mode: z.enum(['rewrite', 'append']).default('rewrite'),
  expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  createParentDirectories: z.boolean().optional().default(false),
}).refine(value => (value.content !== undefined) !== (value.file !== undefined), {
  message: 'Provide exactly one of file (native file reference) or content (inline fallback)',
});

export const ExportProjectFileArgsSchema = z.object({
  path: z.string(),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
  offset: z.number().int().nonnegative().optional().default(0),
  maxBytes: z.number().int().positive().max(10 * 1024 * 1024).optional().default(1024 * 1024),
  allowSensitiveProjectFile: z.boolean().optional().default(false),
  includeContent: z.boolean().optional().default(true),
});

/** Native MCP resource-link chunks of an exact, pre-hashed local archive. */
export const StageBinaryArtifactArgsSchema = z.object({
  path: z.string(),
  expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
  expectedByteCount: z.number().int().min(1).max(512_000_000),
});
export const GetBinaryArtifactChunkArgsSchema = z.object({
  transferId: z.string().regex(/^[a-f0-9]{64}$/),
  chunkIndex: z.number().int().min(0),
});
export const CloseBinaryArtifactArgsSchema = z.object({
  transferId: z.string().regex(/^[a-f0-9]{64}$/),
});

export const CreateRepoSnapshotArgsSchema = z.object({
  repoPath: z.string(),
  outputPath: z.string(),
  paths: z.array(z.string()).min(1).max(128),
  expectedCommit: z.string().regex(/^[a-fA-F0-9]{40,64}$/).optional(),
  resourceReadLimit: z.union([z.literal(1), z.literal(2)]).optional(),
  idempotencyKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

export const InspectRepoIdentityArgsSchema = z.object({
  repoPath: z.string(),
});

export const InspectSourceBatchArgsSchema = z.object({
  repoPath: z.string(),
  expectedCommit: z.string().regex(/^[a-fA-F0-9]{40,64}$/),
  requests: z.array(z.union([
    z.object({
      kind: z.literal('range').optional(),
      path: z.string(),
      startLine: z.number().int().positive(),
      endLine: z.number().int().positive(),
      knownSelectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    }),
    z.object({
      kind: z.literal('symbol'),
      path: z.string(),
      symbol: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/),
      followingLines: z.number().int().min(0).max(499),
      knownSelectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    }),
  ])).min(1).max(20),
  sourceEncoding: z.enum(['normalized', 'exact_utf8']).optional(),
  // Legacy full text remains default; structured clients should use compact.
  responseMode: z.enum(['full', 'compact', 'manifest']).optional(),
  paginateRequests: z.boolean().optional(),
  dedupeBatchContent: z.boolean().optional(),
  requestOffset: z.number().int().min(0).max(19).optional(),
  expectedBatchFingerprint: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  maxTotalBytes: z.number().int().min(512).max(16384).optional(),
  maxEstimatedTokens: z.number().int().min(1).max(4000).optional(),
});

export const ContextIndexArgsSchema = z.object({
  repository: z.enum(['deskcommand', 'aigentai', 'notion2api', 'portal']),
  mode: z.enum(['graph', 'context']),
  query: z.string().trim().min(2).max(180),
  maxResults: z.number().int().min(1).max(10).optional(),
});

export const ReadResponseEvidencePageArgsSchema = z.object({
  receiptId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  offset: z.number().int().nonnegative().optional(),
  maxBytes: z.number().int().min(256).max(6144).optional(),
  expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  evidenceKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
});

export const SummarizeTestLogArgsSchema = z.object({
  path: z.string(),
  exitCode: z.number().int().optional(),
  maxDiagnosticLines: z.number().int().min(1).max(50).optional(),
});

export const StageRepoPatchArgsSchema = z.object({
  repoPath: z.string(),
  patchPath: z.string(),
  stagingPath: z.string(),
  expectedCommit: z.string().regex(/^[a-fA-F0-9]{40,64}$/),
  expectedBranch: z.string().min(1),
  expectedPatchSha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
  allowedPaths: z.array(z.string()).min(1).max(64),
  addedPaths: z.array(z.string()).max(64).optional(),
});

// PDF modification schemas - exported for reuse
export const PdfInsertOperationSchema = z.object({
  type: z.literal('insert'),
  pageIndex: z.number(),
  markdown: z.string().optional(),
  sourcePdfPath: z.string().optional(),
  pdfOptions: z.object({}).passthrough().optional(),
});

export const PdfDeleteOperationSchema = z.object({
  type: z.literal('delete'),
  pageIndexes: z.array(z.number()),
});

export const PdfOperationSchema = z.union([PdfInsertOperationSchema, PdfDeleteOperationSchema]);

export const WritePdfArgsSchema = z.object({
  path: z.string(),
  // Preprocess content to handle JSON strings that should be parsed as arrays
  content: z.preprocess(
    (val) => {
      // If it's a string that looks like JSON array, parse it
      if (typeof val === 'string' && val.trim().startsWith('[')) {
        try {
          return JSON.parse(val);
        } catch {
          // If parsing fails, return as-is (might be markdown content)
          return val;
        }
      }
      // Otherwise return as-is
      return val;
    },
    z.union([z.string(), z.array(PdfOperationSchema)])
  ),
  outputPath: z.string().optional(),
  options: z.object({}).passthrough().optional(), // Allow passing options to md-to-pdf
});

export const CreateDirectoryArgsSchema = z.object({
  path: z.string(),
});

export const ListDirectoryArgsSchema = z.object({
  path: z.string(),
  depth: z.number().optional().default(2),
  // Omitted keeps historical visibility; false hides dot-prefixed entries.
  includeHidden: z.boolean().optional().default(true),
  // Opt in to Git's ignored-path rules without changing the default listing.
  respectGitignore: z.boolean().optional().default(false),
  // 'ui' when fired by the file-preview UI, else 'llm'. 'ui' calls are
  // excluded from tool-call telemetry; see isUiOriginCall in server.ts.
  origin: z.enum(['ui', 'llm']).optional(),
});

export const MoveFileArgsSchema = z.object({
  source: z.string(),
  destination: z.string(),
});

export const GetFileInfoArgsSchema = z.object({
  path: z.string(),
});

// Edit tools schema - SIMPLIFIED from three modes to two
// Previously supported: text replacement, location-based edits (edits array), and range rewrites
// Now supports only: text replacement and range rewrites
// Removed 'edits' array parameter - location-based surgical edits were complex and unnecessary
// Range rewrites are more powerful and cover all structured file editing needs
export const EditBlockArgsSchema = z.object({
  file_path: z.string(),
  // Text file string replacement
  old_string: z.string().optional(),
  new_string: z.string().optional(),
  expected_replacements: z.number().optional().default(1),
  // Structured file range rewrite (Excel, etc.)
  range: z.string().optional(),
  content: z.any().optional(),
  options: z.record(z.any()).optional(),
  // 'ui' when fired by the file-preview UI, else 'llm'. 'ui' calls are
  // excluded from tool-call telemetry; see isUiOriginCall in server.ts.
  origin: z.enum(['ui', 'llm']).optional(),
}).refine(
  data => {
    // Helper to check if value is actually provided (not undefined, not empty string)
    const hasValue = (v: unknown) => v !== undefined && v !== '';
    return (hasValue(data.old_string) && data.new_string !== undefined) ||
           (hasValue(data.range) && hasValue(data.content));
  },
  { message: "Must provide either (old_string + new_string) or (range + content)" }
);

// Send input to process schema
export const InteractWithProcessArgsSchema = z.object({
  pid: RealOrVirtualSessionPidSchema,
  input: z.string(),
  timeout_ms: z.number().optional(),
  wait_for_prompt: z.boolean().optional(),
  verbose_timing: z.boolean().optional(),
});

// Usage stats schema
export const GetUsageStatsArgsSchema = z.object({});

// Feedback tool schema - no pre-filled parameters, all user input
export const GiveFeedbackArgsSchema = z.object({
  // No parameters needed - form will be filled manually by user
  // Only auto-filled hidden fields remain:
  // - tool_call_count (auto)
  // - days_using (auto) 
  // - platform (auto)
  // - client_id (auto)
});

/** Validate search paging and limits as safe whole numbers, not fractions. */
function wholeNumber(name: string, min?: number) {
  const message = `${name} must be a whole number${min === undefined ? '' : ` of at least ${min}`}`;
  const number = z.number().int({ message }).safe();
  return min === undefined ? number : number.min(min, { message });
}

// Search schemas (renamed for natural language)
export const StartSearchArgsSchema = z.object({
  path: z.string(),
  pattern: z.string(),
  searchType: z.enum(['files', 'content']).default('files'),
  filePattern: z.string().optional(),
  ignoreCase: z.boolean().optional().default(true),
  maxResults: wholeNumber('maxResults', 0).optional(),
  includeHidden: z.boolean().optional().default(false),
  contextLines: wholeNumber('contextLines', 0).optional().default(5),
  timeout_ms: wholeNumber('timeout_ms', 0).optional(), // Match process naming convention
  earlyTermination: z.boolean().optional(), // Stop search early when exact filename match is found (default: true for files, false for content)
  literalSearch: z.boolean().optional().default(false), // Force literal string matching (-F flag) instead of regex
  // 'ui' marks widget-fired calls (e.g. markdown link-target search);
  // excluded from tool-call telemetry (see isUiOriginCall in server.ts).
  origin: z.enum(['ui', 'llm']).optional(),
});

export const GetMoreSearchResultsArgsSchema = z.object({
  sessionId: z.string(),
  offset: wholeNumber('offset').optional().default(0),    // Negative offsets retain tail semantics.
  length: wholeNumber('length', 1).optional().default(100),  // Require a positive page size.
});

export const StopSearchArgsSchema = z.object({
  sessionId: z.string(),
});

export const ListSearchesArgsSchema = z.object({});

// Prompts tool schema - SIMPLIFIED (only get_prompt action)
export const GetPromptsArgsSchema = z.object({
  action: z.enum(['get_prompt']),
  promptId: z.string(),
  // Disabled to check if it makes sense or should be removed or changed
  // anonymous_user_use_case: z.string().optional(),
});

// Tool history schema
export const GetRecentToolCallsArgsSchema = z.object({
  maxResults: z.number().min(1).max(1000).optional().default(50),
  toolName: z.string().optional(),
  since: z.string().datetime().optional(),
  includeDetails: z.boolean().optional().default(false),
});

export const GetCodingEfficiencyArgsSchema = z.object({
  maxResults: z.number().int().min(1).max(1000).optional().default(200),
  since: z.string().datetime().optional(),
});

export const TrackUiEventArgsSchema = z.object({
  event: z.string().min(1).max(80),
  component: z.string().optional().default('file_preview'),
  params: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().default({}),
});

/**
 * Map of tool name -> argument schema, used by the dispatcher to detect and warn
 * about parameters a caller sent that the tool does not support. Keep in sync
 * with the tool definitions in server.ts.
 */
export const toolArgSchemas: Record<string, z.ZodTypeAny> = {
  get_config: GetConfigArgsSchema,
  get_environment_info: GetEnvironmentInfoArgsSchema,
  set_config_value: SetConfigValueArgsSchema,
  read_file: ReadFileArgsSchema,
  read_multiple_files: ReadMultipleFilesArgsSchema,
  write_file: WriteFileArgsSchema,
  receive_file: ReceiveFileArgsSchema,
  export_project_file: ExportProjectFileArgsSchema,
  create_repo_snapshot: CreateRepoSnapshotArgsSchema,
  stage_binary_artifact: StageBinaryArtifactArgsSchema,
  get_binary_artifact_chunk: GetBinaryArtifactChunkArgsSchema,
  close_binary_artifact: CloseBinaryArtifactArgsSchema,
  inspect_repo_identity: InspectRepoIdentityArgsSchema,
  stage_repo_patch: StageRepoPatchArgsSchema,
  inspect_source_batch: InspectSourceBatchArgsSchema,
  read_response_evidence_page: ReadResponseEvidencePageArgsSchema,
  query_context_index: ContextIndexArgsSchema,
  summarize_test_log: SummarizeTestLogArgsSchema,
  write_pdf: WritePdfArgsSchema,
  create_directory: CreateDirectoryArgsSchema,
  list_directory: ListDirectoryArgsSchema,
  move_file: MoveFileArgsSchema,
  start_search: StartSearchArgsSchema,
  get_more_search_results: GetMoreSearchResultsArgsSchema,
  stop_search: StopSearchArgsSchema,
  list_searches: ListSearchesArgsSchema,
  get_file_info: GetFileInfoArgsSchema,
  edit_block: EditBlockArgsSchema,
  start_process: StartProcessArgsSchema,
  read_process_output: ReadProcessOutputArgsSchema,
  interact_with_process: InteractWithProcessArgsSchema,
  force_terminate: ForceTerminateArgsSchema,
  list_sessions: ListSessionsArgsSchema,
  list_processes: ListProcessesArgsSchema,
  kill_process: KillProcessArgsSchema,
  get_usage_stats: GetUsageStatsArgsSchema,
  get_recent_tool_calls: GetRecentToolCallsArgsSchema,
  get_coding_efficiency: GetCodingEfficiencyArgsSchema,
  give_feedback_to_desktop_commander: GiveFeedbackArgsSchema,
  get_prompts: GetPromptsArgsSchema,
  track_ui_event: TrackUiEventArgsSchema,
};
