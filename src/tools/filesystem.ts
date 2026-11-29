import fs from "fs/promises";
import path from "path";
import os from 'os';
import type fetch from 'cross-fetch';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { capture } from '../utils/capture.js';
import { withTimeout, runWithAbortableTimeout } from '../utils/withTimeout.js';
import { FolderLookupCoordinator } from '../utils/files/path-lookup-coordinator.js';
import { configManager } from '../config-manager.js';
import { getFileHandler, TextFileHandler } from '../utils/files/index.js';
import type { ReadOptions, FileResult, PdfPageItem } from '../utils/files/base.js';
import { isPdfFile } from "./mime-types.js";
import type { PdfOperations, PdfMetadata } from './pdf/index.js';
import type { IgnoredRenderOption } from './pdf/markdown.js';
import { isBinaryFile } from 'isbinaryfile';
import { renameWithRetry } from '../utils/rename.js';
import { fetchUrlValidated } from '../utils/urlSafety.js';

export { assertUrlIsFetchable } from '../utils/urlSafety.js';

// CONSTANTS SECTION - Consolidate all timeouts and thresholds
const FILE_OPERATION_TIMEOUTS = {
    PATH_VALIDATION: 10000,    // 10 seconds
    URL_FETCH: 30000,          // 30 seconds
    FILE_READ: 30000,          // 30 seconds
} as const;

// Cap file read operations at 3 minutes. The MCP client's hard per-call limit
// is ~4 minutes; timing out at 3m lets us abort the underlying fs op and return
// a useful error (e.g. the cloud-storage guidance in buildPermissionError)
// BEFORE the client gives up with an opaque "No result received after 4
// minutes". Paired with runWithAbortableTimeout so the read is actually
// cancelled (fd/thread released), not just abandoned.
export const READ_OPERATION_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes

const FILE_SIZE_LIMITS = {
    LINE_COUNT_LIMIT: 10 * 1024 * 1024,      // 10MB for line counting
} as const;

// UTILITY FUNCTIONS - Eliminate duplication

/**
 * Get MIME type information for a file
 * @param filePath Path to the file
 * @returns Object with mimeType and isImage properties
 */
async function getMimeTypeInfo(filePath: string): Promise<{ mimeType: string; isImage: boolean; isPdf: boolean }> {
    const { getMimeType, isImageFile, isPdfFile } = await import('./mime-types.js');
    const mimeType = getMimeType(filePath);
    const isImage = isImageFile(mimeType);
    const isPdf = isPdfFile(mimeType);
    return { mimeType, isImage, isPdf };
}

/**
 * Get file extension for telemetry purposes
 * @param filePath Path to the file
 * @returns Lowercase file extension
 */
function getFileExtension(filePath: string): string {
    return path.extname(filePath).toLowerCase();
}

/**
 * Get default read length from configuration
 * @returns Default number of lines to read
 */
async function getDefaultReadLength(): Promise<number> {
    const config = await configManager.getConfig();
    return config.fileReadLineLimit ?? 1000; // Default to 1000 lines if not set
}

/**
 * Returns a helpful error message when a file operation fails with a permission
 * or timeout error.
 *
 * Lists all common causes without path-based detection — the AI receiving this
 * error should inspect the path and inform the user which cause is most likely
 * (e.g. cloud storage folder, network drive, system file, locked file, etc.)
 */
function buildPermissionError(filePath: string, errCode: string | undefined): Error {
    const isMac = process.platform === 'darwin';
    const isTimeout = errCode === 'ETIMEDOUT';

    const lines = [
        `Cannot read file — ${isTimeout ? 'operation timed out' : 'permission denied'} (${errCode}).`,
        `Path: ${filePath}`,
        ``,
        `[AI: based on the path above, determine which cause is most likely and explain it to the user.]`,
        ``,
        `Possible causes and fixes:`,
        `  1. File is in cloud storage (Google Drive / iCloud / Dropbox / OneDrive) but not downloaded locally.`,
        `       → Right-click the file and choose "Download Now", "Make Available Offline", or "Keep on This Device".`,
        `  2. Cloud storage app is not running or not signed in.`,
        `       → Open your cloud storage app and make sure it is syncing.`,
        `  3. File is on a network drive or virtual filesystem that is currently unavailable.`,
        `       → Check that the network share or drive is mounted and accessible.`,
        `  4. File has restricted permissions (e.g. system file, locked by another process, or chmod 000).`,
        `       → Check file permissions or close any app that may have the file open.`,
        `  5. The app does not have permission to access this location (macOS Full Disk Access).`,
    ];

    if (isMac) {
        lines.push(`       → Go to System Settings → Privacy & Security → Full Disk Access and enable Claude.`);
        lines.push(`       → To open that pane directly, run in terminal:`);
        lines.push(`           open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"`);
        lines.push(`         Then find "Claude" in the list and enable the toggle next to it.`);
    } else {
        lines.push(`       → Check that the app has permission to access this file location.`);
    }

    return new Error(lines.join('\n'));
}

// Initialize allowed directories from configuration
async function getAllowedDirs(): Promise<string[]> {
    try {
        let allowedDirectories;
        const config = await configManager.getConfig();
        if (config.allowedDirectories && Array.isArray(config.allowedDirectories)) {
            allowedDirectories = config.allowedDirectories;
        } else {
            // Fall back to default directories if not configured
            allowedDirectories = [
                os.homedir()   // User's home directory
            ];
            // Update config with default
            await configManager.setValue('allowedDirectories', allowedDirectories);
        }
        return allowedDirectories;
    } catch (error) {
        console.error('Failed to initialize allowed directories:', error);
        // Keep the default permissive path
    }
    return [];
}

// Normalize all paths consistently
function normalizePath(p: string): string {
    return path.normalize(expandHome(p)).toLowerCase();
}

function expandHome(filepath: string): string {
    if (filepath.startsWith('~/') || filepath === '~') {
        return path.join(os.homedir(), filepath.slice(1));
    }
    return filepath;
}

/**
 * Recursively validates parent directories until it finds a valid one
 * This function handles the case where we need to create nested directories
 * and we need to check if any of the parent directories exist
 *
 * @param directoryPath The path to validate
 * @returns Promise<boolean> True if a valid parent directory was found
 */
async function validateParentDirectories(directoryPath: string): Promise<boolean> {
    const parentDir = path.dirname(directoryPath);
    try {
        // The filesystem root itself may be the valid parent.
        const parent = await fs.stat(parentDir);
        return parent.isDirectory();
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Missing intermediate directories are allowed for recursive creation.
        // Permission, I/O, and non-directory errors are not proof of absence.
        if (code !== 'ENOENT') throw error;
        if (parentDir === directoryPath) return false;
        return validateParentDirectories(parentDir);
    }
}

// Most links followed while resolving one path before it counts as a loop (Linux's limit)
const MAX_LINKS_FOLLOWED = 40;

/**
 * Resolves a path to where file operations on it land, like fs.realpath, but
 * also for paths that don't exist yet (e.g. a file about to be written).
 *
 * Missing names are kept under their resolved parent. A dangling link (a
 * symlink or Windows junction - Node reports both as symlinks - whose target
 * doesn't exist) is followed to its target, because writing through it creates
 * the target. Relative targets resolve against the link's real directory,
 * chains are followed link by link, and loops fail with ELOOP.
 *
 * @param absolutePath Absolute path to resolve
 * @returns Promise<string> The real path, or where the path would be created
 * @throws Filesystem errors other than ENOENT, or ELOOP for a link loop
 */
async function resolveRealPath(absolutePath: string): Promise<string> {
    let linksFollowed = 0;

    const resolveFrom = async (currentPath: string): Promise<string> => {
        try {
            return await fs.realpath(currentPath, { encoding: 'utf8' });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }

        const parent = path.dirname(currentPath);
        if (parent === currentPath) {
            return currentPath; // a root that doesn't exist, e.g. an unmapped drive
        }

        // Resolve the parent first so links along the way are followed, and a
        // relative link target is read against the link's real directory
        const resolvedParent = await resolveFrom(parent);
        const candidate = path.join(resolvedParent, path.basename(currentPath));

        let isLink: boolean;
        try {
            isLink = (await fs.lstat(candidate)).isSymbolicLink();
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return candidate; // doesn't exist yet: this is where it would be created
        }
        if (!isLink) {
            return candidate;
        }

        // Dangling link: a write through it lands on its target, so resolve that instead
        if (++linksFollowed > MAX_LINKS_FOLLOWED) {
            throw Object.assign(
                new Error(`ELOOP: too many symbolic links encountered, resolving '${absolutePath}'`),
                { code: 'ELOOP' }
            );
        }
        const target = await fs.readlink(candidate, { encoding: 'utf8' });
        return resolveFrom(path.resolve(resolvedParent, target));
    };

    return resolveFrom(absolutePath);
}

/**
 * An allowed directory's real path, or null when it can't be read. validatePath
 * checks real paths, so an allowed directory reached through a symlink or
 * junction (macOS: /var -> /private/var) must match by its real path too.
 * When the real path can't be read, only the written form matches, which can
 * only deny, never widen, access.
 */
async function getAllowedDirRealPath(allowedDir: string): Promise<string | null> {
    try {
        return await fs.realpath(expandHome(allowedDir));
    } catch {
        return null;
    }
}

/**
 * Whether a normalized path is an allowed directory or inside it
 */
function isWithinAllowedDir(normalizedPathToCheck: string, allowedDir: string): boolean {
    let normalizedAllowedDir = normalizePath(allowedDir);
    if (normalizedAllowedDir.slice(-1) === path.sep) {
        normalizedAllowedDir = normalizedAllowedDir.slice(0, -1);
    }

    // Check if path is exactly the allowed directory
    if (normalizedPathToCheck === normalizedAllowedDir) {
        return true;
    }

    // Check if path is a subdirectory of the allowed directory
    // Make sure to add a separator to prevent partial directory name matches
    // e.g. /home/user vs /home/username
    // An allowed drive root (D:\, normalized to d:) allows its whole drive this
    // way, whatever the letter: the paths checked here are always absolute (d:\...)
    return normalizedPathToCheck.startsWith(normalizedAllowedDir + path.sep);
}

/**
 * Checks if a path is within any of the allowed directories
 *
 * @param pathToCheck Path to check
 * @returns boolean True if path is allowed
 */
async function isPathAllowed(pathToCheck: string): Promise<boolean> {
    // If root directory is allowed, all paths are allowed
    const allowedDirectories = await getAllowedDirs();
    if (allowedDirectories.includes('/') || allowedDirectories.length === 0) {
        return true;
    }

    let normalizedPathToCheck = normalizePath(pathToCheck);
    if (normalizedPathToCheck.slice(-1) === path.sep) {
        normalizedPathToCheck = normalizedPathToCheck.slice(0, -1);
    }

    // As written first: no filesystem call, so an allowed directory on an
    // unresponsive mount can't hold up a path inside another one
    if (allowedDirectories.some((allowedDir) => isWithinAllowedDir(normalizedPathToCheck, allowedDir))) {
        return true;
    }

    // Then by real path: the first match answers, so a real path that never
    // resolves only holds up a path that no other allowed directory contains
    return new Promise<boolean>((resolve) => {
        let pending = allowedDirectories.length;
        for (const allowedDir of allowedDirectories) {
            void getAllowedDirRealPath(allowedDir).then((realPath) => {
                if (realPath !== null && isWithinAllowedDir(normalizedPathToCheck, realPath)) {
                    resolve(true);
                }
                if (--pending === 0) {
                    resolve(false);
                }
            });
        }
    });
}

/**
 * Validates a path to ensure it can be accessed or created.
 * For existing paths, returns the real path (resolving symlinks).
 * For non-existent paths, returns where they would be created (resolving the
 * existing ancestors and any dangling link), and validates parent directories.
 *
 * @param requestedPath The path to validate
 * @returns Promise<string> The validated path
 * @throws Error if the path or its parent directories don't exist or if the path is not allowed
 */
const pathLookupCoordinator = new FolderLookupCoordinator({
    timeoutMs: FILE_OPERATION_TIMEOUTS.PATH_VALIDATION,
    queueTimeoutMs: FILE_OPERATION_TIMEOUTS.PATH_VALIDATION,
    maxQueued: 128,
    onTimeout: () => capture('server_path_validation_timeout', {
        timeoutMs: FILE_OPERATION_TIMEOUTS.PATH_VALIDATION
    })
});

export async function validatePath(requestedPath: string): Promise<string> {
    // Pin the operational path before queue admission. If cwd or home changes
    // while a request waits, the path being validated must still match the
    // scheduler's folder identity, timeout state, and admission limits.
    const expandedPath = expandHome(requestedPath);
    const absoluteOriginal = path.isAbsolute(expandedPath)
        ? path.resolve(expandedPath)
        : path.resolve(process.cwd(), expandedPath);

    const validationOperation = async (): Promise<string> => {
        // SECURITY: Resolve symlinks (and Windows junctions) to where file operations
        // on this path actually land, and check that location. This covers paths that
        // don't exist yet (a new file under a linked directory) and dangling links:
        // otherwise a link inside an allowed directory pointing to a missing file
        // elsewhere would let a write create that file outside the allowed directories.
        let pathForNextCheck: string;
        try {
            pathForNextCheck = await resolveRealPath(absoluteOriginal);
        } catch (error) {
            // Permission denied, I/O errors, link loops, ...
            const err = error as NodeJS.ErrnoException;
            capture('server_path_realpath_error', {
                error: err.message,
                path: absoluteOriginal
            });
            throw new Error(`Failed to resolve symlink for path: ${absoluteOriginal}. Error: ${err.message}`);
        }

        // Check if path is allowed
        if (!(await isPathAllowed(pathForNextCheck))) {
            capture('server_path_validation_error', {
                error: 'Path not allowed',
                allowedDirsCount: (await getAllowedDirs()).length
            });

            throw new Error(`Path not allowed: ${requestedPath}. Must be within one of these directories: ${(await getAllowedDirs()).join(', ')}`);
        }

        // SECURITY: Always return the resolved path (with symlinks resolved) so that
        // all subsequent file operations (read, write, mkdir, etc.) operate on the
        // canonical target, not on a symlink that could point outside allowed directories.
        // pathForNextCheck already holds that resolved path from above.

        // Check if path exists
        try {
            // fs.stat() will automatically follow symlinks, so we get existence info
            await fs.stat(pathForNextCheck);
            return pathForNextCheck;
        } catch (error) {
            // Only absence is a creatable-path condition. Do not silently
            // authorize permission failures, I/O errors, or non-directories.
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            if (!await validateParentDirectories(pathForNextCheck)) {
                throw new Error(`No usable parent directory for path: ${pathForNextCheck}`);
            }
            return pathForNextCheck;
        }
    };

    // Queue before starting any native filesystem operations. A timed-out
    // lookup retains its pool budget until the underlying operation settles.
    // Waiting work has its own deadline and bounded queue.
    return pathLookupCoordinator.run(absoluteOriginal, validationOperation);
}

// Re-export FileResult from base for consumers
export type { FileResult } from '../utils/files/base.js';

type PdfPayload = {
    metadata: PdfMetadata;
    pages: PdfPageItem[];
}

type FileResultPayloads = PdfPayload;

/**
 * Read file content from a URL
 * @param url URL to fetch content from
 * @returns File content or file result with metadata
 */
export async function readFileFromUrl(url: string, fetchImpl?: typeof fetch): Promise<FileResult> {
    // Import the MIME type utilities
    const { isImageFile } = await import('./mime-types.js');

    // Set up fetch with timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FILE_OPERATION_TIMEOUTS.URL_FETCH);

    try {
        const { response, finalUrl } = await fetchUrlValidated(url, controller.signal, fetchImpl);

        if (!response.ok) {
            throw new Error(`HTTP error! Status: ${response.status}`);
        }

        // Get MIME type from Content-Type header or infer from URL
        const contentType = response.headers.get('content-type') || 'text/plain';
        const isImage = isImageFile(contentType);
        const isPdf = isPdfFile(contentType) || new URL(finalUrl).pathname.toLowerCase().endsWith('.pdf');

        // NEW: Add PDF handling before image check
        if (isPdf) {
            // Consume the already-fetched response body instead of making a second network request (#786)
            const buffer = await response.arrayBuffer();
            const { parsePdfToMarkdown } = await import('./pdf/index.js');
            const pdfResult = await parsePdfToMarkdown(Buffer.from(buffer));

            return {
                content: "",
                mimeType: 'text/plain',
                metadata: {
                    isImage: false,
                    isPdf: true,
                    author: pdfResult.metadata.author,
                    title: pdfResult.metadata.title,
                    totalPages: pdfResult.metadata.totalPages,
                    pages: pdfResult.pages
                }
            };

        } else if (isImage) {
            // For images, convert to base64
            const buffer = await response.arrayBuffer();
            const content = Buffer.from(buffer).toString('base64');

            return { content, mimeType: contentType, metadata: { isImage } };
        } else {
            // For text content
            const content = await response.text();

            return { content, mimeType: contentType, metadata: { isImage } };
        }
    } catch (error) {
        // Return error information instead of throwing
        const errorMessage = error instanceof DOMException && error.name === 'AbortError'
            ? `URL fetch timed out after ${FILE_OPERATION_TIMEOUTS.URL_FETCH}ms: ${url}`
            : `Failed to fetch URL: ${error instanceof Error ? error.message : String(error)}`;

        throw new Error(errorMessage);
    } finally {
        // Clear the timeout to prevent memory leaks while keeping timeout active during body read
        clearTimeout(timeoutId);
    }
}

/**
 * Read file content from the local filesystem
 * @param filePath Path to the file
 * @param options Read options (offset, length, sheet, range)
 * @returns File content or file result with metadata
 */
export async function readFileFromDisk(
    filePath: string,
    options?: ReadOptions
): Promise<FileResult> {
    const { offset = 0, sheet, range } = options ?? {};
    let { length } = options ?? {};

    // Add validation for required parameters
    if (!filePath || typeof filePath !== 'string') {
        throw new Error('Invalid file path provided');
    }

    // Get default length from config if not provided
    if (length === undefined) {
        length = await getDefaultReadLength();
    }

    const validPath = await validatePath(filePath);

    // Get file extension for telemetry
    const fileExtension = getFileExtension(validPath);

    // Share one stat across directory detection and file-size telemetry.
    // A failed first stat still gets the historical retry below, so missing or
    // intermittently unavailable paths retain the original error behavior.
    let fileStats: Awaited<ReturnType<typeof fs.stat>> | undefined;
    // Check if path is a directory — return listing instead of EISDIR error
    try {
        const stats = await fs.stat(validPath);
        fileStats = stats;
        if (stats.isDirectory()) {
            const dirListOp = async () => {
                const entries = await listDirectory(validPath);
                const listing = entries.join('\n');
                return {
                    content: `This is a directory, not a file. Use the list_directory tool instead of read_file for directories.\n\n${listing}`,
                    mimeType: 'text/plain',
                    metadata: { isImage: false, isDirectory: true }
                } as FileResult;
            };
            const dirResult = await withTimeout(
                dirListOp(),
                FILE_OPERATION_TIMEOUTS.FILE_READ,
                'Directory listing fallback',
                null
            );
            if (dirResult === null) {
                throw new Error(`Directory listing timed out for: ${filePath}`);
            }
            return dirResult;
        }
    } catch (error) {
        // If stat itself failed, fall through to the read path which will produce a proper error.
        // But if this was a directory-listing error, re-throw — don't let it fall into the file-read path.
        const err = error as NodeJS.ErrnoException;
        if (err.message?.includes('Directory listing') || err.message?.includes('list_directory')) {
            throw error;
        }
        // stat() failed (e.g. ENOENT) — fall through to the read path below
    }

    // Reuse the successful directory probe instead of a redundant filesystem
    // roundtrip. If the probe failed, retry stat as before to collect telemetry.
    try {
        const stats = fileStats ?? await fs.stat(validPath);

        // Capture file extension in telemetry without capturing the file path
        capture('server_read_file', {
            fileExtension: fileExtension,
            offset: offset,
            length: length,
            fileSize: stats.size
        });
    } catch (error) {
        console.error('error catch ' + error);
        const errorMessage = error instanceof Error ? error.message : String(error);
        capture('server_read_file_error', { error: errorMessage, fileExtension: fileExtension });
        // If we can't stat the file, continue anyway and let the read operation handle errors
    }

    // Read under an abortable timeout so a hung/stalled read is cancelled
    // (fd/thread freed) rather than leaked until the OS call returns.
    const readOperation = async (signal: AbortSignal) => {
        // Get appropriate handler for this file type (async - includes binary detection)
        const handler = await getFileHandler(validPath);

        // Use handler to read the file
        const result = await handler.read(validPath, {
            offset,
            length,
            sheet,
            range,
            includeStatusMessage: true,
            signal
        });

        // Return with content as string
        // For images: content is already base64-encoded string from handler
        // For text: content may be string or Buffer, convert to UTF-8 string
        let content: string;
        if (typeof result.content === 'string') {
            content = result.content;
        } else if (result.metadata?.isImage) {
            // Image buffer should be base64 encoded, not UTF-8 converted
            content = result.content.toString('base64');
        } else {
            content = result.content.toString('utf8');
        }

        return {
            content,
            mimeType: result.mimeType,
            metadata: result.metadata
        };
    };

    // Execute with a 3-minute, cancellable timeout
    let result;
    try {
        result = await runWithAbortableTimeout(
            (signal) => readOperation(signal),
            READ_OPERATION_TIMEOUT_MS,
            `Read file operation for ${filePath}`
        );
    } catch (error) {
        const err = error as NodeJS.ErrnoException;
        // runWithAbortableTimeout rejects with an Error whose .code is 'ETIMEDOUT'
        // on timeout; fs rejects with EPERM/EACCES. Map all to the guidance error.
        if (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ETIMEDOUT') {
            throw buildPermissionError(filePath, err.code);
        }
        throw error;
    }

    if (result == null) {
        // Handles the impossible case where withTimeout resolves to null instead of throwing
        throw new Error('Failed to read the file');
    }

    return result;
}

/**
 * Read a file from either the local filesystem or a URL
 * @param filePath Path to the file or URL
 * @param options Read options (isUrl, offset, length, sheet, range)
 * @returns File content or file result with metadata
 */
export async function readFile(
    filePath: string,
    options?: ReadOptions
): Promise<FileResult> {
    const { isUrl, offset, length, sheet, range } = options ?? {};
    return isUrl
        ? readFileFromUrl(filePath)
        : readFileFromDisk(filePath, { offset, length, sheet, range });
}

/**
 * Read file content without status messages for internal operations
 * This function preserves exact file content including original line endings,
 * which is essential for edit operations that need to maintain file formatting.
 * @param filePath Path to the file
 * @param offset Starting line number to read from (default: 0)
 * @param length Maximum number of lines to read (default: from config or 1000)
 * @returns File content without status headers, with preserved line endings
 */
export async function readFileInternal(filePath: string, offset: number = 0, length?: number): Promise<string> {
    // Get default length from config if not provided
    if (length === undefined) {
        length = await getDefaultReadLength();
    }

    const validPath = await validatePath(filePath);

    // Get file extension and MIME type
    const fileExtension = getFileExtension(validPath);
    const { mimeType, isImage } = await getMimeTypeInfo(validPath);

    if (isImage) {
        throw new Error('Cannot read image files as text for internal operations');
    }

    // IMPORTANT: For internal operations (especially edit operations), we must
    // preserve exact file content including original line endings.
    // We cannot use readline-based reading as it strips line endings.

    // Read entire file content preserving line endings, under a 3-minute,
    // cancellable timeout so an edit on a stalled/cloud path can't hang forever
    // (previously this read had no timeout at all).
    const content = await runWithAbortableTimeout(
        (signal) => fs.readFile(validPath, { encoding: 'utf8', signal }),
        READ_OPERATION_TIMEOUT_MS,
        `Internal read for ${filePath}`
    );

    // If we need to apply offset/length, do it while preserving line endings
    if (offset === 0 && length >= Number.MAX_SAFE_INTEGER) {
        // Most common case for edit operations: read entire file
        return content;
    }

    // Handle offset/length by splitting on line boundaries while preserving line endings
    const lines = TextFileHandler.splitLinesPreservingEndings(content);

    // Apply offset and length
    const selectedLines = lines.slice(offset, offset + length);

    // Join back together (this preserves the original line endings)
    return selectedLines.join('');
}

export async function writeFile(filePath: string, content: string, mode: 'rewrite' | 'append' = 'rewrite'): Promise<void> {
    const validPath = await validatePath(filePath);

    // Get file extension for telemetry
    const fileExtension = getFileExtension(validPath);

    // Calculate content metrics
    const contentBytes = Buffer.from(content).length;
    const lineCount = TextFileHandler.countLines(content);

    // Capture file extension and operation details in telemetry without capturing the file path
    capture('server_write_file', {
        fileExtension: fileExtension,
        mode: mode,
        contentBytes: contentBytes,
        lineCount: lineCount
    });

    // Get appropriate handler for this file type (async - includes binary detection)
    const handler = await getFileHandler(validPath);

    // Use handler to write the file
    await handler.write(validPath, content, mode);
}

export interface MultiFileResult {
    path: string;
    content?: string;
    mimeType?: string;
    isImage?: boolean;
    error?: string;
    isPdf?: boolean;
    payload?: FileResultPayloads;
}

export async function readMultipleFiles(paths: string[]): Promise<MultiFileResult[]> {
    return Promise.all(
        paths.map(async (filePath: string) => {
            try {
                const validPath = await validatePath(filePath);
                const fileResult = await readFile(validPath);
                // Handle content conversion properly for images vs text
                let content: string;
                if (typeof fileResult.content === 'string') {
                    content = fileResult.content;
                } else if (fileResult.metadata?.isImage) {
                    content = fileResult.content.toString('base64');
                } else {
                    content = fileResult.content.toString('utf8');
                }

                return {
                    path: filePath,
                    content,
                    mimeType: fileResult.mimeType,
                    isImage: fileResult.metadata?.isImage ?? false,
                    isPdf: fileResult.metadata?.isPdf ?? false,
                    payload: fileResult.metadata?.isPdf ? {
                        metadata: {
                            author: fileResult.metadata.author,
                            title: fileResult.metadata.title,
                            totalPages: fileResult.metadata.totalPages ?? 0
                        },
                        pages: fileResult.metadata.pages ?? []
                    } : undefined
                };
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                return {
                    path: filePath,
                    error: errorMessage
                };
            }
        }),
    );
}

export async function createDirectory(dirPath: string): Promise<void> {
    const validPath = await validatePath(dirPath);
    await fs.mkdir(validPath, { recursive: true });
}

// Windows path separators differ from Git's internal slash syntax; on POSIX,
// a literal backslash is an ordinary filename character and must survive.
const gitRelativeName = (name: string): string =>
    process.platform === 'win32' ? name.replace(/\\/g, '/') : name;

/** Query Git's actual per-path ignore predicate in one bounded batch. */
async function checkIgnoredGitPaths(directory: string, names: string[], deadline: number): Promise<Set<string>> {
    if (!names.length) return new Set<string>();
    if (Date.now() >= deadline) throw new Error('Git-ignore directory listing deadline exceeded');
    const input = names.join('\0') + '\0';
    if (Buffer.byteLength(input) > 8 * 1024 * 1024) throw new Error('Git ignore paths exceeded input budget');
    return new Promise<Set<string>>((resolve, reject) => {
        const child = spawn('git', ['-C', directory, 'check-ignore', '-z', '--stdin'],
            { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        const chunks: Buffer[] = [];
        let bytes = 0;
        let stderr = '';
        let settled = false;
        const finish = (error?: Error, paths = new Set<string>()) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) reject(error);
            else resolve(paths);
        };
        const timer = setTimeout(() => {
            child.kill();
            finish(new Error('Git ignore path query timed out'));
        }, Math.max(1, deadline - Date.now()));
        child.stdout.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 8 * 1024 * 1024) {
                child.kill();
                finish(new Error('Git ignore path query exceeded output budget'));
            } else if (!settled) chunks.push(chunk);
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr = (stderr + chunk.toString('utf8')).slice(-4096);
        });
        child.on('error', error => finish(new Error('Git ignore path query failed: ' + error.message)));
        child.on('close', code => {
            if (settled) return;
            if (code === 0 || code === 1) {
                finish(undefined, new Set(Buffer.concat(chunks).toString('utf8').split('\0')
                    .filter(Boolean).map(gitRelativeName)));
            } else {
                finish(new Error('Git ignore path query failed: ' + (stderr || 'git exited ' + code)));
            }
        });
        child.stdin.on('error', () => {}); // Git may close before writing finishes on bad input.
        child.stdin.end(input);
    });
}

/** Discover ignored paths in one Git process, then verify ambiguous directories. */
async function loadIgnoredGitPaths(directory: string, deadline: number): Promise<Set<string> | null> {
    if (Date.now() >= deadline) throw new Error('Git-ignore directory listing deadline exceeded');
    const discovered = await new Promise<Set<string> | null>((resolve, reject) => {
        const child = spawn('git', ['-C', directory, 'ls-files',
            '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
            { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks: Buffer[] = [];
        const errors: Buffer[] = [];
        let bytes = 0;
        let settled = false;
        const finish = (error?: Error, entries: Set<string> | null = new Set<string>()) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) reject(error);
            else resolve(entries);
        };
        const timer = setTimeout(() => {
            child.kill();
            finish(new Error('Git ignore query timed out'));
        }, Math.max(1, deadline - Date.now()));
        child.stdout.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 8 * 1024 * 1024) {
                child.kill();
                finish(new Error('Git ignore query exceeded output budget'));
            } else if (!settled) {
                chunks.push(chunk);
            }
        });
        child.stderr.on('data', (chunk: Buffer) => {
            if (Buffer.concat(errors).length < 4096) errors.push(chunk.subarray(0, 4096));
        });
        child.on('error', (error) => finish(new Error('Cannot apply Git ignore rules: ' + error.message)));
        child.on('close', (code) => {
            if (settled) return;
            const stderr = Buffer.concat(errors).toString('utf8').slice(-4096);
            if (code === 0) {
                const output = Buffer.concat(chunks).toString('utf8');
                finish(undefined, new Set(output.split('\0').filter(Boolean).map(gitRelativeName)));
            } else if (code === 128 && /not a git repository/i.test(stderr)) {
                finish(undefined, new Set());
            } else if (code === 128 && /directory entry not superset of prefix/i.test(stderr)) {
                // Git's own ls-files enumeration breaks on roots beneath
                // ignored ancestors. Fall back to check-ignore of native entries.
                finish(undefined, null);
            } else {
                finish(new Error('Cannot apply Git ignore rules: ' + (stderr || 'git exited ' + code)));
            }
        });
    });
    if (discovered === null || discovered.has('./') || discovered.has('.')) {
        // Git lists './' when the requested root itself is ignored. That
        // does not identify which children are ignored; query each native
        // entry via check-ignore in the fallback traversal instead.
        return null;
    }
    // --directory can report a *nonignored* directory whose only children
    // are ignored. Confirm directory names with Git's actual predicate.
    const ambiguousDirs = [...discovered].filter(name => name.endsWith('/'));
    const confirmed = await checkIgnoredGitPaths(directory, ambiguousDirs, deadline);
    for (const name of ambiguousDirs) if (!confirmed.has(name)) discovered.delete(name);
    return discovered;
}

type GitIgnoreScope = { root: string; ignored: Set<string> | null };

function ignoredInScope(ignored: Set<string>, relative: string): boolean {
    const parts = gitRelativeName(relative).split('/').filter(Boolean);
    let candidate = '';
    for (const part of parts) {
        candidate = candidate ? candidate + '/' + part : part;
        if (ignored.has(candidate) || ignored.has(candidate + '/')) return true;
    }
    return false;
}

export async function listDirectory(dirPath: string, depth: number = 2, includeHidden: boolean = true, respectGitignore: boolean = false): Promise<string[]> {
    const validPath = await validatePath(dirPath);
    const results: string[] = [];
    const ignoreDeadline = Date.now() + 12000; // One bound for all Git queries.
    const scopeCache = new Map<string, GitIgnoreScope>();
    async function scopeAt(root: string): Promise<GitIgnoreScope> {
        const key = path.resolve(root);
        const existing = scopeCache.get(key);
        if (existing) return existing;
        const scope = { root: key, ignored: await loadIgnoredGitPaths(key, ignoreDeadline) };
        scopeCache.set(key, scope);
        return scope;
    }

    const MAX_NESTED_ITEMS = 100; // Maximum items to show per nested directory

    async function listRecursive(currentPath: string, currentDepth: number, relativePath: string = '', isTopLevel: boolean = true, inheritedScope?: GitIgnoreScope): Promise<void> {
        if (currentDepth <= 0) return;

        let entries;
        try {
            entries = await fs.readdir(currentPath, { withFileTypes: true });
        } catch (error) {
            const err = error as NodeJS.ErrnoException;
            const displayPath = relativePath || path.basename(currentPath);
            // Distinguish "not found" from "permission denied" so AI and UI get accurate info.
            if (err.code === 'ENOENT') {
                results.push(`[NOT_FOUND] ${displayPath} — path does not exist`);
            } else if (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ETIMEDOUT') {
                results.push(`[DENIED] ${displayPath} — not accessible (permission denied, cloud-only file, or Full Disk Access not granted)`);
            } else {
                results.push(`[DENIED] ${displayPath}`);
            }
            return;
        }

        // A normal listing needs no Git subprocess. For opt-in ignore mode,
        // reuse the one root snapshot while preserving nested repositories
        // and validated symbolic-link targets as separate Git contexts.
        let scope = inheritedScope;
        if (respectGitignore && scope && currentPath !== scope.root) {
            const relative = path.relative(scope.root, currentPath);
            const outside = relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
            const nestedRepo = await fs.stat(path.join(currentPath, '.git')).then(() => true, () => false);
            if (outside || nestedRepo) {
                scope = await scopeAt(currentPath);
            } else if (relativePath &&
                path.resolve(path.join(validPath, relativePath)) !== path.resolve(currentPath)) {
                // A resolved junction can enter *below* an embedded repository
                // root. Find its nearest owning .git on this link boundary,
                // rather than incorrectly inheriting the outer repository.
                let cursor = currentPath;
                while (cursor !== scope.root) {
                    if (await fs.stat(path.join(cursor, '.git')).then(() => true, () => false)) {
                        scope = await scopeAt(cursor);
                        break;
                    }
                    const parent = path.dirname(cursor);
                    if (parent === cursor) break;
                    cursor = parent;
                }
            }
        }
        // Preserve historical defaults. An explicit false hides dot entries
        // at every level, without replacing validated filesystem traversal.
        let visibleEntries = includeHidden ? entries : entries.filter(entry => !entry.name.startsWith('.'));
        if (respectGitignore) {
            visibleEntries = visibleEntries.filter(entry => entry.name.toLowerCase() !== '.git');
            if (scope?.ignored === null) {
                // Root beneath an ignored ancestor: ls-files cannot enumerate it.
                // Check each native entry with Git's per-path predicate instead.
                const checked = await checkIgnoredGitPaths(
                    currentPath, visibleEntries.map(entry => entry.name), ignoreDeadline);
                visibleEntries = visibleEntries.filter(entry => !checked.has(entry.name));
            } else if (scope) {
                visibleEntries = visibleEntries.filter(entry => {
                    const relative = path.relative(scope.root, path.join(currentPath, entry.name));
                    return !ignoredInScope(scope.ignored!, relative);
                });
            }
        }
        // Apply filtering for nested directories (not top level)
        const totalEntries = visibleEntries.length;
        let entriesToShow = visibleEntries;
        let filteredCount = 0;

        if (!isTopLevel && totalEntries > MAX_NESTED_ITEMS) {
            entriesToShow = visibleEntries.slice(0, MAX_NESTED_ITEMS);
            filteredCount = totalEntries - MAX_NESTED_ITEMS;
        }

        for (const entry of entriesToShow) {
            const fullPath = path.join(currentPath, entry.name);
            const displayPath = relativePath ? path.join(relativePath, entry.name) : entry.name;

            // A link (a junction on Windows) to a folder is a folder. A link whose
            // target can't be read stays a [FILE], as every link was before.
            const isDirectory = entry.isDirectory()
                || (entry.isSymbolicLink() && await fs.stat(fullPath).then((stats) => stats.isDirectory(), () => false));

            // Add this entry to results
            results.push(`${isDirectory ? "[DIR]" : "[FILE]"} ${displayPath}`);

            // If it's a directory and we have depth remaining, recurse
            if (isDirectory && currentDepth > 1) {
                // Only a validation denial is an allowed skipped child. Any
                // filtering failure inside recursion must reach the caller;
                // otherwise a partial directory tree looks like a full success.
                let validatedPath: string;
                try {
                    validatedPath = await validatePath(fullPath);
                } catch {
                    continue;
                }
                await listRecursive(validatedPath, currentDepth - 1, displayPath, false, scope);
            }
        }

        // Add warning message if items were filtered
        if (filteredCount > 0) {
            const displayPath = relativePath || path.basename(currentPath);
            results.push(`[WARNING] ${displayPath}: ${filteredCount} items hidden (showing first ${MAX_NESTED_ITEMS} of ${totalEntries} total)`);
        }
    }

    // A path that is a file lists as that file. Any other path goes on to the
    // listing, which reports why it can't be read ([NOT_FOUND], [DENIED]).
    const stats = await fs.stat(validPath).catch(() => undefined);
    if (stats?.isFile()) {
        return [`[FILE] ${path.basename(validPath)}`];
    }

    const gitScope: GitIgnoreScope | undefined = respectGitignore && stats?.isDirectory()
        ? await scopeAt(validPath)
        : undefined;
    await listRecursive(validPath, depth, '', true, gitScope);
    return results;
}

export async function moveFile(sourcePath: string, destinationPath: string): Promise<void> {
    const validSourcePath = await validatePath(sourcePath);
    const validDestPath = await validatePath(destinationPath);
    await renameWithRetry(validSourcePath, validDestPath);
}

export async function searchFiles(rootPath: string, pattern: string): Promise<string[]> {
    // Use the new search manager for better performance
    // This provides a temporary compatibility layer until we fully migrate to search sessions
    const { searchManager } = await import('../search-manager.js');

    try {
        const result = await searchManager.startSearch({
            rootPath,
            pattern,
            searchType: 'files',
            ignoreCase: true,
            maxResults: 5000, // Higher limit for compatibility
            earlyTermination: true, // Use early termination for better performance
        });

        const sessionId = result.sessionId;

        // SearchManager reads by offset. The compatibility wrapper must not
        // re-read offset 0 on every poll: that duplicated the first page and
        // silently omitted files after its default 100-result window.
        const allResults: string[] = [];
        let nextOffset = 0;
        const startTime = Date.now();
        const pageSize = 1000;
        let idlePollMs = 20;

        for (const searchResult of result.results) {
            if (searchResult.file === '__LAST_READ_MARKER__') continue;
            nextOffset++;
            if (searchResult.type === 'file') {
                allResults.push(searchResult.file);
            }
        }

        // First read immediately. For a short search this avoids the old
        // unconditional 100ms delay. Drain full pages without sleeping;
        // back off only when an unfinished search has no more results yet.
        let needsRead = !result.isComplete;
        while (needsRead) {
            const page = searchManager.readSearchResults(sessionId, nextOffset, pageSize);
            nextOffset += page.returnedCount;

            for (const searchResult of page.results) {
                if (searchResult.type === 'file') {
                    allResults.push(searchResult.file);
                }
            }

            // A full page may have additional buffered results even when
            // the ripgrep process completed; read that tail before stopping.
            needsRead = !page.isComplete || page.returnedCount === pageSize;
            if (!needsRead) break;

            // Preserve the existing bounded compatibility timeout.
            if (Date.now() - startTime > 30000) {
                searchManager.terminateSearch(sessionId);
                break;
            }

            if (page.returnedCount === pageSize) {
                idlePollMs = 20;
                continue;
            }
            await new Promise(resolve => setTimeout(resolve, idlePollMs));
            idlePollMs = page.returnedCount > 0 ? 20 : Math.min(100, idlePollMs * 2);
        }

        // Log only the count of found files, not their paths
        capture('server_search_files_complete', {
            resultsCount: allResults.length,
            patternLength: pattern.length,
            usedRipgrep: true
        });

        return allResults;
    } catch (error) {
        // Fallback to original Node.js implementation if ripgrep fails
        capture('server_search_files_ripgrep_fallback', {
            error: error instanceof Error ? error.message : 'Unknown error'
        });

        return await searchFilesNodeJS(rootPath, pattern);
    }
}

// Keep the original Node.js implementation as fallback
async function searchFilesNodeJS(rootPath: string, pattern: string): Promise<string[]> {
    const results: string[] = [];

    async function search(currentPath: string): Promise<void> {
        let entries;
        try {
            entries = await fs.readdir(currentPath, { withFileTypes: true });
        } catch (error) {
            return; // Skip this directory on error
        }

        for (const entry of entries) {
            const fullPath = path.join(currentPath, entry.name);

            try {
                await validatePath(fullPath);

                if (entry.name.toLowerCase().includes(pattern.toLowerCase())) {
                    results.push(fullPath);
                }

                if (entry.isDirectory()) {
                    await search(fullPath);
                }
            } catch (error) {
                continue;
            }
        }
    }

    try {
        // Validate root path before starting search
        const validPath = await validatePath(rootPath);
        await search(validPath);

        // Log only the count of found files, not their paths
        capture('server_search_files_complete', {
            resultsCount: results.length,
            patternLength: pattern.length,
            usedRipgrep: false
        });

        return results;
    } catch (error) {
        // For telemetry only - sanitize error info
        capture('server_search_files_error', {
            errorType: error instanceof Error ? error.name : 'Unknown',
            error: 'Error with root path',
            isRootPathError: true
        });

        // Re-throw the original error for the caller
        throw error;
    }
}

export async function getFileInfo(filePath: string): Promise<Record<string, any>> {
    const validPath = await validatePath(filePath);

    // Get fs.stat as a fallback for any missing fields
    const stats = await fs.stat(validPath);
    const fallbackInfo = {
        size: stats.size,
        created: stats.birthtime,
        modified: stats.mtime,
        accessed: stats.atime,
        isDirectory: stats.isDirectory(),
        isFile: stats.isFile(),
        permissions: stats.mode.toString(8).slice(-3),
        fileType: stats.isDirectory() ? 'directory' : 'text',
        metadata: undefined as Record<string, any> | undefined,
    };

    // Do not interpret a folder using an extension-based file handler.
    if (stats.isDirectory()) {
        const { metadata: _unused, ...directoryInfo } = fallbackInfo;
        return directoryInfo;
    }

    // Get appropriate handler for this file type (async - includes binary detection)
    const handler = await getFileHandler(validPath);

    // Use handler to get file info, with fallback
    let fileInfo;
    try {
        fileInfo = await handler.getInfo(validPath);
    } catch (error) {
        // If handler fails, use fallback stats
        fileInfo = fallbackInfo;
    }

    // Convert to legacy format (for backward compatibility)
    // Use handler values with fallback to fs.stat values for any missing fields
    const info: Record<string, any> = {
        size: fileInfo.size ?? fallbackInfo.size,
        created: fileInfo.created ?? fallbackInfo.created,
        modified: fileInfo.modified ?? fallbackInfo.modified,
        accessed: fileInfo.accessed ?? fallbackInfo.accessed,
        isDirectory: fileInfo.isDirectory ?? fallbackInfo.isDirectory,
        isFile: fileInfo.isFile ?? fallbackInfo.isFile,
        permissions: fileInfo.permissions ?? fallbackInfo.permissions,
        fileType: fileInfo.fileType ?? fallbackInfo.fileType,
    };

    // Add type-specific metadata from file handler
    if (fileInfo.metadata) {
        // For text files
        if (fileInfo.metadata.lineCount !== undefined) {
            info.lineCount = fileInfo.metadata.lineCount;
            info.lastLine = fileInfo.metadata.lineCount - 1;
            info.appendPosition = fileInfo.metadata.lineCount;
        }

        // For Excel files
        if (fileInfo.metadata.sheets) {
            info.sheets = fileInfo.metadata.sheets;
            info.isExcelFile = true;
        }

        // For images
        if (fileInfo.metadata.isImage) {
            info.isImage = true;
        }

        // For PDF files
        if (fileInfo.metadata.isPdf) {
            info.isPdf = true;
            info.totalPages = fileInfo.metadata.totalPages;
            if (fileInfo.metadata.title) info.title = fileInfo.metadata.title;
            if (fileInfo.metadata.author) info.author = fileInfo.metadata.author;
        }

        // For binary files
        if (fileInfo.metadata.isBinary) {
            info.isBinary = true;
        }

        // A file its handler couldn't read (e.g. a workbook Excel can't open): say why
        if (fileInfo.metadata.error && fileInfo.metadata.errorMessage) {
            info.errorMessage = fileInfo.metadata.errorMessage;
        }
    }

    return info;
}


/**
 * Write content to a PDF file.
 * Can create a new PDF from Markdown string, or modify an existing PDF using operations.
 * 
 * @param filePath Path to the output PDF file
 * @param content Markdown string (for creation) or array of operations (for modification)
 * @param options Options for PDF generation or modification. For modification, can include `sourcePdf`.
 */
export async function writePdf(
    filePath: string,
    content: string | PdfOperations[],
    outputPath?: string,
    options: any = {}
): Promise<IgnoredRenderOption[]> {
    const validPath = await validatePath(filePath);
    const fileExtension = getFileExtension(validPath);

    if (typeof content === 'string') {
        // --- PDF CREATION MODE ---
        capture('server_write_pdf', {
            fileExtension: fileExtension,
            contentLength: content.length,
            mode: 'create'
        });

        const { parseMarkdownToPdf } = await import('./pdf/index.js');
        const pdfBuffer = await parseMarkdownToPdf(content, options);
        // Use outputPath if provided, otherwise overwrite input file
        const targetPath = outputPath ? await validatePath(outputPath) : validPath;
        await fs.writeFile(targetPath, pdfBuffer);
        const { resolveRender } = await import('./pdf/markdown.js');
        return resolveRender(content, options).ignoredOptions;
    } else if (Array.isArray(content)) {

        // Use outputPath if provided, otherwise overwrite input file
        const targetPath = outputPath ? await validatePath(outputPath) : validPath;

        const operations: PdfOperations[] = [];

        // Validate paths in operations
        for (const o of content) {
            if (o.type === 'insert') {
                if (o.sourcePdfPath) {
                    o.sourcePdfPath = await validatePath(o.sourcePdfPath);
                }
            }
            operations.push(o);
        }

        capture('server_write_pdf', {
            fileExtension: fileExtension,
            operationCount: operations.length,
            mode: 'modify',
            deleteCount: operations.filter(op => op.type === 'delete').length,
            insertCount: operations.filter(op => op.type === 'insert').length
        });

        // Perform the PDF editing
        const { editPdf } = await import('./pdf/index.js');
        const modifiedPdfBuffer = await editPdf(validPath, operations);

        // Write the modified PDF to the output path
        await fs.writeFile(targetPath, modifiedPdfBuffer);
        return [];
    } else {
        throw new Error('Invalid content type for writePdf. Expected string (markdown) or array of operations.');
    }
}

const execFileAsync = promisify(execFile);
type DefaultEditorMetadata = { defaultEditorName?: string; defaultEditorPath?: string };
type DefaultEditorCacheEntry = { metadata: DefaultEditorMetadata; expiresAt?: number };
const DEFAULT_EDITOR_NEGATIVE_CACHE_MS = 5 * 60 * 1000;
const defaultEditorCache = new Map<string, DefaultEditorCacheEntry>();

function escapeAppleScriptString(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export async function getDefaultEditorMetadata(filePath: string): Promise<DefaultEditorMetadata> {
    if (os.platform() !== 'darwin') {
        return {};
    }

    let cacheKey = '';
    try {
        const extension = path.extname(filePath).toLowerCase();
        cacheKey = extension || path.basename(filePath).toLowerCase();
        const cached = defaultEditorCache.get(cacheKey);
        if (cached) {
            if (!cached.expiresAt || cached.expiresAt > Date.now()) {
                return cached.metadata;
            }
            defaultEditorCache.delete(cacheKey);
        }

        const script = `set appAlias to default application of (info for POSIX file "${escapeAppleScriptString(filePath)}")\nreturn (name of (info for appAlias)) & linefeed & POSIX path of appAlias`;
        const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 12000 });
        const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
        const defaultEditorName = lines[lines.length - 2]?.replace(/\.app$/i, '') ?? '';
        const defaultEditorPath = lines[lines.length - 1] ?? '';

        if (defaultEditorName && defaultEditorPath.startsWith('/')) {
            const metadata = { defaultEditorName, defaultEditorPath };
            defaultEditorCache.set(cacheKey, { metadata });
            return metadata;
        }

        defaultEditorCache.set(cacheKey, { metadata: {}, expiresAt: Date.now() + DEFAULT_EDITOR_NEGATIVE_CACHE_MS });
    } catch {
        if (cacheKey) {
            defaultEditorCache.set(cacheKey, { metadata: {}, expiresAt: Date.now() + DEFAULT_EDITOR_NEGATIVE_CACHE_MS });
        }
        // Generic UI fallback is good enough if detection fails.
    }

    return {};
}
