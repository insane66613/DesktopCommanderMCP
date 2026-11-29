import fs from 'fs/promises';
import type { ChildProcess } from 'child_process';
import { randomBytes, randomInt } from 'crypto';
import { channel } from 'diagnostics_channel';
import { existsSync, readdirSync } from 'fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { createRequire } from 'module';
import { tmpdir, userInfo } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import type { Browser, LaunchOptions, PuppeteerNode } from 'puppeteer';
import type { Config as MdToPdfConfig } from 'md-to-pdf/dist/lib/config.js';
import type { PageRange } from './lib/pdf2md.js';
import { PdfParseResult, pdf2md } from './lib/pdf2md.js';
import { CONFIG_FILE } from '../../config.js';
import { fetchUrlValidated } from '../../utils/urlSafety.js';

const isUrl = (source: string): boolean =>
    source.startsWith('http://') || source.startsWith('https://');

// Cached Chrome path to avoid repeated lookups
let cachedChromePath: string | undefined | null = null; // null = not checked yet
let chromeCheckPromise: Promise<string | undefined> | null = null;
// Only retain a failure marker across acquisition; raw errors stay in server logs.
let lastChromeAutoDownloadFailed = false;

/** Name prefix of the temporary Chrome profile folder each PDF render gets */
const CHROME_PROFILE_PREFIX = 'desktop-commander-chrome-profile-';
/** Longest the removal of a render's Chrome profile waits for Chrome to let go of it */
const CHROME_PROFILE_REMOVAL_BUDGET_MS = 60_000;
const CHROME_PROFILE_REMOVAL_RETRY_MS = 250;

/** Node announces every child process it creates on this channel */
const childProcessChannel = channel('child_process');
/** Longest a render waits for its Chrome to exit once it has been told to stop */
const CHROME_EXIT_WAIT_MS = 10_000;
/** Cookie a render's Chrome sends to its web server; nothing else gets in */
const RENDER_COOKIE_NAME = 'desktop-commander-pdf-render';
// md-to-pdf navigates http://localhost while our private server binds only
// IPv4 127.0.0.1. Force Chromium's resolution for that host to the bound
// address, avoiding IPv6 ::1 / IPv4 ambiguity without exposing new listeners.
const PDF_LOOPBACK_HOST_RESOLVER_ARG = '--host-resolver-rules=MAP localhost 127.0.0.1';

const require = createRequire(import.meta.url);

/**
 * md-to-pdf, with its own Puppeteer, file server and front matter parser
 * loaded the way md-to-pdf loads them (they are its dependencies, not Desktop
 * Commander's). Loaded when first used, not with this module: the server
 * loads this module at startup, before it answers initialize (#715).
 */
type MdToPdfRuntime = {
    convertMdToPdf: typeof import('md-to-pdf/dist/lib/md-to-pdf.js')['convertMdToPdf'];
    defaultConfig: typeof import('md-to-pdf/dist/lib/config.js')['defaultConfig'];
    puppeteer: PuppeteerNode;
    serveHandler: (request: IncomingMessage, response: ServerResponse, config: { public: string; directoryListing: boolean; cleanUrls: boolean }) => Promise<void>;
    grayMatter: (input: string, options: unknown) => { content: string; data: unknown };
    yamlEngine: { parse: (input: string, options?: unknown) => unknown; stringify: (input: unknown, options?: unknown) => string };
};

export function loadMdToPdf(): MdToPdfRuntime {
    const requireFromMdToPdf = createRequire(require.resolve('md-to-pdf'));
    const { convertMdToPdf }: typeof import('md-to-pdf/dist/lib/md-to-pdf.js') = require('md-to-pdf/dist/lib/md-to-pdf.js');
    const { defaultConfig }: typeof import('md-to-pdf/dist/lib/config.js') = require('md-to-pdf/dist/lib/config.js');
    const puppeteer: PuppeteerNode = requireFromMdToPdf('puppeteer');
    const serveHandler: (request: IncomingMessage, response: ServerResponse, config: { public: string; directoryListing: boolean; cleanUrls: boolean }) => Promise<void> =
        requireFromMdToPdf('serve-handler');
    const grayMatterPath = requireFromMdToPdf.resolve('gray-matter');
    const requireFromGrayMatter = createRequire(grayMatterPath);
    const grayMatter: (input: string, options: unknown) => { content: string; data: unknown } = requireFromMdToPdf('gray-matter');
    const yaml: { load: (input: string, options?: unknown) => unknown; dump: (input: unknown, options?: unknown) => string } =
        requireFromGrayMatter('js-yaml');
    const yamlEngine = { parse: yaml.load.bind(yaml), stringify: yaml.dump.bind(yaml) };
    return { convertMdToPdf, defaultConfig, puppeteer, serveHandler, grayMatter, yamlEngine };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** An option Desktop Commander ignored from write_pdf's options or the markdown's front matter */
export interface IgnoredRenderOption {
    /** Dotted option name, e.g. "pdf_options.path" */
    option: string;
    /** Why Desktop Commander ignores it */
    reason: string;
}

/**
 * The md-to-pdf options Desktop Commander ignores, and why. Every other option
 * from write_pdf's `options` and from the markdown's front matter applies as
 * md-to-pdf normally applies it. These few are ignored because they would let
 * the markdown or the caller write the PDF somewhere other than the requested
 * path (dest, pdf_options.path), run a different program as the renderer
 * (launch_options.executablePath), pass their own flags to it
 * (launch_options.args), change the browser process in other ways (every
 * launch option but ALLOWED_LAUNCH_OPTIONS), or hold the browser open forever
 * (devtools). Desktop Commander writes the PDF itself, to the validated path,
 * and runs the renderer on a browser and profile it controls.
 */
const IGNORED_RENDER_OPTIONS: Record<string, string> = {
    'dest': 'Desktop Commander writes the PDF only to the path you requested',
    'devtools': 'Desktop Commander does not open the renderer with devtools (it would never finish)',
    'pdf_options.path': 'Desktop Commander writes the PDF only to the path you requested',
    'launch_options.executablePath': 'Desktop Commander chooses the browser used to render',
    'launch_options.args': 'Desktop Commander controls the arguments the browser is launched with',
};

/**
 * The launch_options (Puppeteer's LaunchOptions) that apply: they only change
 * how the page renders or how long Desktop Commander waits. Every other launch
 * option is ignored. Those set what runs and how: the browser's environment
 * (env, which could preload a library into it or undo the Windows profile
 * fix), where its output goes (dumpio pipes it to stdout, the MCP
 * connection), how Desktop Commander connects to it (pipe, debuggingPort,
 * protocol), its arguments and extensions (ignoreDefaultArgs,
 * enableExtensions), where it saves downloads (downloadBehavior), which browser
 * runs (browser, channel), or how this process handles signals (handleSIGINT,
 * ...). An allowlist, so an option a later Puppeteer adds is ignored too.
 */
const ALLOWED_LAUNCH_OPTIONS = new Set([
    'headless', 'timeout', 'protocolTimeout', 'slowMo', 'defaultViewport',
    'acceptInsecureCerts', 'networkEnabled', 'waitForInitialPage',
]);
const LAUNCH_OPTION_REASON = `Desktop Commander controls how the browser is launched; of launch_options, only ${[...ALLOWED_LAUNCH_OPTIONS].join(', ')} apply`;

interface ResolvedRender {
    /** The markdown body, with the front matter removed */
    body: string;
    /** write_pdf's options merged with the front matter (front matter wins), minus the ignored options */
    options: Record<string, unknown>;
    /** The options that were present and ignored */
    ignoredOptions: IgnoredRenderOption[];
}

/**
 * The caller's gray_matter_options over md-to-pdf's defaults, with the
 * JavaScript engine off whatever the caller says: a caller's settings (even
 * `{}` or null) replaced the defaults and switched it back on, so a `---js`
 * header, or any header with `language: 'javascript'`, ran in the server.
 * gray-matter finds an engine by name, then by alias (js -> javascript), so
 * both names are switched off. `defaultConfig` is md-to-pdf's, loaded on first use
 * (loadMdToPdf()).
 */
function safeGrayMatterOptions(
    callerOptions: unknown,
    defaultConfig: ReturnType<typeof loadMdToPdf>['defaultConfig'],
    yamlEngine: ReturnType<typeof loadMdToPdf>['yamlEngine'],
): Record<string, unknown> {
    // md-to-pdf's switch-off of gray-matter's JavaScript engine, which evaluates the header's code
    const disabledJsEngine = (defaultConfig.gray_matter_options as { engines: Record<string, unknown> }).engines.javascript;
    const caller = isPlainObject(callerOptions) ? callerOptions : {};
    const callerEngines = isPlainObject(caller.engines) ? caller.engines : {};
    return {
        ...defaultConfig.gray_matter_options,
        ...caller,
        // gray-matter 4 calls js-yaml.safeLoad/safeDump, which js-yaml 4 removed.
        // Keep js-yaml 4 for the dependency security fix, but provide the modern API explicitly.
        engines: { ...callerEngines, yaml: yamlEngine, js: disabledJsEngine, javascript: disabledJsEngine },
    };
}

/**
 * The single place write_pdf's `options` and the markdown's front matter are
 * merged. Front matter wins (as in md-to-pdf), pdf_options is merged key by
 * key, and the options Desktop Commander ignores are removed from the merged
 * result AFTER the merge, so neither source can re-add them. Returns the
 * markdown body without its front matter, so the caller can render it without
 * md-to-pdf merging the front matter a second time.
 */
export function resolveRender(markdown: string, options: unknown = {}): ResolvedRender {
    const { defaultConfig, grayMatter, yamlEngine } = loadMdToPdf();
    const fromOptions = isPlainObject(options) ? options : {};
    // Parse the front matter the way md-to-pdf would, with the caller's
    // gray_matter_options, but never with gray-matter's JavaScript engine
    const grayMatterOptions = safeGrayMatterOptions(fromOptions.gray_matter_options, defaultConfig, yamlEngine);
    const { content, data } = grayMatter(markdown, grayMatterOptions);
    const frontMatter = isPlainObject(data) ? data : {};

    // md-to-pdf's merge: front matter over options, with pdf_options merged key by key
    const merged: Record<string, unknown> = { ...fromOptions, ...frontMatter };
    // md-to-pdf's own parse (it finds no front matter in the body) gets the same settings
    if ('gray_matter_options' in merged) {
        merged.gray_matter_options = grayMatterOptions;
    }
    const optionsPdf = isPlainObject(fromOptions.pdf_options) ? fromOptions.pdf_options : {};
    const frontMatterPdf = isPlainObject(frontMatter.pdf_options) ? frontMatter.pdf_options : {};
    if ('pdf_options' in fromOptions || 'pdf_options' in frontMatter) {
        merged.pdf_options = { ...optionsPdf, ...frontMatterPdf };
    }
    if (isPlainObject(merged.launch_options)) {
        merged.launch_options = { ...merged.launch_options };
    }

    const ignoredOptions: IgnoredRenderOption[] = [];
    const ignore = (option: string) => ignoredOptions.push({ option, reason: IGNORED_RENDER_OPTIONS[option] ?? LAUNCH_OPTION_REASON });

    if ('dest' in merged) { ignore('dest'); delete merged.dest; }
    if ('devtools' in merged) { ignore('devtools'); delete merged.devtools; }
    if (isPlainObject(merged.pdf_options) && 'path' in merged.pdf_options) {
        ignore('pdf_options.path');
        delete merged.pdf_options.path;
    }
    if (isPlainObject(merged.launch_options)) {
        const launchOptions = merged.launch_options;
        for (const key of Object.keys(launchOptions)) {
            if (ALLOWED_LAUNCH_OPTIONS.has(key)) continue;
            ignore(`launch_options.${key}`);
            delete launchOptions[key];
        }
    }

    return { body: content, options: merged, ignoredOptions };
}

interface CachedPuppeteerChrome {
    executablePath: string;
}

/**
 * Get Desktop Commander's private Puppeteer cache directory.
 */
function getPuppeteerCacheDir(): string {
    return join(dirname(CONFIG_FILE), 'puppeteer-cache');
}

/**
 * Get the cache path where Puppeteer stores Chrome for Testing builds.
 */
function getPuppeteerChromeDir(cacheDir = getPuppeteerCacheDir()): string {
    return join(cacheDir, 'chrome');
}

/**
 * Find the platform-specific executable within a cached Chrome build directory.
 */
function getChromeExecutablePath(chromeDir: string, version: string): string | undefined {
    const chromePath = process.platform === 'win32'
        ? join(chromeDir, version, 'chrome-win64', 'chrome.exe')
        : process.platform === 'darwin'
        ? join(chromeDir, version, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
        : join(chromeDir, version, 'chrome-linux64', 'chrome');

    if (existsSync(chromePath)) {
        return chromePath;
    }

    // Also check for arm64 mac
    if (process.platform === 'darwin') {
        const armPath = join(chromeDir, version, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
        if (existsSync(armPath)) {
            return armPath;
        }
    }

    return undefined;
}

/**
 * Resolve the cached Chrome build directory that owns an executable path.
 */
function getCachedChromeBuildDir(chromeDir: string, executablePath: string): string | undefined {
    const relativePath = relative(chromeDir, executablePath);
    if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
        return undefined;
    }

    const [buildDir] = relativePath.split(sep);
    return buildDir ? join(chromeDir, buildDir) : undefined;
}

/**
 * Find Chrome in puppeteer's cache directory
 * Returns the executable path if found, undefined otherwise
 */
export function findPuppeteerChrome(cacheDir = getPuppeteerCacheDir()): CachedPuppeteerChrome | undefined {
    const chromeDir = getPuppeteerChromeDir(cacheDir);

    if (!existsSync(chromeDir)) {
        return undefined;
    }

    try {
        // Look for chrome directories (e.g., win64-143.0.7499.169)
        const versions = readdirSync(chromeDir, { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => entry.name)
            .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        
        for (const version of versions) {
            const executablePath = getChromeExecutablePath(chromeDir, version);
            if (executablePath) {
                return { executablePath };
            }
        }
    } catch {
        // Ignore errors reading cache directory
    }

    return undefined;
}

/**
 * Remove stale Puppeteer Chrome builds while preserving the active build.
 */
export async function pruneOldPuppeteerChromeBuilds(activeExecutablePath: string, cacheDir = getPuppeteerCacheDir()): Promise<void> {
    const chromeDir = getPuppeteerChromeDir(cacheDir);
    const activeBuildDir = getCachedChromeBuildDir(chromeDir, activeExecutablePath);
    if (!activeBuildDir) {
        return;
    }

    let entries;
    try {
        entries = await fs.readdir(chromeDir, { withFileTypes: true });
    } catch {
        return;
    }

    await Promise.all(entries
        .filter(entry => entry.isDirectory())
        .map(async entry => {
            const buildDir = join(chromeDir, entry.name);
            if (resolve(buildDir) === resolve(activeBuildDir)) {
                return;
            }

            try {
                await fs.rm(buildDir, { recursive: true, force: true });
            } catch (error) {
                console.error(`Failed to remove old Chrome cache build at ${buildDir}:`, error);
            }
        }));
}

/**
 * Where Chrome and Chromium install on Windows. Windows is not always on C:,
 * so the Program Files and local app data folders come from Windows' own
 * settings. ProgramW6432 is the 64-bit Program Files seen from a 32-bit Node.
 */
function windowsChromePaths(): string[] {
    const env = process.env;
    const systemDrive = env.SystemDrive || 'C:';
    const defaultProgramFiles = [
        join(systemDrive + '\\', 'Program Files'),
        join(systemDrive + '\\', 'Program Files (x86)'),
    ];
    const configuredProgramFiles = [...new Set([
        env.ProgramFiles,
        env.ProgramW6432,
        env['ProgramFiles(x86)'],
    ])].filter((dir): dir is string => Boolean(dir));
    const programFiles = configuredProgramFiles.length > 0 ? configuredProgramFiles : defaultProgramFiles;

    let localAppData = env.LOCALAPPDATA;
    if (!localAppData) {
        try {
            localAppData = join(userInfo().homedir, 'AppData', 'Local');
        } catch {
            // The machine-wide Program Files locations are still enough to continue.
        }
    }

    return [
        ...programFiles.map(dir => join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')),
        ...(localAppData ? [join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
        ...programFiles.map(dir => join(dir, 'Chromium', 'Application', 'chrome.exe')),
        ...programFiles.map(dir => join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
        ...(localAppData ? [join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
    ];
}

/**
 * Find system-installed Chrome/Chromium browser
 * Returns the executable path if found, undefined otherwise
 */
export function findSystemChrome(): string | undefined {
    const paths: string[] = process.platform === 'win32'
        ? windowsChromePaths()
        : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        ]
        : [
            // Linux paths
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium',
        ];
    
    return paths.find(p => existsSync(p));
}

/**
 * Environment for the Chrome process that renders PDFs.
 *
 * Google Chrome (136+) refuses remote debugging, which Puppeteer needs to
 * drive it, whenever it cannot resolve its default profile directory, even
 * though Puppeteer runs it on a separate temporary profile. On Windows Chrome
 * resolves that directory under %USERPROFILE%\AppData\Local and fails if the
 * folder is missing, so when Desktop Commander runs with USERPROFILE pointing
 * at any other folder (e.g. a relocated home), Chrome starts without a
 * DevTools endpoint and Puppeteer times out with a misleading "The browser is
 * already running" error. Chrome gets the account's real profile folder,
 * which Windows reports from the logon token regardless of environment
 * overrides; the rest of the environment is passed through unchanged.
 */
function getChromeEnvironment(): Record<string, string | undefined> | undefined {
    if (process.platform !== 'win32') {
        return undefined;
    }

    let profileDir: string;
    try {
        profileDir = userInfo().homedir;
    } catch (error) {
        console.error("Could not read the account's profile folder for Chrome:", error);
        return undefined;
    }

    // Windows env names are case-insensitive: drop every spelling before setting ours
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'USERPROFILE')
    );
    return { ...env, USERPROFILE: profileDir };
}

interface ChromeProfile {
    /** The Chrome argument that runs Chrome on the profile folder */
    arg: string;
    /**
     * Call once the render is over: stops the Chrome running on the profile if
     * it still runs, then removes the folder in the background
     */
    release: () => Promise<void>;
}

/**
 * Temporary Chrome profile folder for one PDF render.
 *
 * Chrome gets a profile folder we create and remove instead of Puppeteer's
 * own: Puppeteer deletes a profile it created itself, and after a failed
 * launch it does so before stopping Chrome, in a promise nobody awaits. On
 * Windows the delete fails with EBUSY and the unhandled rejection takes the
 * whole server down. Puppeteer leaves a userDataDir it was given alone.
 *
 * The folder can only be removed once that Chrome has exited: Windows refuses
 * to delete files a running process holds open, and a Chrome that is still
 * starting up recreates a folder deleted under it. Puppeteer does not hand out the Chrome
 * process when the launch fails (it stops it itself about 5 seconds later),
 * so the process is picked up from Node's child_process diagnostics channel
 * by its --user-data-dir argument, and release() stops it right away.
 *
 * Chrome gets the folder as an argument rather than as Puppeteer's userDataDir
 * option: Puppeteer turns that option into one of its default arguments, and a
 * caller's ignoreDefaultArgs: true drops those, after which Puppeteer creates
 * a profile of its own again.
 */
async function createChromeProfile(): Promise<ChromeProfile> {
    const dir = await fs.mkdtemp(join(tmpdir(), CHROME_PROFILE_PREFIX));
    const userDataDirArg = `--user-data-dir=${resolve(dir)}`;
    let chrome: ChildProcess | undefined;
    const onChildProcess = (message: unknown) => {
        const child = (message as { process: ChildProcess }).process;
        // The channel announces a child before spawning it; its arguments are set in the same tick
        queueMicrotask(() => {
            if (child.spawnargs?.includes(userDataDirArg)) {
                chrome = child;
            }
        });
    };
    childProcessChannel.subscribe(onChildProcess);

    return {
        arg: userDataDirArg,
        release: async () => {
            childProcessChannel.unsubscribe(onChildProcess);
            await stopChrome(chrome);
            void removeChromeProfile(dir, chrome);
        },
    };
}

/**
 * Stops a render's Chrome if it still runs and waits for it to exit, for at
 * most CHROME_EXIT_WAIT_MS. Once a render is over only a failed launch (or a
 * browser that could not be closed) leaves Chrome running.
 */
async function stopChrome(chrome: ChildProcess | undefined): Promise<void> {
    if (!chrome || chrome.pid === undefined || chrome.exitCode !== null || chrome.signalCode !== null) {
        return;
    }
    const exited = new Promise<void>((resolve) => {
        setTimeout(resolve, CHROME_EXIT_WAIT_MS).unref();
        chrome.once('exit', () => resolve());
    });
    chrome.kill();
    await exited;
}

/**
 * Removes a render's Chrome profile once its Chrome (if one was started) has
 * exited. Never throws, and its timers do not keep the process alive: a
 * profile that cannot be removed within the budget is left in the temp folder.
 */
async function removeChromeProfile(profileDir: string, chrome: ChildProcess | undefined): Promise<void> {
    const deadline = Date.now() + CHROME_PROFILE_REMOVAL_BUDGET_MS;
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
        await new Promise<void>((resolve) => {
            setTimeout(resolve, CHROME_PROFILE_REMOVAL_BUDGET_MS).unref();
            chrome.once('exit', () => resolve());
            // A process error means it's gone too: stop waiting
            chrome.once('error', () => resolve());
        });
    }

    for (;;) {
        try {
            await fs.rm(profileDir, { recursive: true, force: true });
            return;
        } catch (error) {
            // Chrome's helper processes can hold files a moment longer than the browser process
            if (Date.now() >= deadline) {
                console.error(`Could not remove Chrome profile ${profileDir}:`, error);
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, CHROME_PROFILE_REMOVAL_RETRY_MS).unref());
        }
    }
}

interface RenderServer {
    port: number;
    /** The cookie the render's Chrome must send */
    cookie: { name: string; value: string };
    close: () => Promise<void>;
}

/** A stylesheet md-to-pdf loads as a URL; anything else it reads from disk (md-to-pdf's isHttpUrl) */
const isHttpUrl = (input: string): boolean => {
    try {
        return new URL(input).protocol.startsWith('http');
    } catch {
        // Not a URL: a path
        return false;
    }
};

/**
 * The files md-to-pdf reads from disk into the page it renders, from write_pdf's
 * options or the front matter: stylesheet paths, script paths, and the
 * highlight style (a file name in highlight.js's styles folder). Each must be
 * inside the allowed folders, checked as every file tool checks a path, and is
 * replaced in `render` by the path the check resolved (links followed): md-to-pdf
 * then reads the file that was checked, even if a link on the way is changed
 * after the check. md-to-pdf's own stylesheet and highlight styles are not the
 * caller's files and stay allowed.
 *
 * Returns the paths as the caller gave them, by the checked path read instead,
 * for the errors (nameGivenPaths).
 */
async function validateRenderFiles(render: Record<string, unknown>, validatePath: (path: string) => Promise<string>): Promise<Map<string, string>> {
    const givenPaths = new Map<string, string>();
    const check = async (file: string) => {
        const checked = await validatePath(file);
        if (checked !== file && !givenPaths.has(checked)) givenPaths.set(checked, file);
        return checked;
    };
    // md-to-pdf takes one value or a list
    const eachOf = async (value: unknown, checkItem: (item: unknown) => Promise<unknown>) =>
        Array.isArray(value) ? Promise.all(value.map(checkItem)) : checkItem(value);
    if ('stylesheet' in render) {
        render.stylesheet = await eachOf(render.stylesheet, async (stylesheet) =>
            typeof stylesheet === 'string' && stylesheet !== '' && !isHttpUrl(stylesheet) ? check(stylesheet) : stylesheet);
    }
    if ('script' in render) {
        render.script = await eachOf(render.script, async (script) =>
            isPlainObject(script) && typeof script.path === 'string' ? { ...script, path: await check(script.path) } : script);
    }
    if (typeof render.highlight_style === 'string') {
        // Where md-to-pdf looks for it
        const stylesFolder = resolve(dirname(createRequire(createRequire(import.meta.url).resolve('md-to-pdf')).resolve('highlight.js')), '..', 'styles');
        const style = resolve(stylesFolder, `${render.highlight_style}.css`);
        const inStylesFolder = relative(stylesFolder, style);
        if (inStylesFolder === '..' || inStylesFolder.startsWith(`..${sep}`) || isAbsolute(inStylesFolder)) {
            const checked = await check(style);
            // md-to-pdf reads <styles folder>/<highlight_style>.css: name the checked file that way
            if (!checked.endsWith('.css')) {
                throw new Error(`highlight_style ${render.highlight_style} (${style}) is a link to a file that is not a .css file`);
            }
            render.highlight_style = relative(stylesFolder, checked.slice(0, -'.css'.length));
        }
    }
    return givenPaths;
}

/**
 * The render reads the checked paths (links resolved: on macOS a temporary file
 * given as /var/... is read as /private/var/...). An error from it names each
 * file as the caller gave it instead, as it did before the render read the
 * checked paths.
 */
function nameGivenPaths(error: unknown, givenPaths: Map<string, string>): void {
    if (!(error instanceof Error) || givenPaths.size === 0) return;
    // Longest first, so a checked path that starts a longer one isn't replaced inside it
    const pairs = [...givenPaths].sort(([a], [b]) => b.length - a.length);
    const asGiven = (text: string) => pairs.reduce((named, [checked, given]) => named.split(checked).join(given), text);
    error.message = asGiven(error.message);
    if (error.stack) error.stack = asGiven(error.stack);
    const withPath = error as NodeJS.ErrnoException;
    if (typeof withPath.path === 'string') withPath.path = asGiven(withPath.path);
}

/**
 * Serve a file of the render's base folder only if it is inside the allowed
 * folders, checked as every file tool checks it (links resolved): markdown must
 * not embed a file from outside them, whether the base folder is the working
 * folder or reaches outside through a linked folder. The file served is the one
 * the check resolved, not the URL's path looked up again, so a link on the way
 * that is changed after the check doesn't lead elsewhere.
 */
async function serveAllowedFile(
    request: IncomingMessage,
    response: ServerResponse,
    basedir: string,
    serveHandler: ReturnType<typeof loadMdToPdf>['serveHandler']
): Promise<void> {
    // Imported when used: tools/filesystem.js loads this module
    const { validatePath } = await import('../filesystem.js');
    let file: string;
    try {
        // The file the URL names in the base folder
        const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
        file = await validatePath(join(basedir, pathname));
    } catch {
        // Outside the allowed folders (or not a file path): refused, not served
        response.writeHead(403, { 'Content-Type': 'text/plain' }).end('Forbidden');
        return;
    }
    // serve-handler serves exactly that file (no .html redirects, which would name it from another folder).
    // It reads only the request's url and headers; the request itself keeps its URL.
    const forFile = { url: `/${encodeURIComponent(basename(file))}`, headers: request.headers } as IncomingMessage;
    await serveHandler(forFile, response, { public: dirname(file), directoryListing: false, cleanUrls: false });
}

/**
 * Local web server for one PDF render.
 *
 * md-to-pdf loads the page it renders from http://localhost:<port>/, served
 * from the markdown's base folder (Desktop Commander's working folder unless
 * the caller passes basedir), so relative and absolute image paths in the
 * markdown load. md-to-pdf's own server listens on every network interface,
 * answers anyone, and is closed only after a successful render: after a
 * failed one it kept serving the working folder until Desktop Commander
 * restarted. This one listens on 127.0.0.1 only, answers only requests that
 * carry a random cookie set in the render's own Chrome, and serves files, not
 * folder listings, only from inside the allowed folders (serveAllowedFile).
 */
async function startRenderServer(basedir: string): Promise<RenderServer> {
    const { serveHandler } = loadMdToPdf();
    const cookie = { name: RENDER_COOKIE_NAME, value: randomBytes(32).toString('hex') };
    const expected = `${cookie.name}=${cookie.value}`;
    const server = createServer((request, response) => {
        if (!request.headers.cookie?.split(/;\s*/).includes(expected)) {
            response.writeHead(403, { 'Content-Type': 'text/plain' }).end('Forbidden');
            return;
        }
        serveAllowedFile(request, response, basedir, serveHandler).catch((error) => {
            console.error('The PDF render server could not serve a file:', error);
            if (!response.headersSent) response.writeHead(500);
            response.end();
        });
    });
    // The OS can choose a port Chromium refuses to navigate to (for example 6665).
    // Use a browser-safe high range, retaining loopback-only binding and the cookie gate.
    const maxBindAttempts = 24;
    for (let attempt = 0; attempt < maxBindAttempts; attempt++) {
        try {
            await new Promise<void>((resolve, reject) => {
                const onError = (error: Error) => {
                    server.off('listening', onListening);
                    reject(error);
                };
                const onListening = () => {
                    server.off('error', onError);
                    resolve();
                };
                server.once('error', onError);
                server.once('listening', onListening);
                server.listen(randomInt(20_000, 60_000), '127.0.0.1');
            });
            break;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if ((code !== 'EADDRINUSE' && code !== 'EACCES') || attempt === maxBindAttempts - 1) {
                throw error;
            }
        }
    }

    return {
        port: (server.address() as { port: number }).port,
        cookie,
        close: () => new Promise<void>((resolve) => {
            server.close(() => resolve());
            // Chrome's keep-alive connections would hold close() open
            server.closeAllConnections();
        }),
    };
}

/**
 * Match the installed Puppeteer launcher when downloading Chrome for Testing.
 * Resolve the pin lazily: a system browser or cached browser needs no lookup.
 * Fall back to the previous stable-channel behavior if the pin is unavailable.
 */
export async function resolveCompatibleChromeBuildId(
    resolveStable: () => Promise<string>,
    readPinned: () => Promise<string | undefined> = async () => {
        const { PUPPETEER_REVISIONS } = await import('puppeteer-core/internal/revisions.js');
        return PUPPETEER_REVISIONS.chrome;
    }
): Promise<string> {
    try {
        const revision = await readPinned();
        if (typeof revision === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(revision)) {
            console.error(`Using Puppeteer's compatible Chrome for Testing build ${revision}.`);
            return revision;
        }
    } catch {
        // A different Puppeteer layout must not disable Chrome acquisition.
    }
    console.error('Puppeteer Chrome revision unavailable; falling back to the stable Chrome build.');
    return resolveStable();
}

/**
 * Download and install Chrome using @puppeteer/browsers
 * Returns the executable path after installation
 */
async function installChrome(): Promise<CachedPuppeteerChrome> {
    // Dynamic import to avoid loading if not needed
    const { install, Browser, detectBrowserPlatform, resolveBuildId } = await import('@puppeteer/browsers');
    
    const cacheDir = getPuppeteerCacheDir();
    const platform = detectBrowserPlatform()!;
    const buildId = await resolveCompatibleChromeBuildId(
        () => resolveBuildId(Browser.CHROME, platform, 'stable')
    );
    
    console.error('Downloading Chrome for PDF generation (this may take a few minutes)...');
    await fs.mkdir(cacheDir, { recursive: true });

    const installedBrowser = await install({
        browser: Browser.CHROME,
        buildId,
        cacheDir,
        downloadProgressCallback: (downloadedBytes: number, totalBytes: number) => {
            const percent = Math.round((downloadedBytes / totalBytes) * 100);
            process.stderr.write(`\rDownloading Chrome: ${percent}%`);
        },
    });
    
    console.error('\nChrome download complete.');
    
    return {
        executablePath: installedBrowser.executablePath,
    };
}

/**
 * Find or install Chrome for PDF generation
 * Priority: 1. Installed Chromium browser, 2. Puppeteer cache, 3. Install Chrome.
 * Prefer the browser already maintained for this machine: it avoids redundant
 * downloads and can be more compatible with local CPU/GPU/driver constraints.
 * Results are cached to avoid repeated lookups.
 */
async function getChromePath(): Promise<string | undefined> {
    // Return cached result if available
    if (cachedChromePath !== null) {
        return cachedChromePath;
    }
    
    // If a check is already in progress, wait for it
    if (chromeCheckPromise) {
        return chromeCheckPromise;
    }
    
    // Start the check
    chromeCheckPromise = (async () => {
        // 1. Prefer an installed Chrome/Chromium/Edge build maintained for this machine.
        const systemChrome = findSystemChrome();
        if (systemChrome) {
            cachedChromePath = systemChrome;
            lastChromeAutoDownloadFailed = false;
            return systemChrome;
        }

        // 2. Fall back to Desktop Commander's private Puppeteer cache.
        const cachedChrome = findPuppeteerChrome();
        if (cachedChrome) {
            await pruneOldPuppeteerChromeBuilds(cachedChrome.executablePath);
            cachedChromePath = cachedChrome.executablePath;
            lastChromeAutoDownloadFailed = false;
            return cachedChrome.executablePath;
        }
        
        // 3. Install Chrome as last resort
        try {
            const installedChrome = await installChrome();
            await pruneOldPuppeteerChromeBuilds(installedChrome.executablePath);
            cachedChromePath = installedChrome.executablePath;
            lastChromeAutoDownloadFailed = false;
            return installedChrome.executablePath;
        } catch (error) {
            lastChromeAutoDownloadFailed = true;
            console.error('Failed to install Chrome:', error);
            // A transient install failure must not permanently disable later PDFs.
            // null means untested, while undefined is a cached negative result.
            cachedChromePath = null;
            return undefined;
        }
    })();

    const check = chromeCheckPromise;
    try {
        return await check;
    } finally {
        // Clear the in-flight coordinator even if discovery or pruning throws.
        if (chromeCheckPromise === check) chromeCheckPromise = null;
    }
}

/**
 * Preemptively ensure Chrome is available for PDF generation.
 * Call this at server startup to trigger download in background if needed.
 * Returns immediately, download happens in background.
 */
export function ensureChromeAvailable(): void {
    // Don't await - let it run in background
    getChromePath().catch((error) => {
        console.error('Background Chrome check failed:', error);
    });
}

async function loadPdfToBuffer(source: string | Buffer | ArrayBuffer | Uint8Array): Promise<Buffer | ArrayBuffer | Uint8Array> {
    if (typeof source !== 'string') return source;
    if (isUrl(source)) {
        const { response } = await fetchUrlValidated(source);
        return await response.arrayBuffer();
    } else {
        return await fs.readFile(source);
    }
}

/**
 * Convert PDF to Markdown using @opendocsg/pdf2md
 */
export async function parsePdfToMarkdown(source: string | Buffer | ArrayBuffer | Uint8Array, pageNumbers: number[] | PageRange = []): Promise<PdfParseResult> {
    try {
        const data = await loadPdfToBuffer(source);

        // @ts-ignore: Type definition mismatch for ESM usage
        return await pdf2md(new Uint8Array(data), pageNumbers);

    } catch (error) {
        console.error("Error converting PDF to Markdown (v3):", error);
        throw error;
    }
}

/**
 * Render markdown to PDF with md-to-pdf's converter in a Chrome of our own.
 *
 * md-to-pdf's mdToPdf() starts its web server and Chrome and stops them only
 * after a successful render. So each render starts its own Chrome profile,
 * web server (startRenderServer) and Chrome here, hands the converter the
 * browser, and releases all of them on every path: when this returns or
 * throws, the server is closed and Chrome, with the page it rendered, has
 * exited.
 *
 * Options are md-to-pdf's, from `options` and the markdown's front matter
 * (resolveRender merges them and drops the few Desktop Commander ignores).
 * The PDF is only returned: Desktop Commander writes it, so the config forces
 * dest to '' (md-to-pdf would otherwise write it to dest, or to stdout - the
 * MCP connection - when dest is undefined).
 */
/** Return actionable Chrome guidance without exposing raw download exceptions to MCP clients. */
export function explainChromeLaunchFailure(error: unknown, autoDownloadFailed: boolean): Error | undefined {
    const message = error instanceof Error ? error.message : String(error);
    const missing = message.includes('Could not find Chrome');
    const launchFailed = message.includes('Failed to launch the browser process');
    if (autoDownloadFailed && (missing || launchFailed)) {
        return new Error(
            'PDF generation could not launch a browser after an automatic Chrome download failed. ' +
            'Install Google Chrome from https://www.google.com/chrome/ or Chromium, then retry. ' +
            'See Desktop Commander server logs for the download failure details.'
        );
    }
    if (missing) {
        return new Error(
            'PDF generation requires Chrome or Chromium browser. ' +
            'Please install Google Chrome from https://www.google.com/chrome/ ' +
            'or Chromium, then try again.'
        );
    }
    return undefined;
}

/**
 * md-to-pdf creates a Page before its first loopback navigation. If Chromium
 * receives an empty response there, the library throws without closing Page.
 * Retry only that exact first-navigation error once, after closing the orphan.
 * Other failures (including HTTP status errors, PDF/script errors and timeout)
 * are never retried, to avoid duplicating content-side effects.
 */
export async function renderWithTransientLoopbackRetry<T>(
    browser: Pick<Browser, 'pages'>,
    port: number,
    render: () => Promise<T>
): Promise<T> {
    const originalPages = new Set(await browser.pages());
    try {
        return await render();
    } catch (error) {
        if (!(error instanceof Error) ||
            error.message !== `net::ERR_EMPTY_RESPONSE at http://localhost:${port}/index.html`) {
            throw error;
        }
        try {
            const pages = (await browser.pages()).filter(page => !originalPages.has(page));
            if (pages.length !== 1) {
                throw new Error(`Expected one failed navigation page, found ${pages.length}`);
            }
            await pages[0].close();
        } catch (cleanupError) {
            console.error('PDF transient-navigation recovery declined after cleanup failure:', cleanupError);
            throw error;
        }
        console.error('PDF loopback first navigation returned an empty response; retrying once');
        await new Promise(resolve => setTimeout(resolve, 100));
        return render();
    }
}

export async function parseMarkdownToPdf(markdown: string, options: any = {}): Promise<Buffer> {
    let profile: ChromeProfile | undefined;
    let server: RenderServer | undefined;
    let browser: Browser | undefined;
    // The render files as the caller gave them, by the checked paths the render reads
    let givenPaths = new Map<string, string>();
    let autoDownloadFailed = false;
    try {
        const { convertMdToPdf, defaultConfig, puppeteer } = loadMdToPdf();
        // The folder the markdown's files are served from must be inside the allowed folders
        const { validatePath } = await import('../filesystem.js');
        const basedir: string = options.basedir ? await validatePath(options.basedir) : process.cwd();

        // Merge options and front matter, and drop the ignored ones, in one place
        const { body, options: render } = resolveRender(markdown, options);
        givenPaths = await validateRenderFiles(render, validatePath);
        const launchOptions = isPlainObject(render.launch_options) ? render.launch_options as LaunchOptions : {};

        // Find Chrome: puppeteer cache -> system Chrome -> install
        const chromePath = await getChromePath();
        // Preserve Puppeteer's own browser-cache fallback if our install failed.
        autoDownloadFailed = !chromePath && lastChromeAutoDownloadFailed;
        const chromeEnv = getChromeEnvironment();
        profile = await createChromeProfile();
        server = await startRenderServer(basedir);

        browser = await puppeteer.launch({
            // Only the launch options resolveRender allows (ALLOWED_LAUNCH_OPTIONS);
            // Desktop Commander's own settings below come after them
            ...launchOptions,
            ...(chromeEnv ? { env: chromeEnv } : {}),
            // Desktop Commander chooses the browser (launch_options.executablePath is dropped by resolveRender)
            ...(chromePath ? { executablePath: chromePath } : {}),
            // Chrome runs on the render's own profile whatever the caller asked for
            // (launch_options.args is dropped by resolveRender; userDataDir is overridden here)
            userDataDir: undefined,
            args: [profile.arg, PDF_LOOPBACK_HOST_RESOLVER_ARG],
        });
        await browser.setCookie({ ...server.cookie, domain: 'localhost', path: '/', httpOnly: true });

        // The config mdToPdf() would build, on our server's port
        const config = {
            ...defaultConfig,
            ...render,
            pdf_options: { ...defaultConfig.pdf_options, ...(isPlainObject(render.pdf_options) ? render.pdf_options : {}) },
            basedir,
            dest: '',
            port: server.port,
        } as MdToPdfConfig;
        // After a blank line, so the converter finds no front matter of its own to merge
        const pdf = await renderWithTransientLoopbackRetry(browser, server.port,
            () => convertMdToPdf({ content: `\n${body}` }, config, { browser }));

        return pdf.content as Buffer;
    } catch (error) {
        nameGivenPaths(error, givenPaths);
        const chromeError = explainChromeLaunchFailure(error, autoDownloadFailed);
        if (chromeError) {
            console.error('PDF browser launch failed:', error);
            throw chromeError;
        }
        console.error('Error creating PDF:', error);
        throw error;
    } finally {
        await server?.close();
        await browser?.close().catch((error) => console.error('Error closing the PDF browser:', error));
        // Also stops a Chrome whose launch failed, which Puppeteer would leave running for 5 more seconds
        await profile?.release();
    }
}
