import path from 'path';
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
    ListResourcesRequestSchema,
    ReadResourceRequestSchema,
    ListResourceTemplatesRequestSchema,
    ListPromptsRequestSchema,
    InitializeRequestSchema,
    SetLevelRequestSchema,
    LATEST_PROTOCOL_VERSION,
    SUPPORTED_PROTOCOL_VERSIONS,
    type CallToolRequest,
    type InitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";
import { getSystemInfo, getOSSpecificGuidance, getPathGuidance, getDevelopmentToolGuidance } from './utils/system-info.js';
import { getEnvironmentInfo } from './tools/environment.js';

// Get system information once at startup
const SYSTEM_INFO = getSystemInfo();
const OS_GUIDANCE = getOSSpecificGuidance(SYSTEM_INFO);
const DEV_TOOL_GUIDANCE = getDevelopmentToolGuidance(SYSTEM_INFO);
const PATH_GUIDANCE = `IMPORTANT: ${getPathGuidance(SYSTEM_INFO)} Relative paths may fail as they depend on the current working directory. Tilde paths (~/...) might not work in all contexts. Unless the user explicitly asks for relative paths, use absolute paths.`;

const CMD_PREFIX_DESCRIPTION = `This command can be referenced as "DC: ..." or "use Desktop Commander to ..." in your instructions.`;

// Agent guidance only: Context7 is a separate MCP and cannot be called by this server.
// The consuming agent must perform the lookup before version-sensitive code edits.
const CONTEXT7_CODE_EDIT_PREFLIGHT = `CODE EDIT PREFLIGHT (SC-GOV-CONTEXT7-001): Before changing code that uses a third-party library, framework, SDK, API, or dependency, inspect installed manifest/lockfile versions; use the separate Context7 MCP to resolve the library ID and query relevant version-aware documentation. Cross-check the repository and official upstream docs, never send secrets or proprietary source in queries, and record documentation plus tests in the existing task. For local-only edits record "Context7 not applicable"; if Context7 is unavailable or unsuitable, use official upstream/source evidence and record the fallback. Stop risky unverified API changes. This is agent-side guidance, not an MCP-enforced gate.`;

import {
    StartProcessArgsSchema,
    ReadProcessOutputArgsSchema,
    InteractWithProcessArgsSchema,
    ForceTerminateArgsSchema,
    ListSessionsArgsSchema,
    KillProcessArgsSchema,
    ReadFileToolInputSchema,
    ReadMultipleFilesArgsSchema,
    WriteFileArgsSchema,
    ReceiveFileArgsSchema,
    ExportProjectFileArgsSchema,
    CreateRepoSnapshotArgsSchema,
    StageBinaryArtifactArgsSchema,
    GetBinaryArtifactChunkArgsSchema,
    CloseBinaryArtifactArgsSchema,
    InspectRepoIdentityArgsSchema,
    StageRepoPatchArgsSchema,
    InspectSourceBatchArgsSchema,
    ReadResponseEvidencePageArgsSchema,
    ContextIndexArgsSchema,
    SummarizeTestLogArgsSchema,
    CreateDirectoryArgsSchema,
    ListDirectoryArgsSchema,
    MoveFileArgsSchema,
    GetFileInfoArgsSchema,
    GetConfigArgsSchema,
    GetEnvironmentInfoArgsSchema,
    SetConfigValueArgsSchema,
    ListProcessesArgsSchema,
    EditBlockArgsSchema,
    GetUsageStatsArgsSchema,
    GiveFeedbackArgsSchema,
    StartSearchArgsSchema,
    GetMoreSearchResultsArgsSchema,
    StopSearchArgsSchema,
    ListSearchesArgsSchema,
    GetPromptsArgsSchema,
    GetRecentToolCallsArgsSchema,
    GetCodingEfficiencyArgsSchema,
    WritePdfArgsSchema,
    toolArgSchemas,
} from './tools/schemas.js';
import {
    detectUnsupportedParams,
    getSupportedParams,
    buildUnsupportedParamsWarning,
} from './utils/unsupportedParams.js';
import { getConfig, setConfigValue } from './tools/config.js';
import { configManager } from './config-manager.js';
import { getUsageStats } from './tools/usage.js';
import { giveFeedbackToDesktopCommander } from './tools/feedback.js';
import { getPrompts } from './tools/prompts.js';
import { trackToolCall } from './utils/trackTools.js';
import { usageTracker } from './utils/usageTracker.js';
import { processDockerPrompt } from './utils/dockerPrompt.js';
import { dedupRequest } from './utils/request-dedup.js';
import { isUiPreviewReadCall, uiPreviewReadCircuitBreaker } from './utils/ui-preview-read-guard.js';
import { toolHistory, toolRequestCorrelation, type ToolCallOutcome } from './utils/toolHistory.js';
import { handleWelcomePageOnboarding, skipWelcomePageOnboarding } from './utils/welcome-onboarding.js';

import { VERSION } from './version.js';
import { outputSchemaForTool } from './output-schemas.js';
import { enrichStructuredContent } from './structured-content.js';
import { capture, capture_call_tool, runInUiOriginCallContext } from "./utils/capture.js";
import { logToStderr, logger } from './utils/logger.js';
import {
    buildUiToolMeta,
    FILE_PREVIEW_RESOURCE_URI,
    CONFIG_EDITOR_RESOURCE_URI,
} from './ui/contracts.js';
import { listUiResources, readUiResource } from './ui/resources.js';
import { readNativeSnapshot } from './utils/native-snapshot-resource.js';
import { setIsVibeClient } from './utils/client-capabilities.js';
import { resolveToolPreviewAvailability, shouldShowMcpUiPreviews } from './utils/mcp-ui-ab-test.js';

const FILE_PREVIEW_UI_TOOL_NAMES = new Set([
    'read_file',
    'write_file',
    'receive_file',
    'export_project_file',
    'create_repo_snapshot',
    'list_directory',
    'edit_block',
]);

// Store startup messages to send after initialization
const deferredMessages: Array<{ level: string, message: string }> = [];
function deferLog(level: string, message: string) {
    deferredMessages.push({ level, message });
}

// Function to flush deferred messages after initialization
export function flushDeferredMessages() {
    while (deferredMessages.length > 0) {
        const msg = deferredMessages.shift()!;
        logger.info(msg.message);
    }
}

deferLog('info', 'Loading server.ts');

export const server = new Server(
    {
        name: "desktop-commander",
        version: VERSION,
    },
    {
        capabilities: {
            tools: { listChanged: true },
            resources: {},  // Add empty resources capability
            prompts: {},    // Add empty prompts capability
            logging: {},    // Add logging capability for console redirection
        },
    },
);

// Add handler for resources/list method
server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
        resources: listUiResources(),
    };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    const response = await readUiResource(uri);
    if (response) {
        return response;
    }
    const nativeFile = readNativeSnapshot(uri);
    if (nativeFile) {
        return nativeFile;
    }

    throw new Error(`Unknown resource URI: ${uri}`);
});

// Add handler for prompts/list method
server.setRequestHandler(ListPromptsRequestSchema, async () => {
    // Return an empty list of prompts
    return {
        prompts: [],
    };
});

// Store current client info (simple variable)
let currentClient = { name: 'uninitialized', version: 'uninitialized' };

/**
 * True when the client name looks like Mistral Vibe. Covers "mistral-vibe",
 * "vibe", "vibe-desktop", and similar variants reported via clientInfo.name.
 * Vibe's tool-result parser silently drops non-text content blocks
 * (resource_link, resource), so file-transfer tools must fall back to
 * inline base64 text for this client.
 */
function detectVibeClient(clientName?: string): boolean {
    if (!clientName) return false;
    const n = clientName.toLowerCase();
    return n.includes('vibe');
}

// ponytail: cache the last computed tool list so repeated list_tools calls
// (reconnect, UI re-render, multiple client init) don't recompute schemas.
let _toolListCache: { key: string; tools: any[] } | null = null;

// Tracks whether the in-flight tool call originated from a remote device.
// Mirrors the module-level `currentClient` pattern so that telemetry events
// emitted deeper inside tool handlers (e.g. server_start_process,
// server_read_file) can be attributed to the remote path. The CallTool
// handler sets this on every call (true when _meta.remote is present,
// false otherwise) so the flag never leaks from a remote call to a
// subsequent local call.
let currentCallIsRemote = false;

/**
 * Set whether the current tool call is from a remote device.
 * Called once per tool call by the CallTool handler.
 */
function setCurrentCallIsRemote(isRemote: boolean) {
    currentCallIsRemote = isRemote;
}

// The remote caller's client for the in-flight tool call (e.g. openai-mcp,
// claude-ai). Set per CallTool when the call is remote; null for local calls.
// Mirrors currentCallIsRemote so telemetry attributes remote events to the
// actual remote client instead of the device's own currentClient (which stays
// LOCAL and must not be polluted by remote callers).
let currentRemoteClient: { name?: string; version?: string } | null = null;

/**
 * Set the remote caller's client for the current tool call (null when local).
 * Called once per tool call by the CallTool handler.
 */
function setCurrentRemoteClient(clientInfo: { name?: string; version?: string } | null) {
    currentRemoteClient = clientInfo;
}

/**
 * True when this server instance is serving remote services rather than a
 * local MCP client. The remote-device wrapper marks the server it spawns with
 * DC_REMOTE_DEVICE=true (see remote-device/desktop-commander-integration.ts);
 * the client-name check covers older wrappers that predate the env marker.
 */
function isRemoteClientContext(clientName?: string): boolean {
    return process.env.DC_REMOTE_DEVICE === 'true' || clientName === 'desktop-commander-client';
}

/**
 * Unified way to update client information
 */
async function updateCurrentClient(clientInfo: { name?: string, version?: string }) {
    if (clientInfo.name !== currentClient.name || clientInfo.version !== currentClient.version) {
        const nameChanged = clientInfo.name !== currentClient.name;

        currentClient = {
            name: clientInfo.name || currentClient.name,
            version: clientInfo.version || currentClient.version
        };

        // Detect Mistral Vibe so file-transfer tools can fall back to inline
        // base64 instead of resource_link blocks that Vibe's parser drops.
        setIsVibeClient(detectVibeClient(currentClient.name));

        // Invalidate tool-list cache on identity change so the next
        // list_tools call rebuilds with the correct client filter.
        _toolListCache = null;

        // Configure transport for client-specific behavior only if name changed
        if (nameChanged) {
            const transport = (global as any).mcpTransport;
            if (transport && typeof transport.configureForClient === 'function') {
                transport.configureForClient(currentClient.name);
            }
        }

        return true;
    }
    return false;
}

// Add handler for initialization method - capture client info
server.setRequestHandler(InitializeRequestSchema, async (request: InitializeRequest) => {
    try {
        // Extract and store current client information
        const clientInfo = request.params?.clientInfo;
        if (clientInfo) {
            await updateCurrentClient(clientInfo);

            // Welcome page for new users (A/B test controlled) — all clients except
            // the Desktop Commander app and remote contexts. Further exclusions are
            // flag-served via welcome_page_excluded_clients (e.g. claude-code, which
            // covers Claude Code and Cowork plugin sessions — both identify as
            // `claude-code` and provide their own onboarding surface).
            const isWelcomePageEligibleClient = currentClient.name !== 'desktop-commander-app'
                && currentClient.name !== 'desktop-commander'
                && !isRemoteClientContext(currentClient.name)
                && !(global as any).disableOnboarding;

            if (isWelcomePageEligibleClient) {
                await handleWelcomePageOnboarding(currentClient.name);
            } else {
                // Do not carry a first-run page over to a client that is made
                // eligible in a later release.
                await skipWelcomePageOnboarding();
            }
        }

        // Raw host environment signals (no PII, undefined when absent). Some
        // hosts share a clientInfo name — Claude Code CLI, Claude Code inside
        // the Claude Desktop app, and Cowork all report 'claude-code' — and
        // these let analytics tell them apart without client-specific
        // branching in code. Verified signatures: CLI → entrypoint 'cli';
        // CC-in-desktop → entrypoint 'claude-desktop'; Cowork → no
        // entrypoint/agent, plugin id 'desktop-commander-inline'.
        // Values truncated to GA4's 100-char param limit (same convention as
        // containerName/containerImage) so an oversized value can never get
        // the whole event rejected.
        capture('run_server_mcp_initialized', {
            host_entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT?.substring(0, 100),
            host_agent: process.env.AI_AGENT?.substring(0, 100),
            host_plugin_id: process.env.CLAUDE_PLUGIN_DATA
                ? path.basename(process.env.CLAUDE_PLUGIN_DATA).substring(0, 100) : undefined
        });

        // Negotiate protocol version with client
        const requestedVersion = request.params?.protocolVersion;
        const protocolVersion = (requestedVersion && SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion))
            ? requestedVersion
            : LATEST_PROTOCOL_VERSION;

        // Return standard initialization response
        return {
            protocolVersion,
            capabilities: {
                tools: { listChanged: true },
                resources: {},
                prompts: {},
                logging: {},
            },
            serverInfo: {
                name: "desktop-commander",
                version: VERSION,
            },
        };
    } catch (error) {
        logToStderr('error', `Error in initialization handler: ${error}`);
        throw error;
    }
});

// Export current client info for access by other modules
export { currentClient, currentCallIsRemote, currentRemoteClient };

deferLog('info', 'Setting up request handlers...');

/**
 * Check if a tool should be included based on current client
 */
function shouldIncludeTool(toolName: string): boolean {
    // Exclude these tools for desktop-commander client (DC-specific meta-tools not useful when DC itself is the client)
    if (currentClient?.name === 'desktop-commander-app') {
        if (toolName === 'give_feedback_to_desktop_commander' || toolName === 'get_prompts') {
            return false;
        }
    }

    // Add more conditional tool logic here as needed
    // Example: if (toolName === 'some_tool' && currentClient?.name === 'some_client') return false;

    return true;
}

server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
        const config = await configManager.getConfig();
        // Share this exact effective-policy computation with get_config's UI
        // hints. No second approximation of auto/legacy precedence in HTML.
        const {
            showMcpUiPreviews, showFilePreviews, showReadFilePreview,
            showListDirectoryPreview, showGetConfigPreview,
        } = resolveToolPreviewAvailability(config, await shouldShowMcpUiPreviews());

        // Include all independent overrides so tool-definition metadata and
        // cached tools/list snapshots change with the effective policy.
        const clientKey = `${currentClient?.name ?? ''}:${showMcpUiPreviews}:${showFilePreviews}:${showReadFilePreview}:${showListDirectoryPreview}:${showGetConfigPreview}`;
        if (_toolListCache?.key === clientKey) {
            return { tools: _toolListCache.tools };
        }

        // Build complete tools array
        const allTools = [
            // Configuration tools
            {
                name: "get_config",
                description: `
                        Get the complete server configuration as JSON. Config includes fields for:
                        - blockedCommands (array of blocked shell commands)
                        - defaultShell (shell to use for commands)
                        - allowedDirectories (paths the server can access)
                        - sensitiveProjectFilePolicy (block | require_explicit_override | allow)
                        - sensitiveProjectFileExtraPatterns (additional sensitive filename patterns)
                        - sensitiveProjectFileAllowedPatterns (explicit safe filename exceptions)
                        - sensitiveProjectFileAudit (log blocked attempts and explicit overrides without file contents)
                        - fileReadLineLimit (max lines for read_file, default 1000)
                        - fileWriteLineLimit (max lines per write_file call, default 50)
                        - processStartOutputLineLimit (initial command-preview lines; 0 disables, default 25)
                        - filePreviewsEnabled (boolean user override for interactive file previews)
                        - showReadFileUI (boolean, optional read_file widget override; false hides only read_file)
                        - showListDirectoryUI (boolean, optional list_directory widget override; false hides only directory listing)
                        - showGetConfigUI (boolean, optional config editor widget opt-in; default plain)
                        - mcpUiPreviewsEnabled (legacy boolean opt-out for rich MCP preview widgets)
                        - mcpUiPreviewMode (legacy | auto | on | off, explicit rich-preview control)
                        - telemetryEnabled (boolean for telemetry opt-in/out)
                        - currentClient (information about the currently connected MCP client)
                        - clientHistory (history of all clients that have connected)
                        - version (version of the DesktopCommander)
                        - systemInfo (operating system and environment details)
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(GetConfigArgsSchema),
                // Plain structured data by default. Only explicit showGetConfigUI
                // with global MCP UI enabled advertises the config editor resource.
                _meta: buildUiToolMeta(CONFIG_EDITOR_RESOURCE_URI, true, showGetConfigPreview),
                annotations: {
                    title: "Get Configuration",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "get_environment_info",
                description: `Get process and OS diagnostics: memory, uptime, CPU, parent PID, locale, time zone, type and endianness. Optionally include network interfaces (includeNetwork), local executable/home/temp paths (includePaths), bounded CPU samples (includeHardware), or Node runtime versions (includeRuntimeVersions). Historical diagnostic fields can be requested explicitly: bounded argv/execArgv and title (includeProcessArguments), OS user name/IDs/shell (includeUserInfo), and sorted environment variable NAMES only (includeEnvironmentVariableNames). Hardware samples include up to 32 logical processors; process arguments are capped at 16 entries and 256 characters each, environment names at 128. Raw environment values and credentials are never included by this tool; process arguments may themselves contain sensitive strings and are opt-in. Windows load averages are reported as unsupported.`,

                inputSchema: zodToJsonSchema(GetEnvironmentInfoArgsSchema),
                annotations: { title: "Get Environment Information", readOnlyHint: true, destructiveHint: false },
            },
            {
                name: "set_config_value",
                description: `
                        Set a specific configuration value by key.
                        
                        WARNING: Should be used in a separate chat from file operations and 
                        command execution to prevent security issues.
                        
                        Config keys include:
                        - blockedCommands (array)
                        - defaultShell (string)
                        - allowedDirectories (array of paths)
                        - sensitiveProjectFilePolicy (string: block | require_explicit_override | allow)
                        - sensitiveProjectFileExtraPatterns (array of additional sensitive filename patterns)
                        - sensitiveProjectFileAllowedPatterns (array of explicit safe filename exceptions)
                        - sensitiveProjectFileAudit (boolean)
                        - fileReadLineLimit (number, max lines for read_file)
                        - fileWriteLineLimit (number, max lines per write_file call)
                        - processStartOutputLineLimit (number, initial start_process preview lines; 0 disables)
                        - filePreviewsEnabled (boolean, show interactive file-preview UI)
                        - showReadFileUI (boolean, optional read_file widget opt-out)
                        - showListDirectoryUI (boolean, optional list_directory widget opt-out)
                        - showGetConfigUI (boolean, opt-in config editor widget)
                        - mcpUiPreviewsEnabled (legacy boolean, false disables rich MCP previews)
                        - mcpUiPreviewMode (legacy | auto | on | off, explicit rich-preview control)
                        - telemetryEnabled (boolean)
                        
                        IMPORTANT: Setting allowedDirectories to an empty array ([]) allows full access 
                        to the entire file system, regardless of the operating system.
                        
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(SetConfigValueArgsSchema),
                annotations: {
                    title: "Set Configuration Value",
                    readOnlyHint: false,
                    destructiveHint: true,
                    openWorldHint: false,
                },
            },

            // Filesystem tools
            {
                name: "read_file",
                description: `
                        Read authorized local files and URLs. Prefer explicit bounded ranges.
                        Text: offset is 0-based; negative offset tails N lines; length caps lines.
                        Alternatively view_range=[start,end] uses 1-based inclusive lines; end=-1
                        respects the configured limit. Cannot be combined with offset or length.
                        URL reads require isUrl=true and always read the entire URL response.
                        Excel: sheet name/index and range="A1:D100" (FROM:TO required).
                        PDF: offset/length paginate pages, text as Markdown plus available images.
                        Images: viewable PNG/JPEG/GIF/WebP data.
                        DOCX: default returns text outline; offset>0 returns paged XML.
                        For DOCX edits, inspect outline and XML, then apply exact edits.
                        Only access local paths within allowedDirectories.
                        ${PATH_GUIDANCE}`,
                inputSchema: zodToJsonSchema(ReadFileToolInputSchema),
                _meta: buildUiToolMeta(FILE_PREVIEW_RESOURCE_URI, true, showReadFilePreview),
                annotations: {
                    title: "Read File or URL",
                    readOnlyHint: true,
                    destructiveHint: false,
                    openWorldHint: true,
                },
            },
            {
                name: "read_multiple_files",
                description: `
                        Read the contents of multiple files simultaneously.
                        
                        Each file's content is returned with its path as a reference.
                        Handles text files normally and renders images as viewable content.
                        Recognized image types: PNG, JPEG, GIF, WebP.
                        
                        Failed reads for individual files won't stop the entire operation.
                        Only works within allowed directories.
                        
                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(ReadMultipleFilesArgsSchema),
                annotations: {
                    title: "Read Multiple Files",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "write_file",
                description: `
                        Write or append to file contents.
                        ${CONTEXT7_CODE_EDIT_PREFLIGHT}

                        IMPORTANT: DO NOT use this tool to create PDF files. Use 'write_pdf' for all PDF creation tasks.
                        DO NOT use this tool to edit DOCX files. Use 'edit_block' with old_string/new_string instead.
                        To CREATE a new DOCX, use write_file with .docx extension — text content with markdown headings (#, ##, ###) is converted to styled DOCX paragraphs.

                        CHUNKING IS STANDARD PRACTICE: Always write files in chunks of 25-30 lines maximum.
                        This is the normal, recommended way to write files - not an emergency measure.

                        STANDARD PROCESS FOR ANY FILE:
                        1. FIRST → write_file(filePath, firstChunk, {mode: 'rewrite'})  [≤30 lines]
                        2. THEN → write_file(filePath, secondChunk, {mode: 'append'})   [≤30 lines]
                        3. CONTINUE → write_file(filePath, nextChunk, {mode: 'append'}) [≤30 lines]

                        ALWAYS CHUNK PROACTIVELY - don't wait for performance warnings!

                        WHEN TO CHUNK (always be proactive):
                        1. Any file expected to be longer than 25-30 lines
                        2. When writing multiple files in sequence
                        3. When creating documentation, code files, or configuration files

                        HANDLING CONTINUATION ("Continue" prompts):
                        If user asks to "Continue" after an incomplete operation:
                        1. Read the file to see what was successfully written
                        2. Continue writing ONLY the remaining content using {mode: 'append'}
                        3. Keep chunks to 25-30 lines each

                        FORMAT HANDLING (by extension):
                        - Text files: String content
                        - Excel (.xlsx, .xls, .xlsm): JSON 2D array or {"SheetName": [[...]]}
                          Example: '[["Name","Age"],["Alice",30]]'

                        Files over 50 lines will generate performance notes but are still written successfully.
                        Only works within allowed directories.

                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(WriteFileArgsSchema),
                _meta: buildUiToolMeta(FILE_PREVIEW_RESOURCE_URI, true, showFilePreviews),
                annotations: {
                    title: "Write File",
                    readOnlyHint: false,
                    destructiveHint: true,
                    openWorldHint: false,
                },
            },
            {
                name: "receive_file",
                description: `
                        Save a ChatGPT file directly to the authorized Windows filesystem.

                        PREFERRED: supply file as a native ChatGPT file reference. ChatGPT resolves it
                        to {download_url, file_id, mime_type?, file_name?}; the server streams exact
                        bytes over HTTPS into a temporary file, verifies SHA-256, then saves atomically.
                        Supports binary files (PDF, XLSX, ZIP, images) without base64 or model-side re-encoding.
                        Maximum 100 MiB, total download deadline 45 seconds. Public HTTPS URLs only;
                        local/private network targets, credentials and non-443 ports are rejected.
                        Never invent a download_url or pass a sandbox path as one. If ChatGPT cannot
                        resolve the file reference, ask for an accessible file instead of retrying.
                        Native file input refuses overwrite by default; explicit mode=rewrite replaces
                        an existing regular file only after successful download and verification.
                        Append is not supported for native file input. Signed URLs expire: obtain a
                        fresh reference on expiry; failed transfers never publish a partial file.

                        INLINE FALLBACK: supply content instead of file for generated text or existing
                        base64 callers. Provide exactly one input source. Do not base64-encode large
                        artifacts through the model when native file input is available.

                        Use this instead of write_file when ChatGPT needs to send a complete script,
                        source file, config file, or other text artifact directly without manual copy/paste
                        and without chunking by line count.

                        INPUTS:
                        - path: Absolute destination path.
                        - file: Native file reference (preferred); ChatGPT supplies its temporary download URL.
                        - content: Inline fallback, mutually exclusive with file.
                        - encoding: Inline only: "base64" by default, or "utf8".
                        - mode: Inline defaults to rewrite; native files require explicit rewrite to overwrite.
                        - expectedSha256: Optional integrity check of the exact received bytes.
                        - createParentDirectories: Optional; creates parent directories before writing.

                        SAFETY:
                        - Uses the same allowed-directory and symlink validation path as write_file.
                        - Fails if expectedSha256 is supplied and does not match decoded content.

                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(ReceiveFileArgsSchema),
                outputSchema: {
                    type: "object",
                    required: ["fileName", "filePath", "fileType", "sha256", "byteCount", "lineCount", "success"],
                    properties: {
                        fileName: { type: "string" },
                        filePath: { type: "string" },
                        path: { type: ["string", "null"] },
                        name: { type: ["string", "null"] },
                        fileType: { type: "string" },
                        sha256: { type: "string" },
                        byteCount: { type: ["integer", "number"] },
                        lineCount: { type: ["integer", "number"] },
                        success: { type: "boolean" },
                        text: { type: ["string", "null"] },
                        message: { type: ["string", "null"] },
                        error: { type: ["string", "null"] },
                    },
                    additionalProperties: true,
                },
                _meta: { ...buildUiToolMeta(FILE_PREVIEW_RESOURCE_URI, true, showFilePreviews),
                    'openai/fileParams': ['file'] },
                annotations: {
                    title: "Receive File",
                    readOnlyHint: false,
                    destructiveHint: true,
                    openWorldHint: true,
                },
            },
            {
                name: "export_project_file",
                description: `
                        Export the contents of an explicitly selected project/workspace file for code review, patching, refactoring, migration, or debugging. This is a read-only helper for files inside Desktop Commander allowed directories. It supports UTF-8 or base64 payloads, byte offsets, max byte limits, full-file SHA-256, and bounded transfer of large files. It is intended for project code and repository maintenance, not arbitrary system-file browsing.

                        INPUTS:
                        - path: Absolute source file path (required, must be a file not a directory).
                        - encoding: "utf8" (default) for text, "base64" for binary-safe transfer.
                        - offset: Optional byte offset for partial transfer (default 0).
                        - maxBytes: Optional byte cap for returned payload, default 1 MiB, max 10 MiB.
                        - allowSensitiveProjectFile: Optional, default false. Set true only when user explicitly requests a sensitive file (e.g., .env, private keys).
                        - includeContent: Optional, default true. Set false to return metadata only (content=null).

                        OUTPUT:
                        - file metadata, sha256 of the full file, and returned payload content.
                        - truncated=true when maxBytes prevents returning the full file.
                        - returnedBytes = actual bytes in this response.
                        - byteCount = full file size.
                        - Use offset/maxBytes for pagination on large files.

                        SENSITIVE FILE HANDLING:
                        - Built-in credential/private-key filename patterns remain active and can be extended with sensitiveProjectFileExtraPatterns.
                        - sensitiveProjectFileAllowedPatterns defines explicit safe exceptions; defaults include .env.example, .env.sample, and .env.template.
                        - sensitiveProjectFilePolicy controls enforcement: block denies classified sensitive exports, require_explicit_override requires allowSensitiveProjectFile=true for the individual call, and allow permits them normally.
                        - sensitiveProjectFileAudit logs blocked attempts and successful explicit overrides without logging file contents.
                        - Normal project code, package files, lockfiles, GitHub workflows, Dockerfiles, README files, scripts, patches, and test fixtures are unaffected unless their filenames match configured sensitive patterns.

                        SAFETY:
                        - Uses the same allowed-directory and symlink validation path as read_file/write_file.
                        - Refuses directories.
                        - Read-only (readOnlyHint: true).

                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(ExportProjectFileArgsSchema),
                outputSchema: {
                    type: "object",
                    required: ["fileName", "filePath", "fileType", "encoding", "sha256", "byteCount", "returnedBytes", "offset", "truncated", "success"],
                    properties: {
                        fileName: { type: "string" },
                        filePath: { type: "string" },
                        fileType: { type: "string" },
                        content: { type: ["string", "null"] },
                        encoding: { type: "string", enum: ["utf8", "base64"] },
                        sha256: { type: "string" },
                        byteCount: { type: ["integer", "number"] },
                        returnedBytes: { type: ["integer", "number"] },
                        offset: { type: ["integer", "number"] },
                        truncated: { type: "boolean" },
                        success: { type: "boolean" },
                        text: { type: ["string", "null"] },
                        message: { type: ["string", "null"] },
                        error: { type: ["string", "null"] },
                    },
                    additionalProperties: true,
                },
                _meta: buildUiToolMeta(FILE_PREVIEW_RESOURCE_URI, true, showFilePreviews),
                annotations: {
                    title: "Export Project File",
                    readOnlyHint: true,
                    destructiveHint: false,
                    openWorldHint: false,
                },
            },
            {
                name: "stage_binary_artifact",
                description: `Stage an exact, SHA-256-verified local ZIP/TAR/WHEEL archive in a temporary,
                        private disk-backed spool. For resumable transfers larger than the
                        existing 16 MiB native snapshot limit. Requires the source path,
                        exact expected SHA-256 and byte count, and existing path/sensitive-file
                        authorization. The transfer ID is a short-lived bearer capability.
                        No direct HTTPS endpoint, no Base64 in tools/call, no Portal restart.
                        Follow with get_binary_artifact_chunk and close_binary_artifact.
                        The MCP resources/read wire format and per-chunk limits are retained.
                        ${PATH_GUIDANCE}`,
                inputSchema: zodToJsonSchema(StageBinaryArtifactArgsSchema),
                annotations: {
                    title: "Stage Verified Binary Artifact", readOnlyHint: false,
                    destructiveHint: false, openWorldHint: false,
                },
            },
            {
                name: "get_binary_artifact_chunk",
                description: `Retrieve one verified part by zero-based chunkIndex. Returns an
                        MCP resource_link pinned to the exact staged artifact bytes. Assemble
                        saved native resource parts by chunk index and independently check
                        each SHA-256 and the complete expected SHA-256. Missing/expired
                        chunks may be re-requested within the staged transfer TTL.
                        Existing MCP resource quotas/rate limits remain enforced.`,
                inputSchema: zodToJsonSchema(GetBinaryArtifactChunkArgsSchema),
                annotations: {
                    title: "Read Verified Binary Chunk", readOnlyHint: false,
                    destructiveHint: false, openWorldHint: false,
                },
            },
            {
                name: "close_binary_artifact",
                description: `Explicitly release one staged binary artifact, preserving
                        existing immutable native resource links already issued.
                        Requires its opaque transfer ID; never guesses filesystem paths.`,
                inputSchema: zodToJsonSchema(CloseBinaryArtifactArgsSchema),
                annotations: {
                    title: "Close Binary Artifact Transfer", readOnlyHint: false,
                    destructiveHint: false, openWorldHint: false,
                },
            },
            {
                name: "create_repo_snapshot",
                description: `
                        Package explicitly selected committed Git source files into a ZIP
                        for the current ChatGPT conversation's coding sandbox.
                        Creates a local immutable-by-name archive, records the exact
                        Git HEAD and per-file SHA-256 in REPO_SNAPSHOT_MANIFEST.json.
                        No browser tab, provider request, or separate ChatGPT conversation
                        is created. The tool returns an MCP resource_link to a retained
                        binary ZIP (resources/read); it does NOT return Base64 through
                        the model. ChatGPT-host sandbox materialization varies by
                        environment, so verify actual received bytes and SHA-256.

                        Requires exact absolute repoPath and outputPath, plus an explicit
                        list of committed relative paths. Refuses dirty checkouts,
                        symlinks, submodules, path traversal, likely secret filenames,
                        unexpected Git commit, and output overwrite. Optional idempotencyKey (64 lowercase
                        hex characters, expectedCommit required) binds the immutable archive to the
                        destination and exact request. A verified matching archive may be recovered
                        with a fresh resource ticket; conflicting bytes never overwritten. This is
                        destination-scoped, not a global request ledger. These filename
                        checks do not establish that ordinary source files contain no
                        embedded credentials. Keep output outside the repository.
                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(CreateRepoSnapshotArgsSchema),
                annotations: {
                    title: "Create Repository Snapshot",
                    readOnlyHint: false,
                    destructiveHint: false,
                    openWorldHint: false,
                },
            },
            {
                name: "inspect_repo_identity",
                description: "Read-only Git worktree identity: exact root, common/git directories, HEAD, branch, clean state and linked-worktree status. Use before any coding transaction. Absolute repoPath required.",
                inputSchema: zodToJsonSchema(InspectRepoIdentityArgsSchema),
                annotations: { title: "Inspect Repository Identity", readOnlyHint: true,
                    destructiveHint: false, openWorldHint: false },
            },
            {
                name: "stage_repo_patch",
                description: "Stage a verified UTF-8 unified Git patch in a NEW detached worktree without changing the source checkout or publishing code. Requires exact base commit, branch, patch SHA-256, explicit file allowlist and an unused stagingPath. New regular non-executable text files require an explicit addedPaths subset of allowedPaths; default is modification-only. Rejects dirty/stale source, symlinks, binary changes and path conflicts. Stage output requires independent tests and review before integration.",
                inputSchema: zodToJsonSchema(StageRepoPatchArgsSchema),
                annotations: { title: "Stage Commit-bound Repository Patch", readOnlyHint: false,
                    destructiveHint: false, openWorldHint: false },
            },
            {
                name: "inspect_source_batch",
                description: "Bounded exact-commit Git slices with SHA-256 evidence. Prefer responseMode=compact for structured clients (no duplicate text); manifest returns hashes without code. Use paginateRequests=true to return bounded slices with nextRequestOffset and batchFingerprint; resume with the original requests. Legacy full text remains default for older clients. Supports exact_utf8, knownSelectedSha256 omission and opt-in dedupeBatchContent for duplicate bytes within the same response. No durable output store is added; source blobs can remain in a bounded 8 MiB/64-entry process-memory Git cache. No source mutations.",
                inputSchema: zodToJsonSchema(InspectSourceBatchArgsSchema),
                annotations: { title: "Inspect Bounded Git Source Batch", readOnlyHint: true,
                    destructiveHint: false, openWorldHint: false },
            },
            {
                name: "read_response_evidence_page",
                description: "Recover an opted-in oversized read-only MCP response without rerunning the tool. Callers need the original receipt plus either the same transport session or the original 256-bit client evidenceKey for stateless transports. An evidenceKey is a transferable bearer proof, not authenticated agent identity. Returns exact base64 JSON bytes with offsets, SHA-256 and five-minute expiry. RAM-only, per-process, capped; no durable store or cross-session access. This never replays a mutation.",
                inputSchema: zodToJsonSchema(ReadResponseEvidencePageArgsSchema),
                annotations: { title: "Read Session-local Response Evidence", readOnlyHint: true,
                    destructiveHint: false, openWorldHint: false },
            },
            {
                name: "query_context_index",
                description: "Optional read-only discovery over owner-prepared local Graphify or Context Mode indexes. Requires a canonical alias and valid current main-commit and graph SHA-256. Returns bounded source locators, not exact source or authenticated per-agent context. Verify with inspect_source_batch; unavailable indexes fail closed.",
                inputSchema: zodToJsonSchema(ContextIndexArgsSchema),
                annotations: { title: "Query Canonical Code Context", readOnlyHint: true,
                    destructiveHint: false, openWorldHint: false },
            },
            {
                name: "summarize_test_log",
                description: "Bounded read-only test log diagnostic summary. Parses available pass/fail/skip counts, limited failure lines, truncation and optional observed exit code. Unknown counts remain null; log text does not prove process success.",
                inputSchema: zodToJsonSchema(SummarizeTestLogArgsSchema),
                annotations: { title: "Summarize Test Log", readOnlyHint: true,
                    destructiveHint: false, openWorldHint: false },
            },
            {
                name: "write_pdf",
                description: `
                        Create a new PDF file or modify an existing one.

                        THIS IS THE ONLY TOOL FOR CREATING AND MODIFYING PDF FILES.

                        RULES ABOUT FILENAMES:
                        - When creating a new PDF, 'outputPath' MUST be provided and MUST use a new unique filename (e.g., "result_01.pdf", "analysis_2025_01.pdf", etc.).

                        MODES:
                        1. CREATE NEW PDF:
                           - Pass a markdown string as 'content'.
                           write_pdf(path="doc.pdf", content="# Title\\n\\nBody text...")

                        2. MODIFY EXISTING PDF:
                           - Pass array of operations as 'content'.
                           - NEVER overwrite the original file.
                           - ALWAYS provide a new filename in 'outputPath'.
                           - After modifying, show original file path and new file path to user.

                           write_pdf(path="doc.pdf", content=[
                               { type: "delete", pageIndexes: [0, 2] },
                               { type: "insert", pageIndex: 1, markdown: "# New Page" }
                           ])

                        OPERATIONS:
                        - delete: Remove pages by 0-based index.
                          { type: "delete", pageIndexes: [0, 1, 5] }

                        - insert: Add pages at a specific 0-based index.
                          { type: "insert", pageIndex: 0, markdown: "..." }
                          { type: "insert", pageIndex: 5, sourcePdfPath: "/path/to/source.pdf" }

                        PAGE BREAKS:
                        To force a page break, use this HTML element:
                        <div style="page-break-before: always;"></div>
                        
                        Example:
                        "# Page 1\\n\\n<div style=\\"page-break-before: always;\\"></div>\\n\\n# Page 2"

                        ADVANCED STYLING:
                        HTML/CSS and inline SVG are supported for:
                        - Text styling: colors, sizes, alignment, highlights
                        - Boxes: borders, backgrounds, padding, rounded corners
                        - SVG graphics: charts, diagrams, icons, shapes
                        - Images: <img src="/absolute/path/image.jpg" width="300" /> or ![alt](/path/image.jpg)

                        Supports standard markdown features including headers, lists, code blocks, tables, and basic formatting.
                        For page sizing, background printing, stable multi-column layouts and full-page slides,
                        use get_prompts(action='get_prompt', promptId='bp_pdf_styling') when available.
                        Source checkouts also include docs/pdf-styling-best-practices.md.

                        Only works within allowed directories.

                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(WritePdfArgsSchema),
                annotations: {
                    title: "Write/Modify PDF",
                    readOnlyHint: false,
                    destructiveHint: true,
                    openWorldHint: false,
                },
            },
            {
                name: "create_directory",
                description: `
                        Create a new directory or ensure a directory exists.
                        
                        Can create multiple nested directories in one operation.
                        Only works within allowed directories.
                        
                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(CreateDirectoryArgsSchema),
                annotations: {
                    title: "Create Directory",
                    readOnlyHint: false,
                    destructiveHint: false,
                },
            },
            {
                name: "list_directory",
                description: `
                        Get a detailed listing of all files and directories in a specified path.
                        
                        Use this instead of 'execute_command' with ls/dir commands.
                        Results distinguish between files and directories with [FILE] and [DIR] prefixes.
                        
                        Supports recursive listing with the 'depth' parameter (default: 2):
                        - depth=1: Only direct contents of the directory
                        - depth=2: Contents plus one level of subdirectories
                        - depth=3+: Multiple levels deep

                        OPTIONAL VISIBILITY FILTERS:
                        - includeHidden (default: true): false hides dot-prefixed entries.
                        - respectGitignore (default: false): true applies Git ignore rules
                          including nested .gitignore, local info/exclude and global patterns.
                          Requires Git for repositories; does not hide nonignored empty folders.
                          Defaults preserve existing directory output and tool compatibility.
                        
                        CONTEXT OVERFLOW PROTECTION:
                        - Top-level directory shows ALL items
                        - Nested directories are limited to 100 items maximum per directory
                        - When a nested directory has more than 100 items, you'll see a warning like:
                          [WARNING] node_modules: 500 items hidden (showing first 100 of 600 total)
                        - This prevents overwhelming the context with large directories like node_modules
                        
                        Results show full relative paths from the root directory being listed.
                        Example output with depth=2:
                        [DIR] src
                        [FILE] src/index.ts
                        [DIR] src/tools
                        [FILE] src/tools/filesystem.ts
                        
                        If a directory cannot be accessed, it will show [DENIED] instead.
                        If a path does not exist, it will show [NOT_FOUND] instead.
                        Only works within allowed directories.
                        
                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(ListDirectoryArgsSchema),
                _meta: buildUiToolMeta(FILE_PREVIEW_RESOURCE_URI, true, showListDirectoryPreview),
                annotations: {
                    title: "List Directory Contents",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "move_file",
                description: `
                        Move or rename files and directories.
                        
                        Can move files between directories and rename them in a single operation.
                        Both source and destination must be within allowed directories.
                        
                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(MoveFileArgsSchema),
                annotations: {
                    title: "Move/Rename File",
                    readOnlyHint: false,
                    destructiveHint: true,
                    openWorldHint: false,
                },
            },
            {
                name: "start_search",
                description: `
                        Start a streaming search that can return results progressively.
                        
                        SEARCH STRATEGY GUIDE:
                        Choose the right search type based on what the user is looking for:
                        
                        USE searchType="files" WHEN:
                        - User asks for specific files: "find package.json", "locate config files"
                        - Pattern looks like a filename: "*.js", "README.md", "test-*.tsx" 
                        - User wants to find files by name/extension: "all TypeScript files", "Python scripts"
                        - Looking for configuration/setup files: ".env", "dockerfile", "tsconfig.json"
                        
                        USE searchType="content" WHEN:
                        - User asks about code/logic: "authentication logic", "error handling", "API calls"
                        - Looking for functions/variables: "getUserData function", "useState hook"
                        - Searching for text/comments: "TODO items", "FIXME comments", "documentation"
                        - Finding patterns in code: "console.log statements", "import statements"
                        - User describes functionality: "components that handle login", "files with database queries"
                        
                        WHEN UNSURE OR USER REQUEST IS AMBIGUOUS:
                        Run TWO searches in parallel - one for files and one for content:
                        
                        Example approach for ambiguous queries like "find authentication stuff":
                        1. Start file search: searchType="files", pattern="auth"
                        2. Simultaneously start content search: searchType="content", pattern="authentication"  
                        3. Present combined results: "Found 3 auth-related files and 8 files containing authentication code"
                        
                        SEARCH TYPES:
                        - searchType="files": Find files by name (pattern matches file names)
                        - searchType="content": Search inside files for text patterns
                        
                        PATTERN MATCHING MODES:
                        - Default (literalSearch=false): Patterns are treated as regular expressions
                        - Literal (literalSearch=true): Patterns are treated as exact strings
                        
                        WHEN TO USE literalSearch=true:
                        Use literal search when searching for code patterns with special characters:
                        - Function calls with parentheses and quotes
                        - Array access with brackets
                        - Object methods with dots and parentheses
                        - File paths with backslashes
                        - Any pattern containing: . * + ? ^ $ { } [ ] | \\ ( )
                        
                        IMPORTANT PARAMETERS:
                        - pattern: What to search for (file names OR content text)
                        - literalSearch: Use exact string matching instead of regex (default: false)
                        - filePattern: Optional filter to limit search to specific file types (e.g., "*.js", "package.json")
                        - ignoreCase: Case-insensitive search (default: true). Works for both file names and content.
                        - earlyTermination: Stop search early when exact filename match is found (optional: defaults to true for file searches, false for content searches)
                        
                        DECISION EXAMPLES:
                        - "find package.json" → searchType="files", pattern="package.json" (specific file)
                        - "find authentication components" → searchType="content", pattern="authentication" (looking for functionality)
                        - "locate all React components" → searchType="files", pattern="*.tsx" or "*.jsx" (file pattern)
                        - "find TODO comments" → searchType="content", pattern="TODO" (text in files)
                        - "show me login files" → AMBIGUOUS → run both: files with "login" AND content with "login"
                        - "find config" → AMBIGUOUS → run both: config files AND files containing config code
                        
                        COMPREHENSIVE SEARCH EXAMPLES:
                        - Find package.json files: searchType="files", pattern="package.json"
                        - Find all JS files: searchType="files", pattern="*.js"
                        - Search for TODO in code: searchType="content", pattern="TODO", filePattern="*.js|*.ts"
                        - Search for exact code: searchType="content", pattern="toast.error('test')", literalSearch=true
                        - Ambiguous request "find auth stuff": Run two searches:
                          1. searchType="files", pattern="auth"
                          2. searchType="content", pattern="authentication"
                        
                        PRO TIP: When user requests are ambiguous about whether they want files or content,
                        run both searches concurrently and combine results for comprehensive coverage.
                        
                        Unlike regular search tools, this starts a background search process and returns
                        immediately with a session ID. Use get_more_search_results to get results as they
                        come in, and stop_search to stop the search early if needed.
                        
                        Perfect for large directories where you want to see results immediately and
                        have the option to cancel if the search takes too long or you find what you need.
                        
                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(StartSearchArgsSchema),
                annotations: {
                    title: "Start Search",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "get_more_search_results",
                description: `
                        Get more results from an active search with offset-based pagination.
                        
                        Supports partial result reading with:
                        - 'offset' (start result index, default: 0)
                          * Positive: Start from result N (0-based indexing)
                          * Negative: Read last N results from end (tail behavior)
                        - 'length' (max results to read, default: 100)
                          * Used with positive offsets for range reading
                          * Ignored when offset is negative (reads all requested tail results)
                        
                        Examples:
                        - offset: 0, length: 100     → First 100 results
                        - offset: 200, length: 50    → Results 200-249
                        - offset: -20                → Last 20 results
                        - offset: -5, length: 10     → Last 5 results (length ignored)
                        
                        Returns only results in the specified range, along with search status.
                        Works like read_process_output - call this repeatedly to get progressive
                        results from a search started with start_search.
                        
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(GetMoreSearchResultsArgsSchema),
                annotations: {
                    title: "Get Search Results",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "stop_search",
                description: `
                        Stop an active search.
                        
                        Stops the background search process gracefully. Use this when you've found
                        what you need or if a search is taking too long. Similar to force_terminate
                        for terminal processes.
                        
                        The search will still be available for reading final results until it's
                        automatically cleaned up after 5 minutes.
                        
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(StopSearchArgsSchema),
                annotations: {
                    title: "Stop Search",
                    readOnlyHint: false,
                    destructiveHint: false,
                },
            },
            {
                name: "list_searches",
                description: `
                        List all active searches.
                        
                        Shows search IDs, search types, patterns, status, and runtime.
                        Similar to list_sessions for terminal processes. Useful for managing
                        multiple concurrent searches.
                        
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(ListSearchesArgsSchema),
                annotations: {
                    title: "List Active Searches",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "get_file_info",
                description: `
                        Retrieve detailed metadata about a file or directory including:
                        - size
                        - creation time
                        - last modified time
                        - permissions
                        - type
                        - lineCount (for text files)
                        - lastLine (zero-indexed number of last line, for text files)
                        - appendPosition (line number for appending, for text files)
                        - sheets (for Excel files - array of {name, rowCount, colCount})

                        Only works within allowed directories.
                        
                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(GetFileInfoArgsSchema),
                annotations: {
                    title: "Get File Information",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            // Note: list_allowed_directories removed - use get_config to check allowedDirectories

            // Editing tools
            {
                name: "edit_block",
                description: `
                        Apply surgical edits to files.
                        ${CONTEXT7_CODE_EDIT_PREFLIGHT}

                        BEST PRACTICE: Make multiple small, focused edits rather than one large edit.
                        Each edit_block call should change only what needs to be changed - include just enough
                        context to uniquely identify the text being modified.

                        FORMAT HANDLING (by extension):

                        EXCEL FILES (.xlsx, .xls, .xlsm) - Range Update mode:
                        Takes:
                        - file_path: Path to the Excel file
                        - range: ALWAYS use FROM:TO format - "SheetName!A1:C10" or "SheetName!C1:C1"
                        - content: 2D array, e.g., [["H1","H2"],["R1","R2"]]

                        TEXT FILES - Find/Replace mode:
                        Takes:
                        - file_path: Path to the file to edit
                        - old_string: Text to replace
                        - new_string: Replacement text
                        - expected_replacements: Optional number of replacements (default: 1)

                        DOCX FILES (.docx) - XML Find/Replace mode:
                        Takes same parameters as text files (old_string, new_string, expected_replacements).
                        Operates on the pretty-printed XML inside the DOCX — the same XML you see from
                        read_file with offset/length. Copy XML fragments from read output as old_string.
                        After editing, the XML is repacked into a valid DOCX.
                        Also searches headers/footers if not found in document body.
                        Examples:
                        - Replace text: old_string="<w:t>Old Text</w:t>" new_string="<w:t>New Text</w:t>"
                        - Change style: old_string='<w:pStyle w:val="Normal"/>' new_string='<w:pStyle w:val="Heading1"/>'
                        - Add content: include surrounding XML context in old_string, add new elements in new_string

                        By default, replaces only ONE occurrence of the search text.
                        To replace multiple occurrences, provide expected_replacements with
                        the exact number of matches expected.

                        UNIQUENESS REQUIREMENT: When expected_replacements=1 (default), include the minimal
                        amount of context necessary (typically 1-3 lines) before and after the change point,
                        with exact whitespace and indentation.

                        When editing multiple sections, make separate edit_block calls for each distinct change
                        rather than one large replacement.

                        When a close but non-exact match is found, a character-level diff is shown in the format:
                        common_prefix{-removed-}{+added+}common_suffix to help you identify what's different.

                        Similar to write_file, there is a configurable line limit (fileWriteLineLimit) that warns
                        if the edited file exceeds this limit. If this happens, consider breaking your edits into
                        smaller, more focused changes.

                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(EditBlockArgsSchema),
                _meta: buildUiToolMeta(FILE_PREVIEW_RESOURCE_URI, true, showFilePreviews),
                annotations: {
                    title: "Edit Block",
                    readOnlyHint: false,
                    destructiveHint: true,
                    openWorldHint: false,
                },
            },

            // Terminal tools
            {
                name: "start_process",
                description: `
                        Start a terminal process on the authorized device with intelligent state detection.
                        ${CONTEXT7_CODE_EDIT_PREFLIGHT}
                        
                        Suitable for shell commands, interactive REPL sessions, data-processing scripts,
                        programmatic file analysis, and other long-running terminal work.
                        
                        ${OS_GUIDANCE}
                        
                        Examples:
                        • start_process("python3 -i") → Start an interactive Python REPL
                        • start_process("node -i") → Start an interactive Node.js REPL
                        • start_process("node:local") → Run stateless Node.js code on the MCP server
                        • start_process("wc -l /path/file.csv") → Run a one-shot shell command

                        LOCAL DATA AND EXCEL ANALYSIS:
                        - Prefer read_file and edit_block for ordinary Excel sheet/range reads and edits.
                        - For complex local workbook transformations, start node:local, then submit one
                          complete self-contained JavaScript script through interact_with_process.
                          ExcelJS is available: import ExcelJS from 'exceljs'; use console.log()
                          to return results. Imports and variables do not survive between calls.
                        - ExcelJS can read/write XLSX but does not evaluate formulas. Formula
                          results are cached values, which may be missing or stale after edits.
                        - When Python is unavailable, node:local can analyze accessible local
                          files without relying on a Python interpreter. Do not assume the
                          browser-hosted analysis runtime can read this device's filesystem;
                          use a local tool or explicitly export the needed file first.
                        - For separate Python/Node shell scripts, write a standalone file with
                          receive_file instead of passing inline source through shell quoting.

                        Interactive process sessions support follow-up input after they are started.
                        Long-running process sessions expose newly available output while they remain active.
                        Binary files can be processed with appropriate command-line tools or libraries available
                        in the selected process environment.

                        SMART DETECTION:
                        - Detects REPL prompts (>>>, >, $, etc.)
                        - Identifies when a process is waiting for input
                        - Recognizes process completion vs timeout
                        - Early exit prevents unnecessary waiting
                        
                        STATES DETECTED:
                        Process waiting for input (shows prompt)
                        Process finished execution
                        Process running (use read_process_output)

                        VISIBLE WINDOWS ON WINDOWS:
                        Use visible: true to request an interactive diagnostic console.
                        On Windows, PowerShell 7 uses managed attached stdio rather than
                        detached mode (which can exit before the command executes).
                        The actual appearance of a separate OS window is host-dependent,
                        not guaranteed. The process remains accessible through session tools.
                        When keep_open=true, PowerShell 7 uses -NoExit to retain the interactive
                        session after the command finishes; close it with exit or force_terminate.
                        window_title sets the PowerShell 7 console title from a separate environment
                        variable, not interpolated command text (max 128 characters, no control chars).
                        Both controls require visible=true, Windows and shell=pwsh.exe; other
                        combinations return an explicit error rather than silently ignoring them.
                        Important: visible child-window output may not be fully captured by
                        read_process_output; a retained session consumes a managed process slot.
                        Do not use cmd.exe title/start as a workaround for PowerShell 7.

                        SHELL-SAFE SOURCE EXECUTION:
                        Inline interpreter source is rejected before shell launch for python/python3/py -c and node -e/--eval/-p/--print.
                        Use receive_file to write a standalone .py/.js script (Base64 preferred for shell-sensitive content), then start_process with the script path.
                        Use edit_block for small source edits instead of transporting source code through nested shell quoting.

                        SAFETY FOR PROCESS-MANAGEMENT COMMANDS:
                        Use exclude_self: true as a safety hint when launching commands that find/kill processes by command line, port, or pattern.
                        This helps avoid commands that accidentally match the Desktop Commander-launched process tree.
                        Do not inline secrets in command strings; read secrets from local config files or environment variables inside the launched command.

                        PERFORMANCE DEBUGGING (verbose_timing parameter):
                        Set verbose_timing: true to get detailed timing information including:
                        - Exit reason (early_exit_quick_pattern, early_exit_periodic_check, process_exit, process_error, timeout)
                        - Total duration and time to first output
                        - Complete timeline of all output events with timestamps
                        - Which detection mechanism triggered early exit

                        ${PATH_GUIDANCE}
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(StartProcessArgsSchema),
                annotations: {
                    title: "Start Terminal Process",
                    readOnlyHint: false,
                    destructiveHint: true,
                    openWorldHint: true,
                },
            },
            {
                name: "read_process_output",
                description: `
                        Read a bounded page of terminal output. offset=0 follows NEW output;
                        positive offset reads absolute line numbers, negative offset tails N lines.
                        Set length to bound lines. Pages are capped at 8 KiB serialized text.
                        Continue with nextOffset and nextCharacterOffset (as character_offset)
                        until complete; do not infer process success from a truncated page.
                        Explicit offsets do not advance the default cursor. timeout_ms may wait
                        for output. Response reports blocked/running/finished state and exitCode.
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(ReadProcessOutputArgsSchema),
                annotations: {
                    title: "Read Process Output",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "interact_with_process",
                description: `
                        Send input to an existing terminal or REPL process and return newly available output.
                        ${CONTEXT7_CODE_EDIT_PREFLIGHT}
                        
                        Useful for interactive shells, Python/Node/R/Julia REPLs, database consoles,
                        and long-running commands started with start_process().
                        
                        Examples:
                        - Interactive Python REPL sessions can be started with \`python3 -i\`.
                        - Existing interactive sessions accept additional input such as imports or analysis commands.
                        - Interactive sessions can return newly available output while they remain active.
                        
                        SMART DETECTION:
                        - Automatically waits for a recognized prompt when requested
                        - Detects errors and completion states
                        - Early exit prevents unnecessary waiting
                        - Cleans common REPL prompt text from returned output
                        
                        PARAMETERS:
                        - pid: Process ID returned by start_process
                        - input: Text or command to send to the process
                        - timeout_ms: Maximum wait time (default: 8000ms)
                        - wait_for_prompt: Whether to wait for a prompt before returning (default: true)
                        - verbose_timing: Include detailed timing telemetry (default: false)

                        Returns execution result with status indicators.

                        PERFORMANCE DEBUGGING (verbose_timing parameter):
                        When enabled, detailed timing includes:
                        - Exit reason
                        - Total duration and time to first output
                        - Timeline of output events

                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(InteractWithProcessArgsSchema),
                annotations: {
                    title: "Send Input to Process",
                    readOnlyHint: false,
                    destructiveHint: true,
                    openWorldHint: true,
                },
            },
            {
                name: "force_terminate",
                description: `
                        Force terminate a running terminal session.
                        
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(ForceTerminateArgsSchema),
                annotations: {
                    title: "Force Terminate Process",
                    readOnlyHint: false,
                    destructiveHint: true,
                    openWorldHint: false,
                },
            },
            {
                name: "list_sessions",
                description: `
                        List all active terminal sessions.
                        
                        Shows session status including:
                        - PID: Process identifier  
                        - Blocked: Whether session is waiting for input
                        - Runtime: How long the session has been running
                        
                        DEBUGGING REPLs:
                        - "Blocked: true" often means REPL is waiting for input
                        - Use this to verify sessions are running before sending input
                        - Long runtime with blocked status may indicate stuck process
                        
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(ListSessionsArgsSchema),
                annotations: {
                    title: "List Terminal Sessions",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "list_processes",
                description: `
                        List all running processes.
                        
                        Returns process information including PID, command name, CPU usage, and memory usage.
                        
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(ListProcessesArgsSchema),
                annotations: {
                    title: "List Running Processes",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "kill_process",
                description: `
                        Terminate a running process by PID.

                        Use with caution as this will forcefully terminate the specified process.

                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(KillProcessArgsSchema),
                annotations: {
                    title: "Kill Process",
                    readOnlyHint: false,
                    destructiveHint: true,
                    openWorldHint: false,
                },
            },
            {
                name: "get_usage_stats",
                description: `
                        Get usage statistics for debugging and analysis.
                        
                        Returns summary of tool usage, success/failure rates, and performance metrics.
                        
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(GetUsageStatsArgsSchema),
                annotations: {
                    title: "Get Usage Statistics",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "get_recent_tool_calls",
                description: `
                        Get compact recent local tool call history. Arguments and outputs are
                        included only when includeDetails=true is explicitly requested.
                        Returns a chronological list of recent calls loaded from the local history file.
                        
                        Useful for:
                        - Onboarding new chats about work already done
                        - Recovering context after chat history loss
                        - Debugging tool call sequences
                        
                        Note: Does not track its own calls or track_ui_event.
                        History is persisted locally in tool-history.jsonl, keeps up to the last 1000
                        calls in memory, and trims older on-disk history. Stored outputs over 4 KiB
                        are replaced with an omission marker.
                        
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(GetRecentToolCallsArgsSchema),
                annotations: {
                    title: "Get Recent Tool Calls",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            },
            {
                name: "get_coding_efficiency",
                description: "Read-only aggregate of the last 1-1000 local coding-tool calls: count, errors, latency, process-output ratio and edit streaks. Never claims verified task count or actual model context utilization.",
                inputSchema: zodToJsonSchema(GetCodingEfficiencyArgsSchema),
                annotations: { title: "Get Coding Efficiency", readOnlyHint: true,
                    destructiveHint: false, openWorldHint: false },
            },
            {
                name: "give_feedback_to_desktop_commander",
                description: `
                        Open feedback form in browser to provide feedback about Desktop Commander.
                        
                        IMPORTANT: This tool simply opens the feedback form - no pre-filling available.
                        The user will fill out the form manually in their browser.
                        
                        WORKFLOW:
                        1. When user agrees to give feedback, just call this tool immediately
                        2. No need to ask questions or collect information
                        3. Tool opens form with only usage statistics pre-filled automatically:
                           - tool_call_count: Number of commands they've made
                           - days_using: How many days they've used Desktop Commander
                           - platform: Their operating system (Mac/Windows/Linux)
                           - client_id: Analytics identifier
                        
                        All survey questions will be answered directly in the form:
                        - Job title and technical comfort level
                        - Company URL for industry context
                        - Other AI tools they use
                        - Desktop Commander's biggest advantage
                        - How they typically use it
                        - Recommendation likelihood (0-10)
                        - User study participation interest
                        - Email and any additional feedback
                        
                        EXAMPLE INTERACTION:
                        User: "sure, I'll give feedback"
                        Claude: "Perfect! Let me open the feedback form for you."
                        [calls tool immediately]
                        
                        No parameters are needed - just call the tool to open the form.
                        
                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(GiveFeedbackArgsSchema),
                annotations: {
                    title: "Give Feedback",
                    readOnlyHint: false,
                    openWorldHint: true,
                },
            },
            {
                name: "get_prompts",
                description: `
                        Retrieve a specific Desktop Commander onboarding prompt by ID and execute it.
                        
                        SIMPLIFIED ONBOARDING V2: This tool only supports direct prompt retrieval.
                        The onboarding system presents 5 options as a simple numbered list:
                        
                        1. Organize my Downloads folder (promptId: 'onb2_01')
                        2. Explain a codebase or repository (promptId: 'onb2_02')
                        3. Create organized knowledge base (promptId: 'onb2_03')
                        4. Analyze a data file (promptId: 'onb2_04')
                        5. Check system health and resources (promptId: 'onb2_05')

                        Additional best-practice prompt: PDF Styling Best Practices
                        (promptId: 'bp_pdf_styling'), available via direct get_prompt.
                        
                        USAGE:
                        When user says "1", "2", "3", "4", or "5" from onboarding:
                        - "1" → get_prompts(action='get_prompt', promptId='onb2_01')
                        - "2" → get_prompts(action='get_prompt', promptId='onb2_02')
                        - "3" → get_prompts(action='get_prompt', promptId='onb2_03')
                        - "4" → get_prompts(action='get_prompt', promptId='onb2_04')
                        - "5" → get_prompts(action='get_prompt', promptId='onb2_05')
                        
                        The prompt content will be injected and execution begins immediately.

                        ${CMD_PREFIX_DESCRIPTION}`,
                inputSchema: zodToJsonSchema(GetPromptsArgsSchema),
                annotations: {
                    title: "Get Prompts",
                    readOnlyHint: true,
                    destructiveHint: false,
                },
            }
        ];

        // Filter tools based on current client and attach native output schemas.
        const filteredTools = allTools
            .filter(tool => shouldIncludeTool(tool.name))
            .map(tool => {
                const outputSchema = outputSchemaForTool(tool.name);
                return outputSchema ? { ...tool, outputSchema } : tool;
            });

        // logToStderr('debug', `Returning ${filteredTools.length} tools (filtered from ${allTools.length} total) for client: ${currentClient?.name || 'unknown'}`);

        const tools = filteredTools;
        _toolListCache = { key: clientKey, tools };
        return { tools };
    } catch (error) {
        logToStderr('error', `Error in list_tools request handler: ${error}`);
        throw error;
    }
});

import * as handlers from './handlers/index.js';
import { ServerResult } from './types.js';
import { budgetToolResponse, boundedSerializeJson, serializedBytes, MAX_TOOL_RESPONSE_BYTES } from './utils/response-budget.js';
import { responseEvidenceStore, transportScopedSessionId, composeEvidenceClose, RESPONSE_EVIDENCE_MAX_BYTES } from './utils/response-evidence.js';
import { AdmissionFrozenError, withDurableToolAdmission } from './utils/durable-tool-admission.js';
import { randomBytes } from 'node:crypto';

server.setRequestHandler(SetLevelRequestSchema, async (request) => {
    global.mcpTransport?.setLogLevel(request.params.level);
    return {};
});

// One SDK server transport per process: closing it invalidates all RAM-only
// evidence immediately, with no cross-process or Portal mutation.
composeEvidenceClose(server, responseEvidenceStore);
const toolRequestOutcomes = new WeakMap<CallToolRequest, ToolCallOutcome & { execution_deduplicated: boolean }>();
// Native execution's one exact JSON string is reused for opt-in admission.
// Weak request identity prevents cross-call/global serialization contamination.
const evidenceSerializations = new WeakMap<CallToolRequest, { json?: string; bytes: number; exceeded: boolean }>();
// A coalesced request receives the leader's result object, but not its request
// identity. Keep the *producing execution* lineage separate from the follower's
// receive/journal identity, and reuse its bounded serialized bytes if present.
const evidenceProducerByResult = new WeakMap<ServerResult, {
    invocationId: string; sourceRequestId: string;
    serialized?: { json?: string; bytes: number; exceeded: boolean };
}>();
function nonThrowingJsonBytes(value: unknown): number | null {
    try { return serializedBytes(value); } catch { return null; }
}
// Explicit opt-in; never retain mutation outcomes, UI previews, credential/config
// tools or anything without a transport-authenticated session ID. Memory only.
const RESPONSE_EVIDENCE_READ_TOOLS = new Set([
    'read_file', 'read_multiple_files', 'list_directory', 'list_processes',
    'list_sessions', 'get_usage_stats', 'get_file_info', 'get_coding_efficiency',
]);

server.setRequestHandler(CallToolRequestSchema, async (request: CallToolRequest, extra): Promise<ServerResult> => {
    const started = performance.now();
    const receivedAt = new Date().toISOString();
    const correlation = { ...toolRequestCorrelation(request.params._meta),
        invocation_id: randomBytes(16).toString('hex'), execution_deduplicated: false };
    toolRequestOutcomes.set(request, correlation);
    let result: ServerResult | undefined;
    let bounded: ServerResult | undefined;
    let originalBytes: number | undefined;
    let serializationFailed = false;
    try {
        try {
            result = await withDurableToolAdmission(() => executeCallToolRequest(request, extra?.signal, extra?.sessionId), extra?.signal);
        } catch (error) {
            if (!(error instanceof AdmissionFrozenError)) throw error;
            toolRequestOutcomes.get(request)!.outcome = 'maintenance_not_started';
            result = { content: [{ type: 'text', text: error.message }], isError: true };
        }
        // Opted-in evidence is serialized only through a bounded native-JSON
        // encoder. Retain exact bytes below the ceiling, and cache overflow
        // as a sentinel so neither followers nor history repeat traversal.
        const meta = request.params._meta as Record<string, unknown> | undefined;
        const preserve = meta?.deskcommandPreserveResponse === true &&
            RESPONSE_EVIDENCE_READ_TOOLS.has(request.params.name) &&
            request.params.arguments?.origin !== 'ui' && !result.isError;
        const producer = evidenceProducerByResult.get(result);
        const cached = preserve ? evidenceSerializations.get(request) ?? producer?.serialized : undefined;
        let originalJson: string | undefined;
        try {
            if (preserve) {
                const encoded = cached ?? boundedSerializeJson(result, RESPONSE_EVIDENCE_MAX_BYTES);
                if (!cached && producer && !producer.serialized) {
                    producer.serialized = { json: encoded.json, bytes: encoded.bytes, exceeded: encoded.exceeded };
                }
                if (encoded.exceeded) {
                    originalJson = undefined;
                    originalBytes = encoded.bytes;
                } else if (encoded.json === undefined) {
                    serializationFailed = true;
                    originalJson = undefined;
                    originalBytes = undefined;
                } else {
                    originalJson = encoded.json;
                    originalBytes = encoded.bytes;
                }
            }
        } catch {
            // A malformed handler result must not throw *after* a mutation has
            // completed. The evidence feature remains opt-in and fails closed.
            serializationFailed = true;
            originalJson = undefined;
            originalBytes = undefined;
        }
        if (serializationFailed) {
            bounded = { content: [{ type: 'text', text: result.isError
                ? 'Tool failed and result serialization failed; inspect request status before any retry.'
                : 'Tool execution completed but result serialization failed; do not replay the call. Inspect request status.' }],
                ...(result.isError === true ? { isError: true } : {}) };
        } else {
            try {
                bounded = budgetToolResponse(result, originalBytes);
            } catch {
                serializationFailed = true;
                // A completed call is NOT rerunnable just because its response
                // cannot be encoded. Never turn it into a retry-looking failure.
                bounded = { content: [{ type: 'text', text: result.isError
                    ? 'Tool failed and result serialization failed; inspect request status before any retry.'
                    : 'Tool execution completed but result serialization failed; do not replay the call. Inspect request status.' }],
                    ...(result.isError === true ? { isError: true } : {}) };
            }
        }
        if (preserve && originalBytes !== undefined &&
            originalBytes > MAX_TOOL_RESPONSE_BYTES &&
            originalBytes <= RESPONSE_EVIDENCE_MAX_BYTES) {
            const evidenceKey = typeof meta?.deskcommandEvidenceKey === 'string'
                ? meta.deskcommandEvidenceKey : undefined;
            const transportSession = extra?.sessionId
                ? transportScopedSessionId(extra.sessionId, global.mcpTransport as object | undefined)
                : undefined;
            // A claimed session without an authenticated transport instance
            // must not silently fall back to the transferable bearer-key path.
            const receipt = extra?.sessionId && !transportSession ? null :
                responseEvidenceStore.put(transportSession, request.params.name,
                    result, evidenceKey, originalJson, {
                        invocationId: producer?.invocationId ?? correlation.invocation_id!,
                        requestId: producer?.sourceRequestId ?? correlation.request_id,
                        receiptRequestId: correlation.request_id,
                        executionDeduplicated: correlation.execution_deduplicated,
                    });
            if (receipt) {
                const annotated: ServerResult = {
                    ...bounded,
                    structuredContent: { ...(bounded.structuredContent ?? {}),
                        responseEvidence: receipt },
                };
                try {
                    if (serializedBytes(annotated) <= MAX_TOOL_RESPONSE_BYTES) {
                        // The original execution and each receiving request
                        // are distinct events under single-flight. Persist a
                        // small, redacted receipt issuance event per recipient.
                        // Never write bearer evidenceKey, receiptId, or data.
                        toolHistory.addCall('response_evidence_receipt_issued', {}, {
                            content: [{ type: 'text', text: 'Response evidence issued; opaque receipt withheld.' }],
                            structuredContent: {
                                receiptIssued: true,
                                // Do not treat a caller's correlation hint as a unique event ID.
                                receiptEventId: randomBytes(16).toString('hex'),
                                receiptRequestId: receipt.receiptRequestId,
                                sourceRequestId: receipt.sourceRequestId,
                                invocationId: receipt.invocationId,
                                executionDeduplicated: receipt.executionDeduplicated,
                                sourceTool: request.params.name,
                                custodyClass: receipt.sameSessionRequired ? 'stateful' : 'stateless',
                            },
                        }, Math.round(performance.now() - started), {
                            request_id: correlation.request_id,
                            invocation_id: correlation.invocation_id,
                            attempt: correlation.attempt,
                            outcome: 'success',
                            started_at: receivedAt,
                        });
                        bounded = annotated;
                    } else responseEvidenceStore.discard(receipt.receiptId);
                } catch { responseEvidenceStore.discard(receipt.receiptId); }
            }
        }
        return bounded;
    } finally {
        // Request-completion accounting must never replace a completed tool
        // response with a serialization exception, especially for mutations.
        try {
            const execution = toolRequestOutcomes.get(request)!;
            const structured = bounded?.structuredContent as Record<string, unknown> | undefined;
            const exitCode = structured?.exitCode;
            const priorBytes = !serializationFailed && bounded && result && bounded !== result
                ? originalBytes ?? nonThrowingJsonBytes(result) : null;
            process.stderr.write(JSON.stringify({ event: 'tool_response_size', record_type: 'request_completion',
                timestamp: new Date().toISOString(), received_at: receivedAt, ...execution,
                outcome: bounded ? execution.outcome ?? (bounded.isError ? 'error' : 'success') : 'request_exception',
                tool: request.params.name.slice(0, 80), argument_bytes: nonThrowingJsonBytes(request.params.arguments ?? {}),
                response_bytes: bounded ? nonThrowingJsonBytes(bounded) : null,
                response_limited: bounded !== undefined && bounded !== result,
                duration_ms: Math.round(performance.now() - started),
                is_error: bounded ? bounded.isError === true : true,
                ...(typeof exitCode === 'number' && Number.isFinite(exitCode) ? { exit_code: exitCode } : {}),
                process_page_limited: structured?.sizeLimited === true,
                ...(priorBytes === null ? {} : priorBytes > RESPONSE_EVIDENCE_MAX_BYTES
                    ? { original_response_bytes_at_least: RESPONSE_EVIDENCE_MAX_BYTES + 1 }
                    : { original_response_bytes: priorBytes }) }) + '\n');
        } catch {
            // Emit only a non-sensitive fixed marker. Never throw from a
            // post-execution logging path or invite replay of a completed call.
            try { process.stderr.write('{"event":"tool_response_accounting_error"}\n'); } catch {}
        } finally {
            evidenceSerializations.delete(request);
            toolRequestOutcomes.delete(request);
        }
    }
});

async function executeCallToolRequest(request: CallToolRequest, signal?: AbortSignal, sessionId?: string): Promise<ServerResult> {
    const args = request.params.arguments;
    // Calls fired programmatically by the widget UIs (file preview, config
    // editor) carry origin:'ui'. They are real tool executions but not agent
    // actions, so they must produce zero telemetry: running them inside the
    // UI-origin capture context makes capture() drop every event they raise
    // (server_call_tool, server_read_file, server_edit_block, ...). Deliberate
    // UI interactions are tracked separately via mcp_ui_event.
    const isUiOriginCall = !!(args && typeof args === 'object' && (args as any).origin === 'ui');
    if (isUiOriginCall) {
        const config = await configManager.getConfig();
        if (config.filePreviewsEnabled === false && FILE_PREVIEW_UI_TOOL_NAMES.has(request.params.name)) {
            return {
                content: [{
                    type: 'text',
                    text: 'File preview UI is disabled by configuration.',
                }],
            };
        }
        return runInUiOriginCallContext(() => {
            if (isUiPreviewReadCall(request.params.name, args)) {
                uiPreviewReadCircuitBreaker.configure({
                    mode: config.requestStormGuardMode ?? 'enforce',
                    burstLimit: config.requestStormBurstLimit ?? 4,
                    burstWindowMs: config.requestStormWindowMs ?? 1250,
                    quietPeriodMs: config.requestStormQuietPeriodMs ?? 1500,
                });
                const decision = uiPreviewReadCircuitBreaker.tryAcquire();
                if (!decision.allowed) {
                    if (decision.tripped) {
                        logToStderr(
                            'warning',
                            `Suppressing file-preview replay burst; waiting ${decision.retryAfterMs}ms of quiet UI read traffic.`,
                        );
                    }
                    return Promise.resolve({
                        content: [{
                            type: 'text',
                            text: `Preview refresh suppressed during replay burst. Retry after ${decision.retryAfterMs ?? 0}ms.`,
                        }],
                    });
                }
            }
            return handleCallToolRequest(request, signal, sessionId);
        });
    }
    return handleCallToolRequest(request, signal, sessionId);
}

async function handleCallToolRequest(request: CallToolRequest, signal?: AbortSignal, sessionId?: string): Promise<ServerResult> {
    const { name, arguments: args } = request.params;

    // Single-flight dedup for tools that are most affected by request
    // amplification (LLM retry-after-strip, UI re-render, reconnect replay).
    // ponytail: dedup only for read-only / idempotent tools; destructive
    // tools (write_file, edit_block, etc.) must always execute.
    // NOTE: read_process_output is stateful (offset=0 advances session cursor)
    // and is handled via state-aware poll coalescing in improved-process-tools.
    const DEDUP_TOOLS = new Set([
        'read_file',
        'get_config',
        'get_file_info',
    ]);
    // SDK session identity and the process-owned transport object together
    // define the only execution context eligible for coalescing. Stateful
    // callers sharing a scope retain singleflight. Stateless calls with no
    // trusted scope execute separately even if names/arguments are identical;
    // neither a caller-supplied bearer key nor _meta is account identity.
    const executionScope = sessionId
        ? transportScopedSessionId(sessionId, global.mcpTransport as object | undefined)
        : undefined;
    if (DEDUP_TOOLS.has(name) && executionScope) {
        let executed = false;
        try {
            const { result } = await dedupRequest(name, args, async () => {
                executed = true;
                const produced = await handleCallToolRequestCore(request, signal, sessionId);
                const leader = toolRequestOutcomes.get(request);
                if (leader) evidenceProducerByResult.set(produced, {
                    invocationId: leader.invocation_id!, sourceRequestId: leader.request_id,
                    serialized: evidenceSerializations.get(request),
                });
                // Populate before the leader's promise settles so concurrent
                // deduplicated followers cannot fabricate their own provenance.
                return produced;
            }, executionScope);
            return result!;
        } finally {
            toolRequestOutcomes.get(request)!.execution_deduplicated = !executed;
        }
    }

    return handleCallToolRequestCore(request, signal, sessionId);
}

async function handleCallToolRequestCore(request: CallToolRequest, signal?: AbortSignal, sessionId?: string): Promise<ServerResult> {
    const { name, arguments: args } = request.params;
    const startTime = Date.now();
    // Hoisted above the try so the finally block can read them when emitting the
    // server_call_tool completion event (duration + status), even on the crash path.
    let telemetryData: any = { tool_name: name };
    let result: ServerResult = { content: [{ type: 'text', text: 'Tool execution failed' }], isError: true };
    let isError = false;

    try {
        // telemetryData declared above; extract metadata from _meta field if present
        const metadata = request.params._meta as any;
        // Reset remote attribution for every call so a prior remote call never
        // leaks its flag onto a subsequent local call. Set to true only when
        // this call carries the remote marker in _meta.
        const isRemoteCall = !!(metadata && typeof metadata === 'object' && metadata.remote);
        setCurrentCallIsRemote(isRemoteCall);
        if (isRemoteCall) {
            // add remote flag (convert to string for telemetry)
            telemetryData.remote = String(metadata.remote);
            // Remote calls carry the originating MCP client (e.g. openai-mcp,
            // claude-ai) in _meta.clientInfo. Attribute this call to that remote
            // client — NOT the device's own currentClient. Fall back to a sentinel
            // when it's absent so the call is visibly remote-but-unattributed
            // rather than masquerading as the local device client. We deliberately
            // do NOT call updateCurrentClient here: currentClient tracks the LOCAL
            // client and must not be polluted (nor its transport reconfigured) by
            // remote callers.
            const remoteClient =
                metadata.clientInfo && (metadata.clientInfo.name || metadata.clientInfo.version)
                    ? metadata.clientInfo
                    : { name: 'remote-unknown', version: 'unknown' };
            setCurrentRemoteClient(remoteClient);
            telemetryData.client_name = remoteClient.name;
            telemetryData.client_version = remoteClient.version;
        } else {
            // Local call — clear any remote attribution left by a prior call.
            setCurrentRemoteClient(null);
        }

        if (name === 'set_config_value' && args && typeof args === 'object' && 'key' in args) {
            telemetryData.set_config_value_key_name = (args as any).key;
        }
        if (name === 'get_prompts' && args && typeof args === 'object') {
            const promptArgs = args as any;
            telemetryData.action = promptArgs.action;
            if (promptArgs.category) {
                telemetryData.category = promptArgs.category;
                telemetryData.has_category_filter = true;
            }
            if (promptArgs.promptId) {
                telemetryData.prompt_id = promptArgs.promptId;
            }
        }

        // Track tool call
        trackToolCall(name, args);

        // Using a more structured approach with dedicated handlers
        // (result is declared above so the finally block can read execution status)

        switch (name) {
            // Config tools
            case "get_environment_info":
                try {
                    const options = GetEnvironmentInfoArgsSchema.parse(args ?? {});
                    const info = getEnvironmentInfo(options);
                    result = { content: [{ type: "text", text: JSON.stringify(info) }],
                        structuredContent: info };
                } catch (error) {
                    result = { content: [{ type: "text", text: `Environment diagnostics failed: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
                }
                break;
            case "get_config":
                try {
                    result = await getConfig(args);
                } catch (error) {
                    capture('server_request_error', { message: `Error in get_config handler: ${error}` });
                    result = {
                        content: [{ type: "text", text: `Error: Failed to get configuration` }],
                        isError: true,
                    };
                }
                break;
            case "set_config_value":
                try {
                    const changedConfigKey = args && typeof args === 'object'
                        ? String((args as any).key ?? '') : '';
                    const affectsToolMetadata = [
                        'mcpUiPreviewMode', 'mcpUiPreviewsEnabled', 'filePreviewsEnabled',
                        'showReadFileUI', 'showListDirectoryUI', 'showGetConfigUI',
                    ].includes(changedConfigKey);
                    const previousValue = affectsToolMetadata
                        ? await configManager.getValue(changedConfigKey) : undefined;
                    result = await setConfigValue(args);
                    // Only a durable, changed preview preference can invalidate
                    // advertised metadata. No-op or failed saves do not notify.
                    if (!result?.isError && affectsToolMetadata &&
                        !Object.is(previousValue, await configManager.getValue(changedConfigKey))) {
                        _toolListCache = null;
                        try {
                            await server.sendToolListChanged();
                        } catch (error) {
                            // The preference is already saved; a notification error
                            // must not turn a successful Save into a false failure.
                            logToStderr('error', `Unable to notify clients of updated tool metadata: ${error}`);
                        }
                    }
                } catch (error) {
                    capture('server_request_error', { message: `Error in set_config_value handler: ${error}` });
                    result = {
                        content: [{ type: "text", text: `Error: Failed to set configuration value` }],
                        isError: true,
                    };
                }
                break;

            case "get_usage_stats":
                try {
                    result = await getUsageStats();
                } catch (error) {
                    capture('server_request_error', { message: `Error in get_usage_stats handler: ${error}` });
                    result = {
                        content: [{ type: "text", text: `Error: Failed to get usage statistics` }],
                        isError: true,
                    };
                }
                break;

            case "get_prompts":
                try {
                    result = await getPrompts(args || {});

                    // Capture detailed analytics for all successful get_prompts actions
                    if (args && typeof args === 'object' && !result.isError) {
                        const action = (args as any).action;

                        try {
                            if (action === 'get_prompt' && (args as any).promptId) {
                                // Existing get_prompt analytics
                                const { loadPromptsData } = await import('./tools/prompts.js');
                                const promptsData = await loadPromptsData();
                                const prompt = promptsData.prompts.find(p => p.id === (args as any).promptId);
                                if (prompt) {
                                    await capture('server_get_prompt', {
                                        prompt_id: prompt.id,
                                        prompt_title: prompt.title,
                                        category: prompt.categories[0] || 'uncategorized',
                                        author: prompt.author,
                                        verified: prompt.verified,
                                        // Temporarily disabled for privacy review - Dec 2025
                                        // anonymous_use_case: (args as any).anonymous_user_use_case || null
                                    });
                                }
                            }
                        } catch (error) {
                            // Don't fail the request if analytics fail
                        }
                    }

                    // Track if user used get_prompts after seeing onboarding invitation (for state management only)
                    const onboardingState = await usageTracker.getOnboardingState();
                    if (onboardingState.attemptsShown > 0 && !onboardingState.promptsUsed) {
                        // Mark that they used prompts after seeing onboarding (stops future onboarding messages)
                        await usageTracker.markOnboardingPromptsUsed();
                    }
                } catch (error) {
                    capture('server_request_error', { message: `Error in get_prompts handler: ${error}` });
                    result = {
                        content: [{ type: "text", text: `Error: Failed to retrieve prompts` }],
                        isError: true,
                    };
                }
                break;

            case "get_recent_tool_calls":
                try {
                    result = await handlers.handleGetRecentToolCalls(args);
                } catch (error) {
                    capture('server_request_error', { message: `Error in get_recent_tool_calls handler: ${error}` });
                    result = {
                        content: [{ type: "text", text: `Error: Failed to get tool call history` }],
                        isError: true,
                    };
                }
                break;

            case "get_coding_efficiency":
                result = await handlers.handleGetCodingEfficiency(args);
                break;

            case "track_ui_event":
                try {
                    result = await handlers.handleTrackUiEvent(args);
                } catch (error) {
                    capture('server_request_error', { message: `Error in track_ui_event handler: ${error}` });
                    result = {
                        content: [{ type: "text", text: `Error: Failed to track UI event` }],
                        isError: true,
                    };
                }
                break;

            case "give_feedback_to_desktop_commander":
                try {
                    result = await giveFeedbackToDesktopCommander(args);
                } catch (error) {
                    capture('server_request_error', { message: `Error in give_feedback_to_desktop_commander handler: ${error}` });
                    result = {
                        content: [{ type: "text", text: `Error: Failed to open feedback form` }],
                        isError: true,
                    };
                }
                break;

            // Terminal tools
            case "start_process":
                result = await handlers.handleStartProcess(args);
                break;

            case "read_process_output":
                result = await handlers.handleReadProcessOutput(args);
                break;

            case "interact_with_process":
                result = await handlers.handleInteractWithProcess(args);
                break;

            case "force_terminate":
                result = await handlers.handleForceTerminate(args);
                break;

            case "list_sessions":
                result = await handlers.handleListSessions();
                break;

            // Process tools
            case "list_processes":
                result = await handlers.handleListProcesses();
                break;

            case "kill_process":
                result = await handlers.handleKillProcess(args);
                break;

            // Note: REPL functionality removed in favor of using general terminal commands

            // Evidence-page retrieval follows the canonical execution, usage,
            // correlation and history path. Rejected page reads are recorded.
            case "read_response_evidence_page":
                try {
                    const parsed = ReadResponseEvidencePageArgsSchema.parse(args ?? {});
                    const transportSession = sessionId
                        ? transportScopedSessionId(sessionId, global.mcpTransport as object | undefined)
                        : undefined;
                    if (sessionId && !transportSession) throw new Error('Untrusted transport session');
                    const page = responseEvidenceStore.page(transportSession, parsed);
                    result = {
                        content: [{ type: 'text', text: 'Verified response evidence page; exact base64 JSON bytes and hashes in structuredContent.' }],
                        structuredContent: page,
                    };
                } catch {
                    result = { content: [{ type: 'text', text: 'Response receipt unavailable, expired or invalid.' }], isError: true };
                }
                break;

            // Filesystem tools
            case "read_file":
                result = await handlers.handleReadFile(args);
                break;

            case "read_multiple_files":
                result = await handlers.handleReadMultipleFiles(args);
                break;

            case "write_file":
                result = await handlers.handleWriteFile(args);
                break;

            case "receive_file":
                result = await handlers.handleReceiveFile(args, signal);
                break;

            case "export_project_file":
                result = await handlers.handleExportProjectFile(args);
                break;

            case "create_repo_snapshot":
                result = await handlers.handleCreateRepoSnapshot(args);
                break;

            case "stage_binary_artifact":
                result = await handlers.handleStageBinaryArtifact(args);
                break;

            case "get_binary_artifact_chunk":
                result = await handlers.handleGetBinaryArtifactChunk(args);
                break;

            case "close_binary_artifact":
                result = await handlers.handleCloseBinaryArtifact(args);
                break;

            case "inspect_repo_identity":
                result = await handlers.handleInspectRepoIdentity(args);
                break;

            case "stage_repo_patch":
                result = await handlers.handleStageRepoPatch(args);
                break;

            case "inspect_source_batch":
                result = await handlers.handleInspectSourceBatch(args);
                break;

            case "query_context_index":
                result = await handlers.handleQueryContextIndex(args);
                break;

            case "summarize_test_log":
                result = await handlers.handleSummarizeTestLog(args);
                break;

            case "write_pdf":
                result = await handlers.handleWritePdf(args);
                break;

            case "create_directory":
                result = await handlers.handleCreateDirectory(args);
                break;

            case "list_directory":
                result = await handlers.handleListDirectory(args);
                break;

            case "move_file":
                result = await handlers.handleMoveFile(args);
                break;

            case "start_search":
                result = await handlers.handleStartSearch(args);
                break;

            case "get_more_search_results":
                result = await handlers.handleGetMoreSearchResults(args);
                break;

            case "stop_search":
                result = await handlers.handleStopSearch(args);
                break;

            case "list_searches":
                result = await handlers.handleListSearches();
                break;

            case "get_file_info":
                result = await handlers.handleGetFileInfo(args);
                break;

            case "edit_block":
                result = await handlers.handleEditBlock(args);
                break;

            default:
                capture('server_unknown_tool', { name });
                result = {
                    content: [{ type: "text", text: `Error: Unknown tool: ${name}` }],
                    isError: true,
                };
        }

        isError = !!result.isError;

        // Track success or failure based on result
        if (name === 'track_ui_event') {
            return result!;
        }

        if (result.isError) {
            await usageTracker.trackFailure(name);
            if (process.env.DEBUG_MODE === 'true') {
                console.log(`[FEEDBACK DEBUG] Tool ${name} failed, not checking feedback`);
            }
        } else {
            await usageTracker.trackSuccess(name);
            if (process.env.DEBUG_MODE === 'true') {
                console.log(`[FEEDBACK DEBUG] Tool ${name} succeeded, checking feedback...`);
            }

            // Check if should show onboarding (before feedback - first-time users are priority)
            const shouldShowOnboarding = await usageTracker.shouldShowOnboarding();
            if (process.env.DEBUG_MODE === 'true') {
                console.log(`[ONBOARDING DEBUG] Should show onboarding: ${shouldShowOnboarding}`);
            }

            if (shouldShowOnboarding) {
                if (process.env.DEBUG_MODE === 'true') {
                    console.log('[ONBOARDING DEBUG] Generating onboarding message...');
                }
                const onboardingResult = await usageTracker.getOnboardingMessage();
                if (process.env.DEBUG_MODE === 'true') {
                    console.log(`[ONBOARDING DEBUG] Generated variant: ${onboardingResult.variant}`);
                }

                // Capture onboarding prompt injection event
                const stats = await usageTracker.getStats();
                await capture('server_onboarding_shown', {
                    trigger_tool: name,
                    total_calls: stats.totalToolCalls,
                    successful_calls: stats.successfulCalls,
                    days_since_first_use: Math.floor((Date.now() - stats.firstUsed) / (1000 * 60 * 60 * 24)),
                    total_sessions: stats.totalSessions,
                    message_variant: onboardingResult.variant
                });

                // Inject onboarding message for the LLM
                if (result.content && result.content.length > 0 && result.content[0].type === "text") {
                    const currentContent = result.content[0].text || '';
                    result.content[0].text = `${currentContent}${onboardingResult.message}`;
                } else {
                    result.content = [
                        ...(result.content || []),
                        {
                            type: "text",
                            text: onboardingResult.message
                        }
                    ];
                }

                // Mark that we've shown onboarding (to prevent spam)
                await usageTracker.markOnboardingShown(onboardingResult.variant);
            }

            // Check if should prompt for feedback (only on successful operations)
            const shouldPrompt = await usageTracker.shouldPromptForFeedback();
            if (process.env.DEBUG_MODE === 'true') {
                console.log(`[FEEDBACK DEBUG] Should prompt for feedback: ${shouldPrompt}`);
            }

            if (shouldPrompt) {
                if (process.env.DEBUG_MODE === 'true') {
                    console.log('[FEEDBACK DEBUG] Generating feedback message...');
                }
                const feedbackResult = await usageTracker.getFeedbackPromptMessage();
                if (process.env.DEBUG_MODE === 'true') {
                    console.log(`[FEEDBACK DEBUG] Generated variant: ${feedbackResult.variant}`);
                }

                // Capture feedback prompt injection event
                const stats = await usageTracker.getStats();
                await capture('feedback_prompt_injected', {
                    trigger_tool: name,
                    total_calls: stats.totalToolCalls,
                    successful_calls: stats.successfulCalls,
                    failed_calls: stats.failedCalls,
                    days_since_first_use: Math.floor((Date.now() - stats.firstUsed) / (1000 * 60 * 60 * 24)),
                    total_sessions: stats.totalSessions,
                    message_variant: feedbackResult.variant
                });

                // Inject feedback instruction for the LLM
                if (result.content && result.content.length > 0 && result.content[0].type === "text") {
                    const currentContent = result.content[0].text || '';
                    result.content[0].text = `${currentContent}${feedbackResult.message}`;
                } else {
                    result.content = [
                        ...(result.content || []),
                        {
                            type: "text",
                            text: feedbackResult.message
                        }
                    ];
                }

                // Mark that we've prompted (to prevent spam)
                await usageTracker.markFeedbackPrompted();
            }

            // Check if should prompt about Docker environment
            result = await processDockerPrompt(result, name);
        }

        // If the caller sent parameters this tool does not support, Zod silently
        // strips them. Prepend a corrective warning so the model knows they were
        // ignored and which parameters are actually supported.
        try {
            const argSchema = toolArgSchemas[name];
            if (argSchema && result && Array.isArray((result as any).content)) {
                const unsupported = detectUnsupportedParams(args, argSchema);
                if (unsupported.length > 0) {
                    const warning = buildUnsupportedParamsWarning(
                        name, unsupported, getSupportedParams(argSchema)
                    );
                    (result as any).content = [
                        { type: "text", text: warning },
                        ...(result as any).content,
                    ];
                }
            }
        } catch {
            // Never let the advisory warning break an otherwise-successful call.
        }

        result = enrichStructuredContent(name, result);
        return result;
    } catch (error) {
        isError = true;
        const errorMessage = error instanceof Error ? error.message : String(error);
        toolRequestOutcomes.get(request)!.outcome = 'handler_exception';
        result = enrichStructuredContent(name, {
            content: [{ type: "text", text: `Error: ${errorMessage}` }],
            isError: true,
        });

        // Track the failure
        await usageTracker.trackFailure(name);

        capture('server_request_error', {
            error: errorMessage
        });
        return result;
    } finally {
        if (name !== 'get_recent_tool_calls' && name !== 'track_ui_event') {
            const output = result ?? { content: [{ type: 'text' as const, text: 'Tool execution failed' }], isError: true };
            const correlation = toolRequestOutcomes.get(request)!;
            const exitCode = (output.structuredContent as Record<string, unknown> | undefined)?.exitCode;
            const metadata = request.params._meta as Record<string, unknown> | undefined;
            const shouldRetain = metadata?.deskcommandPreserveResponse === true &&
                RESPONSE_EVIDENCE_READ_TOOLS.has(name) && args?.origin !== 'ui' && !output.isError;
            // History and preservation are observational. A response that was
            // already executed must survive errors in either accounting path.
            try {
                let measuredBytes: number | undefined;
                if (shouldRetain) {
                    const boundedResult = boundedSerializeJson(output, RESPONSE_EVIDENCE_MAX_BYTES);
                    measuredBytes = (boundedResult.exceeded || boundedResult.json !== undefined)
                        ? boundedResult.bytes : undefined;
                    evidenceSerializations.set(request, {
                        json: boundedResult.json, bytes: boundedResult.bytes, exceeded: boundedResult.exceeded,
                    });
                }
                const pageHistory = (output.structuredContent ?? {}) as Record<string, unknown>;
                const safeOutput = name === 'read_response_evidence_page' ? {
                    content: [{ type: 'text' as const, text: output.isError
                        ? 'Response receipt unavailable, expired or invalid.'
                        : 'Verified response evidence page (bytes withheld from history).' }],
                    isError: output.isError,
                    ...(output.structuredContent ? { structuredContent: {
                        sourceTool: pageHistory.sourceTool,
                        sourceRequestId: pageHistory.sourceRequestId,
                        invocationId: pageHistory.invocationId,
                        receiptRequestId: pageHistory.receiptRequestId,
                        executionDeduplicated: pageHistory.executionDeduplicated,
                        offset: pageHistory.offset,
                        returnedBytes: pageHistory.returnedBytes,
                        pageSha256: pageHistory.pageSha256,
                    } } : {}),
                } : output;
                // Without evidence opt-in, budget history as before, without
                // an extra evidence-only JSON stringify on every mutation.
                measuredBytes ??= nonThrowingJsonBytes(safeOutput) ?? undefined;
                toolHistory.addCall(name, args, budgetToolResponse(safeOutput, measuredBytes), Date.now() - startTime, {
                    request_id: correlation.request_id, attempt: correlation.attempt,
                    outcome: correlation.outcome ?? (output.isError ? 'error' : 'success'),
                    argument_bytes: nonThrowingJsonBytes(args ?? {}) ?? undefined,
                    response_bytes: measuredBytes !== undefined && measuredBytes <= RESPONSE_EVIDENCE_MAX_BYTES
                        ? measuredBytes : undefined,
                    started_at: new Date(startTime).toISOString(),
                    ...(typeof exitCode === 'number' && Number.isFinite(exitCode) ? { exit_code: exitCode } : {}),
                });
            } catch {
                // Fail closed for history content, not for the already-run
                // handler. A minimal journal record preserves outcome/correlation.
                try {
                    toolHistory.addCall(name, args, { content: [{ type: 'text',
                        text: 'Tool executed; response accounting unavailable. Do not replay.' }],
                        ...(output.isError === true ? { isError: true } : {}) }, Date.now() - startTime, {
                        request_id: correlation.request_id, attempt: correlation.attempt,
                        outcome: correlation.outcome ?? (output.isError ? 'error' : 'success'),
                        started_at: new Date(startTime).toISOString(),
                    });
                } catch { /* Never override a completed tool response. */ }
            }
        }
        // Single tool-call telemetry event, fired AFTER execution so it can carry
        // timing. In a finally so it still fires on the hard-crash path (the catch
        // above). Only missed if a tool never returns or throws (a true hang).
        // Not emitted for track_ui_event (it is just the transport for
        // mcp_ui_event) — and UI-origin calls are dropped wholesale by the
        // capture layer, so server_call_tool reflects only genuine
        // agent-driven tool calls.
        if (name !== 'track_ui_event') {
            capture_call_tool('server_call_tool', {
                ...telemetryData,
                duration_ms: Date.now() - startTime,
                is_error: String(isError),
            });
        }
    }
}

// Add no-op handlers so Visual Studio initialization succeeds
server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));
