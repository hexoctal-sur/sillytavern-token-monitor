/**
 * Persistence layer for token stats.
 *
 * Two layers are kept:
 *  - A per-request log (`chatMetadata.token_monitor_requests`): one append-only
 *    entry per AI request — main generation (including swipes/continues of the
 *    same floor), plot progression, table filling and other auxiliary calls.
 *    Entries keep their own model/input/output and the floor they were
 *    attributed to, so re-generations of one floor stay visible as separate
 *    rows.
 *  - Per-message stats (`message.extra.token_monitor`): a snapshot of the
 *    current content of each floor — `input`/`output` for the main generation
 *    plus `aux.{plot,fill,other}` aggregates (or
 *    `chatMetadata.token_monitor_unattributed` when no floor resolves).
 *
 * Everything lives inside the chat JSONL file (message lines + header), so it is
 * persisted to disk together with the chat.
 */

import { countTextAsync, countTokensCached } from './tokens.js';

export const DATA_KEY = 'token_monitor';
export const UNATTRIBUTED_KEY = 'token_monitor_unattributed';
export const REQUESTS_KEY = 'token_monitor_requests';

const SCHEMA_VERSION = 2;
const SAVE_DEBOUNCE_MS = 1500;
const AUX_CATEGORIES = ['plot', 'fill', 'other'];
const VALID_KINDS = new Set(['main', ...AUX_CATEGORIES]);

const PLOT_MATCH_RETRIES = 40;
const PLOT_MATCH_INTERVAL_MS = 1000;
const FILL_TEXT_MIN_LENGTH = 60;
const TEXT_MATCH_MIN_LENGTH = 20;

let saveTimer = null;

function ctx() {
    return globalThis.SillyTavern?.getContext();
}

function isSameChat(originChat, originChatId) {
    const context = ctx();
    if (!context) {
        return false;
    }
    if (originChat && context.chat !== originChat) {
        return false;
    }
    if (originChatId !== undefined && context.chatId !== originChatId) {
        return false;
    }
    return true;
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function toNumber(value) {
    const num = Number(value);
    return Number.isFinite(num) ? num : 0;
}

function isTrackable(message) {
    return Boolean(message)
        && typeof message === 'object'
        && message.is_system !== true
        && typeof message.mes === 'string';
}

/**
 * Text a generation produced for this message. Reasoning (thinking) is part of
 * the billed completion, so it counts towards the output too.
 */
function ownTextOf(message) {
    const mes = typeof message?.mes === 'string' ? message.mes : '';
    if (message?.is_user === true) {
        return mes;
    }
    const reasoning = message?.extra?.reasoning;
    return `${typeof reasoning === 'string' ? reasoning : ''}${mes}`;
}

/* ------------------------------------------------------------------ *
 * Data model
 * ------------------------------------------------------------------ */

function emptyCategory() {
    return { calls: 0, input: 0, output: 0, byModel: {} };
}

function emptyAux() {
    return { plot: emptyCategory(), fill: emptyCategory(), other: emptyCategory() };
}

function normalizeByModel(byModel) {
    const result = {};
    if (!byModel || typeof byModel !== 'object') {
        return result;
    }
    for (const [model, value] of Object.entries(byModel)) {
        result[model] = {
            calls: toNumber(value?.calls),
            input: toNumber(value?.input),
            output: toNumber(value?.output),
        };
    }
    return result;
}

/** Coerce arbitrary/legacy aux data into the v2 shape. */
export function normalizeAux(aux) {
    const result = emptyAux();
    if (!aux || typeof aux !== 'object') {
        return result;
    }
    for (const category of AUX_CATEGORIES) {
        const source = aux[category];
        if (!source || typeof source !== 'object') {
            continue;
        }
        result[category] = {
            calls: toNumber(source.calls),
            input: toNumber(source.input),
            output: toNumber(source.output),
            byModel: normalizeByModel(source.byModel),
        };
    }
    return result;
}

function addToCategory(category, { model, input, output }) {
    category.calls += 1;
    category.input += toNumber(input);
    category.output += toNumber(output);

    const key = model || '';
    if (!key) {
        return;
    }
    const entry = category.byModel[key] ?? { calls: 0, input: 0, output: 0 };
    entry.calls += 1;
    entry.input += toNumber(input);
    entry.output += toNumber(output);
    category.byModel[key] = entry;
}

function buildData({ input, output, aux, ts }) {
    return {
        v: SCHEMA_VERSION,
        input: input ?? null,
        output: output ?? null,
        total: (input ?? 0) + (output ?? 0),
        aux: normalizeAux(aux),
        ts: ts ?? Date.now(),
    };
}

export function getMessageTokens(message) {
    return message?.extra?.[DATA_KEY] ?? null;
}

function attach(message, data) {
    if (!message.extra || typeof message.extra !== 'object') {
        message.extra = {};
    }
    message.extra[DATA_KEY] = data;
}

/* ------------------------------------------------------------------ *
 * Request log (append-only, one entry per AI request)
 * ------------------------------------------------------------------ */

function getRequestLog() {
    const context = ctx();
    if (!context?.chatMetadata) {
        return [];
    }
    if (!Array.isArray(context.chatMetadata[REQUESTS_KEY])) {
        context.chatMetadata[REQUESTS_KEY] = [];
    }
    return context.chatMetadata[REQUESTS_KEY];
}

/** Normalized copy of the request log, sorted by request time. */
export function listRequests() {
    return getRequestLog()
        .map(entry => ({ ...entry, floor: Number.isInteger(entry.floor) ? entry.floor : null }))
        .sort((a, b) => (a.ts - b.ts) || (a.id - b.id));
}

/**
 * Append one request record to the log.
 * @param {{ kind: 'main'|'plot'|'fill'|'other', floor?: number|null, model?: string,
 *           input?: number|null, output?: number|null, cachedInput?: number,
 *           cacheWriteInput?: number, ts?: number }} record
 * @returns {object|null} the stored entry (mutable; use `patchRequest` to update)
 */
export function appendRequest(record) {
    const context = ctx();
    if (!context?.chatMetadata || !record) {
        return null;
    }

    const log = getRequestLog();
    const lastId = log.length ? toNumber(log[log.length - 1].id) : 0;
    const entry = {
        id: lastId + 1,
        ts: toNumber(record.ts) || Date.now(),
        kind: record.kind,
        floor: Number.isInteger(record.floor) ? record.floor : null,
        model: typeof record.model === 'string' ? record.model : '',
        input: Number.isFinite(Number(record.input)) && record.input !== null ? Number(record.input) : null,
        output: Number.isFinite(Number(record.output)) && record.output !== null ? Number(record.output) : null,
        cachedInput: Math.max(0, toNumber(record.cachedInput)),
        cacheWriteInput: Math.max(0, toNumber(record.cacheWriteInput)),
    };
    log.push(entry);
    scheduleSave();
    return entry;
}

function adjustCategoryTotals(category, model, deltaInput, deltaOutput, deltaCalls = 0) {
    if (!category || typeof category !== 'object') {
        return;
    }
    category.calls = Math.max(0, toNumber(category.calls) + deltaCalls);
    category.input = Math.max(0, toNumber(category.input) + deltaInput);
    category.output = Math.max(0, toNumber(category.output) + deltaOutput);

    const key = model || '';
    if (key && category.byModel && category.byModel[key]) {
        const entry = category.byModel[key];
        entry.calls = Math.max(0, toNumber(entry.calls) + deltaCalls);
        entry.input = Math.max(0, toNumber(entry.input) + deltaInput);
        entry.output = Math.max(0, toNumber(entry.output) + deltaOutput);
        if (entry.calls === 0 && entry.input === 0 && entry.output === 0) {
            delete category.byModel[key];
        }
    }
}

function removeAuxFromSnapshot(kind, floor, model, input, output) {
    if (!AUX_CATEGORIES.includes(kind)) {
        return;
    }
    const context = ctx();
    const chat = context?.chat ?? [];

    if (Number.isInteger(floor)) {
        const message = chat[floor];
        const existing = isTrackable(message) ? getMessageTokens(message) : null;
        if (existing?.aux?.[kind]) {
            adjustCategoryTotals(existing.aux[kind], model, -toNumber(input), -toNumber(output), -1);
        }
        return;
    }

    const bucket = context?.chatMetadata?.[UNATTRIBUTED_KEY];
    if (bucket?.[kind]) {
        adjustCategoryTotals(bucket[kind], model, -toNumber(input), -toNumber(output), -1);
        if (typeof context.saveMetadataDebounced === 'function') {
            context.saveMetadataDebounced();
        }
    }
}

function addAuxToSnapshot(kind, floor, model, input, output) {
    if (!AUX_CATEGORIES.includes(kind)) {
        return;
    }
    const chat = ctx()?.chat ?? [];
    const record = { model: model || '', input: toNumber(input), output: toNumber(output) };
    if (Number.isInteger(floor) && isTrackable(chat[floor])) {
        addAuxToMessage(chat[floor], kind, record);
        return;
    }
    addUnattributed(kind, record);
}

function syncFloorMainSnapshot(floor, changedFields = null) {
    if (!Number.isInteger(floor)) {
        return;
    }
    const chat = ctx()?.chat ?? [];
    const message = chat[floor];
    if (!isTrackable(message)) {
        return;
    }
    const existing = getMessageTokens(message);
    if (!existing) {
        return;
    }

    const log = getRequestLog();
    let lastMain = null;
    for (let i = log.length - 1; i >= 0; i--) {
        if (log[i].kind === 'main' && log[i].floor === floor) {
            lastMain = log[i];
            break;
        }
    }
    if (!lastMain) {
        return;
    }
    if (changedFields && lastMain !== changedFields.entry) {
        return;
    }

    attach(message, buildData({
        input: !changedFields || 'input' in changedFields.fields ? lastMain.input : existing.input,
        output: !changedFields || 'output' in changedFields.fields ? lastMain.output : existing.output,
        aux: existing.aux,
        ts: existing.ts,
    }));
}

/**
 * Keep per-message snapshots (`message.extra.token_monitor`) and unattributed
 * aux buckets in sync when a request log entry is patched.
 */
function syncSnapshotAfterPatch(entry, prev, fields) {
    const kindChanged = prev.kind !== entry.kind;
    const modelChanged = prev.model !== entry.model;
    const countsChanged = ('input' in fields) || ('output' in fields);
    if (!kindChanged && !modelChanged && !countsChanged) {
        return;
    }

    if (kindChanged) {
        if (AUX_CATEGORIES.includes(prev.kind)) {
            removeAuxFromSnapshot(prev.kind, prev.floor, prev.model, prev.input, prev.output);
        }
        if (AUX_CATEGORIES.includes(entry.kind)) {
            addAuxToSnapshot(entry.kind, entry.floor, entry.model, entry.input, entry.output);
        }
        if (prev.kind === 'main' || entry.kind === 'main') {
            syncFloorMainSnapshot(entry.floor);
            if (prev.floor !== entry.floor) {
                syncFloorMainSnapshot(prev.floor);
            }
        }
        return;
    }

    if (entry.kind === 'main') {
        if (countsChanged) {
            syncFloorMainSnapshot(entry.floor, { entry, fields });
        }
        return;
    }

    if (!AUX_CATEGORIES.includes(entry.kind)) {
        return;
    }

    if (modelChanged) {
        removeAuxFromSnapshot(prev.kind, prev.floor, prev.model, prev.input, prev.output);
        addAuxToSnapshot(entry.kind, entry.floor, entry.model, entry.input, entry.output);
        return;
    }

    const deltaInput = toNumber(entry.input) - toNumber(prev.input);
    const deltaOutput = toNumber(entry.output) - toNumber(prev.output);
    if (deltaInput === 0 && deltaOutput === 0) {
        return;
    }

    const context = ctx();
    const chat = context?.chat ?? [];
    if (Number.isInteger(entry.floor)) {
        const message = chat[entry.floor];
        const existing = isTrackable(message) ? getMessageTokens(message) : null;
        if (existing?.aux?.[entry.kind]) {
            adjustCategoryTotals(existing.aux[entry.kind], prev.model, deltaInput, deltaOutput);
        }
        return;
    }

    const bucket = context?.chatMetadata?.[UNATTRIBUTED_KEY];
    if (bucket?.[entry.kind]) {
        adjustCategoryTotals(bucket[entry.kind], prev.model, deltaInput, deltaOutput);
        if (typeof context.saveMetadataDebounced === 'function') {
            context.saveMetadataDebounced();
        }
    }
}

function applyPatchToEntry(entry, fields) {
    const prev = {
        kind: entry.kind,
        floor: entry.floor,
        input: entry.input,
        output: entry.output,
        model: entry.model,
    };

    if ('kind' in fields && VALID_KINDS.has(fields.kind)) {
        entry.kind = fields.kind;
    }
    if ('floor' in fields) {
        entry.floor = Number.isInteger(fields.floor) ? fields.floor : null;
    }
    if ('input' in fields) {
        entry.input = fields.input === null
            ? null
            : (Number.isFinite(Number(fields.input)) ? Number(fields.input) : null);
    }
    if ('output' in fields) {
        entry.output = fields.output === null
            ? null
            : (Number.isFinite(Number(fields.output)) ? Number(fields.output) : null);
    }
    if ('cachedInput' in fields) {
        entry.cachedInput = Math.max(0, toNumber(fields.cachedInput));
    }
    if ('cacheWriteInput' in fields) {
        entry.cacheWriteInput = Math.max(0, toNumber(fields.cacheWriteInput));
    }
    if ('model' in fields && typeof fields.model === 'string') {
        entry.model = fields.model;
    }
    syncSnapshotAfterPatch(entry, prev, fields);
    return entry;
}

/** Patch fields of an existing request record (e.g. late floor attribution or manual edit). */
export function patchRequest(id, fields) {
    const entry = getRequestLog().find(item => toNumber(item.id) === toNumber(id));
    if (!entry || !fields) {
        return null;
    }
    applyPatchToEntry(entry, fields);
    scheduleSave();
    return entry;
}

/**
 * Patch many request records in a single O(N) pass and schedule one save.
 * @param {Array<{ id: number, fields: object }>} updates
 * @returns {number} number of records updated
 */
export function patchRequestsBatch(updates) {
    if (!Array.isArray(updates) || updates.length === 0) {
        return 0;
    }
    const byId = new Map();
    for (const item of getRequestLog()) {
        byId.set(toNumber(item.id), item);
    }
    let changed = 0;
    for (const update of updates) {
        const entry = byId.get(toNumber(update?.id));
        if (!entry || !update?.fields) {
            continue;
        }
        applyPatchToEntry(entry, update.fields);
        changed += 1;
    }
    if (changed > 0) {
        scheduleSave();
    }
    return changed;
}

/**
 * Delete one request record from the log and adjust the corresponding floor
 * snapshot or unattributed bucket.
 * @param {number} id
 * @returns {boolean} true if a record was removed
 */
export function deleteRequest(id) {
    const log = getRequestLog();
    const index = log.findIndex(item => toNumber(item.id) === toNumber(id));
    if (index === -1) {
        return false;
    }
    const [removed] = log.splice(index, 1);
    if (AUX_CATEGORIES.includes(removed.kind)) {
        removeAuxFromSnapshot(removed.kind, removed.floor, removed.model, removed.input, removed.output);
    } else if (removed.kind === 'main' && Number.isInteger(removed.floor)) {
        syncFloorMainSnapshot(removed.floor);
    }
    scheduleSave();
    return true;
}

/** Aggregate the request log: main totals plus per-kind aux usage. */
export function computeRequestSummary() {
    const main = { calls: 0, input: 0, output: 0, unknownInput: false };
    const aux = emptyAux();

    for (const entry of getRequestLog()) {
        const input = entry.input === null ? 0 : toNumber(entry.input);
        const output = entry.output === null ? 0 : toNumber(entry.output);

        if (entry.kind === 'main') {
            main.calls += 1;
            main.input += input;
            main.output += output;
            if (entry.input === null) {
                main.unknownInput = true;
            }
            continue;
        }

        const category = aux[entry.kind];
        if (category) {
            addToCategory(category, { model: entry.model, input, output });
        }
    }

    return {
        main,
        aux,
        totalInput: main.input,
        totalOutput: main.output,
        total: main.input + main.output,
    };
}

/* ------------------------------------------------------------------ *
 * Main generation (input / output per message)
 * ------------------------------------------------------------------ */

/**
 * Record or refresh the main-generation token stats of a single message.
 * `input`/`output` are explicit overrides coming from the captured request;
 * when omitted they fall back to the natural defaults (own text for user
 * messages, preserved input / recounted text for AI messages).
 */
export async function updateMessageTokens(message, { input, output } = {}) {
    if (!isTrackable(message)) {
        return null;
    }

    const existing = getMessageTokens(message) ?? {};
    const own = await countTextAsync(ownTextOf(message));
    const isUser = message.is_user === true;

    const resolvedInput = input !== undefined ? input : (isUser ? own : (existing.input ?? null));
    const resolvedOutput = output !== undefined ? output : (isUser ? 0 : own);

    const data = buildData({ input: resolvedInput, output: resolvedOutput, aux: existing.aux, ts: existing.ts });
    attach(message, data);
    scheduleSave();
    return data;
}

/**
 * Recompute own-text tokens for every message and for the request log.
 * Preserves known prompt inputs and any recorded aux data; only the *current*
 * text of each floor is recounted, superseded generations keep their counts.
 */
export async function recomputeChat() {
    const context = ctx();
    const chat = context?.chat ?? [];
    const ownByFloor = new Map();

    for (let i = 0; i < chat.length; i++) {
        const message = chat[i];
        if (!isTrackable(message)) {
            continue;
        }

        const existing = getMessageTokens(message) ?? {};
        const own = await countTokensCached(ownTextOf(message));
        ownByFloor.set(i, own);
        const isUser = message.is_user === true;
        const input = isUser ? own : (existing.input ?? null);
        const output = isUser ? 0 : own;

        attach(message, buildData({ input, output, aux: existing.aux, ts: existing.ts }));
    }

    const lastMainByFloor = new Map();
    for (const entry of getRequestLog()) {
        if (entry.kind === 'main' && Number.isInteger(entry.floor)) {
            lastMainByFloor.set(entry.floor, entry);
        }
    }
    for (const [floor, entry] of lastMainByFloor) {
        const own = ownByFloor.get(floor);
        if (own !== null && own !== undefined) {
            entry.output = own;
        }
    }

    await flushSave();
}

/* ------------------------------------------------------------------ *
 * Auxiliary calls: attribution
 * ------------------------------------------------------------------ */

function textMatches(a, b) {
    if (!a || !b) {
        return false;
    }
    if (a === b) {
        return true;
    }
    if (a.length >= TEXT_MATCH_MIN_LENGTH && b.includes(a)) {
        return true;
    }
    if (b.length >= TEXT_MATCH_MIN_LENGTH && a.includes(b)) {
        return true;
    }
    return false;
}

function findPlotMessage(responseText, minIndex = 0) {
    if (!responseText) {
        return null;
    }
    const chat = ctx()?.chat ?? [];

    for (let i = chat.length - 1; i >= minIndex; i--) {
        const message = chat[i];
        if (!message || message.is_system === true) {
            continue;
        }
        if (textMatches(message.qrf_plot, responseText)) {
            return message;
        }
        const tasks = message.qrf_plot_tasks;
        if (tasks && typeof tasks === 'object') {
            for (const value of Object.values(tasks)) {
                if (typeof value === 'string' && textMatches(value, responseText)) {
                    return message;
                }
            }
        }
    }
    return null;
}

/** Whether a response text can be matched to a floor's plot result. */
export function hasPlotMatch(responseText) {
    return Boolean(findPlotMessage(responseText));
}

/**
 * The user message that triggered the call — the floor being created, not some
 * older existing floor. Requests are often issued just before SillyTavern
 * pushes the message into the chat, so the search must NOT be bounded by the
 * chat length captured at request time (`chatLenAt`), otherwise the just-sent
 * message is skipped and an older user message gets the usage instead.
 */
function findTriggerUserMessage() {
    const chat = ctx()?.chat ?? [];

    for (let i = chat.length - 1; i >= 0; i--) {
        const message = chat[i];
        if (message && message.is_system !== true && message.is_user === true) {
            return message;
        }
    }
    return null;
}

/**
 * For a database call, the deepest AI floor whose own text is quoted by the
 * request is the floor being filled. Database fills also include the *current*
 * plot block (`qrf_plot` / `qrf_plot_tasks`), which would otherwise make the
 * plot-carrying message look like the newest AI message.
 */
function findFillFloor(requestTexts) {
    const chat = ctx()?.chat ?? [];
    const quoted = requestTexts
        .map(item => (typeof item === 'string' ? item : item?.content))
        .filter(text => typeof text === 'string' && text.length > 0);
    if (quoted.length === 0) {
        return null;
    }

    // Plot data can live on either side of the chat; strip every plot block
    // from the quoted text before matching so only real message bodies remain.
    const uniquePlotBlocks = new Set();
    for (const message of chat) {
        if (!message) {
            continue;
        }
        if (typeof message.qrf_plot === 'string' && message.qrf_plot.length >= TEXT_MATCH_MIN_LENGTH) {
            uniquePlotBlocks.add(message.qrf_plot);
        }
        if (message.qrf_plot_tasks && typeof message.qrf_plot_tasks === 'object') {
            for (const value of Object.values(message.qrf_plot_tasks)) {
                if (typeof value === 'string' && value.length >= TEXT_MATCH_MIN_LENGTH) {
                    uniquePlotBlocks.add(value);
                }
            }
        }
    }
    const plotBlocks = [...uniquePlotBlocks];

    const withoutPlot = plotBlocks.length
        ? quoted.map(text => {
            let out = text;
            for (const block of plotBlocks) {
                if (block.length <= out.length && out.includes(block)) {
                    out = out.split(block).join('');
                }
            }
            return out;
        })
        : quoted;

    for (let i = chat.length - 1; i >= 0; i--) {
        const message = chat[i];
        if (!message || message.is_system === true || message.is_user === true) {
            continue;
        }
        const mes = typeof message.mes === 'string' ? message.mes : '';
        if (mes.length < FILL_TEXT_MIN_LENGTH) {
            continue;
        }
        const hit = withoutPlot.some(text => text.includes(mes)
            || (mes.includes(text) && text.length >= TEXT_MATCH_MIN_LENGTH));
        if (hit) {
            return message;
        }
    }
    return null;
}

function findDeepestMatchingAiFloor(requestTexts) {
    const chat = ctx()?.chat ?? [];

    for (let i = chat.length - 1; i >= 0; i--) {
        const message = chat[i];
        if (!message || message.is_system === true) {
            continue;
        }
        const mes = typeof message.mes === 'string' ? message.mes : '';
        if (mes.length < FILL_TEXT_MIN_LENGTH) {
            continue;
        }
        if (requestTexts.some(text => text.includes(mes) || mes.includes(text))) {
            if (message.is_user !== true) {
                return message;
            }
        }
    }
    return null;
}

function findLatestAiFloor() {
    const chat = ctx()?.chat ?? [];

    for (let i = chat.length - 1; i >= 0; i--) {
        const message = chat[i];
        if (message && message.is_system !== true && message.is_user !== true) {
            return message;
        }
    }
    return null;
}

function indexOfMessage(message) {
    const chat = ctx()?.chat ?? [];
    const index = chat.indexOf(message);
    return index >= 0 ? index : null;
}

function addAuxToMessage(message, category, record) {
    if (!isTrackable(message)) {
        addUnattributed(category, record);
        return;
    }

    const existing = getMessageTokens(message) ?? {};
    const data = buildData({
        input: existing.input ?? null,
        output: existing.output ?? null,
        aux: existing.aux,
        ts: existing.ts,
    });
    addToCategory(data.aux[category], record);
    attach(message, data);
}

function addUnattributed(category, record) {
    const context = ctx();
    if (!context?.chatMetadata) {
        return;
    }

    const bucket = normalizeAux(context.chatMetadata[UNATTRIBUTED_KEY]);
    addToCategory(bucket[category], record);
    context.chatMetadata[UNATTRIBUTED_KEY] = bucket;

    if (typeof context.saveMetadataDebounced === 'function') {
        context.saveMetadataDebounced();
    }
}

async function recordPlotUsage(record) {
    const originChat = ctx()?.chat ?? null;
    const originChatId = ctx()?.chatId;

    // Only floors at/after the trigger may own the plot result; a match on an
    // older floor is a stale `qrf_plot` and must not steal the usage.
    const findMatch = () => {
        const minIndex = indexOfMessage(findTriggerUserMessage()) ?? 0;
        return findPlotMessage(record.responseText, minIndex);
    };

    let target = findMatch();

    if (!target && record.responseText) {
        for (let attempt = 0; attempt < PLOT_MATCH_RETRIES && !target; attempt++) {
            await delay(PLOT_MATCH_INTERVAL_MS);
            // Switching chats mid-wait must abort so we never attribute a plot
            // call from the old chat onto a floor of the newly opened chat.
            if (!isSameChat(originChat, originChatId)) {
                return;
            }
            target = findMatch();
        }
    }

    if (!isSameChat(originChat, originChatId)) {
        return;
    }

    if (!target) {
        target = findTriggerUserMessage();
    }

    if (!target) {
        addUnattributed('plot', record);
        return;
    }

    patchRequest(record.logId, { floor: indexOfMessage(target) });
    addAuxToMessage(target, 'plot', record);
    scheduleSave();
}

function recordFillUsage(record) {
    const requestTexts = record.requestTexts ?? [];
    const quoted = requestTexts
        .map(item => item?.content)
        .filter(text => typeof text === 'string' && text.length > 0);

    // Prefer the plot-stripped match: database fill prompts embed the current
    // plot block, which otherwise points at the newest (plot) message.
    const target = findFillFloor(quoted)
        ?? findDeepestMatchingAiFloor(quoted)
        ?? findLatestAiFloor();

    if (!target) {
        addUnattributed('fill', record);
        return;
    }

    patchRequest(record.logId, { floor: indexOfMessage(target) });
    addAuxToMessage(target, 'fill', record);
    scheduleSave();
}

/**
 * Attribute one classified auxiliary call to its floor (message-level
 * aggregates) and update the floor of its request-log entry.
 * @param {{ category: 'plot'|'fill'|'other', logId?: number, model?: string,
 *           input?: number, output?: number, chatLenAt?: number,
 *           responseText?: string, requestTexts?: Array<{content?: string}>,
 *           ts?: number }} record
 */
export async function recordAuxUsage(record) {
    if (!record || !AUX_CATEGORIES.includes(record.category)) {
        return;
    }

    if (record.category === 'plot') {
        await recordPlotUsage(record);
        return;
    }

    if (record.category === 'fill') {
        recordFillUsage(record);
        return;
    }

    addUnattributed(record.category, record);
}

/* ------------------------------------------------------------------ *
 * Summary
 * ------------------------------------------------------------------ */

export function updateChatSummary() {
    const context = ctx();
    if (!context?.chatMetadata) {
        return;
    }

    const summary = computeRequestSummary();
    context.chatMetadata[DATA_KEY] = {
        v: SCHEMA_VERSION,
        totalInput: summary.main.input,
        totalOutput: summary.main.output,
        calls: summary.main.calls,
        aux: summary.aux,
        updatedAt: Date.now(),
    };

    if (typeof context.saveMetadataDebounced === 'function') {
        context.saveMetadataDebounced();
    }
}

/* ------------------------------------------------------------------ *
 * Persistence
 * ------------------------------------------------------------------ */

export function scheduleSave() {
    if (saveTimer) {
        clearTimeout(saveTimer);
    }
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void flushSave();
    }, SAVE_DEBOUNCE_MS);
}

export async function flushSave() {
    const context = ctx();
    updateChatSummary();

    if (context && typeof context.saveChat === 'function') {
        try {
            await context.saveChat();
        } catch (error) {
            console.error('[TokenMonitor] save chat failed:', error);
        }
    }
}

export function clearChatTokenData() {
    const context = ctx();
    const chat = context?.chat ?? [];

    for (const message of chat) {
        if (message?.extra && Object.hasOwn(message.extra, DATA_KEY)) {
            delete message.extra[DATA_KEY];
        }
    }

    if (context?.chatMetadata) {
        delete context.chatMetadata[DATA_KEY];
        delete context.chatMetadata[UNATTRIBUTED_KEY];
        delete context.chatMetadata[REQUESTS_KEY];
    }

    void flushSave();
}

export function clearAllTokenData() {
    clearChatTokenData();
}

/* ------------------------------------------------------------------ *
 * Import (JSON / CSV exported by this extension)
 * ------------------------------------------------------------------ */

const IMPORT_KIND_MAP = Object.freeze({
    main: 'main',
    主生成: 'main',
    主: 'main',
    plot: 'plot',
    剧情推进: 'plot',
    剧情: 'plot',
    fill: 'fill',
    填表: 'fill',
    other: 'other',
    其他: 'other',
});

const CSV_HEADER_ALIASES = Object.freeze({
    id: 'id',
    时间: 'ts',
    time: 'ts',
    ts: 'ts',
    timestamp: 'ts',
    分类: 'kind',
    类型: 'kind',
    kind: 'kind',
    category: 'kind',
    楼层: 'floor',
    floor: 'floor',
    请求模型: 'model',
    模型: 'model',
    model: 'model',
    输入: 'input',
    input: 'input',
    prompt_tokens: 'input',
    输出: 'output',
    output: 'output',
    completion_tokens: 'output',
    缓存命中: 'cachedInput',
    缓读: 'cachedInput',
    cachedinput: 'cachedInput',
    cached_input: 'cachedInput',
    cached: 'cachedInput',
    缓存写入: 'cacheWriteInput',
    缓写: 'cacheWriteInput',
    cachewriteinput: 'cacheWriteInput',
    cache_write_input: 'cacheWriteInput',
    cachewrite: 'cacheWriteInput',
});

/** RFC 4180 CSV parser supporting quoted commas, doubled quotes and embedded newlines. */
function parseCsvRows(source) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (inQuotes) {
            if (ch === '"') {
                if (source[i + 1] === '"') {
                    field += '"';
                    i += 1;
                } else {
                    inQuotes = false;
                }
            } else {
                field += ch;
            }
            continue;
        }

        if (ch === '"' && field.length === 0) {
            inQuotes = true;
        } else if (ch === ',') {
            row.push(field);
            field = '';
        } else if (ch === '\r') {
            if (source[i + 1] === '\n') {
                i += 1;
            }
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else if (ch === '\n') {
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else {
            field += ch;
        }
    }

    if (field.length > 0 || row.length > 0) {
        row.push(field);
        rows.push(row);
    }

    return rows.filter(cells => cells.some(cell => cell.trim() !== ''));
}

function parseImportCount(value, { allowNull = false } = {}) {
    if (value === null || value === undefined) {
        return allowNull ? null : 0;
    }
    const raw = String(value).trim();
    if (!raw || raw === '—' || raw === '-') {
        return allowNull ? null : 0;
    }
    const num = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(num) || num < 0) {
        return allowNull ? null : 0;
    }
    return Math.round(num);
}

function parseImportFloor(value) {
    if (value === null || value === undefined) {
        return null;
    }
    if (Number.isInteger(value) && value >= 0) {
        return value;
    }
    const raw = String(value).trim();
    if (!raw || raw === '—' || raw === '-' || raw === '未归层') {
        return null;
    }
    const cleaned = raw.replace(/^#/, '').replace(/楼$/, '').trim();
    if (!/^\d+$/.test(cleaned)) {
        return null;
    }
    return Number(cleaned);
}

function parseImportTs(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.round(value);
    }
    const raw = String(value ?? '').trim();
    if (!raw) {
        return Date.now();
    }
    if (/^\d+$/.test(raw)) {
        const num = Number(raw);
        if (Number.isFinite(num) && num > 0) {
            return Math.round(num);
        }
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : Date.now();
}

function parseImportKind(value) {
    const key = String(value ?? '').trim().toLowerCase();
    return IMPORT_KIND_MAP[key] ?? IMPORT_KIND_MAP[String(value ?? '').trim()] ?? 'other';
}

function normalizeImportedRecord(raw) {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const modelRaw = String(raw.model ?? '').trim();
    return {
        ts: parseImportTs(raw.ts),
        kind: parseImportKind(raw.kind),
        floor: parseImportFloor(raw.floor),
        model: modelRaw === '—' ? '' : modelRaw,
        input: parseImportCount(raw.input, { allowNull: true }),
        output: parseImportCount(raw.output, { allowNull: true }),
        cachedInput: parseImportCount(raw.cachedInput, { allowNull: false }),
        cacheWriteInput: parseImportCount(raw.cacheWriteInput, { allowNull: false }),
    };
}

/**
 * Parse a JSON log or CSV table exported by this extension into normalized
 * request records (costs are never imported and are recomputed at display time).
 * @param {string} rawText
 * @param {string} [filename]
 * @returns {{ ok: true, format: 'json'|'csv', records: Array<object> } | { ok: false, error: string }}
 */
export function parseImportedText(rawText, filename = '') {
    const source = String(rawText ?? '').replace(/^\uFEFF/, '');
    const trimmed = source.trim();
    if (!trimmed) {
        return { ok: false, error: '文件内容为空' };
    }

    const looksJson = trimmed[0] === '{' || trimmed[0] === '[' || /\.json$/i.test(filename);
    if (looksJson) {
        try {
            const parsed = JSON.parse(trimmed);
            const list = Array.isArray(parsed)
                ? parsed
                : (Array.isArray(parsed?.requests) ? parsed.requests : null);
            if (!list) {
                return { ok: false, error: 'JSON 缺少 requests 流水数组' };
            }
            const records = list.map(normalizeImportedRecord).filter(Boolean);
            return { ok: true, format: 'json', records };
        } catch (error) {
            if (/\.json$/i.test(filename) || trimmed[0] === '{' || trimmed[0] === '[') {
                return { ok: false, error: `JSON 解析失败：${error.message}` };
            }
        }
    }

    const rows = parseCsvRows(source);
    if (rows.length < 1) {
        return { ok: false, error: 'CSV 文件为空' };
    }

    const headerCells = rows[0].map(cell => cell.trim());
    const colMap = new Map();
    headerCells.forEach((header, idx) => {
        const lower = header.toLowerCase();
        const key = CSV_HEADER_ALIASES[header] ?? CSV_HEADER_ALIASES[lower];
        if (key && !colMap.has(key)) {
            colMap.set(key, idx);
        }
    });

    if (!colMap.has('kind') && !colMap.has('input') && !colMap.has('output') && !colMap.has('model')) {
        return { ok: false, error: '无法识别的 CSV 表头，请导入本插件导出的 CSV 表格' };
    }

    const records = [];
    for (let r = 1; r < rows.length; r++) {
        const cells = rows[r];
        const raw = {};
        for (const [field, colIdx] of colMap) {
            raw[field] = cells[colIdx] ?? '';
        }
        const normalized = normalizeImportedRecord(raw);
        if (normalized) {
            records.push(normalized);
        }
    }

    return { ok: true, format: 'csv', records };
}

function importSignature(entry) {
    return [
        toNumber(entry.ts),
        entry.kind,
        Number.isInteger(entry.floor) ? entry.floor : '',
        entry.model || '',
        entry.input === null ? '' : toNumber(entry.input),
        entry.output === null ? '' : toNumber(entry.output),
        toNumber(entry.cachedInput),
        toNumber(entry.cacheWriteInput),
    ].join('|');
}

function rebuildSnapshotsFromLog() {
    const context = ctx();
    if (!context?.chatMetadata) {
        return;
    }
    const chat = context.chat ?? [];
    const log = getRequestLog();

    for (const message of chat) {
        const existing = isTrackable(message) ? getMessageTokens(message) : null;
        if (existing) {
            attach(message, buildData({
                input: existing.input,
                output: existing.output,
                aux: emptyAux(),
                ts: existing.ts,
            }));
        }
    }
    delete context.chatMetadata[UNATTRIBUTED_KEY];

    const lastMainByFloor = new Map();
    for (const entry of log) {
        if (entry.kind === 'main') {
            if (Number.isInteger(entry.floor)) {
                lastMainByFloor.set(entry.floor, entry);
            }
            continue;
        }
        if (AUX_CATEGORIES.includes(entry.kind)) {
            addAuxToSnapshot(entry.kind, entry.floor, entry.model, entry.input, entry.output);
        }
    }

    for (const [floor, entry] of lastMainByFloor) {
        const message = chat[floor];
        if (!isTrackable(message)) {
            continue;
        }
        const existing = getMessageTokens(message) ?? {};
        attach(message, buildData({
            input: entry.input,
            output: entry.output ?? existing.output ?? null,
            aux: existing.aux,
            ts: entry.ts,
        }));
    }
}

/**
 * Import normalized request records into the active chat.
 *  - `mode: 'merge'`: appends records not already present (count-based dedupe)
 *  - `mode: 'replace'`: replaces the current chat's request log with `records`
 * @param {Array<object>} records
 * @param {{ mode?: 'merge'|'replace' }} [options]
 * @returns {Promise<{ imported: number, skipped: number, total: number }>}
 */
export async function importRequests(records, { mode = 'merge' } = {}) {
    const context = ctx();
    if (!context?.chatMetadata || !Array.isArray(records)) {
        return { imported: 0, skipped: 0, total: 0 };
    }

    if (mode === 'replace') {
        context.chatMetadata[REQUESTS_KEY] = [];
        delete context.chatMetadata[UNATTRIBUTED_KEY];
        for (const message of context.chat ?? []) {
            if (message?.extra && Object.hasOwn(message.extra, DATA_KEY)) {
                delete message.extra[DATA_KEY];
            }
        }
    }

    const log = getRequestLog();
    const existingCounts = new Map();
    let nextId = 0;
    for (const entry of log) {
        nextId = Math.max(nextId, toNumber(entry.id));
        if (mode === 'merge') {
            const sig = importSignature(entry);
            existingCounts.set(sig, (existingCounts.get(sig) ?? 0) + 1);
        }
    }

    let imported = 0;
    let skipped = 0;
    for (const raw of records) {
        const normalized = normalizeImportedRecord(raw);
        if (!normalized) {
            continue;
        }
        if (mode === 'merge') {
            const sig = importSignature(normalized);
            const seen = existingCounts.get(sig) ?? 0;
            if (seen > 0) {
                existingCounts.set(sig, seen - 1);
                skipped += 1;
                continue;
            }
        }
        nextId += 1;
        log.push({ id: nextId, ...normalized });
        imported += 1;
    }

    log.sort((a, b) => (a.ts - b.ts) || (a.id - b.id));
    rebuildSnapshotsFromLog();
    await flushSave();
    return { imported, skipped, total: log.length };
}
