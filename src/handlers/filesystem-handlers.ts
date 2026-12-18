import {
    readFile,
    readMultipleFiles,
    writeFile,
    createDirectory,
    listDirectory,
    moveFile,
    getFileInfo,
    validatePath,
    writePdf,
    getDefaultEditorMetadata,
    type FileResult,
    type MultiFileResult
} from '../tools/filesystem.js';
import type { ReadOptions } from '../utils/files/base.js';
import { TextFileHandler } from '../utils/files/text.js';

import { ServerResult } from '../types.js';
import { withTimeout } from '../utils/withTimeout.js';
import { createErrorResponse } from '../error-handlers.js';
import { MAX_TOOL_RESPONSE_BYTES, serializedBytes } from '../utils/response-budget.js';
import { configManager } from '../config-manager.js';
import {
    DEFAULT_SENSITIVE_PROJECT_FILE_ALLOWED_PATTERNS,
    DEFAULT_SENSITIVE_PROJECT_FILE_POLICY,
    evaluateSensitiveProjectFileAccess,
} from '../sensitive-project-file-policy.js';

import {
    ReadFileArgsSchema,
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
    ContextIndexArgsSchema,
    SummarizeTestLogArgsSchema,
    CreateDirectoryArgsSchema,
    ListDirectoryArgsSchema,
    MoveFileArgsSchema,
    GetFileInfoArgsSchema,
    WritePdfArgsSchema
} from '../tools/schemas.js';
import path from 'path';
import os from 'os';
import { createHash } from 'crypto';
import { writeFile as writeBinaryFile } from 'node:fs/promises';
import { downloadReceivedFile } from '../utils/receive-download.js';
import { createRepoSnapshot } from '../utils/repo-snapshot.js';
import { inspectRepoIdentity, stageRepoPatch } from '../utils/repo-coding-transaction.js';
import { inspectSourceBatch, summarizeTestLog } from '../utils/coding-inspection.js';
import { queryContextIndex } from '../utils/context-intelligence.js';
import { retainNativeSnapshotBytes, releaseNativeSnapshot, readNativeSnapshot } from '../utils/native-snapshot-resource.js';
import { isVibeClient } from '../utils/client-capabilities.js';
import {
    stageBinaryArtifact, getBinaryArtifactChunk, closeBinaryArtifact,
} from '../utils/disk-backed-transfer.js';
import { resolvePreviewFileType } from '../ui/file-preview/shared/preview-file-types.js';

/**
 * Expand home directory (~) in a file path
 */
function expandHome(filePath: string): string {
    if (filePath === '~' || filePath.startsWith('~/') || filePath.startsWith(`~${path.sep}`)) {
        return path.join(os.homedir(), filePath.slice(1));
    }
    return filePath;
}

/**
 * Resolve a file path to an absolute path for use in structured content.
 * This ensures "Open in folder" always has a valid absolute path.
 */
export function resolveAbsolutePath(filePath: string): string {
    const expanded = expandHome(filePath);
    return path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : path.resolve(process.cwd(), expanded);
}

export function decodeReceivedContent(content: string, encoding: 'utf8' | 'base64'): Buffer {
    if (encoding === 'utf8') {
        return Buffer.from(content, 'utf8');
    }
    // Node's base64 decoder silently tolerates malformed input. Reject it
    // before writing so an apparent successful transfer never alters bytes.
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) {
        throw new Error('Invalid base64 file content');
    }
    const bytes = Buffer.from(content, 'base64');
    if (bytes.toString('base64') !== content) {
        throw new Error('Invalid base64 file content');
    }
    return bytes;
}

function sha256Hex(content: Buffer): string {
    return createHash('sha256').update(content).digest('hex');
}

/**
 * Helper function to check if path contains an error
 */
function isErrorPath(filePath: string): boolean {
    return filePath.startsWith('__ERROR__:');
}

/**
 * Extract error message from error path
 */
function getErrorFromPath(path: string): string {
    return path.substring('__ERROR__:'.length).trim();
}

/**
 * Handle read_file command
 */
export async function handleReadFile(args: unknown): Promise<ServerResult> {
    // Backstop for the whole handler operation. The real control is the
    // 3-minute cancellable read timeout inside readFileFromDisk; this sits just
    // above it (so that one fires first, with cleanup + a useful error) but
    // still below the MCP client's ~4-minute hard cap, so we never leave the
    // client hanging on an opaque timeout.
    const HANDLER_TIMEOUT = 3.5 * 60 * 1000; // 3m30s
    // Add input validation
    if (args === null || args === undefined) {
        return createErrorResponse('No arguments provided for read_file command');
    }
    const readFileOperation = async () => {
        const parsed = ReadFileArgsSchema.parse(args);

        // Get the configuration for file read limits
        const config = await configManager.getConfig();
        if (!config) {
            return createErrorResponse('Configuration not available');
        }

        const defaultLimit = config.fileReadLineLimit ?? 1000;

        // Reject ambiguous pagination rather than silently ignoring one range.
        // Check the raw arguments: Zod supplies offset=0 for omitted offsets.
        const supplied = args as Record<string, unknown>;
        if (parsed.view_range && ('offset' in supplied || 'length' in supplied)) {
            return createErrorResponse('view_range cannot be combined with offset or length');
        }
        const offset = parsed.view_range ? parsed.view_range[0] - 1 : parsed.offset ?? 0;
        const length = parsed.view_range
            ? (parsed.view_range[1] === -1
                ? defaultLimit
                : parsed.view_range[1] - parsed.view_range[0] + 1)
            : parsed.length ?? defaultLimit;

        // The sheet goes as given: the Excel handler knows the sheet names, so it
        // decides whether "2024" is an index or a sheet named 2024
        const options: ReadOptions = {
            isUrl: parsed.isUrl,
            offset,
            length,
            sheet: parsed.sheet,
            range: parsed.range
        };

        // Resolve to absolute path for local files (not URLs) so "Open in folder" works
        const resolvedFilePath = parsed.isUrl
            ? parsed.path
            : resolveAbsolutePath(parsed.path);

        const fileResult = await readFile(parsed.path, options);

        // Handle PDF files
        if (fileResult.metadata?.isPdf) {
            const meta = fileResult.metadata;
            const author = meta?.author ? `, Author: ${meta?.author}` : "";
            const title = meta?.title ? `, Title: ${meta?.title}` : "";

            const pdfContent = fileResult.metadata?.pages?.flatMap((p: any) => [
                ...(p.images?.map((image: any) => ({
                    type: "image",
                    data: image.data,
                    mimeType: image.mimeType
                })) ?? []),
                {
                    type: "text",
                    text: `<!-- Page: ${p.pageNumber} -->\n${p.text}`,
                },
            ]) ?? [];

            return {
                content: [
                    {
                        type: "text",
                        text: `PDF file: ${parsed.path}${author}${title} (${meta?.totalPages} pages) \n`
                    },
                    ...pdfContent
                ],
                ...(parsed.origin === 'ui' ? {
                    structuredContent: {
                        fileName: path.basename(resolvedFilePath),
                        filePath: resolvedFilePath,
                        fileType: 'unsupported' as const,
                        ...await getDefaultEditorMetadata(resolvedFilePath),
                    },
                } : {}),
            };
        }

        // Handle image files
        if (fileResult.metadata?.isImage) {
            // Return the image bytes in the MCP content array so the host model can
            // actually see the image. The preview widget gets its copy from its own
            // origin:'ui' read — structuredContent stays metadata-only.
            const imageData = typeof fileResult.content === 'string'
                ? fileResult.content
                : fileResult.content.toString('base64');
            const imageSummary = `Image file: ${parsed.path} (${fileResult.mimeType})\n`;
            const imageStructuredContent = {
                fileName: path.basename(resolvedFilePath),
                filePath: resolvedFilePath,
                fileType: 'image' as const,
                ...await getDefaultEditorMetadata(resolvedFilePath),
                mimeType: fileResult.mimeType,
            };
            // Widget pull (origin: 'ui'): return the base64 in a TEXT block, never
            // an image block. An image content block makes the host inline-vision-
            // render the result, which preempts delivery of this RPC response to
            // the widget — leaving the preview stuck on "Preparing preview…" for
            // exactly the host-rendered types (png/jpeg/gif/webp). Text-only lets
            // the RPC response through so the widget can draw the <img>.
            if (parsed.origin === 'ui') {
                return {
                    content: [{ type: "text", text: imageData }],
                    structuredContent: imageStructuredContent,
                };
            }
            // Model-facing read: keep the image block so the host/model sees it.
            // No structuredContent — the widget renders from its own origin:'ui'
            // read, and nothing else consumes it.
            return {
                content: [
                    {
                        type: "text",
                        text: imageSummary
                    },
                    {
                        type: "image",
                        data: imageData,
                        mimeType: fileResult.mimeType
                    }
                ],
            };
        } else {
            // For all other files, return as text.
            // structuredContent carries only file metadata (no content duplication);
            // the widget reads text from the MCP content array (over the RPC read).
            let textContent = typeof fileResult.content === 'string'
                ? fileResult.content
                : fileResult.content.toString('utf8');
            const fileType = fileResult.metadata?.isDirectory ? 'directory' as const : resolvePreviewFileType(resolvedFilePath);
            // The directory fallback prefixes a "use list_directory instead" hint
            // for the LLM. The widget's own read (a list_directory preview pulls
            // read_file on the dir path) would render that hint as a notice — strip it.
            if (parsed.origin === 'ui' && fileType === 'directory') {
                textContent = textContent.replace(/^This is a directory, not a file\.[^\n]*\n+/, '');
            }
            return {
                content: [{ type: "text", text: textContent }],
                ...(parsed.origin === 'ui' ? {
                    structuredContent: {
                        fileName: path.basename(resolvedFilePath),
                        filePath: resolvedFilePath,
                        fileType,
                        ...await getDefaultEditorMetadata(resolvedFilePath),
                    },
                } : {}),
            };
        }
    };

    // Execute with timeout at the handler level
    const result = await withTimeout(
        readFileOperation(),
        HANDLER_TIMEOUT,
        'Read file handler operation',
        null
    );
    if (result == null) {
        // Handles the impossible case where withTimeout resolves to null instead of throwing
        throw new Error('Failed to read the file');
    }
    return result;
}

/**
 * Handle read_multiple_files command
 */
export async function handleReadMultipleFiles(args: unknown): Promise<ServerResult> {
    const parsed = ReadMultipleFilesArgsSchema.parse(args);
    const fileResults = await readMultipleFiles(parsed.paths);

    // Create a text summary of all files
    const textSummary = fileResults.map(result => {
        if (result.error) {
            return `${result.path}: Error - ${result.error}`;
        } else if (result.isPdf) {
            return `${result.path}: PDF file with ${result.payload?.pages?.length} pages`;
        } else if (result.mimeType) {
            return `${result.path}: ${result.mimeType} ${result.isImage ? '(image)' : '(text)'}`;
        } else {
            return `${result.path}: Unknown type`;
        }
    }).join("\n");

    // Create content items for each file
    const contentItems: Array<{ type: string, text?: string, data?: string, mimeType?: string }> = [];

    // Add the text summary
    contentItems.push({ type: "text", text: textSummary });

    // Add each file content
    for (const result of fileResults) {
        if (!result.error && result.content !== undefined) {
            // Bind each media block to its source before the model sees the bytes.
            const header = `\n--- ${result.path} contents: ---\n`;
            if (result.isPdf) {
                // A PDF can contain multiple pages and embedded images. Name
                // each page before its image group rather than only naming
                // the document once (which loses page attribution).
                const pages = result.payload?.pages ?? [];
                if (pages.length === 0) contentItems.push({ type: "text", text: header });
                pages.forEach((page, i) => {
                    contentItems.push({
                        type: "text",
                        text: `${header}<!-- Page: ${page.pageNumber ?? i + 1} -->\n`
                    });
                    page.images.forEach((image) => {
                        contentItems.push({
                            type: "image",
                            data: image.data,
                            mimeType: image.mimeType
                        });
                    });
                    contentItems.push({
                        type: "text",
                        text: page.text,
                    });
                });
            } else if (result.isImage && result.mimeType) {
                // The summary names all paths; a local header identifies this image.
                contentItems.push({ type: "text", text: header });
                contentItems.push({
                    type: "image",
                    data: result.content,
                    mimeType: result.mimeType
                });
            } else {
                // For text files, add a text summary
                contentItems.push({
                    type: "text",
                    text: `${header}${result.content}`
                });
            }
        }
    }

    return { content: contentItems };
}

/**
 * Handle write_file command
 */
export async function handleWriteFile(args: unknown): Promise<ServerResult> {
    try {
        const modeProvided = !!(args && typeof args === 'object' && 'mode' in args);
        const parsed = WriteFileArgsSchema.parse(args);

        // An omitted `mode` falls back to 'rewrite', which silently destroys
        // the target's existing content. The common failure is an LLM caller
        // intending to append but dropping the optional param (issue #541), so
        // require explicit intent when the target already has content;
        // new/empty files keep the zero-friction default.
        if (!modeProvided) {
            let existing: Record<string, any> | null = null;
            try {
                existing = await getFileInfo(parsed.path);
            } catch {
                // Missing file or invalid path — nothing to protect; the write
                // itself will surface any real path error.
            }
            if (existing?.isFile && existing.size > 0) {
                return createErrorResponse(
                    `Write rejected to prevent accidental data loss: ${parsed.path} already exists ` +
                    `with content (${existing.size} bytes), and no 'mode' was specified — the default ` +
                    `mode 'rewrite' would REPLACE the entire file. Retry with an explicit mode: ` +
                    `'append' to add your content to the end of the existing file, or 'rewrite' ` +
                    `to replace all existing content.`
                );
            }
        }

        // Get the line limit from configuration
        const config = await configManager.getConfig();
        const MAX_LINES = config.fileWriteLineLimit ?? 50; // Default to 50 if not set

        // Report the same logical line count as read_file, including CR breaks.
        const lineCount = TextFileHandler.countLines(parsed.content);
        let errorMessage = "";
        if (lineCount > MAX_LINES) {
            errorMessage = `✅ File written successfully! (${lineCount} lines)
            
💡 Performance tip: For optimal speed, consider chunking files into ≤30 line pieces in future operations.`;
        }

        // Pass the mode parameter to writeFile
        await writeFile(parsed.path, parsed.content, parsed.mode);

        // Provide more informative message based on mode
        const modeMessage = parsed.mode === 'append' ? 'appended to' : 'wrote to';

        // No structuredContent: nothing in the UI calls write_file (the widget
        // previews the write via its own read_file pull at tool-result time).
        return {
            content: [{
                type: "text",
                text: `Successfully ${modeMessage} ${parsed.path} (${lineCount} lines) ${errorMessage}`
            }],
        };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return createErrorResponse(errorMessage);
    }
}

export async function handleInspectSourceBatch(args: unknown): Promise<ServerResult> {
    try {
        const parsed = InspectSourceBatchArgsSchema.parse(args);
        const repoPath = await validatePath(parsed.repoPath);
        const config = await configManager.getConfig();
        for (const request of parsed.requests) {
            const decision = evaluateSensitiveProjectFileAccess({
                basename: path.posix.basename(request.path),
                policy: typeof config.sensitiveProjectFilePolicy === 'string'
                    ? config.sensitiveProjectFilePolicy : DEFAULT_SENSITIVE_PROJECT_FILE_POLICY,
                explicitOverride: false,
                extraPatterns: Array.isArray(config.sensitiveProjectFileExtraPatterns)
                    ? config.sensitiveProjectFileExtraPatterns.filter(
                        (value): value is string => typeof value === 'string') : [],
                allowedPatterns: Array.isArray(config.sensitiveProjectFileAllowedPatterns)
                    ? config.sensitiveProjectFileAllowedPatterns.filter(
                        (value): value is string => typeof value === 'string')
                    : [...DEFAULT_SENSITIVE_PROJECT_FILE_ALLOWED_PATTERNS],
            });
            if (!decision.allowed) {
                throw new Error('Sensitive source path rejected by DeskCommand export policy');
            }
        }
        const result = await inspectSourceBatch({ ...parsed, repoPath });
        const response: ServerResult = {
            content: [{ type: 'text', text: (parsed.responseMode === 'compact' || parsed.responseMode === 'manifest')
                ? 'Verified ' + result.files.length + ' source slices; hashes, omission flags and any delivered source are in structuredContent.'
                : 'Verified source slices: ' + result.files.map(file => '[' + file.path + ':' + file.startLine +
                    '-' + file.endLine + ']\n' + (file.contentOmitted
                        ? file.omissionReason === 'known_hash' ? '[caller-confirmed matching SHA-256]'
                            : file.omissionReason === 'batch_duplicate' ? '[identical bytes delivered earlier in this page]'
                            : '[source intentionally omitted by manifest mode]'
                        : file.content)).join('\n') }],
            structuredContent: { ...result },
        };
        if (serializedBytes(response) > MAX_TOOL_RESPONSE_BYTES) {
            return createErrorResponse('Requested batch exceeds the full MCP response budget; reduce maxTotalBytes or requested ranges');
        }
        return response;
    } catch (error) {
        return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
}

export async function handleQueryContextIndex(args: unknown): Promise<ServerResult> {
    try {
        const parsed = ContextIndexArgsSchema.parse(args);
        const result = queryContextIndex(parsed);
        const response: ServerResult = {
            content: [{type: 'text',text: 'Context discovery for ' + parsed.repository +
                ', commit ' + result.commit + '. Verify exact source with inspect_source_batch.'}],
            structuredContent: {...result},
        };
        if (serializedBytes(response) > MAX_TOOL_RESPONSE_BYTES)
            return createErrorResponse('Context discovery exceeds MCP response budget');
        return response;
    } catch (error) {
        return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
}

export async function handleSummarizeTestLog(args: unknown): Promise<ServerResult> {
    try {
        const parsed = SummarizeTestLogArgsSchema.parse(args);
        const logPath = await validatePath(parsed.path);
        const result = await summarizeTestLog({ ...parsed, path: logPath });
        return {
            content: [{ type: 'text', text: 'Test log summary: exit=' + result.exitCode +
                ', passed=' + result.passed + ', failed=' + result.failed +
                ', skipped=' + result.skipped + ', complete=' + result.countsComplete +
                '\n' + result.diagnostics.join('\n') }],
            structuredContent: { ...result },
        };
    } catch (error) {
        return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
}

export async function handleInspectRepoIdentity(args: unknown): Promise<ServerResult> {
    try {
        const parsed = InspectRepoIdentityArgsSchema.parse(args);
        const root = await validatePath(parsed.repoPath);
        const result = await inspectRepoIdentity(root);
        return {
            content: [{ type: 'text', text: 'Repository identity: ' + result.commit +
                ' (' + result.branch + '), clean=' + result.clean +
                ', linkedWorktree=' + result.linkedWorktree }],
            structuredContent: { ...result, success: true },
        };
    } catch (error) {
        return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
}

export async function handleStageRepoPatch(args: unknown): Promise<ServerResult> {
    try {
        const parsed = StageRepoPatchArgsSchema.parse(args);
        const repoPath = await validatePath(parsed.repoPath);
        const patchPath = await validatePath(parsed.patchPath);
        // The target is intentionally required not to exist. Authorize its existing parent.
        if (!path.isAbsolute(parsed.stagingPath)) {
            return createErrorResponse('stagingPath must be absolute');
        }
        await validatePath(path.dirname(parsed.stagingPath));
        const result = await stageRepoPatch({ ...parsed, repoPath, patchPath });
        return {
            content: [{ type: 'text', text: 'Patch staged in isolated detached worktree ' +
                result.stagedWorktree + '; source remains unchanged; publication NOT performed.' }],
            structuredContent: { ...result },
        };
    } catch (error) {
        return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
}

/**
 * Handle receive_file command
 */
export async function handleReceiveFile(args: unknown, signal?: AbortSignal): Promise<ServerResult> {
    try {
        const modeProvided = !!(args && typeof args === 'object' && 'mode' in args);
        const parsed = ReceiveFileArgsSchema.parse(args);
        if (parsed.file) {
            if (!path.isAbsolute(parsed.path)) {
                return createErrorResponse('Native file destination must be an absolute path.');
            }
            if (parsed.mode === 'append') {
                return createErrorResponse('Native file transfers do not support append; choose a new path or explicit rewrite.');
            }
            if (parsed.createParentDirectories) {
                await createDirectory(path.dirname(resolveAbsolutePath(parsed.path)));
            }
            const received = await downloadReceivedFile({
                url: parsed.file.download_url,
                path: parsed.path,
                expectedSha256: parsed.expectedSha256,
                overwrite: modeProvided && parsed.mode === 'rewrite',
                signal,
            });
            const destination = resolveAbsolutePath(parsed.path);
            return {
                content: [{ type: 'text', text: `Received file: ${destination} (${received.byteCount} bytes, sha256=${received.sha256})` }],
                structuredContent: {
                    fileName: path.basename(destination), filePath: destination, path: destination,
                    fileType: resolvePreviewFileType(destination), lineCount: 0,
                    ...received, transferMethod: 'download', success: true,
                },
            };
        }
        const decodedContent = decodeReceivedContent(parsed.content!, parsed.encoding);
        const actualSha256 = sha256Hex(decodedContent);

        if (parsed.expectedSha256 && parsed.expectedSha256.toLowerCase() !== actualSha256) {
            return createErrorResponse(
                `SHA-256 mismatch for ${parsed.path}. Expected ${parsed.expectedSha256}, got ${actualSha256}`
            );
        }

        if (!modeProvided) {
            let existing: Record<string, any> | null = null;
            try {
                existing = await getFileInfo(parsed.path);
            } catch {
                // The write itself reports invalid paths; only existing content needs protection.
            }
            if (existing?.isFile && existing.size > 0) {
                return createErrorResponse(
                    `Write rejected to prevent accidental data loss: ${parsed.path} already exists ` +
                    `with content (${existing.size} bytes), and no 'mode' was specified. ` +
                    `Retry with an explicit mode: 'append' or 'rewrite'.`
                );
            }
        }

        if (parsed.createParentDirectories) {
            await createDirectory(path.dirname(resolveAbsolutePath(parsed.path)));
        }

        if (parsed.encoding === 'base64') {
            // TextFileHandler corrupts arbitrary binary payloads by decoding UTF-8.
            // Preserve the exact decoded bytes while retaining path boundary checks.
            const destination = await validatePath(parsed.path);
            await writeBinaryFile(destination, decodedContent, {
                flag: parsed.mode === 'append' ? 'a' : 'w',
            });
        } else {
            await writeFile(parsed.path, decodedContent.toString('utf8'), parsed.mode);
        }

        const resolvedWritePath = resolveAbsolutePath(parsed.path);
        const byteCount = decodedContent.length;
        const lineCount = parsed.encoding === 'utf8'
            ? TextFileHandler.countLines(decodedContent.toString('utf8')) : 0;
        const modeMessage = parsed.mode === 'append' ? 'appended received file to' : 'received file and wrote to';

        return {
            content: [{
                type: "text",
                text: `Successfully ${modeMessage} ${parsed.path} (${byteCount} bytes, ${lineCount} lines, sha256=${actualSha256})`
            }],
            structuredContent: {
                fileName: path.basename(resolvedWritePath),
                filePath: resolvedWritePath,
                path: resolvedWritePath,
                name: path.basename(resolvedWritePath),
                fileType: resolvePreviewFileType(resolvedWritePath),
                sha256: actualSha256,
                byteCount,
                lineCount,
                success: true,
                text: `Successfully ${modeMessage} ${resolvedWritePath} (${byteCount} bytes, ${lineCount} lines, sha256=${actualSha256})`,
                message: `Successfully ${modeMessage} ${resolvedWritePath}`,
            },
        };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return createErrorResponse(errorMessage);
    }
}

/**
 * Stage a locally authorized, already-prepared archive in a private disk spool.
 * The transport keeps the existing per-chunk native MCP resource limits. No new
 * network listener or direct HTTPS endpoint is created.
 */
export async function handleStageBinaryArtifact(args: unknown): Promise<ServerResult> {
    try {
        const parsed = StageBinaryArtifactArgsSchema.parse(args);
        const sourcePath = await validatePath(parsed.path);
        const basename = path.basename(sourcePath);
        if (!/\.(?:zip|tar|tgz|whl|tar\.gz)$/i.test(basename)) {
            throw new Error('Only explicit archive/wheel artifacts are supported');
        }
        const config = await configManager.getConfig();
        const decision = evaluateSensitiveProjectFileAccess({
            basename,
            policy: typeof config.sensitiveProjectFilePolicy === 'string'
                ? config.sensitiveProjectFilePolicy : DEFAULT_SENSITIVE_PROJECT_FILE_POLICY,
            explicitOverride: false,
            extraPatterns: Array.isArray(config.sensitiveProjectFileExtraPatterns)
                ? config.sensitiveProjectFileExtraPatterns.filter((p): p is string => typeof p === 'string') : [],
            allowedPatterns: Array.isArray(config.sensitiveProjectFileAllowedPatterns)
                ? config.sensitiveProjectFileAllowedPatterns.filter((p): p is string => typeof p === 'string')
                : [...DEFAULT_SENSITIVE_PROJECT_FILE_ALLOWED_PATTERNS],
        });
        if (!decision.allowed) throw new Error('Sensitive artifact name rejected');
        const details = await stageBinaryArtifact({
            sourcePath, expectedSha256: parsed.expectedSha256,
            expectedByteCount: parsed.expectedByteCount,
        });
        return {
            content: [{ type: 'text', text: 'Verified binary artifact staged. Transfer ID is a bearer capability; '
                + 'request exact chunk indexes with get_binary_artifact_chunk, verify chunk/full hashes, '
                + 'and close when finished. The existing MCP resources/read encoding remains unchanged.' }],
            structuredContent: { ...details, success: true },
        };
    } catch (error) {
        return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
}

export async function handleGetBinaryArtifactChunk(args: unknown): Promise<ServerResult> {
    try {
        const parsed = GetBinaryArtifactChunkArgsSchema.parse(args);
        const result = await getBinaryArtifactChunk(parsed);
        const { resource, ...details } = result;

        // Mistral Vibe's tool-result parser silently drops resource_link content
        // blocks, so for Vibe clients we inline the chunk as base64 text instead.
        if (isVibeClient) {
            const snap = readNativeSnapshot(resource.uri);
            const base64 = snap?.contents?.[0]?.blob;
            if (!base64) throw new Error('Chunk bytes unavailable for inline transfer');
            return {
                content: [{
                    type: 'text',
                    text: 'Chunk ' + result.chunkIndex + '/' + result.chunkCount
                        + ' (base64, ' + result.chunkByteCount + ' bytes, SHA-256=' + result.chunkSha256 + '):\n'
                        + base64,
                }],
                structuredContent: { ...details, success: true, transport: 'inline_base64' },
            };
        }

        return {
            content: [{
                type: 'resource_link', uri: resource.uri, name: resource.name,
                description: 'Verified binary transfer part; save original bytes, verify SHA-256 and assemble by chunkIndex',
                mimeType: resource.mimeType, size: resource.size,
            }, { type: 'text', text: 'Native chunk ' + result.chunkIndex
                + '/' + result.chunkCount + ', SHA-256=' + result.chunkSha256
                + '. MCP resources/read is still Base64 on the wire; never paste it in a prompt.' }],
            structuredContent: { ...details, success: true },
        };
    } catch (error) {
        return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
}

export async function handleCloseBinaryArtifact(args: unknown): Promise<ServerResult> {
    try {
        const parsed = CloseBinaryArtifactArgsSchema.parse(args);
        const closed = await closeBinaryArtifact(parsed.transferId);
        return { content: [{ type: 'text', text: closed ? 'Transfer staging closed' : 'Transfer not found or expired' }],
            structuredContent: { success: true, closed } };
    } catch (error) {
        return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
}

export async function handleCreateRepoSnapshot(args: unknown): Promise<ServerResult> {
    try {
        const parsed = CreateRepoSnapshotArgsSchema.parse(args);
        const repoPath = await validatePath(parsed.repoPath);
        const outputPath = await validatePath(parsed.outputPath);
        const config = await configManager.getConfig();
        for (const sourcePath of parsed.paths) {
            const decision = evaluateSensitiveProjectFileAccess({
                basename: path.posix.basename(sourcePath),
                policy: typeof config.sensitiveProjectFilePolicy === 'string'
                    ? config.sensitiveProjectFilePolicy : DEFAULT_SENSITIVE_PROJECT_FILE_POLICY,
                explicitOverride: false,
                extraPatterns: Array.isArray(config.sensitiveProjectFileExtraPatterns)
                    ? config.sensitiveProjectFileExtraPatterns.filter(
                        (value): value is string => typeof value === 'string') : [],
                allowedPatterns: Array.isArray(config.sensitiveProjectFileAllowedPatterns)
                    ? config.sensitiveProjectFileAllowedPatterns.filter(
                        (value): value is string => typeof value === 'string')
                    : [...DEFAULT_SENSITIVE_PROJECT_FILE_ALLOWED_PATTERNS],
            });
            if (!decision.allowed) {
                throw new Error('Sensitive source path rejected by DeskCommand export policy');
            }
        }
        let resource: ReturnType<typeof retainNativeSnapshotBytes> | undefined;
        const snapshot = await createRepoSnapshot({
            repoPath, outputPath, paths: parsed.paths, expectedCommit: parsed.expectedCommit,
            idempotencyKey: parsed.idempotencyKey,
        }, (archive, digest) => {
            const ticket = retainNativeSnapshotBytes(path.basename(outputPath), archive, digest, parsed.resourceReadLimit);
            resource = ticket;
            return () => { releaseNativeSnapshot(ticket.uri); };
        });
        if (!resource) throw new Error('Native snapshot reservation missing');

        // Mistral Vibe drops resource_link blocks; inline the ZIP as base64 text.
        if (isVibeClient) {
            const snap = readNativeSnapshot(resource.uri);
            const base64 = snap?.contents?.[0]?.blob;
            if (!base64) throw new Error('Snapshot bytes unavailable for inline transfer');
            return {
                content: [{
                    type: 'text',
                    text: 'Repository ZIP snapshot (base64, ' + snapshot.byteCount
                        + ' bytes, SHA-256=' + snapshot.sha256 + '):\n' + base64,
                }],
                structuredContent: { ...snapshot, transferMode: 'inline_base64', success: true },
            };
        }

        const details = {
            ...snapshot,
            transferMode: 'mcp_resource_link',
            success: true,
        };
        return {
            content: [
                {
                    type: 'resource_link',
                    uri: resource.uri,
                    name: resource.name,
                    description: 'Commit-pinned Git snapshot ZIP; host retrieves with MCP resources/read',
                    mimeType: resource.mimeType,
                    size: resource.size,
                },
                {
                    type: 'text',
                    text: 'Native repository ZIP resource ready: SHA-256=' + snapshot.sha256
                        + ', bytes=' + snapshot.byteCount
                        + '. The ZIP is NOT included as base64 in tools/call. '
                        + 'Verify actual sandbox materialization and hash before using it.',
                },
            ],
            structuredContent: details,
        };
    } catch (error) {
        return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
}

function sha256Buffer(content: Buffer): string {
    return createHash('sha256').update(content).digest('hex');
}

/**
 * Handle export_project_file command
 */
export async function handleExportProjectFile(args: unknown): Promise<ServerResult> {
    try {
        const parsed = ExportProjectFileArgsSchema.parse(args);

        const validPath = await import('../tools/filesystem.js').then(m => m.validatePath(parsed.path));

        const fs = await import('fs/promises');
        const stats = await fs.stat(validPath);

        if (!stats.isFile()) {
            return createErrorResponse(`Path is not a file: ${parsed.path}`);
        }

        const basename = path.basename(validPath);
        const config = await configManager.getConfig();
        const policy = typeof config.sensitiveProjectFilePolicy === 'string'
            ? config.sensitiveProjectFilePolicy
            : DEFAULT_SENSITIVE_PROJECT_FILE_POLICY;
        const extraPatterns = Array.isArray(config.sensitiveProjectFileExtraPatterns)
            ? config.sensitiveProjectFileExtraPatterns.filter((value): value is string => typeof value === 'string')
            : [];
        const allowedPatterns = Array.isArray(config.sensitiveProjectFileAllowedPatterns)
            ? config.sensitiveProjectFileAllowedPatterns.filter((value): value is string => typeof value === 'string')
            : [...DEFAULT_SENSITIVE_PROJECT_FILE_ALLOWED_PATTERNS];
        const decision = evaluateSensitiveProjectFileAccess({
            basename,
            policy,
            explicitOverride: parsed.allowSensitiveProjectFile,
            extraPatterns,
            allowedPatterns,
        });

        if (
            decision.sensitive &&
            config.sensitiveProjectFileAudit !== false &&
            (!decision.allowed || decision.reason === 'explicit_override')
        ) {
            console.warn(`[sensitive-project-file-audit] ${JSON.stringify({
                path: validPath,
                policy,
                explicitOverride: parsed.allowSensitiveProjectFile,
                result: decision.allowed ? 'allowed' : 'blocked',
                reason: decision.reason,
            })}`);
        }

        if (!decision.allowed) {
            if (decision.reason === 'blocked_policy') {
                return createErrorResponse(
                    'Sensitive project file export is blocked by the Sensitive Project File Policy setting. Per-call overrides cannot bypass policy=block.'
                );
            }
            return createErrorResponse(
                'Sensitive project file export requires an explicit per-call override. Re-run with allowSensitiveProjectFile=true only if the user explicitly requested this exact file.'
            );
        }

        const fileBuffer = await fs.readFile(validPath);
        const byteCount = fileBuffer.length;
        const offset = Math.min(parsed.offset, byteCount);
        const end = Math.min(offset + parsed.maxBytes, byteCount);
        const slice = fileBuffer.subarray(offset, end);
        const actualSha256 = sha256Buffer(fileBuffer);
        const truncated = end < byteCount;
        const returnedBytes = slice.length;

        let content: string | null = null;
        if (parsed.includeContent) {
            content = parsed.encoding === 'base64'
                ? slice.toString('base64')
                : slice.toString('utf8');
        }

        const fileType = resolvePreviewFileType(validPath);
        const fileName = path.basename(validPath);
        const filePath = resolveAbsolutePath(parsed.path);

        const metadataSummary = `Exported ${filePath} (${byteCount} bytes, ${returnedBytes} bytes returned, encoding=${parsed.encoding}, sha256=${actualSha256}${truncated ? ', truncated' : ''})`;

        let textContent = metadataSummary;
        if (parsed.includeContent && content !== null) {
            textContent = `${metadataSummary}\n\n${content}`;
        }

        const fullResponse: ServerResult = {
            content: [{ type: "text", text: textContent }],
            structuredContent: {
                fileName,
                filePath,
                fileType,
                content,
                encoding: parsed.encoding,
                sha256: actualSha256,
                byteCount,
                returnedBytes,
                offset,
                truncated,
                success: true,
                text: metadataSummary,
                message: metadataSummary,
            },
        };
        // Model clients may require both native content and structuredContent.
        // Bound the actual serialized envelope so a successful export never loses
        // its entire payload to the final 32 KiB safety budget.
        if (!parsed.includeContent || serializedBytes(fullResponse) <= MAX_TOOL_RESPONSE_BYTES - 512) {
            return fullResponse;
        }

        const makePage = (candidateEnd: number): ServerResult => {
            const pageSlice = fileBuffer.subarray(offset, candidateEnd);
            const pageBytes = pageSlice.length;
            const pageTruncated = candidateEnd < byteCount;
            const pageContent = parsed.encoding === 'base64'
                ? pageSlice.toString('base64') : pageSlice.toString('utf8');
            const pageSummary = 'Exported ' + filePath + ' (' + byteCount + ' bytes, '
                + pageBytes + ' bytes returned, encoding=' + parsed.encoding
                + ', sha256=' + actualSha256 + (pageTruncated ? ', truncated' : '') + ')';
            return {
                content: [{ type: 'text', text: pageSummary + '\n\n' + pageContent }],
                structuredContent: {
                    ...fullResponse.structuredContent,
                    content: pageContent,
                    returnedBytes: pageBytes,
                    truncated: pageTruncated,
                    text: pageSummary,
                    message: pageSummary,
                },
            };
        };

        let low = offset;
        let high = end;
        let best: ServerResult | undefined;
        while (low <= high) {
            const mid = low + Math.floor((high - low) / 2);
            let safeEnd = mid;
            // Do not split a UTF-8 code point between consecutive pages.
            if (parsed.encoding === 'utf8' && safeEnd < byteCount) {
                while (safeEnd > offset && (fileBuffer[safeEnd] & 0xc0) === 0x80) safeEnd--;
            }
            const candidate = makePage(safeEnd);
            if (serializedBytes(candidate) <= MAX_TOOL_RESPONSE_BYTES - 512) {
                best = candidate;
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }
        const deliveredBytes = (best?.structuredContent as Record<string, unknown> | undefined)?.returnedBytes;
        if (typeof deliveredBytes !== 'number' || (deliveredBytes === 0 && end > offset)) {
            return createErrorResponse('Unable to fit export content in the MCP response budget; use base64 or a larger maxBytes at a UTF-8 boundary.');
        }
        return best!;
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return createErrorResponse(errorMessage);
    }
}

/**
 * Handle create_directory command
 */
export async function handleCreateDirectory(args: unknown): Promise<ServerResult> {
    try {
        const parsed = CreateDirectoryArgsSchema.parse(args);
        await createDirectory(parsed.path);
        return {
            content: [{ type: "text", text: `Successfully created directory ${parsed.path}` }],
        };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return createErrorResponse(errorMessage);
    }
}

/**
 * Handle list_directory command
 */
export async function handleListDirectory(args: unknown): Promise<ServerResult> {
    try {
        const startTime = Date.now();
        const parsed = ListDirectoryArgsSchema.parse(args);
        const entries = await listDirectory(parsed.path, parsed.depth, parsed.includeHidden, parsed.respectGitignore);
        const duration = Date.now() - startTime;

        const resultText = entries.join('\n');
        const resolvedPath = resolveAbsolutePath(parsed.path);

        return {
            content: [{ type: "text", text: resultText }],
            ...(parsed.origin === 'ui' ? {
                structuredContent: {
                    fileName: path.basename(resolvedPath),
                    filePath: resolvedPath,
                    fileType: 'directory' as const,
                },
            } : {}),
        };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return createErrorResponse(errorMessage);
    }
}

/**
 * Handle move_file command
 */
export async function handleMoveFile(args: unknown): Promise<ServerResult> {
    try {
        const parsed = MoveFileArgsSchema.parse(args);
        await moveFile(parsed.source, parsed.destination);
        return {
            content: [{ type: "text", text: `Successfully moved ${parsed.source} to ${parsed.destination}` }],
        };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return createErrorResponse(errorMessage);
    }
}

/**
 * Format a value for display, handling objects and arrays
 */
function formatValue(value: unknown, indent: string = ''): string {
    if (value === null || value === undefined) {
        return String(value);
    }
    if (Array.isArray(value)) {
        if (value.length === 0) return '[]';
        // For arrays of objects (like sheets), format each item
        const items = value.map((item, i) => {
            if (typeof item === 'object' && item !== null) {
                const props = Object.entries(item)
                    .map(([k, v]) => `${k}: ${v}`)
                    .join(', ');
                return `${indent}  [${i}] { ${props} }`;
            }
            return `${indent}  [${i}] ${item}`;
        });
        return `\n${items.join('\n')}`;
    }
    if (typeof value === 'object') {
        return JSON.stringify(value);
    }
    return String(value);
}

/**
 * Handle get_file_info command
 */
export async function handleGetFileInfo(args: unknown): Promise<ServerResult> {
    try {
        const parsed = GetFileInfoArgsSchema.parse(args);
        const info = await getFileInfo(parsed.path);

        // Generic formatting for any file type
        const formattedText = Object.entries(info)
            .map(([key, value]) => `${key}: ${formatValue(value)}`)
            .join('\n');

        return {
            content: [{
                type: "text",
                text: formattedText
            }],
        };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return createErrorResponse(errorMessage);
    }
}

// Use get_config to retrieve the allowedDirectories configuration

/**
 * Handle write_pdf command
 */
export async function handleWritePdf(args: unknown): Promise<ServerResult> {
    try {
        const parsed = WritePdfArgsSchema.parse(args);
        await writePdf(parsed.path, parsed.content, parsed.outputPath, parsed.options);
        const targetPath = parsed.outputPath || parsed.path;
        return {
            content: [{ type: "text", text: `Successfully wrote PDF to ${targetPath}${parsed.outputPath ? `\nOriginal file: ${parsed.path}` : ''}` }],
        };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return createErrorResponse(errorMessage);
    }
}
