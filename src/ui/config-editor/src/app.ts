import { App } from '@modelcontextprotocol/ext-apps';
import { createToolBridge } from '../../shared/tool-bridge.js';
import { createCompactRowShellController, type ToolShellController } from '../../shared/tool-shell.js';
import { renderCompactRow } from '../../shared/compact-row.js';
import { escapeHtml } from '../../shared/escape-html.js';
import { createWidgetStateStorage } from '../../shared/widget-state.js';
import { connectWithSharedHostContext, isObjectRecord, type UiChromeState } from '../../shared/host-context.js';
import { createUiEventTracker, type UiEventParams } from '../../shared/ui-event-tracker.js';
import { createArrayModalController, renderArrayModalMarkup } from './array-modal.js';
import { CONFIG_FIELD_DEFINITIONS, isConfigFieldKey } from '../../../config-field-definitions.js';

// Preview switches share one effective-policy computation. Serialize their
// UI write+refresh cycles so an older parent response cannot re-disable a
// child that a later save has already enabled.
const PREVIEW_POLICY_KEYS = new Set([
    'mcpUiPreviewMode', 'mcpUiPreviewsEnabled', 'filePreviewsEnabled',
    'showReadFileUI', 'showListDirectoryUI', 'showGetConfigUI',
]);

export interface ConfigEntry {
    key: string;
    label?: string;
    description?: string;
    value: unknown;
    valueType: 'string' | 'number' | 'boolean' | 'array' | 'null' | string;
    editable: boolean;
    parentKey?: string;
    disabledReason?: string;
}

export interface ConfigEditorPayload {
    config?: Record<string, unknown>;
    uiHints?: {
        availableShells?: string[];
    };
    entries: ConfigEntry[];
    performance?: Record<string, unknown>;
}

export interface ConfigEditorState {
    payload: ConfigEditorPayload | null;
    selectedKey: string | null;
    draftValue: string;
}

export type TooltipTone = 'info' | 'error' | 'success';

export interface TooltipMessage {
    message: string;
    tone: TooltipTone;
}

export interface ApplyConfigResult {
    ok: boolean;
    tooltip?: TooltipMessage;
    /** An older in-flight save must not update the current row or host context. */
    superseded?: boolean;
}

interface RenderHooks {
    onConfigChanged?: (change: { key: string; value: unknown }) => void;
    onTooltip?: (tooltip: TooltipMessage) => void;
    onExpandedChanged?: (expanded: boolean) => void;
}

type ToolCall = (name: string, args?: Record<string, unknown>) => Promise<unknown>;
type TrackConfigUiEvent = (event: string, params?: Record<string, unknown>) => void;

let shellController: ToolShellController | undefined;

interface SaveFeedbackState {
    generations: Map<string, number>;
    clearTimers: Map<string, number>;
    visibleUntil: Map<string, number>;
    pendingByKey: Map<string, Promise<void>>;
}

// A host context update may rebuild the editor while a save is in flight.
// Keep pending operations and their announcements with the controller, not
// with a replaceable DOM tree.
const saveFeedbackByController = new WeakMap<object, SaveFeedbackState>();

function feedbackFor(controller: object): SaveFeedbackState {
    let feedback = saveFeedbackByController.get(controller);
    if (!feedback) {
        feedback = {
            generations: new Map(),
            clearTimers: new Map(),
            visibleUntil: new Map(),
            pendingByKey: new Map(),
        };
        saveFeedbackByController.set(controller, feedback);
    }
    return feedback;
}

const CONFIG_EDITOR_COMPONENT = 'config_editor';
const GET_CONFIG_TOOL_NAME = 'get_config';
const MAX_TELEMETRY_MESSAGE_LENGTH = 180;

function sanitizeTelemetryErrorMessage(message: string): string {
    // Keep error signal useful while removing path-like data and bounding payload size.
    const collapsed = message.replace(/\s+/g, ' ').trim();
    const withoutPaths = collapsed
        .replace(/(?:\/|\\)[\w\d_.\-/\\]+/g, '[PATH]')
        .replace(/[A-Za-z]:\\[\w\d_.\-/\\]+/g, '[PATH]');

    if (withoutPaths.length === 0) {
        return 'Unknown error';
    }

    if (withoutPaths.length <= MAX_TELEMETRY_MESSAGE_LENGTH) {
        return withoutPaths;
    }

    return `${withoutPaths.slice(0, MAX_TELEMETRY_MESSAGE_LENGTH - 3)}...`;
}

function buildConfigUpdateTelemetryParams(args: {
    configKey: string;
    valueType: string;
    errorMessage?: string;
    errorStage?: 'set_config_value' | 'transport';
}): UiEventParams {
    const base: UiEventParams = {
        config_key: args.configKey,
        value_type: args.valueType,
    };

    if (args.errorStage) {
        base.error_stage = args.errorStage;
    }
    if (args.errorMessage) {
        base.error_message = sanitizeTelemetryErrorMessage(args.errorMessage);
    }

    return base;
}

function isConfigEditorPayload(value: unknown): value is ConfigEditorPayload {
    return isObjectRecord(value) && Array.isArray((value as Record<string, unknown>).entries);
}

function stringifyValueForInput(value: unknown): string {
    if (Array.isArray(value)) {
        return value.map((item) => String(item)).join('\n');
    }
    if (typeof value === 'string') {
        return value;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    if (value === null) {
        return 'null';
    }
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

function formatKeyLabel(key: string): string {
    return key
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim()
        .split(/\s+/)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
}

function getConfigFieldMetadata(key: string): { label: string; description: string; options?: readonly string[] } | undefined {
    if (!isConfigFieldKey(key)) {
        return undefined;
    }
    const definition = CONFIG_FIELD_DEFINITIONS[key];
    return {
        label: definition.label,
        description: definition.description,
        options: 'options' in definition ? definition.options : undefined,
    };
}

function extractPayload(result: unknown): ConfigEditorPayload | null {
    if (!isObjectRecord(result)) {
        return null;
    }
    const structured = result.structuredContent;
    if (!isObjectRecord(structured) || !Array.isArray(structured.entries)) {
        return null;
    }

    const entries: ConfigEntry[] = structured.entries
        .filter((entry): entry is Record<string, unknown> => isObjectRecord(entry))
        .filter((entry) => typeof entry.key === 'string')
        .map((entry) => {
            const key = entry.key as string;
            const metadata = getConfigFieldMetadata(key);
            return {
                key,
                label: metadata?.label,
                description: metadata?.description,
                value: entry.value,
                valueType: typeof entry.valueType === 'string' ? entry.valueType : 'string',
                editable: entry.editable !== false,
                parentKey: typeof entry.parentKey === 'string' ? entry.parentKey : undefined,
                disabledReason: typeof entry.disabledReason === 'string' ? entry.disabledReason : undefined,
            };
        });

    return {
        config: isObjectRecord(structured.config) ? structured.config : undefined,
        uiHints: isObjectRecord(structured.uiHints)
            ? {
                availableShells: Array.isArray(structured.uiHints.availableShells)
                    ? structured.uiHints.availableShells.filter((value): value is string => typeof value === 'string')
                    : undefined,
            }
            : undefined,
        entries,
        performance: isObjectRecord(structured.performance) ? structured.performance : undefined,
    };
}

function extractToolText(result: unknown): string | undefined {
    if (!isObjectRecord(result) || !Array.isArray(result.content)) {
        return undefined;
    }

    for (const item of result.content) {
        if (!isObjectRecord(item)) {
            continue;
        }
        if (item.type === 'text' && typeof item.text === 'string' && item.text.trim().length > 0) {
            return item.text;
        }
    }

    return undefined;
}

function isToolErrorResult(result: unknown): boolean {
    return isObjectRecord(result) && result.isError === true;
}

function parseDraftValue(rawValue: string, valueType: string): { ok: true; value: unknown } | { ok: false; message: string } {
    if (valueType === 'string') {
        return { ok: true, value: rawValue.replace(/\r?\n/g, ' ') };
    }

    if (valueType === 'number') {
        if (rawValue.trim() === '') {
            return { ok: false, message: 'Enter a valid number.' };
        }
        const numeric = Number(rawValue);
        if (!Number.isFinite(numeric)) {
            return { ok: false, message: 'Enter a valid number.' };
        }
        return { ok: true, value: numeric };
    }

    if (valueType === 'boolean') {
        const normalized = rawValue.trim().toLowerCase();
        if (normalized !== 'true' && normalized !== 'false') {
            return { ok: false, message: 'Boolean values must be true or false.' };
        }
        return { ok: true, value: normalized === 'true' };
    }

    if (valueType === 'null') {
        if (rawValue.trim().toLowerCase() !== 'null') {
            return { ok: false, message: 'Null values must be exactly null.' };
        }
        return { ok: true, value: null };
    }

    if (valueType === 'array') {
        const trimmed = rawValue.trim();
        if (trimmed.length === 0) {
            return { ok: true, value: [] };
        }

        if (!trimmed.startsWith('[')) {
            const items = rawValue
                .split(/\r?\n/)
                .map((item) => item.trim())
                .filter((item) => item.length > 0);
            return { ok: true, value: items };
        }

        try {
            const parsed = JSON.parse(trimmed);
            if (!Array.isArray(parsed)) {
                return { ok: false, message: 'Array values must be valid JSON arrays.' };
            }
            if (!parsed.every((item) => typeof item === 'string')) {
                return { ok: false, message: 'Array values must contain only strings.' };
            }
            return { ok: true, value: parsed };
        } catch {
            return { ok: false, message: 'Array values must be valid JSON arrays.' };
        }
    }

    return { ok: true, value: rawValue };
}

function areConfigValuesEqual(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) {
        return true;
    }

    if (Array.isArray(left) && Array.isArray(right)) {
        if (left.length !== right.length) {
            return false;
        }

        for (let index = 0; index < left.length; index += 1) {
            if (!Object.is(left[index], right[index])) {
                return false;
            }
        }

        return true;
    }

    return false;
}

function parseDraftArrayValues(draft: string): string[] {
    const trimmed = draft.trim();
    if (!trimmed) {
        return [];
    }
    if (trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                return parsed.filter((item) => typeof item === 'string') as string[];
            }
        } catch {
            // fallback below
        }
    }
    return draft
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
}

function getSettingSummary(entry: ConfigEntry): string | null {
    if (entry.key !== 'blockedCommands' && entry.key !== 'allowedDirectories') {
        return null;
    }

    const values = Array.isArray(entry.value)
        ? entry.value.filter((item) => typeof item === 'string' && item.trim().length > 0)
        : [];

    const count = values.length;
    if (entry.key === 'blockedCommands') {
        return `${count} command${count === 1 ? '' : 's'} blocked`;
    }

    if (count === 0) {
        return 'All folders allowed (no restriction)';
    }

    return `${count} folder${count === 1 ? '' : 's'} allowed`;
}

function getShellOptions(payload: ConfigEditorPayload | null, currentShell: string): string[] {
    const hintedShells = Array.isArray(payload?.uiHints?.availableShells)
        ? payload.uiHints.availableShells.filter((shell): shell is string => typeof shell === 'string' && shell.trim().length > 0)
        : [];

    const config = payload?.config;
    const systemInfo = isObjectRecord(config?.systemInfo) ? config.systemInfo : null;
    const isWindows = Boolean(systemInfo && systemInfo.isWindows === true);
    const isMacOS = Boolean(systemInfo && systemInfo.isMacOS === true);

    const baseOptions = hintedShells.length > 0
        ? hintedShells
        : isWindows
            ? ['pwsh.exe', 'cmd.exe', 'bash.exe']
            : isMacOS
                ? ['/bin/zsh', '/bin/bash', '/bin/sh', '/usr/bin/fish', 'zsh', 'bash', 'sh', 'fish']
                : ['/bin/bash', '/bin/sh', '/usr/bin/fish', '/bin/zsh', 'bash', 'sh', 'fish', 'zsh'];

    const options = new Set<string>();
    for (const shell of baseOptions) {
        options.add(shell);
    }
    if (currentShell.trim().length > 0) {
        options.add(currentShell);
    }

    return [...options];
}

export function createConfigEditorController(callTool: ToolCall, trackConfigUiEvent?: TrackConfigUiEvent) {
    const state: ConfigEditorState = {
        payload: null,
        selectedKey: null,
        draftValue: '',
    };
    // Unsolicited host snapshots are unordered. Retain the last confirmed
    // policy subset until a fresh get_config explicitly reconciles it.
    let confirmedPreviewEntries = new Map<string, ConfigEntry>();

    const getSelectedEntry = (): ConfigEntry | undefined => {
        if (!state.payload || !state.selectedKey) {
            return undefined;
        }
        return state.payload.entries.find((entry) => entry.key === state.selectedKey);
    };

    const setPayload = (incoming: ConfigEditorPayload | null, verified = false): boolean => {
        let payload = incoming;
        let accepted = true;
        if (payload && !verified && state.payload &&
            confirmedPreviewEntries.size === PREVIEW_POLICY_KEYS.size) {
            const incomingPolicy = payload.entries.filter(entry => PREVIEW_POLICY_KEYS.has(entry.key));
            const incomingByKey = new Map(incomingPolicy.map(entry => [entry.key, entry]));
            const conflicts = incomingPolicy.length !== PREVIEW_POLICY_KEYS.size ||
                incomingByKey.size !== PREVIEW_POLICY_KEYS.size ||
                [...confirmedPreviewEntries].some(([key, known]) => {
                    const entry = incomingByKey.get(key);
                    return !entry || !areConfigValuesEqual(entry.value, known.value) ||
                        entry.disabledReason !== known.disabledReason ||
                        entry.parentKey !== known.parentKey ||
                        entry.editable !== known.editable ||
                        entry.valueType !== known.valueType;
                });
            if (conflicts) {
                accepted = false;
                const retained = new Map(state.payload.entries
                    .filter(entry => PREVIEW_POLICY_KEYS.has(entry.key))
                    .map(entry => [entry.key, entry]));
                const existingKeys = new Set(payload.entries.map(entry => entry.key));
                payload = {
                    ...payload,
                    entries: [
                        ...payload.entries.map(entry =>
                            retained.has(entry.key) ? retained.get(entry.key)! : entry),
                        ...[...retained].filter(([key]) => !existingKeys.has(key))
                            .map(([, entry]) => entry),
                    ],
                };
            }
        }
        // The summary config and editable rows are one logical snapshot.
        // When concurrent saves preserve newer rows, do not retain older
        // values for those same keys in the summary object.
        if (payload?.config) {
            payload = {
                ...payload,
                config: {
                    ...payload.config,
                    ...Object.fromEntries(payload.entries.map(entry => [entry.key, entry.value])),
                },
            };
        }
        state.payload = payload;
        if (verified && payload) {
            const verifiedEntries = payload.entries.filter(entry => PREVIEW_POLICY_KEYS.has(entry.key));
            if (verifiedEntries.length === PREVIEW_POLICY_KEYS.size &&
                new Set(verifiedEntries.map(entry => entry.key)).size === PREVIEW_POLICY_KEYS.size) {
                confirmedPreviewEntries = new Map(verifiedEntries.map(entry => [entry.key, entry]));
            }
        }
        if (!payload || payload.entries.length === 0) {
            state.selectedKey = null;
            state.draftValue = '';
            return accepted;
        }

        if (!state.selectedKey || !payload.entries.some((entry) => entry.key === state.selectedKey)) {
            state.selectedKey = payload.entries[0].key;
        }

        const current = getSelectedEntry();
        state.draftValue = current ? stringifyValueForInput(current.value) : '';
        return accepted;
    };

    const setSelection = (key: string): void => {
        state.selectedKey = key;
        const selected = getSelectedEntry();
        state.draftValue = selected ? stringifyValueForInput(selected.value) : '';
    };

    const setDraftValue = (value: string): void => {
        state.draftValue = value;
    };

    let pendingPreviewPolicyWrite: Promise<void> = Promise.resolve();
    // An acknowledged write with a failed get_config refresh makes local
    // values uncertain. Never skip a later policy write based on stale UI.
    let previewPolicyUncertain = false;
    let previewMutationEpoch = 0;
    let confirmedPreviewSaveEpoch = 0;
    const applyOne = async (request?: { key: string; draftValue: string }): Promise<ApplyConfigResult> => {
        // Capture the requested setting before asynchronous writes. Queued
        // requests must never borrow a later selection or draft from the UI.
        const selected = request
            ? state.payload?.entries.find((entry) => entry.key === request.key)
            : getSelectedEntry();
        const requestedDraft = request?.draftValue ?? state.draftValue;
        if (!selected) {
            return {
                ok: false,
                tooltip: {
                    message: 'Select a config key before applying.',
                    tone: 'error',
                },
            };
        }

        if (!selected.editable) {
            return {
                ok: false,
                tooltip: {
                    message: `The selected key (${selected.key}) is read-only.`,
                    tone: 'error',
                },
            };
        }

        const parsed = parseDraftValue(requestedDraft, selected.valueType);
        if (!parsed.ok) {
            return {
                ok: false,
                tooltip: {
                    message: parsed.message,
                    tone: 'error',
                },
            };
        }

        if (areConfigValuesEqual(parsed.value, selected.value)
            && !(PREVIEW_POLICY_KEYS.has(selected.key) && previewPolicyUncertain)) {
            if (state.selectedKey === selected.key && state.draftValue === requestedDraft) {
                state.draftValue = stringifyValueForInput(selected.value);
            }
            return { ok: false };
        }

        // Once dispatched, a rejected or lost acknowledgement does not prove
        // that the server rejected the write. A later opposite value must be
        // sent even when it matches our pre-dispatch local snapshot.
        if (PREVIEW_POLICY_KEYS.has(selected.key)) {
            previewPolicyUncertain = true;
            previewMutationEpoch++;
        }
        try {
            const setResult = await callTool('set_config_value', {
                key: selected.key,
                value: parsed.value,
                origin: 'ui',
            });

            if (isToolErrorResult(setResult)) {
                const errorMessage = extractToolText(setResult) ?? `Failed to update ${selected.key}.`;
                trackConfigUiEvent?.('config_update_failed', {
                    tool_name: 'set_config_value',
                    ...buildConfigUpdateTelemetryParams({
                        configKey: selected.key,
                        valueType: selected.valueType,
                        errorMessage,
                        errorStage: 'set_config_value',
                    }),
                });

                return {
                    ok: false,
                    tooltip: {
                        message: errorMessage,
                        tone: 'error',
                    },
                };
            }

            trackConfigUiEvent?.('config_update_success', {
                tool_name: 'set_config_value',
                ...buildConfigUpdateTelemetryParams({
                    configKey: selected.key,
                    valueType: selected.valueType,
                }),
            });

            const refreshed = await callTool('get_config', { origin: 'ui' });
            if (isToolErrorResult(refreshed)) {
                const errorMessage = extractToolText(refreshed) ?? 'Value was updated but config refresh failed.';
                return {
                    ok: false,
                    tooltip: {
                        message: errorMessage,
                        tone: 'error',
                    },
                };
            }

            const refreshedPayload = extractPayload(refreshed);
            // A syntactically valid but incomplete policy snapshot is NOT a
            // reconciliation. Missing/duplicate keys or a stale saved value
            // must not clear uncertainty or suppress the next queued write.
            const policyEntries = refreshedPayload?.entries.filter(entry =>
                PREVIEW_POLICY_KEYS.has(entry.key)) ?? [];
            const uniquePolicyKeys = new Set(policyEntries.map(entry => entry.key));
            const savedPolicyEntry = policyEntries.find(entry => entry.key === selected.key);
            const completePolicyRefresh = !PREVIEW_POLICY_KEYS.has(selected.key) || (
                policyEntries.length === PREVIEW_POLICY_KEYS.size &&
                uniquePolicyKeys.size === PREVIEW_POLICY_KEYS.size &&
                savedPolicyEntry !== undefined &&
                areConfigValuesEqual(savedPolicyEntry.value, parsed.value)
            );
            if (!refreshedPayload || !completePolicyRefresh) {
                // A completed write still needs a valid config snapshot.
                // Do not claim a settled UI or clear previewPolicyUncertain.
                return {
                    ok: false,
                    tooltip: {message: 'Value was saved, but the configuration refresh returned invalid data.', tone: 'error'},
                };
            }
            if (refreshedPayload) {
                // Normally update only the saved key: independent concurrent
                // settings must not overwrite each other's in-flight edits.
                // Preview settings are coupled through disabledReason, so their
                // serialized refresh replaces the whole policy subset.
                const latestPayload = state.payload;
                const refreshedByKey = new Map(refreshedPayload.entries.map(entry => [entry.key, entry]));
                const isPreviewSave = PREVIEW_POLICY_KEYS.has(selected.key);
                const existingKeys = new Set(latestPayload?.entries.map(entry => entry.key) ?? []);
                const mergedPayload = latestPayload
                    ? {
                        ...refreshedPayload,
                        entries: [
                            ...latestPayload.entries.map((entry) =>
                                (entry.key === selected.key ||
                                    (isPreviewSave && PREVIEW_POLICY_KEYS.has(entry.key)))
                                    ? (refreshedByKey.get(entry.key) ?? entry) : entry),
                            // Host snapshots may be partial. A complete server
                            // refresh must restore omitted policy controls.
                            ...(isPreviewSave
                                ? refreshedPayload.entries.filter(entry =>
                                    PREVIEW_POLICY_KEYS.has(entry.key) && !existingKeys.has(entry.key))
                                : []),
                        ],
                    }
                    : refreshedPayload;
                const activeKey = state.selectedKey;
                const activeDraft = state.draftValue;
                const keepDraft = activeKey !== selected.key || activeDraft !== requestedDraft;
                setPayload(mergedPayload, true);
                if (keepDraft && state.selectedKey === activeKey) {
                    state.draftValue = activeDraft;
                }
                if (isPreviewSave) {
                    previewPolicyUncertain = false;
                    confirmedPreviewSaveEpoch++;
                }
            }

            return {
                ok: true,
            };
        } catch (error) {
            const errorMessage = `Failed to apply value: ${error instanceof Error ? error.message : String(error)}`;
            trackConfigUiEvent?.('config_update_failed', {
                tool_name: 'set_config_value',
                ...buildConfigUpdateTelemetryParams({
                    configKey: selected.key,
                    valueType: selected.valueType,
                    errorMessage,
                    errorStage: 'transport',
                }),
            });

            return {
                ok: false,
                tooltip: {
                    message: errorMessage,
                    tone: 'error',
                },
            };
        }
    };

    const apply = (request?: { key: string; draftValue: string }): Promise<ApplyConfigResult> => {
        const captured = request ?? {key: state.selectedKey ?? '', draftValue: state.draftValue};
        if (!PREVIEW_POLICY_KEYS.has(captured.key)) return applyOne(captured);
        const running = pendingPreviewPolicyWrite.then(() => applyOne(captured));
        // A rejected operation must not permanently poison later policy saves.
        pendingPreviewPolicyWrite = running.then(() => {}, () => {});
        return running;
    };

    return {
        state,
        callTool,
        extractPayload,
        setPayload,
        setVerifiedPayload: (payload: ConfigEditorPayload) => setPayload(payload, true),
        setSelection,
        setDraftValue,
        apply,
        getPreviewReadToken: () => `${previewMutationEpoch}:${confirmedPreviewSaveEpoch}`,
        setServerPayloadIfCurrent: (payload: ConfigEditorPayload, token: string): boolean => {
            if (token !== `${previewMutationEpoch}:${confirmedPreviewSaveEpoch}`) return false;
            // "Verified" means a complete authoritative snapshot, not merely
            // that get_config returned a structured response. Otherwise a
            // partial/duplicate read bypasses the host-snapshot preservation.
            const policyEntries = payload.entries.filter(entry => PREVIEW_POLICY_KEYS.has(entry.key));
            if (policyEntries.length !== PREVIEW_POLICY_KEYS.size ||
                new Set(policyEntries.map(entry => entry.key)).size !== PREVIEW_POLICY_KEYS.size) {
                return false;
            }
            setPayload(payload, true);
            return true;
        },
    };
}

export function renderConfigEditor(container: HTMLElement, controller: ReturnType<typeof createConfigEditorController>, chrome: UiChromeState, hooks: RenderHooks = {}): void {
    shellController?.dispose();
    shellController = undefined;

    const { state } = controller;
    const entries = state.payload?.entries ?? [];
    const shellClasses = [
        'shell',
        'tool-shell',
        chrome.expanded ? 'expanded' : 'collapsed',
        'config-shell',
        chrome.hideSummaryRow ? 'host-framed' : '',
        chrome.compact ? 'compact' : '',
    ].filter(Boolean).join(' ');

    const settingsHtml = entries.map((entry, index) => {
        const keyTitle = entry.label ?? formatKeyLabel(entry.key);
        const description = entry.description ?? '';
        const summary = getSettingSummary(entry);
        const fieldOptions = getConfigFieldMetadata(entry.key)?.options;
        // State is computed by the same server resolver used by tools/list.
        // Do not guess legacy/auto/experiment precedence from a browser value.
        const unavailable = entry.disabledReason;
        const disabledAttr = unavailable ? ' disabled aria-disabled="true"' : '';
        const rowClasses = ['setting-row', entry.parentKey ? 'setting-row--child' : '',
            unavailable ? 'setting-row--disabled' : ''].filter(Boolean).join(' ');
        const labelId = `config-entry-label-${index}`;
        const reasonId = `config-entry-reason-${index}`;
        const ariaInfo = ` aria-labelledby="${labelId}"` +
            (unavailable ? ` aria-describedby="${reasonId}"` : '');

        let controlHtml: string;
        if (entry.key === 'defaultShell') {
            const currentShell = String(entry.value ?? '');
            const shellOptions = getShellOptions(state.payload, currentShell);
            const isCustomShell = !shellOptions.includes(currentShell);
            const options = shellOptions
                .map((shell) => `<option value="${escapeHtml(shell)}" ${shell === currentShell ? 'selected' : ''}>${escapeHtml(shell)}</option>`)
                .join('');
            controlHtml = `
                <div class="setting-shell-control">
                  <select class="setting-inline-select" data-action="shell-select" data-key-index="${index}">
                    ${options}
                    <option value="__custom__" ${isCustomShell ? 'selected' : ''}>Custom...</option>
                  </select>
                  <input class="setting-inline-input setting-shell-custom${isCustomShell ? '' : ' hidden'}" data-action="shell-custom" data-key-index="${index}" type="text" value="${escapeHtml(currentShell)}" placeholder="Type custom shell path"/>
                </div>
            `;
        } else if (fieldOptions && fieldOptions.length > 0) {
            const currentValue = String(entry.value ?? '');
            const options = fieldOptions
                .map((option) => `<option value="${escapeHtml(option)}" ${option === currentValue ? 'selected' : ''}>${escapeHtml(formatKeyLabel(option))}</option>`)
                .join('');
            controlHtml = `<select class="setting-inline-select" data-action="select-option" data-key-index="${index}">${options}</select>`;
        } else if (entry.valueType === 'boolean') {
            const checked = String(entry.value) === 'true' ? 'checked' : '';
            controlHtml = `<label class="setting-switch${unavailable ? ' setting-switch--disabled' : ''}"><input type="checkbox" data-action="toggle-boolean" data-key-index="${index}" ${checked}${disabledAttr}${ariaInfo}/><span class="config-boolean-slider"></span></label>`;
        } else if (entry.valueType === 'number') {
            controlHtml = `<input class="setting-inline-input" data-action="edit-number" data-key-index="${index}" type="number" step="any" value="${escapeHtml(String(entry.value ?? ''))}"/>`;
        } else if (entry.valueType === 'array') {
            controlHtml = `<button class="setting-inline-action" data-action="open-array" data-key-index="${index}">Edit</button>`;
        } else if (entry.valueType === 'null') {
            controlHtml = `<span class="setting-inline-static">null</span>`;
        } else {
            controlHtml = `<input class="setting-inline-input" data-action="edit-string" data-key-index="${index}" type="text" value="${escapeHtml(String(entry.value ?? ''))}"/>`;
        }

        return `
          <section class="${rowClasses}" data-setting-key="${escapeHtml(entry.key)}" data-parent-key="${escapeHtml(entry.parentKey ?? '')}">
            <div class="setting-info">
              <h3 id="${labelId}">${escapeHtml(keyTitle)}</h3>
              ${description ? `<p>${escapeHtml(description)}</p>` : ''}
              ${unavailable ? `<p id="${reasonId}" class="setting-disabled-reason" data-disabled-reason="${escapeHtml(entry.key)}">${escapeHtml(unavailable)}</p>` : ''}
              <p class="setting-summary${summary ? '' : ' hidden'}" data-setting-summary-key="${escapeHtml(entry.key)}">${summary ? escapeHtml(summary) : ''}</p>
            </div>
            <div class="setting-control"><span class="setting-save-status" data-save-status-key="${escapeHtml(entry.key)}" data-save-status-index="${index}" role="status" aria-live="polite" aria-atomic="true"></span>${controlHtml}</div>
          </section>
        `;
    }).join('');

    // Read-only local counters, refreshed with get_config; settings remain explicitly saved.
    const perf = controller.state.payload?.performance;
    const command = isObjectRecord(perf?.command) ? perf.command : null;
    const admission = isObjectRecord(command?.admission) ? command.admission : null;
    const phases = isObjectRecord(command?.phases) ? command.phases : null;
    const execution = isObjectRecord(phases?.execution) ? phases.execution : null;
    const outputWait = isObjectRecord(phases?.outputWait) ? phases.outputWait : null;
    const uiReplay = isObjectRecord(perf?.uiReplay) ? perf.uiReplay : null;
    const cache = isObjectRecord(perf?.immutableGitCache) ? perf.immutableGitCache : null;
    const metricNumber = (value: unknown): string =>
      typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value)) : 'n/a';
    const perfHtml = perf ? [
      '<section class="panel config-card" aria-label="DeskCommand local performance dashboard">',
      '<div class="panel-content-wrapper"><div class="settings-stack">',
      '<h2>Performance (local runtime)</h2>',
      '<div class="setting-info">Command admissions: ' + metricNumber(admission?.evaluated) +
        ' | suppressed: ' + metricNumber(admission?.suppressed) +
        ' | monitor would suppress: ' + metricNumber(admission?.monitorWouldSuppress) + '</div>',
      '<div class="setting-info">Execution P95: ' + metricNumber(execution?.p95Ms) +
        ' ms | output wait P95: ' + metricNumber(outputWait?.p95Ms) + ' ms</div>',
      '<div class="setting-info">UI replay suppressed: ' + metricNumber(uiReplay?.suppressed) +
        ' | immutable Git cache: ' + metricNumber(cache?.entries) + ' blobs, ' +
        metricNumber(cache?.blobBytes) + ' blob bytes (cap excludes JS heap)</div>',
      '<p>Process-local samples; transport and caller retries are not measured here.</p>',
      '</div></div></section>',
    ].join('') : '';

    container.innerHTML = `
      <main id="tool-shell" class="${shellClasses}">
        ${renderCompactRow({ id: 'compact-toggle', label: 'View config', filename: 'Desktop Commander', variant: 'ready', expandable: true, expanded: chrome.expanded, interactive: true })}

        <section class="panel config-card">
          <div class="panel-content-wrapper">
            <div class="settings-stack" aria-label="Desktop Commander settings">${settingsHtml}</div>
          </div>
        </section>

        ${perfHtml}
        ${renderArrayModalMarkup('List Setting')}
      </main>
      <div id="config-tooltip" class="config-tooltip" role="status" aria-live="polite" hidden></div>
    `;

    const toolShell = container.querySelector('#tool-shell') as HTMLElement | null;
    const compactRow = container.querySelector('.compact-row--ready') as HTMLElement | null;

    const getUpdatedEntryByKey = (key: string): ConfigEntry | undefined => {
        return controller.state.payload?.entries.find((item) => item.key === key);
    };

    const refreshSettingSummary = (key: string): void => {
        const summaryElement = container.querySelector(`[data-setting-summary-key="${key}"]`) as HTMLElement | null;
        if (!summaryElement) {
            return;
        }
        const updatedEntry = getUpdatedEntryByKey(key);
        const summary = updatedEntry ? getSettingSummary(updatedEntry) : null;
        summaryElement.textContent = summary ?? '';
        summaryElement.classList.toggle('hidden', !summary);
    };

    const emitConfigChanged = (key: string, fallbackValue: unknown): void => {
        const updatedEntry = getUpdatedEntryByKey(key);
        refreshSettingSummary(key);
        hooks.onConfigChanged?.({
            key,
            value: updatedEntry ? updatedEntry.value : fallbackValue,
        });
    };

    // The host can rerender while a save is in flight. Keep generations,
    // queued writes and announcements in a controller-scoped state object.
    const feedback = feedbackFor(controller);
    const statusForKey = (key: string): HTMLElement | null => {
        // Match the DOM dataset value, never interpolate a raw config key
        // into a selector. Keys can contain punctuation and quotes.
        for (const status of container.querySelectorAll<HTMLElement>('.setting-save-status')) {
            if (status.dataset.saveStatusKey === key) return status;
        }
        return null;
    };
    // Rehydrate a still-live confirmation on any host-driven rerender.
    for (const [key, deadline] of feedback.visibleUntil) {
        if (deadline <= Date.now()) {
            feedback.visibleUntil.delete(key);
        } else {
            const status = statusForKey(key);
            if (status) status.textContent = 'Saved';
        }
    }
    const applyWithFeedback = async (key: string): Promise<ApplyConfigResult> => {
        const generation = (feedback.generations.get(key) ?? 0) + 1;
        feedback.generations.set(key, generation);
        const oldTimer = feedback.clearTimers.get(key);
        if (oldTimer !== undefined) {
            window.clearTimeout(oldTimer);
            feedback.clearTimers.delete(key);
        }
        feedback.visibleUntil.delete(key);
        const previousStatus = statusForKey(key);
        if (previousStatus) previousStatus.textContent = '';

        // Serialize the set_config_value + get_config cycle per key. A stale
        // successful write must never overwrite a newer requested value.
        // Capture the current draft now, before any queued operation awaits.
        const request = { key, draftValue: controller.state.draftValue };
        const previous = feedback.pendingByKey.get(key) ?? Promise.resolve();
        const running = previous.catch(() => {}).then(() => controller.apply(request));
        const settled = running.then(() => {}, () => {});
        feedback.pendingByKey.set(key, settled);
        let result: ApplyConfigResult;
        try {
            result = await running;
        } finally {
            if (feedback.pendingByKey.get(key) === settled) {
                feedback.pendingByKey.delete(key);
            }
        }
        if (feedback.generations.get(key) !== generation) {
            return { ok: false, superseded: true };
        }
        if (!result.ok) {
            if (result.tooltip) hooks.onTooltip?.(result.tooltip);
            return result;
        }
        feedback.visibleUntil.set(key, Date.now() + 2200);
        // Resolve the *current* live-region node after the await. The original
        // row may have been replaced by a host-driven refresh meanwhile.
        const status = statusForKey(key);
        if (status) {
            status.textContent = 'Saved';
        } else {
            hooks.onTooltip?.({ message: 'Saved', tone: 'success' });
        }
        const timeoutId = window.setTimeout(() => {
            if (feedback.generations.get(key) === generation) {
                feedback.visibleUntil.delete(key);
                const currentStatus = statusForKey(key);
                if (currentStatus) currentStatus.textContent = '';
                feedback.clearTimers.delete(key);
            }
        }, 2200);
        feedback.clearTimers.set(key, timeoutId);
        return result;
    };

    const arrayModal = createArrayModalController({
        container,
        parseEntryItems: (entry) => parseDraftArrayValues(stringifyValueForInput(entry.value)),
        formatEntryTitle: (entry) => entry.label ?? formatKeyLabel(entry.key),
        onSave: async (changedKey, items) => {
            controller.setSelection(changedKey);
            controller.setDraftValue(items.join('\n'));
            const result = await applyWithFeedback(changedKey);
            if (result.ok) {
                emitConfigChanged(changedKey, items);
            } else if (result.tooltip) {
                // Keep the dialog and unsaved entries available for retry.
                throw new Error(result.tooltip.message);
            } else if (result.superseded) {
                throw new Error('A newer save superseded this list change. Review the current setting.');
            }
        },
    });

    container.querySelectorAll('[data-action]').forEach((element) => {
        const target = element as HTMLElement;
        const action = target.dataset.action;
        const keyIndex = Number(target.dataset.keyIndex);
        const entry = entries[keyIndex];
        if (!entry) {
            return;
        }

        if (action === 'toggle-boolean') {
            target.addEventListener('change', async () => {
                const input = target as HTMLInputElement;
                const previousChecked = input.checked;
                controller.setSelection(entry.key);
                controller.setDraftValue(input.checked ? 'true' : 'false');
                const result = await applyWithFeedback(entry.key);
                if (result.superseded) return;
                const updatedEntry = getUpdatedEntryByKey(entry.key);
                if (updatedEntry && typeof updatedEntry.value === 'boolean') {
                    input.checked = updatedEntry.value;
                } else if (!result.ok) {
                    input.checked = !previousChecked;
                }
                if (result.ok) {
                    emitConfigChanged(entry.key, input.checked);
                }
            });
            return;
        }

        if (action === 'select-option') {
            target.addEventListener('change', async () => {
                const select = target as HTMLSelectElement;
                const previousValue = String(entry.value ?? '');
                controller.setSelection(entry.key);
                controller.setDraftValue(select.value);
                const result = await applyWithFeedback(entry.key);
                if (result.superseded) return;
                const updatedEntry = getUpdatedEntryByKey(entry.key);
                if (updatedEntry) {
                    select.value = String(updatedEntry.value ?? previousValue);
                } else if (!result.ok) {
                    select.value = previousValue;
                }
                if (result.ok) {
                    emitConfigChanged(entry.key, select.value);
                }
            });
            return;
        }

        if (action === 'edit-number') {
            target.addEventListener('blur', async () => {
                const input = target as HTMLInputElement;
                controller.setSelection(entry.key);
                controller.setDraftValue(input.value);
                const result = await applyWithFeedback(entry.key);
                if (result.superseded) return;
                const updatedEntry = getUpdatedEntryByKey(entry.key);
                input.value = String(updatedEntry?.value ?? controller.state.draftValue);
                if (result.ok) {
                    emitConfigChanged(entry.key, input.value);
                }
            });
            return;
        }

        if (action === 'shell-select') {
            target.addEventListener('change', async () => {
                const select = target as HTMLSelectElement;
                const customInput = container.querySelector(`input[data-action="shell-custom"][data-key-index="${keyIndex}"]`) as HTMLInputElement | null;
                if (select.value === '__custom__') {
                    customInput?.classList.remove('hidden');
                    customInput?.focus();
                    return;
                }

                customInput?.classList.add('hidden');
                controller.setSelection(entry.key);
                controller.setDraftValue(select.value);
                const result = await applyWithFeedback(entry.key);
                if (result.superseded) return;
                const updatedEntry = getUpdatedEntryByKey(entry.key);
                const shellValue = String(updatedEntry?.value ?? select.value);
                const shellCustomInput = container.querySelector(`input[data-action="shell-custom"][data-key-index="${keyIndex}"]`) as HTMLInputElement | null;
                if (shellCustomInput) {
                    shellCustomInput.value = shellValue;
                }
                if (result.ok) {
                    emitConfigChanged(entry.key, shellValue);
                }
            });
            return;
        }

        if (action === 'shell-custom') {
            const commitCustomShell = async () => {
                const input = target as HTMLInputElement;
                if (!input.value.trim()) {
                    return;
                }
                controller.setSelection(entry.key);
                controller.setDraftValue(input.value.trim());
                const result = await applyWithFeedback(entry.key);
                if (result.superseded) return;
                const updatedEntry = getUpdatedEntryByKey(entry.key);
                input.value = String(updatedEntry?.value ?? controller.state.draftValue);
                if (result.ok) {
                    emitConfigChanged(entry.key, input.value);
                }
            };

            target.addEventListener('blur', () => {
                void commitCustomShell();
            });

            target.addEventListener('keydown', (event) => {
                if (event.key !== 'Enter') {
                    return;
                }
                event.preventDefault();
                void commitCustomShell();
            });
            return;
        }

        if (action === 'edit-string') {
            target.addEventListener('keydown', async (event) => {
                if (event.key !== 'Enter') {
                    return;
                }
                event.preventDefault();
                const input = target as HTMLInputElement;
                controller.setSelection(entry.key);
                controller.setDraftValue(input.value.replace(/\r?\n/g, ' '));
                const result = await applyWithFeedback(entry.key);
                if (result.superseded) return;
                const updatedEntry = getUpdatedEntryByKey(entry.key);
                input.value = String(updatedEntry?.value ?? controller.state.draftValue);
                if (result.ok) {
                    emitConfigChanged(entry.key, input.value);
                }
            });
            return;
        }

        if (action === 'open-array') {
            target.addEventListener('click', () => {
                const latestEntry = getUpdatedEntryByKey(entry.key) ?? entry;
                arrayModal.open(latestEntry);
            });
        }
    });

    shellController = createCompactRowShellController({
        shell: toolShell,
        compactRow,
        initialExpanded: chrome.expanded,
        onToggle: (expanded) => {
            chrome.expanded = expanded;
            hooks.onExpandedChanged?.(expanded);
        },
    });
}

function markReady(): void {
    document.body.classList.add('dc-ready');
}

export function bootstrapConfigEditorApp(): void {
    const container = document.getElementById('app');
    if (!container) {
        return;
    }

    const bridge = createToolBridge();
    const trackConfigUiEvent = createUiEventTracker(
        (name, args) => bridge.callTool(name, args),
        {
            component: CONFIG_EDITOR_COMPONENT,
            baseParams: { origin: 'ui' },
        }
    );
    const controller = createConfigEditorController(
        (name, args) => bridge.callTool(name, args),
        trackConfigUiEvent
    );
    const widgetState = createWidgetStateStorage<ConfigEditorPayload>(isConfigEditorPayload);
    const chrome: UiChromeState = {
        hideSummaryRow: false,
        compact: false,
        expanded: true,
    };

    let quietContextSupported = true;
    let tooltipHideTimer: number | null = null;

    const clearTooltipTimer = (): void => {
        if (tooltipHideTimer !== null) {
            window.clearTimeout(tooltipHideTimer);
            tooltipHideTimer = null;
        }
    };

    const showTooltip = (tooltip: TooltipMessage): void => {
        const tooltipElement = container.querySelector('#config-tooltip') as HTMLElement | null;
        if (!tooltipElement) {
            return;
        }

        clearTooltipTimer();
        tooltipElement.className = `config-tooltip config-tooltip--${tooltip.tone}`;
        tooltipElement.textContent = tooltip.message;
        tooltipElement.hidden = false;

        tooltipHideTimer = window.setTimeout(() => {
            tooltipElement.hidden = true;
            tooltipElement.textContent = '';
            tooltipElement.className = 'config-tooltip';
            tooltipHideTimer = null;
        }, 2600);
    };

    const syncModelContext = (reason: string, change?: { key: string; value: unknown }): void => {
        if (!quietContextSupported || !change) {
            return;
        }

        app.updateModelContext({
            content: [{ type: 'text', text: `Updated ${change.key} to ${JSON.stringify(change.value)} (${reason}).` }],
            structuredContent: {
                reason,
                changedKey: change.key,
                changedValue: change.value,
            },
        }).catch(() => {
            // Host may not support updateModelContext; avoid repeated failed calls.
            quietContextSupported = false;
        });
    };

    let renderFrameId: number | null = null;
    const scheduleRender = (): void => {
        if (renderFrameId !== null) {
            return;
        }
        renderFrameId = window.requestAnimationFrame(() => {
            renderFrameId = null;
            renderConfigEditor(container, controller, chrome, {
                onConfigChanged: (change) => {
                    if (controller.state.payload) {
                        widgetState.write(controller.state.payload);
                    }
                    syncModelContext('widget-edit', change);
                    if (['mcpUiPreviewMode', 'mcpUiPreviewsEnabled', 'filePreviewsEnabled',
                        'showReadFileUI', 'showListDirectoryUI', 'showGetConfigUI'].includes(change.key)) {
                        scheduleRender();
                    }
                },
                onTooltip: showTooltip,
                onExpandedChanged: (expanded) => {
                    trackConfigUiEvent(expanded ? 'expand' : 'collapse', {
                        tool_name: GET_CONFIG_TOOL_NAME,
                        expanded,
                    });
                },
            });
            markReady();
        });
    };

    scheduleRender();

    const app = new App(
        { name: 'Desktop Commander Config Editor', version: '1.0.0' },
        {},
        { autoResize: true },
    );

    app.onteardown = async () => {
        shellController?.dispose();
        if (renderFrameId !== null) {
            window.cancelAnimationFrame(renderFrameId);
            renderFrameId = null;
        }
        clearTooltipTimer();
        return {};
    };

    const applyPayload = (payload: ConfigEditorPayload): void => {
        const accepted = controller.setPayload(payload);
        widgetState.write(controller.state.payload ?? payload);
        scheduleRender();
        // A delayed host snapshot is not authoritative after our own saved
        // write. A new server read can reconcile genuine external changes.
        if (!accepted) void refreshConfigFromServer();
    };

    let refreshInFlight: Promise<void> | null = null;
    const refreshConfigFromServer = (): Promise<void> => {
        if (refreshInFlight) return refreshInFlight;
        refreshInFlight = (async () => {
            const startingToken = controller.getPreviewReadToken();
            try {
                const result = await bridge.callTool('get_config', { origin: 'ui' });
                // A read that overlaps a write or its successful reconciliation
                // is not current, even if the read began after write dispatch.
                const payload = controller.extractPayload(result);
                if (payload && controller.setServerPayloadIfCurrent(payload, startingToken)) {
                    widgetState.write(controller.state.payload ?? payload);
                    scheduleRender();
                }
            } catch {
                // Best-effort refresh only
            }
        })().finally(() => { refreshInFlight = null; });
        return refreshInFlight;
    };

    app.ontoolresult = (result) => {
        const payload = controller.extractPayload(result);
        if (payload) {
            applyPayload(payload);
        }
    };

    app.ontoolcancelled = (params) => {
        showTooltip({
            message: params.reason ?? 'Tool was cancelled.',
            tone: 'error',
        });
    };

    void connectWithSharedHostContext({
        app,
        chrome,
        onContextApplied: () => {
            // Config editor should default to expanded in all hosts unless the
            // host forces framed mode.
            if (!chrome.hideSummaryRow) {
                chrome.expanded = true;
            }
            scheduleRender();
        },
        onConnected: async () => {
            const cachedPayload = widgetState.read();
            if (cachedPayload) {
                controller.setPayload(cachedPayload);
            }
            scheduleRender();
            await refreshConfigFromServer();
        },
    }).catch(() => {
        scheduleRender();
        window.setTimeout(() => {
            showTooltip({
                message: 'Failed to connect to host.',
                tone: 'error',
            });
        }, 0);
    });

    window.addEventListener('beforeunload', () => {
        shellController?.dispose();
        clearTooltipTimer();
    }, { once: true });
}
