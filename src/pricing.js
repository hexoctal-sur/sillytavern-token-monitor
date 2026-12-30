/**
 * Cost estimation backed by the LiteLLM model price catalogue.
 *
 * Prices are never persisted alongside the token data: only tokens and model
 * names are stored, and cost is recomputed on display against the currently
 * loaded catalogue. Updating the catalogue therefore re-prices all history.
 */

const DB_NAME = 'token_monitor_pricing';
const STORE_NAME = 'pricing';
const DB_VERSION = 1;
const CACHE_KEY = 'catalogue';

const PRICE_URLS = [
    'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
    'https://gcore.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
    'https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
    'https://fastly.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
];

const MIN_FUZZY_LENGTH = 6;
const MIN_VALID_ENTRIES = 3;

const SEARCH_RESULT_LIMIT = 40;
const RESOLVE_CACHE_MAX = 2000;

let byKey = new Map();
let byTail = new Map();
let searchIndex = [];
let resolveCache = new Map();
let meta = { count: 0, updatedAt: null };

/* ------------------------------------------------------------------ *
 * IndexedDB cache
 * ------------------------------------------------------------------ */

function openDb() {
    return new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            reject(new Error('IndexedDB unavailable'));
            return;
        }
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME);
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function idbGet(key) {
    const db = await openDb();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const request = tx.objectStore(STORE_NAME).get(key);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
            tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
        });
    } finally {
        try {
            db.close();
        } catch {
            /* ignore */
        }
    }
}

async function idbSet(key, value) {
    const db = await openDb();
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).put(value, key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
        });
    } finally {
        try {
            db.close();
        } catch {
            /* ignore */
        }
    }
}

/* ------------------------------------------------------------------ *
 * Catalogue
 * ------------------------------------------------------------------ */

/**
 * Validate a downloaded catalogue.
 *
 * LiteLLM used to include `max_tokens` on every entry; that field was removed
 * from the schema (only `max_input_tokens` / `max_output_tokens` remain), so
 * requiring it rejected perfectly good downloads as "invalid price data".
 * Accept any entry that carries a numeric token price.
 */
function isValidPriceData(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return false;
    }
    let valid = 0;
    for (const value of Object.values(data)) {
        if (!value || typeof value !== 'object') {
            continue;
        }
        const hasPrice = Number.isFinite(Number(value.input_cost_per_token))
            || Number.isFinite(Number(value.output_cost_per_token));
        if (hasPrice) {
            valid += 1;
            if (valid >= MIN_VALID_ENTRIES) {
                return true;
            }
        }
    }
    return false;
}

function setCatalogue(data, updatedAt) {
    byKey = new Map();
    byTail = new Map();
    searchIndex = [];
    resolveCache.clear();

    for (const [key, value] of Object.entries(data ?? {})) {
        if (!value || typeof value !== 'object') {
            continue;
        }
        const inputCost = Number(value.input_cost_per_token);
        const outputCost = Number(value.output_cost_per_token);
        if (!Number.isFinite(inputCost) && !Number.isFinite(outputCost)) {
            continue;
        }
        const cacheReadCost = Number(value.cache_read_input_token_cost ?? value.input_cost_per_token_cache_hit);
        const cacheWriteCost = Number(value.cache_creation_input_token_cost);
        const entry = {
            key,
            inputCost: Number.isFinite(inputCost) ? inputCost : 0,
            outputCost: Number.isFinite(outputCost) ? outputCost : 0,
            cacheReadCost: Number.isFinite(cacheReadCost) ? cacheReadCost : null,
            cacheWriteCost: Number.isFinite(cacheWriteCost) ? cacheWriteCost : null,
        };
        const lowerKey = key.toLowerCase();
        const isNew = !byKey.has(lowerKey);
        byKey.set(lowerKey, entry);

        const tail = lowerKey.split('/').pop() || lowerKey;
        if (tail && !byTail.has(tail)) {
            byTail.set(tail, entry);
        }
        if (isNew) {
            searchIndex.push({ key: lowerKey, tail, length: lowerKey.length });
        }
    }

    meta = { count: byKey.size, updatedAt: updatedAt ?? null };
}

export function getPriceMeta() {
    return { ...meta };
}

/**
 * Search catalogue model keys (and optional extra user-defined model names) by
 * substring (case-insensitive). Ranks custom/extra hits and tail-segment hits
 * first, then shorter keys, so the most specific entries surface near the top.
 * @param {string} query
 * @param {number} [limit]
 * @param {string[]} [extraModels]
 * @returns {string[]} matching model keys, best first
 */
export function searchModels(query, limit = SEARCH_RESULT_LIMIT, extraModels = []) {
    const needle = String(query ?? '').trim().toLowerCase();
    const extras = [];
    const seenExtra = new Set();

    if (Array.isArray(extraModels)) {
        for (const raw of extraModels) {
            const name = String(raw ?? '').trim();
            const lower = name.toLowerCase();
            if (!lower || seenExtra.has(lower)) {
                continue;
            }
            seenExtra.add(lower);
            const tail = lower.split('/').pop() || lower;
            extras.push({ label: name, lower, tail, length: lower.length });
        }
    }

    if (!searchIndex.length && !extras.length) {
        return [];
    }

    if (!needle) {
        const out = [];
        for (const item of extras) {
            out.push(item.label);
            if (out.length >= limit) {
                return out;
            }
        }
        for (const item of searchIndex) {
            if (seenExtra.has(item.key)) {
                continue;
            }
            out.push(item.key);
            if (out.length >= limit) {
                break;
            }
        }
        return out;
    }

    const matches = [];
    for (const item of extras) {
        const index = item.lower.indexOf(needle);
        if (index === -1) {
            continue;
        }
        matches.push({
            key: item.label,
            priority: 0,
            tailHit: item.tail.includes(needle) ? 0 : 1,
            position: index,
            length: item.length,
        });
    }

    for (const item of searchIndex) {
        if (seenExtra.has(item.key)) {
            continue;
        }
        const index = item.key.indexOf(needle);
        if (index === -1) {
            continue;
        }
        matches.push({
            key: item.key,
            priority: 1,
            tailHit: item.tail.includes(needle) ? 0 : 1,
            position: index,
            length: item.length,
        });
    }

    matches.sort((a, b) => (
        a.priority - b.priority
        || a.tailHit - b.tailHit
        || a.position - b.position
        || a.length - b.length
        || a.key.localeCompare(b.key)
    ));

    return matches.slice(0, limit).map(item => item.key);
}

export async function loadCached() {
    try {
        const cached = await idbGet(CACHE_KEY);
        if (cached?.data && isValidPriceData(cached.data)) {
            setCatalogue(cached.data, cached.updatedAt ?? null);
        }
    } catch (error) {
        console.warn('[TokenMonitor] pricing cache load failed:', error);
    }
    return getPriceMeta();
}

export async function updatePrices() {
    let lastError = null;

    for (const url of PRICE_URLS) {
        try {
            const response = await fetch(url, { cache: 'no-store' });
            if (!response.ok) {
                lastError = new Error(`HTTP ${response.status}`);
                continue;
            }
            const data = await response.json();
            if (!isValidPriceData(data)) {
                lastError = new Error('invalid price data');
                continue;
            }
            const updatedAt = Date.now();
            setCatalogue(data, updatedAt);
            try {
                await idbSet(CACHE_KEY, { data, updatedAt });
            } catch (error) {
                console.warn('[TokenMonitor] pricing cache write failed:', error);
            }
            return { ok: true, ...getPriceMeta(), url };
        } catch (error) {
            lastError = error;
        }
    }

    return { ok: false, error: lastError?.message ?? 'unknown error' };
}

/* ------------------------------------------------------------------ *
 * Model matching + cost
 * ------------------------------------------------------------------ */

function rememberResolved(query, result) {
    if (resolveCache.size >= RESOLVE_CACHE_MAX) {
        resolveCache.clear();
    }
    resolveCache.set(query, result);
    return result;
}

function considerFuzzyCandidate(best, entry, matchLength, queryContainsKey) {
    if (matchLength < MIN_FUZZY_LENGTH) {
        return best;
    }
    if (!best
        || matchLength > best.matchLength
        || (matchLength === best.matchLength && queryContainsKey && !best.queryContainsKey)) {
        return { ...entry, matchLength, queryContainsKey };
    }
    return best;
}

/**
 * Resolve a model name to a price entry (memoized per loaded catalogue).
 * 1. case-insensitive exact match
 * 2. tail segment match (strip `provider/` prefix)
 * 3. bidirectional contains on both full keys and provider-stripped tails
 *    (>= 6 chars, longest match wins), flagged fuzzy
 */
export function resolvePrice(model) {
    if (!byKey.size || !model) {
        return { found: false };
    }
    const query = String(model).trim().toLowerCase();
    if (!query) {
        return { found: false };
    }

    const cached = resolveCache.get(query);
    if (cached !== undefined) {
        return cached;
    }

    if (byKey.has(query)) {
        return rememberResolved(query, { found: true, fuzzy: false, ...byKey.get(query) });
    }

    const tail = query.split('/').pop();
    if (tail && byTail.has(tail)) {
        return rememberResolved(query, { found: true, fuzzy: false, ...byTail.get(tail) });
    }

    let best = null;
    for (const [key, entry] of byKey) {
        if (key.length < MIN_FUZZY_LENGTH) {
            continue;
        }
        if (query.includes(key)) {
            best = considerFuzzyCandidate(best, entry, key.length, true);
        } else if (key.includes(query)) {
            best = considerFuzzyCandidate(best, entry, query.length, false);
        }
    }

    if (tail && tail.length >= MIN_FUZZY_LENGTH) {
        for (const [entryTail, entry] of byTail) {
            if (entryTail.length < MIN_FUZZY_LENGTH) {
                continue;
            }
            if (tail.includes(entryTail)) {
                best = considerFuzzyCandidate(best, entry, entryTail.length, true);
            } else if (entryTail.includes(tail)) {
                best = considerFuzzyCandidate(best, entry, tail.length, false);
            }
        }
    }

    if (best) {
        return rememberResolved(query, { found: true, fuzzy: true, ...best });
    }

    return rememberResolved(query, { found: false });
}

/**
 * Cost of a usage given an explicit price entry (per-token USD rates).
 * Shared by the catalogue path and the user-defined custom models.
 *
 * Prompt caching is priced per traffic class: cached input tokens are billed at
 * the (much cheaper) cache-read rate, cache writes at the cache-creation rate,
 * the rest at the plain input rate. Providers either include the cache traffic
 * in `prompt_tokens` (OpenAI/DeepSeek style) or report it exclusively
 * (Anthropic style) — both are normalized here.
 *
 * @param {{ input?: number, output?: number, cachedInput?: number, cacheWriteInput?: number,
 *           price: { inputCost: number, outputCost: number, cacheReadCost?: number|null, cacheWriteCost?: number|null },
 *           rate?: number }} params
 */
export function computeCostFromPrice({ input, output, cachedInput = 0, cacheWriteInput = 0, price, rate = 1 }) {
    const toCount = (value) => {
        const num = Number(value);
        return Number.isFinite(num) && num > 0 ? num : 0;
    };

    const totalInput = toCount(input);
    const totalOutput = toCount(output);
    const cached = toCount(cachedInput);
    const written = toCount(cacheWriteInput);

    const uncachedInput = totalInput >= cached + written
        ? totalInput - cached - written
        : totalInput;

    // Models without a cache price pay the plain input rate for every traffic
    // class (no discount, same as pre-cache accounting).
    const cacheReadCost = Number.isFinite(price.cacheReadCost) ? price.cacheReadCost : price.inputCost;
    const cacheWriteCost = Number.isFinite(price.cacheWriteCost) ? price.cacheWriteCost : price.inputCost;

    const usd = uncachedInput * price.inputCost
        + cached * cacheReadCost
        + written * cacheWriteCost
        + totalOutput * price.outputCost;

    return { found: true, cost: usd * (Number(rate) || 1), usd, price };
}

/**
 * Compute the cost of a usage in the display currency.
 * @param {{ input?: number, output?: number, cachedInput?: number, cacheWriteInput?: number, model?: string, rate?: number }} params
 */
export function computeCost({ input, output, cachedInput = 0, cacheWriteInput = 0, model, rate = 1 }) {
    const price = resolvePrice(model);
    if (!price.found) {
        return { found: false, cost: null, usd: null, price };
    }
    return computeCostFromPrice({ input, output, cachedInput, cacheWriteInput, price, rate });
}

/* ------------------------------------------------------------------ *
 * Custom models + redirects
 *
 * Both are user settings applied *before* the catalogue lookup, so a chat that
 * used many different models can be billed per model instead of one global
 * override:
 *  - a custom model whose name matches exactly (and is enabled) is billed with
 *    the user's own per-token rates;
 *  - a redirect maps a captured model name onto another model name, which is
 *    then billed with the target's rates (catalogue or custom).
 * ------------------------------------------------------------------ */

function toPerToken(value) {
    if (value === '' || value === null || value === undefined) {
        return null;
    }
    const num = Number(value);
    return Number.isFinite(num) ? num / 1_000_000 : null;
}

function customPrice(custom) {
    return {
        inputCost: toPerToken(custom.input) ?? 0,
        outputCost: toPerToken(custom.output) ?? 0,
        cacheReadCost: toPerToken(custom.cacheRead),
        cacheWriteCost: toPerToken(custom.cacheWrite),
    };
}

function findCustomModel(list, lowerName) {
    if (!Array.isArray(list) || !lowerName) {
        return null;
    }
    return list.find(item => item
        && item.enabled !== false
        && String(item.name ?? '').trim().toLowerCase() === lowerName) ?? null;
}

function findRedirectTarget(list, lowerName) {
    if (!Array.isArray(list) || !lowerName) {
        return '';
    }
    const hit = list.find(item => item && String(item.from ?? '').trim().toLowerCase() === lowerName);
    return hit ? String(hit.to ?? '').trim() : '';
}

function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Match a model name against a fuzzy rule pattern (case-insensitive).
 * Supports substring matching as well as `*` wildcard globs.
 */
export function matchesFuzzyPattern(modelName, pattern) {
    const target = String(modelName ?? '').trim().toLowerCase();
    const raw = String(pattern ?? '').trim().toLowerCase();
    if (!target || !raw) {
        return false;
    }
    if (!raw.includes('*')) {
        return target.includes(raw);
    }
    const regexStr = raw.split('*').map(escapeRegex).join('.*');
    try {
        return new RegExp(regexStr).test(target);
    } catch {
        return false;
    }
}

function fuzzyPatternSpecificity(pattern) {
    return String(pattern ?? '').trim().replace(/\*/g, '').length;
}

/** Find the most specific enabled fuzzy rule matching `modelName`. */
export function findMatchingFuzzyRule(modelName, fuzzyModels) {
    if (!Array.isArray(fuzzyModels) || !modelName) {
        return null;
    }
    let best = null;
    let bestScore = -1;
    for (const rule of fuzzyModels) {
        if (!rule || rule.enabled === false) {
            continue;
        }
        const pattern = String(rule.pattern ?? '').trim();
        if (!pattern || !matchesFuzzyPattern(modelName, pattern)) {
            continue;
        }
        const score = fuzzyPatternSpecificity(pattern);
        if (score > bestScore) {
            best = rule;
            bestScore = score;
        }
    }
    return best;
}

function resolveAutoBaseForFuzzy(rule, { customModels = [], sampleModel = '' } = {}) {
    const explicitTarget = String(rule?.targetModel ?? '').trim();
    if (explicitTarget) {
        const customTarget = findCustomModel(customModels, explicitTarget.toLowerCase());
        if (customTarget) {
            return { found: true, model: customTarget.name, price: customPrice(customTarget), source: 'custom-target' };
        }
        const fromTarget = resolvePrice(explicitTarget);
        if (fromTarget.found) {
            return { found: true, model: fromTarget.key, price: fromTarget, source: 'target' };
        }
        return { found: false, model: explicitTarget, price: null, source: 'target-missing' };
    }

    const sample = String(sampleModel ?? '').trim();
    if (sample) {
        const fromSample = resolvePrice(sample);
        if (fromSample.found) {
            return { found: true, model: fromSample.key, price: fromSample, source: 'auto' };
        }
    }

    const cleanPattern = String(rule?.pattern ?? '').trim().replace(/\*+/g, '');
    if (cleanPattern) {
        const fromPattern = resolvePrice(cleanPattern);
        if (fromPattern.found) {
            return { found: true, model: fromPattern.key, price: fromPattern, source: 'auto' };
        }
    }

    return { found: false, model: '', price: null, source: 'none' };
}

/**
 * Preview / evaluate a single fuzzy model rule: computes its automatic match
 * result from the catalogue AND merges any partial user overrides on top.
 * Unedited fields inherit the automatic match; edited fields win.
 */
export function previewFuzzyRule(rule, { customModels = [], sampleModel = '' } = {}) {
    const autoBase = resolveAutoBaseForFuzzy(
        { pattern: rule?.pattern, targetModel: '' },
        { customModels, sampleModel },
    );
    const activeBase = String(rule?.targetModel ?? '').trim()
        ? resolveAutoBaseForFuzzy(rule, { customModels, sampleModel })
        : autoBase;

    const uInput = toPerToken(rule?.input);
    const uOutput = toPerToken(rule?.output);
    const uCacheRead = toPerToken(rule?.cacheRead);
    const uCacheWrite = toPerToken(rule?.cacheWrite);
    const hasPriceOverride = uInput !== null || uOutput !== null || uCacheRead !== null || uCacheWrite !== null;
    const hasTargetOverride = Boolean(String(rule?.targetModel ?? '').trim());
    const hasOverride = hasPriceOverride || hasTargetOverride;

    const basePrice = activeBase.found ? activeBase.price : null;
    const matched = Boolean(basePrice || hasPriceOverride);
    const effectivePrice = matched
        ? {
            inputCost: uInput ?? basePrice?.inputCost ?? 0,
            outputCost: uOutput ?? basePrice?.outputCost ?? 0,
            cacheReadCost: uCacheRead !== null ? uCacheRead : (basePrice?.cacheReadCost ?? null),
            cacheWriteCost: uCacheWrite !== null ? uCacheWrite : (basePrice?.cacheWriteCost ?? null),
        }
        : null;

    const effectiveModel = activeBase.found
        ? activeBase.model
        : (String(rule?.targetModel ?? '').trim() || String(rule?.pattern ?? '').trim());

    return {
        matched,
        hasOverride,
        hasPriceOverride,
        hasTargetOverride,
        autoModel: autoBase.found ? autoBase.model : '',
        autoPrice: autoBase.found ? autoBase.price : null,
        baseModel: activeBase.found ? activeBase.model : '',
        basePrice,
        effectiveModel,
        effectivePrice,
    };
}

/**
 * Resolve how a captured model name should be billed.
 *
 * Priority:
 *  1. Enabled exact-match custom model
 *  2. Redirect (`from` -> `to`, resolving `to` through custom -> fuzzy -> catalogue)
 *  3. Enabled fuzzy-match rule (auto-matched base + partial user overrides)
 *
 * @param {string} model captured model name
 * @param {{ customModels?: Array, modelRedirects?: Array, fuzzyModels?: Array }} settings
 */
export function resolveBillingTarget(model, { customModels = [], modelRedirects = [], fuzzyModels = [] } = {}) {
    const name = String(model ?? '').trim();
    const lower = name.toLowerCase();
    if (!lower) {
        return { found: false };
    }

    const custom = findCustomModel(customModels, lower);
    if (custom) {
        return { found: true, type: 'custom', model: custom.name, price: customPrice(custom), redirectedFrom: null };
    }

    const target = findRedirectTarget(modelRedirects, lower);
    if (target) {
        const customTarget = findCustomModel(customModels, target.toLowerCase());
        if (customTarget) {
            return { found: true, type: 'custom', model: customTarget.name, price: customPrice(customTarget), redirectedFrom: name };
        }
        const fuzzyTarget = findMatchingFuzzyRule(target, fuzzyModels);
        if (fuzzyTarget) {
            const evaluated = previewFuzzyRule(fuzzyTarget, { customModels, sampleModel: target });
            if (evaluated.matched) {
                return {
                    found: true,
                    type: 'fuzzy',
                    model: evaluated.effectiveModel || target,
                    price: evaluated.effectivePrice,
                    redirectedFrom: name,
                    fuzzyPattern: fuzzyTarget.pattern,
                    hasOverride: evaluated.hasOverride,
                };
            }
        }
        return { found: true, type: 'catalogue', model: target, price: null, redirectedFrom: name };
    }

    const fuzzyRule = findMatchingFuzzyRule(name, fuzzyModels);
    if (fuzzyRule) {
        const evaluated = previewFuzzyRule(fuzzyRule, { customModels, sampleModel: name });
        if (evaluated.matched) {
            return {
                found: true,
                type: 'fuzzy',
                model: evaluated.effectiveModel || name,
                price: evaluated.effectivePrice,
                redirectedFrom: null,
                fuzzyPattern: fuzzyRule.pattern,
                hasOverride: evaluated.hasOverride,
            };
        }
    }

    return { found: false };
}
