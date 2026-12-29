/**
 * AI call capture and classification.
 *
 * The 酒馆助手 (TavernHelper) script runs inside a same-origin iframe and issues
 * its AI calls directly with `fetch('/api/backends/chat-completions/generate')`.
 * We wrap the iframe's `fetch` to observe those calls. The wrapper only
 * *captures* the raw request/response material; classification, token counting
 * and floor attribution all happen on the main window side.
 *
 * The main window's own fetch is wrapped too, but only to observe the in-flight
 * main generation: its response `usage` (when the provider reports one) is the
 * billed ground truth and takes precedence over locally counted tokens.
 *
 * Classification is content-independent and uses, in priority order:
 *   user markers > fill window > plot window > response regression > other.
 */

import { countMsgTokens, countTokensCached, extractUsageTokens } from './tokens.js';
import { recordAuxUsage, hasPlotMatch, appendRequest } from './store.js';

const GENERATE_PATHS = Object.freeze([
    '/api/backends/chat-completions/generate',
    '/api/backends/text-completions/generate',
]);
const FILL_WINDOW_TTL_MS = 120000;
const PLOT_WINDOW_TTL_MS = 180000;
const AUTOCARD_RETRY_INTERVAL_MS = 5000;
const AUTOCARD_RETRY_MAX = 60;

/**
 * Marker the 龙血玄黄/ACU database stamps onto `fetch` init objects for its own
 * background generations (`Symbol.for` is shared across realms). It is the only
 * reliable way to tell a database call apart from the host's main generation
 * when both use the same window and the same endpoint.
 */
const ACU_FETCH_MARK = Symbol.for('acu.internal-generation-fetch');

/**
 * Stamped on the `fetch` init object to prove *this* layer already counted the
 * call. Other extensions (双马尾, the database, world-book manager) wrap
 * `window.fetch` and sometimes their wrappers end up stacked in front of ours
 * in more than one place (main window + a helper frame, or a wrapper that both
 * calls us and forwards to another wrapper that also calls us). Without this
 * the same request was recorded 2–3 times with identical numbers.
 *
 * A Symbol is used so no plugin can observe or serialize it, and identity is
 * compared on the init object itself, not on the parsed body.
 */
const COUNTED_FETCH_MARK = Symbol.for('tokenmonitor.counted-fetch');

/**
 * Generation types SillyTavern puts in the request body. Anything else (or no
 * `type` at all) on the main window is a background call.
 */
const STORY_BODY_TYPES = new Set([
    'normal', 'continue', 'swipe', 'regenerate', 'append', 'appendfinal',
    'impersonate', 'first_message',
]);

/** Provider-native generation endpoints (used when the database bypasses ST). */
const DIRECT_GENERATE_PATTERNS = Object.freeze([
    /\/chat\/completions$/,
    /\/messages$/,
    /\/responses$/,
    /\/interactions$/,
    /:generateContent$/,
    /:streamGenerateContent$/,
]);

/** Structural plot markers from the database's plot prompt builder. */
const ACU_PLOT_MARKERS = Object.freeze([
    '已发生的事件概览',
    '<task_rules>',
    'plotGreenlights',
]);

const classification = { mode: 'auto', plotMarkers: [], fillMarkers: [] };

const observer = { instance: null };
const patchedWindows = new Map();
const absorbedWindows = new Set();
/**
 * Periodic re-check: other extensions re-wrap/restore `fetch` at any time. The
 * check only compares function identities, so running it while a generation
 * streams is harmless.
 */
const WATCHDOG_INTERVAL_MS = 4000;
let watchdogTimer = null;

let plotWindowOpen = false;
let plotWindowTimer = null;
let fillWindowOpen = false;
let fillWindowTimer = null;

let stHandlers = null;
let autoCardCallback = null;
let autoCardRetryTimer = null;
let autoCardRetryCount = 0;

let seq = 0;
let onRecordUpdatedCallback = null;

function ctx() {
    return globalThis.SillyTavern?.getContext();
}

function getChatLength() {
    const chat = ctx()?.chat;
    return Array.isArray(chat) ? chat.length : 0;
}

/* ------------------------------------------------------------------ *
 * Classification windows
 * ------------------------------------------------------------------ */

function openFillWindow() {
    fillWindowOpen = true;
    if (fillWindowTimer) {
        clearTimeout(fillWindowTimer);
    }
    fillWindowTimer = setTimeout(() => {
        fillWindowOpen = false;
        fillWindowTimer = null;
    }, FILL_WINDOW_TTL_MS);
}

function openPlotWindow() {
    plotWindowOpen = true;
    if (plotWindowTimer) {
        clearTimeout(plotWindowTimer);
    }
    plotWindowTimer = setTimeout(() => {
        plotWindowOpen = false;
        plotWindowTimer = null;
    }, PLOT_WINDOW_TTL_MS);
}

function closePlotWindow() {
    plotWindowOpen = false;
    if (plotWindowTimer) {
        clearTimeout(plotWindowTimer);
        plotWindowTimer = null;
    }
}

function installClassifierEvents() {
    const context = ctx();
    const eventSource = context?.eventSource;
    const eventTypes = context?.eventTypes;
    if (!eventSource || !eventTypes || stHandlers) {
        return;
    }

    stHandlers = {
        plotOpen: () => openPlotWindow(),
        plotClose: () => closePlotWindow(),
        fillOpen: () => openFillWindow(),
        chatChanged: () => scheduleAutoCardRetry(true),
    };

    eventSource.on(eventTypes.GENERATION_AFTER_COMMANDS, stHandlers.plotOpen);
    eventSource.on(eventTypes.GENERATION_STARTED, stHandlers.plotClose);
    eventSource.on(eventTypes.GENERATION_ENDED, stHandlers.fillOpen);
    if (eventTypes.CHAT_CHANGED) {
        eventSource.on(eventTypes.CHAT_CHANGED, stHandlers.chatChanged);
    }
}

function uninstallClassifierEvents() {
    const context = ctx();
    const eventSource = context?.eventSource;
    const eventTypes = context?.eventTypes;
    if (eventSource && eventTypes && stHandlers) {
        eventSource.removeListener?.(eventTypes.GENERATION_AFTER_COMMANDS, stHandlers.plotOpen);
        eventSource.removeListener?.(eventTypes.GENERATION_STARTED, stHandlers.plotClose);
        eventSource.removeListener?.(eventTypes.GENERATION_ENDED, stHandlers.fillOpen);
        if (eventTypes.CHAT_CHANGED) {
            eventSource.removeListener?.(eventTypes.CHAT_CHANGED, stHandlers.chatChanged);
        }
    }
    stHandlers = null;
}

/* ------------------------------------------------------------------ *
 * AutoCardUpdaterAPI hooks (fill window)
 * ------------------------------------------------------------------ */

function getAutoCardApi() {
    return globalThis.AutoCardUpdaterAPI
        ?? globalThis.topLevelWindow?.AutoCardUpdaterAPI
        ?? null;
}

function registerAutoCardHooks() {
    const api = getAutoCardApi();
    if (!api || typeof api.registerTableFillStartCallback !== 'function') {
        return false;
    }
    if (autoCardCallback) {
        return true;
    }
    autoCardCallback = () => openFillWindow();
    try {
        api.registerTableFillStartCallback(autoCardCallback);
        return true;
    } catch (error) {
        console.warn('[TokenMonitor] registerTableFillStartCallback failed:', error);
        autoCardCallback = null;
        return false;
    }
}

function unregisterAutoCardHooks() {
    const api = getAutoCardApi();
    if (api && autoCardCallback && typeof api.unregisterTableFillStartCallback === 'function') {
        try {
            api.unregisterTableFillStartCallback(autoCardCallback);
        } catch (error) {
            console.warn('[TokenMonitor] unregisterTableFillStartCallback failed:', error);
        }
    }
    autoCardCallback = null;
}

function stopAutoCardRetry() {
    if (autoCardRetryTimer) {
        clearInterval(autoCardRetryTimer);
        autoCardRetryTimer = null;
    }
}

function scheduleAutoCardRetry(reset = false) {
    if (reset) {
        autoCardRetryCount = 0;
    }
    if (registerAutoCardHooks()) {
        stopAutoCardRetry();
        return;
    }
    if (autoCardRetryTimer) {
        return;
    }
    autoCardRetryTimer = setInterval(() => {
        autoCardRetryCount += 1;
        if (registerAutoCardHooks() || autoCardRetryCount >= AUTOCARD_RETRY_MAX) {
            stopAutoCardRetry();
        }
    }, AUTOCARD_RETRY_INTERVAL_MS);
}

/* ------------------------------------------------------------------ *
 * iframe fetch wrapping
 * ------------------------------------------------------------------ */

function collectSameOriginWindows(rootDocument, result) {
    let iframes;
    try {
        iframes = rootDocument.querySelectorAll('iframe');
    } catch {
        return result;
    }

    iframes.forEach(iframe => {
        // Helper frames (双马尾's pristine-fetch frame, sandboxed utility
        // frames) must stay unwrapped: they exist to bypass extensions.
        const frameId = String(iframe?.id || '');
        if (frameId && PRISTINE_FETCH_FRAME_IDS.includes(frameId)) {
            return;
        }
        if (iframe?.hasAttribute?.('data-token-monitor-skip')) {
            return;
        }

        if (!iframe.__tokenMonitorLoadBound) {
            iframe.__tokenMonitorLoadBound = true;
            iframe.addEventListener('load', () => scanIframes());
        }

        let win = null;
        try {
            win = iframe.contentWindow;
        } catch {
            win = null;
        }
        if (!win) {
            return;
        }
        try {
            if (!win.document) {
                return;
            }
        } catch {
            return;
        }

        if (!result.includes(win)) {
            result.push(win);
        }
        try {
            collectSameOriginWindows(win.document, result);
        } catch {
            /* ignore cross-origin descendants */
        }
    });

    return result;
}

/**
 * Markers of foreign `fetch` wrappers that expose the function they wrap. They
 * let us see through the chain instead of blindly stacking another wrapper
 * (which would count the same request twice).
 */
const FOREIGN_WRAPPER_MARKERS = Object.freeze([
    '__twintailPlugin_fetch_v1__',        // 双马尾
    '__acuHostGenerationInterceptor__',   // 龙血玄黄/ACU
    '__wbmCacheInspectorPatchState',      // 世界书管理器
]);

function ownWrapperOf(fn) {
    try {
        return fn && fn.__tokenMonitorWrapperOf === true ? fn : null;
    } catch {
        return null;
    }
}

function nextWrappedFetch(fn) {
    for (const marker of FOREIGN_WRAPPER_MARKERS) {
        try {
            const original = fn?.[marker]?.original;
            if (typeof original === 'function' && original !== fn) {
                return original;
            }
        } catch {
            /* ignore */
        }
    }
    try {
        if (typeof fn?.__tokenMonitorOriginal === 'function' && fn.__tokenMonitorOriginal !== fn) {
            return fn.__tokenMonitorOriginal;
        }
    } catch {
        /* ignore */
    }
    return null;
}

/** True when our wrapper is still somewhere in this window's fetch chain. */
function chainHasOurWrapper(fn) {
    let current = fn;
    for (let depth = 0; depth < 16 && current; depth++) {
        if (ownWrapperOf(current)) {
            return true;
        }
        current = nextWrappedFetch(current);
    }
    return false;
}

function patchWindow(win, isMainWindow = false) {
    if (!win) {
        return;
    }
    if (typeof win.fetch !== 'function') {
        return;
    }
    if (win.__tokenMonitorAuxHooked) {
        const wrapper = win.__tokenMonitorAuxWrapper;
        if (wrapper) {
            // Another extension may replace `fetch` after we install (双马尾
            // wraps and restores it). Reinstall only when our wrapper is gone
            // from the whole chain.
            if (isWrapperLive(win, wrapper) || chainHasOurWrapper(win.fetch)) {
                return;
            }
            deactivateWindow(win);
        } else if (win.fetch === win.__tokenMonitorAbsorbedFetch) {
            // An accessor guard swallowed the assignment and nothing has
            // changed since; assume it still delegates to our wrapper instead
            // of stacking a new one on every scan.
            return;
        } else {
            deactivateWindow(win);
        }
    }

    const current = win.fetch;
    if (chainHasOurWrapper(current)) {
        // Somebody wrapped us: requests are still observed through our layer.
        absorbedWindows.delete(win);
        patchedWindows.set(win, current);
        win.__tokenMonitorAuxHooked = true;
        win.__tokenMonitorAuxWrapper = current;
        return;
    }

    const wrapper = createWrappedFetch(current.bind(win), isMainWindow);
    try {
        wrapper.__tokenMonitorWrapperOf = true;
        wrapper.__tokenMonitorOriginal = current;
    } catch {
        /* ignore */
    }
    try {
        win.fetch = wrapper;
    } catch {
        return;
    }
    if (!isWrapperLive(win, wrapper)) {
        // An accessor guard (world-book manager and friends) absorbed the
        // assignment. Remember the current fetch identity: it is re-evaluated
        // only if that identity changes, so the guard cannot make us install a
        // fresh (duplicate) wrapper on every scan.
        absorbedWindows.add(win);
        try {
            win.__tokenMonitorAuxHooked = true;
            win.__tokenMonitorAuxWrapper = null;
            win.__tokenMonitorAbsorbedFetch = win.fetch;
        } catch {
            /* ignore */
        }
        return;
    }
    absorbedWindows.delete(win);
    patchedWindows.set(win, current);
    win.__tokenMonitorAuxHooked = true;
    win.__tokenMonitorAuxWrapper = wrapper;
    try {
        delete win.__tokenMonitorAbsorbedFetch;
    } catch {
        /* ignore */
    }
}

function pruneClosedWindows() {
    for (const win of [...patchedWindows.keys()]) {
        try {
            if (win.closed) {
                patchedWindows.delete(win);
            }
        } catch {
            patchedWindows.delete(win);
        }
    }
    for (const win of [...absorbedWindows]) {
        try {
            if (win.closed) {
                absorbedWindows.delete(win);
            }
        } catch {
            absorbedWindows.delete(win);
        }
    }
}

function scanIframes() {
    if (typeof document === 'undefined') {
        return;
    }
    pruneClosedWindows();
    // The main window is rescanned too: its `fetch` can be restored or
    // re-wrapped by other extensions at any time.
    patchWindow(window, true);
    for (const win of collectSameOriginWindows(document, [])) {
        patchWindow(win);
    }
}

function isGenerateUrl(url) {
    if (typeof url !== 'string' || !url) {
        return false;
    }
    const path = url.split('?')[0].split('#')[0];
    return GENERATE_PATHS.some(suffix => path.endsWith(suffix));
}

/** Whether a URL is a provider-native generation endpoint (database 直连 mode). */
function isDirectGenerateUrl(url) {
    if (typeof url !== 'string' || !url) {
        return false;
    }
    const path = url.split('?')[0].split('#')[0];
    return DIRECT_GENERATE_PATTERNS.some(pattern => pattern.test(path));
}

/** The database's own background generation, flagged on the `fetch` init. */
function isDatabaseRequest(init) {
    try {
        return Boolean(init && typeof init === 'object' && init[ACU_FETCH_MARK] === true);
    } catch {
        return false;
    }
}

function isStoryBodyType(body) {
    const type = body?.type;
    return typeof type === 'string' && STORY_BODY_TYPES.has(type.trim().toLowerCase());
}

/* ------------------------------------------------------------------ *
 * Request-level de-duplication
 *
 * One logical request can pass through several `fetch` wrappers (our main
 * window wrapper, the database's host interceptor, 双马尾's wrapper, and any
 * same-origin helper frame we patched). Each layer used to create its own
 * record, so a single fill/plot call showed up 2–3 times with identical
 * numbers. Two independent guards stop that:
 *   1. a Symbol stamped on the init object (identity fast path), and
 *   2. a short-lived signature window for wrappers that rebuild `init`.
 * ------------------------------------------------------------------ */

const DEDUPE_TTL_MS = 150;
const dedupeSeen = new Map();

/**
 * Responses already handed to the recorder. Every wrapper of one dispatch
 * receives the *same* Response object, so object identity is the one signal
 * that cannot be defeated by a rebuilt `init` or a re-created request body.
 */
const countedResponses = new WeakSet();

function claimResponseOnce(response) {
    if (!response || typeof response !== 'object') {
        return true;
    }
    if (countedResponses.has(response)) {
        return false;
    }
    countedResponses.add(response);
    return true;
}

/**
 * Frames that exist only to hand extensions a pristine (unwrapped) `fetch`.
 * Patching them would put our recorder *behind* other plugins' escape hatch, so
 * one call would be counted both by the window wrapper and by the frame
 * wrapper — exactly the "one request, three identical records" bug.
 */
const PRISTINE_FETCH_FRAME_IDS = Object.freeze([
    'twintail-pristine-fetch-frame',
]);

function signatureHash(text) {
    // FNV-1a: cheap, allocation-free, good enough for the short dedupe window.
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36) + ':' + text.length;
}

function pruneDedupe(now) {
    for (const [key, ts] of dedupeSeen) {
        if (now - ts > DEDUPE_TTL_MS * 4) {
            dedupeSeen.delete(key);
        }
    }
}

function isInitCounted(init) {
    try {
        return Boolean(init && typeof init === 'object' && init[COUNTED_FETCH_MARK] === true);
    } catch {
        return false;
    }
}

function markInitCounted(init) {
    try {
        if (init && typeof init === 'object' && Object.isExtensible(init)) {
            // Enumerable so `{ ...init }` spreads (双马尾 / database wrappers
            // rebuild the init object) carry the mark along. Symbol keys are
            // ignored by JSON.stringify, so it never reaches the wire.
            Object.defineProperty(init, COUNTED_FETCH_MARK, {
                value: true,
                enumerable: true,
                configurable: true,
            });
        }
    } catch {
        /* frozen init: the signature guard still covers it */
    }
}

/**
 * Record a request signature; true when this exact call was already handled.
 *
 * The window must stay short: the database legitimately sends *identical*
 * requests back-to-back (three fill batches with the same table snapshot look
 * exactly alike), and those are separate billed calls. Only wrappers of one
 * dispatch collapse here, and they always run in the same microtask burst —
 * hence a few hundred ms, not seconds.
 */
function claimRequestSignature(signature) {
    const now = Date.now();
    const seen = dedupeSeen.get(signature);
    if (seen !== undefined && now - seen <= DEDUPE_TTL_MS) {
        return false;
    }
    dedupeSeen.set(signature, now);
    if (dedupeSeen.size > 64) {
        pruneDedupe(now);
    }
    return true;
}

/**
 * Take ownership of one logical request. Returns false when another layer of
 * this extension (or another plugin's copy of our wrapper) already did.
 *
 * Both guards are set here, at the moment the record/claim is actually taken,
 * so a layered wrapper can never consume the signature without recording.
 */
function claimRequestOnce(init, signature) {
    if (isInitCounted(init)) {
        return false;
    }
    if (!claimRequestSignature(signature)) {
        return false;
    }
    markInitCounted(init);
    return true;
}

/**
 * A provider-native call only counts when it actually looks like a generation
 * request, so unrelated same-origin POSTs (files, chat storage, …) are ignored.
 */
function looksLikeGenerationBody(body) {
    if (!body || typeof body !== 'object') {
        return false;
    }
    const turns = body.messages ?? body.contents;
    if (Array.isArray(turns) && turns.length > 0) {
        return true;
    }
    // Text-completion payloads carry one raw prompt string.
    if (typeof body.prompt === 'string' && body.prompt.length > 0) {
        return true;
    }
    return false;
}

/**
 * Make sure a wrapped `fetch` is the one actually installed on the window.
 *
 * Other extensions (notably 双马尾) re-wrap or restore `window.fetch` after
 * they load. Our wrapper then remains on the window chain only if it is still
 * `win.fetch`; otherwise the window is marked as stale so installation is
 * retried instead of silently observing nothing.
 */
function isWrapperLive(win, wrapper) {
    try {
        return win.fetch === wrapper;
    } catch {
        return false;
    }
}

function deactivateWindow(win) {
    patchedWindows.delete(win);
    absorbedWindows.delete(win);
    try {
        delete win.__tokenMonitorAuxHooked;
        delete win.__tokenMonitorAuxWrapper;
        delete win.__tokenMonitorAbsorbedFetch;
    } catch {
        /* ignore */
    }
}

function contentToText(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('');
    }
    if (content == null) {
        return '';
    }
    return String(content);
}

function extractRequestTexts(body) {
    const turns = Array.isArray(body?.messages)
        ? body.messages
        : (Array.isArray(body?.contents) ? body.contents : []);
    const texts = turns.map(message => ({
        role: message?.role,
        content: messageTextOf(message),
    }));
    if (texts.length === 0 && typeof body?.prompt === 'string' && body.prompt) {
        texts.push({ role: 'user', content: body.prompt });
    }
    return texts;
}

function matchMarkers(text, markers) {
    return markers.some(marker => marker && text.includes(marker));
}

function messageTextOf(message) {
    const content = message?.content;
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        const parts = content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n');
        if (parts) {
            return parts;
        }
    }
    if (Array.isArray(message?.parts)) {
        return message.parts.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n');
    }
    return '';
}

/** Tool names of a generation request, both OpenAI and Gemini shapes. */
function requestToolNames(body) {
    const names = new Set();
    for (const tool of Array.isArray(body?.tools) ? body.tools : []) {
        const name = tool?.function?.name ?? tool?.name;
        if (typeof name === 'string' && name) {
            names.add(name);
        }
    }
    for (const tool of Array.isArray(body?.toolConfig?.functionCallingConfig?.allowedFunctionNames)
        ? body.toolConfig.functionCallingConfig.allowedFunctionNames
        : []) {
        if (typeof tool === 'string') {
            names.add(tool);
        }
    }
    return names;
}

/** Whether a request carries the database's table-fill tool. */
function hasFillTool(body) {
    const names = requestToolNames(body);
    return names.has('table_edit') || names.has('table_sql');
}

function isFillRequestText(text) {
    return text.includes('一次性提交本轮全部表格修改')
        || text.includes('表格修改只能通过 table_edit 工具提交')
        || text.includes('<tableEdit>');
}

/**
 * Content evidence for a database request whose window/flag does not say what
 * it is. Only the strongest signals are used so that summaries, keyword calls
 * and world-book agents fall through to `other` instead of polluting a category.
 */
function classifyDatabaseRequest(body) {
    if (hasFillTool(body)) {
        return 'fill';
    }
    const turns = Array.isArray(body?.messages)
        ? body.messages
        : (Array.isArray(body?.contents) ? body.contents : []);
    const texts = turns.map(messageTextOf).filter(Boolean);
    if (texts.length === 0) {
        return null;
    }
    // `includes` on each turn avoids copying a 100k-token prompt into one
    // joined string on every request.
    const isFill = texts.some(isFillRequestText);
    if (isFill) {
        return 'fill';
    }
    const isPlot = texts.some(text => matchMarkers(text, ACU_PLOT_MARKERS));
    if (isPlot) {
        return 'plot';
    }
    return null;
}

function classifyAtRequest(body, { database = false } = {}) {
    // Explicit user markers win over everything: they exist precisely to fix
    // cases the built-in heuristics get wrong. The text is only joined when at
    // least one marker is configured, keeping huge prompts cheap.
    if (classification.plotMarkers.length || classification.fillMarkers.length) {
        const requestText = extractRequestTexts(body).map(item => item.content).join('\n');
        if (matchMarkers(requestText, classification.plotMarkers)) {
            return 'plot';
        }
        if (matchMarkers(requestText, classification.fillMarkers)) {
            return 'fill';
        }
    }

    if (database) {
        // Database calls whose purpose is not proven by the request content are
        // left unclassified, so the response can still prove a plot result and
        // anything else simply becomes `other`.
        const fromContent = classifyDatabaseRequest(body);
        if (fromContent) {
            return fromContent;
        }
        if (fillWindowOpen) {
            return 'fill';
        }
        if (plotWindowOpen) {
            return 'plot';
        }
        return null;
    }

    if (classification.mode === 'markers-only') {
        return null;
    }
    if (fillWindowOpen) {
        return 'fill';
    }
    if (plotWindowOpen) {
        return 'plot';
    }
    return null;
}

function resolveCategory(record) {
    if (record.categoryHint) {
        return record.categoryHint;
    }
    if (hasPlotMatch(record.responseText)) {
        return 'plot';
    }
    return 'other';
}

function tryParseJson(value) {
    if (typeof value !== 'string') {
        return null;
    }
    const text = value.trim();
    if (!text || (text[0] !== '{' && text[0] !== '[')) {
        return null;
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

/** Text carried by one streamed delta (content, reasoning and tool arguments). */
function deltaText(delta) {
    if (!delta || typeof delta !== 'object') {
        return '';
    }
    let out = '';
    if (typeof delta.content === 'string') {
        out += delta.content;
    } else if (Array.isArray(delta.content)) {
        out += contentToText(delta.content);
    }
    if (typeof delta.reasoning_content === 'string') {
        out += delta.reasoning_content;
    } else if (typeof delta.reasoning === 'string') {
        out += delta.reasoning;
    }
    if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
            const args = call?.function?.arguments;
            if (typeof args === 'string') {
                out += args;
            } else if (args != null) {
                out += JSON.stringify(args);
            }
        }
    }
    return out;
}

function absorbChunk(state, chunk) {
    if (!chunk || typeof chunk !== 'object') {
        return;
    }
    // Some proxies wrap the chunk one level deep, e.g. {"data": {"choices": ...}}
    if (chunk.data && typeof chunk.data === 'object' && (chunk.data.choices || chunk.data.usage)) {
        absorbChunk(state, chunk.data);
        return;
    }

    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    if (choice) {
        state.text += deltaText(choice.delta);
        const messageContent = choice.message?.content;
        if (typeof messageContent === 'string') {
            state.text += messageContent;
        } else if (Array.isArray(messageContent)) {
            state.text += contentToText(messageContent);
        }
        if (typeof choice.text === 'string') {
            state.text += choice.text;
        }
        if (Array.isArray(choice.message?.tool_calls)) {
            for (const call of choice.message.tool_calls) {
                const args = call?.function?.arguments;
                if (typeof args === 'string') {
                    state.text += args;
                }
            }
        }
    }

    // Anthropic Messages streaming: `message_start` carries the prompt usage,
    // `content_block_delta` carries the text, `message_delta` carries the final
    // output count. Merge instead of replace so the input count is not lost.
    if (chunk.type === 'message_start' && chunk.message && typeof chunk.message === 'object') {
        if (typeof chunk.message.content === 'string') {
            state.text += chunk.message.content;
        }
        if (chunk.message.usage && typeof chunk.message.usage === 'object') {
            state.usage = mergeUsage(state.usage, chunk.message.usage);
        }
    }
    if (chunk.type === 'content_block_delta' && chunk.delta && typeof chunk.delta === 'object') {
        if (typeof chunk.delta.text === 'string') {
            state.text += chunk.delta.text;
        }
        if (typeof chunk.delta.thinking === 'string') {
            state.text += chunk.delta.thinking;
        }
    }
    if (chunk.type === 'message_delta' && chunk.usage && typeof chunk.usage === 'object') {
        state.usage = mergeUsage(state.usage, chunk.usage);
    }

    // Gemini native streamGenerateContent: candidates[].content.parts[].text
    if (Array.isArray(chunk.candidates)) {
        for (const candidate of chunk.candidates) {
            const parts = candidate?.content?.parts;
            if (Array.isArray(parts)) {
                state.text += contentToText(parts);
            }
        }
    }

    if (chunk.usage && typeof chunk.usage === 'object') {
        state.usage = mergeUsage(state.usage, chunk.usage);
    } else if (chunk.usageMetadata && typeof chunk.usageMetadata === 'object') {
        state.usage = mergeUsage(state.usage, chunk.usageMetadata);
    }
}

/** Shallow-merge partial usage payloads, keeping earlier non-null fields. */
function mergeUsage(previous, next) {
    if (!previous || typeof previous !== 'object') {
        return { ...next };
    }
    const merged = { ...previous };
    for (const [key, value] of Object.entries(next)) {
        if (value === null || value === undefined) {
            continue;
        }
        merged[key] = value;
    }
    return merged;
}

/** Fast substring prefilter for SSE/NDJSON chunks when only `usage` is needed. */
function payloadMayContainUsage(payload) {
    return payload.includes('"usage"')
        || payload.includes('"usageMetadata"')
        || payload.includes('"message_start"')
        || payload.includes('"message_delta"');
}

/**
 * Parse a generate-response body.
 *
 * The `content-type` header cannot be trusted: several proxies stream SSE
 * (`data: {...}` lines) while announcing `application/json`, `text/plain` or no
 * type at all. Deciding by header alone made the whole body fall into the
 * `JSON.parse` branch, which throws on SSE, so both the reply text and the
 * `usage` numbers (including the final chunk shown by providers) were lost and
 * the extension silently fell back to local counting.
 *
 * Instead: try the body as one JSON document, otherwise parse it as SSE/NDJSON
 * lines. The final buffer is always flushed, so a last chunk without a trailing
 * newline is not dropped.
 *
 * @param {string} raw response body
 * @param {{ usageOnly?: boolean }} [options]
 * @returns {{ text: string, usage: object|null }}
 */
export function parseResponseBody(raw, { usageOnly = false } = {}) {
    const source = typeof raw === 'string' ? raw : '';
    const state = { text: '', usage: null };
    if (!source.trim()) {
        return state;
    }

    const single = tryParseJson(source);
    if (single) {
        absorbChunk(state, single);
        return state;
    }

    let sawSse = false;
    for (const line of source.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':') || /^(event|id|retry):/.test(trimmed)) {
            continue;
        }

        let payload;
        if (trimmed.startsWith('data:')) {
            sawSse = true;
            payload = trimmed.slice(5).trim();
        } else if (!sawSse) {
            // NDJSON / bare JSON lines without SSE framing
            payload = trimmed;
        } else {
            continue;
        }

        if (!payload || payload === '[DONE]' || payload === 'DONE') {
            continue;
        }
        if (usageOnly && !payloadMayContainUsage(payload)) {
            continue;
        }
        const chunk = tryParseJson(payload);
        if (chunk) {
            absorbChunk(state, chunk);
        }
    }

    return state;
}

function collectResponse(response, onDone, options) {
    let clone;
    try {
        clone = response.clone();
    } catch {
        onDone({ text: '', usage: null });
        return;
    }

    // Read as text and sniff the format: the content-type header is unreliable.
    void clone.text()
        .then(raw => onDone(parseResponseBody(raw, options)))
        .catch(() => onDone({ text: '', usage: null }));
}

function isFailedResponse(response) {
    return response?.ok === false
        || (typeof response?.status === 'number' && response.status >= 400);
}

function createWrappedFetch(original, isMainWindow) {
    return async function tokenMonitorFetch(input, init) {
        // Only POSTs can be generations. Skipping everything else avoids
        // parsing the body of chat/file/settings GETs on every call.
        const rawInput = typeof input === 'string' ? null : input;
        const method = String(init?.method ?? rawInput?.method ?? 'GET').toUpperCase();
        if (method !== 'POST') {
            return original(input, init);
        }

        // Some callers pass a `Request` object with no `init`; do not record
        // these unless the database flagged them, because the body cannot be
        // read synchronously without consuming the request.
        if (!init && input && typeof input === 'object' && typeof input.clone === 'function'
            && !isDatabaseRequest(input)) {
            return original(input);
        }

        const url = typeof input === 'string' ? input : (input?.url ?? '');
        const database = isDatabaseRequest(init) || isDatabaseRequest(rawInput);
        // Provider-native endpoints only count for database traffic; any other
        // same-origin POST (chat/settings/world-book saves can be megabytes!)
        // exits immediately before `JSON.parse`.
        if (!isGenerateUrl(url) && !(database && isDirectGenerateUrl(url))) {
            return original(input, init);
        }

        const rawBody = init?.body ?? (input && typeof input === 'object' ? input.body : null);
        let body = null;
        try {
            if (typeof rawBody === 'string') {
                body = JSON.parse(rawBody);
            }
        } catch {
            body = null;
        }

        // Main window: only the in-flight main generation is observed. Its
        // response usage (prompt_tokens/completion_tokens) is the ground truth
        // the provider bills for, so it is preferred over local counting.
        // The request body is handed over too: `generate_data.prompt` can be
        // incomplete for some channels (that is where a bogus constant input
        // count came from), while the body is exactly what went over the wire.
        const storyLike = isStoryBodyType(body);
        // The database stamps a fetch flag on every call it sends. A flagged
        // call carrying a story `type` is its "零层正文" replay of the host
        // generation (the type is preserved on purpose); everything else it
        // sends is a supplemental call, even though it leaves through the main
        // window and therefore used to be invisible to this extension.
        const databaseAux = isMainWindow && database && !storyLike;
        const interceptable = looksLikeGenerationBody(body);

        // A request may pass through several of our wrappers and past several
        // plugins, so the same call can reach this layer more than once. The
        // first layer to reach this point owns the call; the Symbol makes the
        // second pass cheap and exact, the signature covers rebuilt init objects.
        const signature = interceptable
            ? [
                url,
                typeof body?.model === 'string' ? body.model : '',
                typeof body?.type === 'string' ? body.type : '',
                typeof rawBody === 'string' ? signatureHash(rawBody) : '',
            ].join('|')
            : '';

        const duplicate = interceptable && isInitCounted(init);

        const mainCapture = !duplicate
            && interceptable
            && isMainWindow
            && !databaseAux
            && typeof globalThis.__tokenMonitorClaimMainFetch === 'function'
            && globalThis.__tokenMonitorClaimMainFetch()
                ? {
                    model: typeof body?.model === 'string' ? body.model : '',
                    request: body,
                }
                : null;

        if (mainCapture) {
            markInitCounted(init);
            claimRequestSignature(signature);
        }

        // Supplemental calls: everything from the TavernHelper iframe plus the
        // database's own requests. Main-window calls that are not flagged by the
        // database are left alone: they belong to SillyTavern's generation
        // lifecycle (main / quiet / generateRaw) and capturing them here could
        // double-count a request the main capture failed to claim.
        const requestTexts = (!duplicate && !mainCapture && interceptable && (!isMainWindow || databaseAux))
            ? extractRequestTexts(body)
            : [];
        const auxCandidate = !mainCapture
            && requestTexts.length > 0
            && claimRequestOnce(init, signature);

        const record = auxCandidate
            ? {
                seq: ++seq,
                ts: Date.now(),
                model: typeof body.model === 'string' ? body.model : '',
                requestTexts,
                stream: Boolean(body.stream),
                responseText: '',
                usage: null,
                categoryHint: classifyAtRequest(body, { database }),
                chatLenAt: getChatLength(),
                originChat: ctx()?.chat ?? null,
                originChatId: ctx()?.chatId,
            }
            : null;

        const response = await original(input, init);

        // Failed HTTP responses (401/429/500/...) are not successful billed
        // completions; skipping them avoids recording bogus fallback token counts.
        if (isFailedResponse(response)) {
            return response;
        }

        // Last line of defence: two wrappers of the same dispatch resolve with
        // the same Response. Counting the response object itself (not the
        // request) makes duplicates impossible even if init was rebuilt twice.
        // Only a layer that actually has something to deliver may claim it, so
        // a duplicate wrapper cannot swallow the response from the layer that
        // holds the record.
        const needsDelivery = Boolean(mainCapture || record);
        const freshResponse = needsDelivery ? claimResponseOnce(response) : true;

        if (mainCapture && freshResponse) {
            collectResponse(response, ({ text, usage }) => {
                if (typeof globalThis.__tokenMonitorDeliverMainUsage === 'function') {
                    void globalThis.__tokenMonitorDeliverMainUsage({
                        text,
                        usage,
                        model: mainCapture.model,
                        request: mainCapture.request,
                    });
                }
            }, { usageOnly: true });
        }

        if (record && freshResponse) {
            try {
                collectResponse(response, ({ text, usage }) => {
                    record.responseText = text;
                    record.usage = usage;
                    ingest(record);
                });
            } catch (error) {
                console.error('[TokenMonitor] aux capture failed:', error);
            }
        }

        return response;
    };
}

/* ------------------------------------------------------------------ *
 * Main-window ingest
 * ------------------------------------------------------------------ */

function ingest(record) {
    if (typeof globalThis.__tokenMonitorIngest === 'function') {
        void globalThis.__tokenMonitorIngest(record);
    }
}

function isSameOriginChat(record) {
    const context = ctx();
    if (!context) {
        return false;
    }
    if (record.originChat && context.chat !== record.originChat) {
        return false;
    }
    if (record.originChatId !== undefined && context.chatId !== record.originChatId) {
        return false;
    }
    return true;
}

async function handleIngest(record) {
    try {
        const usage = extractUsageTokens(record.usage);

        const input = usage && usage.input !== null
            ? usage.input
            : await countMsgTokens(record.requestTexts);
        const output = (usage && usage.output !== null)
            ? usage.output
            : (await countTokensCached(record.responseText ?? ''));
        const cachedInput = usage?.cachedInput ?? 0;
        const cacheWriteInput = usage?.cacheWriteInput ?? 0;

        // Abort if the user switched chats while fallback tokenization ran.
        if (!isSameOriginChat(record)) {
            return;
        }

        const category = resolveCategory(record);
        const entry = appendRequest({
            kind: category,
            floor: null,
            model: record.model,
            input: input ?? 0,
            output: output ?? 0,
            cachedInput,
            cacheWriteInput,
            ts: record.ts,
        });
        onRecordUpdatedCallback?.();

        await recordAuxUsage({
            category,
            logId: entry?.id,
            model: record.model,
            input: input ?? 0,
            output: output ?? 0,
            chatLenAt: record.chatLenAt,
            responseText: record.responseText,
            requestTexts: record.requestTexts,
            ts: record.ts,
        });
        onRecordUpdatedCallback?.();
    } catch (error) {
        console.error('[TokenMonitor] aux ingest failed:', error);
    }
}

/* ------------------------------------------------------------------ *
 * Public API
 * ------------------------------------------------------------------ */

function hasAddedIframe(mutations) {
    if (!Array.isArray(mutations)) {
        return true;
    }
    for (const mutation of mutations) {
        const added = mutation?.addedNodes;
        if (!added || added.length === 0) {
            continue;
        }
        for (const node of added) {
            if (!node || node.nodeType !== 1) {
                continue;
            }
            if (node.tagName === 'IFRAME') {
                return true;
            }
            if (node.childElementCount > 0 && typeof node.querySelector === 'function' && node.querySelector('iframe')) {
                return true;
            }
        }
    }
    return false;
}

export function installAuxFetchInterceptor({ onRecordUpdated } = {}) {
    onRecordUpdatedCallback = typeof onRecordUpdated === 'function' ? onRecordUpdated : null;
    globalThis.__tokenMonitorIngest = handleIngest;
    installClassifierEvents();
    scheduleAutoCardRetry();
    patchWindow(window, true);
    scanIframes();

    if (!observer.instance && typeof MutationObserver === 'function' && typeof document !== 'undefined') {
        observer.instance = new MutationObserver(mutations => {
            // Streaming replies mutate text/span nodes dozens of times per
            // second; only rescan immediately when an iframe is actually added.
            // Other extensions replacing `window.fetch` are caught by the 4s watchdog.
            if (hasAddedIframe(mutations)) {
                scanIframes();
            }
        });
        observer.instance.observe(document.documentElement, { childList: true, subtree: true });
    }

    if (!watchdogTimer) {
        // Cheap identity check only: reinstall a wrapper that another
        // extension replaced or restored, and re-read `window.fetch` so the
        // main-window capture keeps working after plugin load-order changes.
        watchdogTimer = setInterval(() => scanIframes(), WATCHDOG_INTERVAL_MS);
    }
}

export function uninstallAuxFetchInterceptor() {
    onRecordUpdatedCallback = null;
    for (const [win, original] of patchedWindows) {
        try {
            const wrapper = win.__tokenMonitorAuxWrapper;
            if (wrapper && isWrapperLive(win, wrapper)) {
                win.fetch = original;
            }
            delete win.__tokenMonitorAuxHooked;
            delete win.__tokenMonitorAuxWrapper;
            delete win.__tokenMonitorAbsorbedFetch;
        } catch {
            /* ignore */
        }
    }
    patchedWindows.clear();

    for (const win of absorbedWindows) {
        try {
            delete win.__tokenMonitorAuxHooked;
            delete win.__tokenMonitorAuxWrapper;
            delete win.__tokenMonitorAbsorbedFetch;
        } catch {
            /* ignore */
        }
    }
    absorbedWindows.clear();

    observer.instance?.disconnect();
    observer.instance = null;

    if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
    }

    stopAutoCardRetry();
    unregisterAutoCardHooks();
    uninstallClassifierEvents();

    if (globalThis.__tokenMonitorIngest === handleIngest) {
        delete globalThis.__tokenMonitorIngest;
    }
}

export function setMarkerConfig({ mode, plotMarkers, fillMarkers } = {}) {
    if (typeof mode === 'string') {
        classification.mode = mode;
    }
    if (Array.isArray(plotMarkers)) {
        classification.plotMarkers = plotMarkers.map(String).filter(Boolean);
    }
    if (Array.isArray(fillMarkers)) {
        classification.fillMarkers = fillMarkers.map(String).filter(Boolean);
    }
}

export function rescanAuxFrames() {
    scanIframes();
    scheduleAutoCardRetry(true);
}
