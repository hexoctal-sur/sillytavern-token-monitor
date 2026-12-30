/**
 * Token Monitor panel: an entry in the extensions (wand) menu plus a draggable
 * floating panel showing main-generation usage, auxiliary (plot/fill/other)
 * usage, a per-request list (one row per AI request, so re-generations of one
 * floor stay visible) and the extension settings.
 */

import { listRequests, recomputeChat, clearChatTokenData, patchRequest, patchRequestsBatch, deleteRequest, parseImportedText, importRequests } from './store.js';
import { setMarkerConfig, rescanAuxFrames } from './interceptor.js';
import { getPriceMeta, updatePrices, computeCost, computeCostFromPrice, resolveBillingTarget, resolvePrice, previewFuzzyRule, findMatchingFuzzyRule } from './pricing.js';
import { attachModelCombo } from './combo.js';

const MODULE_NAME = 'token_monitor';
const PANEL_ID = 'token_monitor_panel';
const MENU_ID = 'token_monitor_menu_entry';
const FAB_ID = 'token_monitor_fab';
const MARKER_STORAGE_KEY = 'token_monitor_markers';
const LAYOUT_STORAGE_KEY = 'token_monitor_layout_v1';
const VIEWPORT_MARGIN = 8;
const DEFAULT_PANEL_WIDTH = 440;

const KIND_META = {
    main: { label: '主生成', emoji: '🎯', short: '主' },
    plot: { label: '剧情推进', emoji: '📖', short: '剧情' },
    fill: { label: '填表', emoji: '📋', short: '填表' },
    other: { label: '其他', emoji: '🧩', short: '其他' },
};
const KIND_ORDER = ['main', 'plot', 'fill', 'other'];

const CLEAR_PHRASE = '清空';
const REQUEST_PAGE_SIZE = 80;

const DEFAULT_FONT_COLOR = '#eaeaea';
const DEFAULT_BG_COLOR = '#20233a';
const DEFAULT_BG_OPACITY = 82;

const defaultSettings = Object.freeze({
    mainGenModel: '',
    plotModel: '',
    fillModel: '',
    rate: 1,
    classifyMode: 'auto',
    panelVisible: false,
    panelPosition: null,
    panelSize: null,
    collapsed: false,
    activeTab: 'requests',
    requestFilter: null,
    fontColor: DEFAULT_FONT_COLOR,
    bgColor: DEFAULT_BG_COLOR,
    bgOpacity: DEFAULT_BG_OPACITY,
    modelRedirects: [],
    customModels: [],
    fuzzyModels: [],
});

const AUX_MODEL_SETTINGS = { plot: 'plotModel', fill: 'fillModel', other: 'fillModel' };

let bound = false;
let combos = [];
let redirectCombos = [];
let fuzzyCombos = [];
let windowCleanup = [];
let registeredSlashCommand = null;
let visibleRequestLimit = REQUEST_PAGE_SIZE;
let settingsDirty = false;
let editingRequestId = null;
let panelDirty = false;
let pendingImport = null;
let latestEntriesById = new Map();

function addWindowListener(type, handler, options) {
    window.addEventListener(type, handler, options);
    windowCleanup.push(() => window.removeEventListener(type, handler, options));
}

function clearWindowListeners() {
    for (const remove of windowCleanup) {
        remove();
    }
    windowCleanup = [];
}

function destroyRedirectCombos() {
    for (const combo of redirectCombos) {
        combo.destroy();
    }
    redirectCombos = [];
}

function destroyFuzzyCombos() {
    for (const combo of fuzzyCombos) {
        combo.destroy();
    }
    fuzzyCombos = [];
}

function destroyCombos() {
    for (const combo of combos) {
        combo.destroy();
    }
    combos = [];
    destroyRedirectCombos();
    destroyFuzzyCombos();
}

function registerSlashCommand() {
    if (registeredSlashCommand) {
        return;
    }
    const context = ctx();
    const parser = context?.SlashCommandParser;
    const SlashCommand = context?.SlashCommand;
    const callback = (_args, value) => {
        if (!bound) {
            return '';
        }
        const arg = String(value ?? '').trim().toLowerCase();
        if (arg === 'reset') {
            resetPanelLayout();
            setPanelVisible(true);
            return '';
        }
        togglePanel();
        return '';
    };
    const helpString = '打开或隐藏 Token 统计悬浮面板（传入 reset 可重置窗口位置与大小）';

    if (parser && typeof parser.addCommandObject === 'function' && typeof SlashCommand?.fromProps === 'function') {
        try {
            const command = SlashCommand.fromProps({
                name: 'tokenmonitor',
                callback,
                helpString,
            });
            parser.addCommandObject(command);
            registeredSlashCommand = command;
            return;
        } catch (error) {
            console.warn('[TokenMonitor] SlashCommandParser registration failed:', error);
        }
    }

    if (typeof context?.registerSlashCommand === 'function') {
        try {
            context.registerSlashCommand('tokenmonitor', callback, [], helpString, true, true);
            registeredSlashCommand = 'legacy';
        } catch (error) {
            console.warn('[TokenMonitor] registerSlashCommand failed:', error);
        }
    }
}

function unregisterSlashCommand() {
    if (!registeredSlashCommand) {
        return;
    }
    const parser = ctx()?.SlashCommandParser;
    if (registeredSlashCommand !== 'legacy' && parser?.commands?.tokenmonitor === registeredSlashCommand) {
        delete parser.commands.tokenmonitor;
    }
    registeredSlashCommand = null;
}

function ctx() {
    return globalThis.SillyTavern?.getContext();
}

/* ------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------ */

function getSettings() {
    const context = ctx();
    if (!context?.extensionSettings) {
        return structuredClone(defaultSettings);
    }
    const store = context.extensionSettings;
    if (!store[MODULE_NAME]) {
        store[MODULE_NAME] = structuredClone(defaultSettings);
    }
    for (const key of Object.keys(defaultSettings)) {
        if (!Object.hasOwn(store[MODULE_NAME], key)) {
            store[MODULE_NAME][key] = defaultSettings[key];
        }
    }
    return store[MODULE_NAME];
}

function saveSettings() {
    const context = ctx();
    if (typeof context?.saveSettingsDebounced === 'function') {
        context.saveSettingsDebounced();
    }
}

function loadDeviceLayout() {
    try {
        const parsed = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY));
        if (parsed && typeof parsed === 'object') {
            return {
                position: parsed.position && typeof parsed.position === 'object' ? parsed.position : null,
                size: parsed.size && typeof parsed.size === 'object' ? parsed.size : null,
            };
        }
    } catch {
        /* ignore */
    }
    return { position: null, size: null };
}

function saveDeviceLayout(partial) {
    try {
        const current = loadDeviceLayout();
        const next = {
            position: partial.position !== undefined ? partial.position : current.position,
            size: partial.size !== undefined ? partial.size : current.size,
        };
        localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(next));
    } catch (error) {
        console.warn('[TokenMonitor] cannot save device layout:', error);
    }
}

function clearDeviceLayout() {
    try {
        localStorage.removeItem(LAYOUT_STORAGE_KEY);
    } catch {
        /* ignore */
    }
}

function loadMarkers() {
    try {
        const parsed = JSON.parse(localStorage.getItem(MARKER_STORAGE_KEY));
        return {
            plotMarkers: Array.isArray(parsed?.plotMarkers) ? parsed.plotMarkers : [],
            fillMarkers: Array.isArray(parsed?.fillMarkers) ? parsed.fillMarkers : [],
        };
    } catch {
        return { plotMarkers: [], fillMarkers: [] };
    }
}

function saveMarkers(markers) {
    try {
        localStorage.setItem(MARKER_STORAGE_KEY, JSON.stringify(markers));
    } catch (error) {
        console.warn('[TokenMonitor] cannot save markers:', error);
    }
}

function parseMarkers(text) {
    return String(text ?? '')
        .split(/[\n,]+/)
        .map(item => item.trim())
        .filter(Boolean);
}

function detectCurrentModel() {
    const context = ctx();
    try {
        const model = context?.getChatCompletionModel?.();
        if (typeof model === 'string' && model) {
            return model;
        }
    } catch {
        /* ignore */
    }
    try {
        const model = context?.chatCompletionSettings?.openai_model;
        if (typeof model === 'string' && model) {
            return model;
        }
    } catch {
        /* ignore */
    }
    return '';
}

/* ------------------------------------------------------------------ *
 * Formatting helpers
 * ------------------------------------------------------------------ */

function formatNumber(value) {
    if (!Number.isFinite(Number(value))) {
        return '—';
    }
    return Math.round(Number(value)).toLocaleString('en-US');
}

function formatCost(value, rate) {
    if (!Number.isFinite(value)) {
        return '—';
    }
    const symbol = Number(rate) === 1 ? '$' : '¥';
    return `${symbol}${value.toFixed(4)}`;
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/* ------------------------------------------------------------------ *
 * Theme (font colour / background colour / opacity)
 * ------------------------------------------------------------------ */

/** Normalize "#rgb" / "#rrggbb" (with or without #) to "#rrggbb" or ''. */
function normalizeHexColor(value) {
    const raw = String(value ?? '').trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{3}$/.test(raw)) {
        return `#${raw.split('').map(ch => ch + ch).join('')}`.toLowerCase();
    }
    if (/^[0-9a-fA-F]{6}$/.test(raw)) {
        return `#${raw.toLowerCase()}`;
    }
    return '';
}

function hexToRgb(hex) {
    const normalized = normalizeHexColor(hex);
    if (!normalized) {
        return null;
    }
    const value = parseInt(normalized.slice(1), 16);
    return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

/**
 * Push the given colours onto the panel via CSS custom properties.
 * Only the provided keys are written, so the opacity slider does not have to
 * touch the colour variables on every input event.
 */
function applyThemeValues(panel, { fontColor, bgColor, bgOpacity } = {}) {
    if (!panel) {
        return;
    }
    if (fontColor !== undefined) {
        panel.style.setProperty('--tm-font', normalizeHexColor(fontColor) || DEFAULT_FONT_COLOR);
    }
    if (bgColor !== undefined) {
        const bg = hexToRgb(bgColor) || hexToRgb(DEFAULT_BG_COLOR);
        panel.style.setProperty('--tm-bg-rgb', `${bg.r}, ${bg.g}, ${bg.b}`);
    }
    if (bgOpacity !== undefined) {
        const opacity = clampSize(Number(bgOpacity), 0, 100) / 100;
        panel.style.setProperty('--tm-bg-alpha', String(opacity));
    }
}

/** The appearance values currently stored in the settings. */
function storedTheme() {
    const settings = getSettings();
    return {
        fontColor: normalizeHexColor(settings.fontColor) || DEFAULT_FONT_COLOR,
        bgColor: normalizeHexColor(settings.bgColor) || DEFAULT_BG_COLOR,
        bgOpacity: clampSize(Number(settings.bgOpacity ?? DEFAULT_BG_OPACITY), 0, 100),
    };
}

function applyPanelTheme(panel = document.getElementById(PANEL_ID)) {
    if (!panel) {
        return;
    }
    applyThemeValues(panel, storedTheme());
}

/* ------------------------------------------------------------------ *
 * Cost helpers
 *
 * Costs are never stored: every request record is priced at display time
 * against the current catalogue. A captured model name that is unknown to the
 * catalogue falls back to the configured override model (主生成 / 剧情推进 /
 * 填表), which is flagged in the UI.
 * ------------------------------------------------------------------ */

/** Model explicitly configured for a request kind ('' = not configured). */
function configuredModelFor(kind, settings) {
    if (kind === 'main') {
        return String(settings.mainGenModel ?? '').trim();
    }
    return String(settings[AUX_MODEL_SETTINGS[kind]] ?? '').trim();
}

/**
 * Price one request record at display time.
 *
 * The model configured in the settings wins, so editing it and saving re-prices
 * the whole history; otherwise the captured model name is used, then (for main
 * generation) the currently detected model. Each candidate is first passed
 * through the user's custom models / redirects (see `resolveBillingTarget`), so
 * a chat that used many models can be billed per model rather than by one
 * global override.
 */
function recordCost(entry, rate, settings, autoModel = null) {
    const usage = {
        input: entry.input ?? 0,
        output: entry.output ?? 0,
        cachedInput: entry.cachedInput ?? 0,
        cacheWriteInput: entry.cacheWriteInput ?? 0,
        rate,
    };

    const candidates = [];
    const configured = configuredModelFor(entry.kind, settings);
    if (configured) {
        candidates.push({ model: configured, source: 'configured' });
    }
    if (entry.model && entry.model !== configured) {
        candidates.push({ model: entry.model, source: 'captured' });
    }
    const auto = entry.kind === 'main'
        ? (autoModel !== null ? autoModel : detectCurrentModel().trim())
        : '';
    if (auto && auto !== configured && auto !== entry.model) {
        candidates.push({ model: auto, source: 'auto' });
    }

    const billing = {
        customModels: settings.customModels,
        modelRedirects: settings.modelRedirects,
        fuzzyModels: settings.fuzzyModels,
    };

    for (const candidate of candidates) {
        const target = resolveBillingTarget(candidate.model, billing);
        let result;
        let pricingModel = candidate.model;
        let redirectedFrom = null;
        let fuzzyPattern = null;
        let hasFuzzyOverride = false;

        if (target.found && (target.type === 'custom' || target.type === 'fuzzy')) {
            result = computeCostFromPrice({ ...usage, price: target.price });
            pricingModel = target.model;
            redirectedFrom = target.redirectedFrom;
            fuzzyPattern = target.fuzzyPattern ?? null;
            hasFuzzyOverride = Boolean(target.hasOverride);
        } else {
            const model = target.found ? target.model : candidate.model;
            result = computeCost({ ...usage, model });
            pricingModel = model;
            redirectedFrom = target.found ? target.redirectedFrom : null;
        }

        if (result.found) {
            return {
                found: true,
                cost: result.cost,
                source: candidate.source,
                pricingModel,
                redirectedFrom,
                fuzzyPattern,
                hasFuzzyOverride,
                price: result.price,
            };
        }
    }

    return {
        found: false,
        cost: null,
        source: null,
        pricingModel: '',
        redirectedFrom: null,
        fuzzyPattern: null,
        hasFuzzyOverride: false,
        price: null,
    };
}

function priceAllEntries(entries, rate, settings) {
    const autoModel = detectCurrentModel().trim();
    const map = new Map();
    for (const entry of entries) {
        map.set(entry.id, recordCost(entry, rate, settings, autoModel));
    }
    return map;
}

function sumRecordsCost(entries, pricedById) {
    let cost = 0;
    let anyFound = false;
    let unknownCount = 0;
    let fallback = false;
    let fallbackModel = '';

    for (const entry of entries) {
        const result = pricedById.get(entry.id) ?? { found: false };
        if (result.found) {
            cost += result.cost;
            anyFound = true;
            if (result.source !== 'captured') {
                fallback = true;
                fallbackModel = result.pricingModel;
            }
        } else if ((entry.input ?? 0) > 0 || (entry.output ?? 0) > 0) {
            unknownCount += 1;
        }
    }

    return { cost: anyFound ? cost : null, unknown: unknownCount > 0, unknownCount, fallback, fallbackModel };
}

/* ------------------------------------------------------------------ *
 * DOM
 * ------------------------------------------------------------------ */

function addMenuEntry() {
    if (document.getElementById(MENU_ID)) {
        return;
    }

    const menu = document.getElementById('extensionsMenu');
    if (menu) {
        const entry = document.createElement('div');
        entry.id = MENU_ID;
        entry.className = 'list-group-item flex-container flexGap5';
        entry.innerHTML = '<div class="fa-solid fa-chart-column extensionsMenuExtensionButton"></div>Token 统计';
        entry.addEventListener('click', () => togglePanel());
        menu.appendChild(entry);
        return;
    }

    if (document.getElementById(FAB_ID)) {
        return;
    }
    const fab = document.createElement('div');
    fab.id = FAB_ID;
    fab.className = 'fa-solid fa-chart-column';
    fab.title = 'Token 统计';
    fab.addEventListener('click', () => togglePanel());
    document.body.appendChild(fab);
}

const ICONS = Object.freeze({
    brand: '<svg class="tm-svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 13V8.5M6.5 13V4.5M10.5 13V6.5M14 13V2.5"/></svg>',
    export: '<svg class="tm-svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v7M5.2 5.3 8 2.5l2.8 2.8M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2"/></svg>',
    import: '<svg class="tm-svg tm-svg-sm" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 9.5v-7M5.2 6.7 8 9.5l2.8-2.8M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2"/></svg>',
    settings: '<svg class="tm-svg" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.2"/><path d="M8 2v1.4M8 12.6V14M2 8h1.4M12.6 8H14M3.76 3.76l1 1M11.24 11.24l1 1M12.24 3.76l-1 1M4.76 11.24l-1 1"/></svg>',
    chevron: '<svg class="tm-svg tm-chevron-svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.2 6.2 8 10l3.8-3.8"/></svg>',
    close: '<svg class="tm-svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8"/></svg>',
    edit: '<svg class="tm-svg tm-svg-xs" viewBox="0 0 16 16" aria-hidden="true"><path d="M11.2 2.6a1.5 1.5 0 0 1 2.1 2.1L5.8 12.2 2.6 13.4l1.2-3.2 7.4-7.6Z"/></svg>',
    copy: '<svg class="tm-svg tm-svg-sm" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="8" rx="1.4"/><path d="M10.5 5.5V4a1.4 1.4 0 0 0-1.4-1.4H4A1.4 1.4 0 0 0 2.6 4v5.5A1.4 1.4 0 0 0 4 10.9h1.5"/></svg>',
    json: '<svg class="tm-svg tm-svg-sm" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.2c-1 0-1.5.6-1.5 1.6v1.8c0 .8-.5 1.4-1.2 1.4.7 0 1.2.6 1.2 1.4v1.8c0 1 .5 1.6 1.5 1.6M10.5 3.2c1 0 1.5.6 1.5 1.6v1.8c0 .8.5 1.4 1.2 1.4-.7 0-1.2.6-1.2 1.4v1.8c0 1-.5 1.6-1.5 1.6"/></svg>',
    csv: '<svg class="tm-svg tm-svg-sm" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.4"/><path d="M2.5 6.5h11M2.5 10h11M6.5 6.5V13"/></svg>',
});

function buildPanelSkeleton() {
    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.classList.add('tm-hidden');
    panel.innerHTML = `
        <div class="tm-header">
            <span class="tm-title">${ICONS.brand}<span>Token 统计</span></span>
            <span class="tm-header-actions">
                <button type="button" class="tm-icon tm-export-btn" id="tm-export-toggle" title="导出 / 导入数据" aria-label="导出或导入">${ICONS.export}</button>
                <button type="button" class="tm-icon tm-gear" id="tm-settings-toggle" title="设置" aria-label="设置">${ICONS.settings}</button>
                <button type="button" class="tm-icon tm-collapse" title="折叠 / 展开" aria-label="折叠">${ICONS.chevron}</button>
                <button type="button" class="tm-icon tm-close" title="隐藏面板" aria-label="隐藏">${ICONS.close}</button>
            </span>
        </div>
        <div class="tm-export-menu tm-hidden" id="tm-export-menu">
            <button type="button" class="tm-export-item" data-export="markdown">${ICONS.copy}<span>复制 Markdown 汇总</span></button>
            <button type="button" class="tm-export-item" data-export="json">${ICONS.json}<span>导出 JSON 流水</span></button>
            <button type="button" class="tm-export-item" data-export="csv">${ICONS.csv}<span>导出 CSV 表格</span></button>
            <div class="tm-export-divider"></div>
            <button type="button" class="tm-export-item" data-export="import">${ICONS.import}<span>导入 JSON / CSV</span></button>
        </div>
        <input type="file" id="tm-import-file" class="tm-hidden" accept=".json,.csv,application/json,text/csv">
        <div class="tm-body">
            <div class="tm-price-banner tm-hidden" id="tm-price-banner">
                <span>尚未加载价格库，费用暂无法估算</span>
                <button type="button" class="tm-banner-btn" id="tm-banner-update-prices">立即更新</button>
            </div>
            <div class="tm-import-bar tm-hidden" id="tm-import-confirm">
                <div class="tm-import-info" id="tm-import-info"></div>
                <div class="tm-import-actions">
                    <button type="button" class="tm-edit-btn tm-edit-save" data-import-mode="merge">合并导入（去重）</button>
                    <button type="button" class="tm-edit-btn tm-edit-del" data-import-mode="replace">覆盖当前聊天</button>
                    <button type="button" class="tm-edit-btn" data-import-mode="cancel">取消</button>
                </div>
            </div>
            <div class="tm-total" id="tm-total"></div>
            <div class="tm-tabbar" id="tm-tabbar">
                <button type="button" class="tm-tab" data-tab="requests">流水</button>
                <button type="button" class="tm-tab" data-tab="summary">分类</button>
            </div>
            <div class="tm-pane tm-pane-requests" id="tm-pane-requests">
                <div class="tm-filters" id="tm-filters"></div>
                <div class="tm-filter-status tm-hidden" id="tm-filter-status"></div>
                <div class="tm-requests" id="tm-requests"></div>
            </div>
            <div class="tm-pane tm-pane-summary tm-hidden" id="tm-pane-summary">
                <div class="tm-cats" id="tm-cats"></div>
            </div>
        </div>
        <div class="tm-settings-page tm-hidden" id="tm-settings-page">
            <div class="tm-settings-head">
                <span class="tm-settings-title">设置</span>
                <span class="tm-settings-head-right">
                    <kbd class="tm-kbd">Esc</kbd>
                    <button type="button" class="tm-icon tm-settings-close" title="返回主页面 (Esc)" aria-label="关闭设置">${ICONS.close}</button>
                </span>
            </div>
            <div class="tm-settings-body" id="tm-settings-body">
                <div class="tm-settings-note">外观即时生效并自动保存；其余配置点「保存设置」后生效并重算全部费用。</div>
                <div class="tm-settings-section tm-settings-section-first">模型与计价</div>
                <label class="tm-field"><span class="tm-label-row"><span class="tm-dot tm-dot-main"></span>主生成模型</span>
                    <input id="tm-set-model" class="text_pole" type="text" placeholder="留空则用拦截到的模型名">
                    <span class="tm-model-hint" id="tm-hint-model"></span>
                </label>
                <label class="tm-field"><span class="tm-label-row"><span class="tm-dot tm-dot-plot"></span>剧情推进模型</span>
                    <input id="tm-set-plot-model" class="text_pole" type="text" placeholder="留空则用拦截到的模型名">
                    <span class="tm-model-hint" id="tm-hint-plot-model"></span>
                </label>
                <label class="tm-field"><span class="tm-label-row"><span class="tm-dot tm-dot-fill"></span>填表模型（含其他）</span>
                    <input id="tm-set-fill-model" class="text_pole" type="text" placeholder="留空则用拦截到的模型名">
                    <span class="tm-model-hint" id="tm-hint-fill-model"></span>
                </label>
                <div class="tm-batch-row">
                    <label class="tm-field tm-field-inline">汇率（1 = 美元）
                        <input id="tm-set-rate" class="text_pole" type="number" min="0" step="0.01">
                    </label>
                    <label class="tm-field tm-field-inline">分类模式
                        <select id="tm-set-mode" class="text_pole">
                            <option value="auto">自动（窗口 + 标记）</option>
                            <option value="markers-only">仅标记</option>
                        </select>
                    </label>
                </div>
                <div class="tm-settings-section">分类标记</div>
                <label class="tm-field">剧情推进标记（逗号或换行分隔）
                    <textarea id="tm-set-plot-markers" class="text_pole" rows="2"></textarea>
                </label>
                <label class="tm-field">填表标记（逗号或换行分隔）
                    <textarea id="tm-set-fill-markers" class="text_pole" rows="2"></textarea>
                </label>
                <div class="tm-settings-section">外观与窗口 <span class="tm-section-tag">实时保存</span></div>
                <div class="tm-batch-row">
                    <label class="tm-field tm-field-inline">字体颜色
                        <span class="tm-color-row">
                            <input id="tm-set-font-color" class="text_pole" type="text" placeholder="#eaeaea" maxlength="7" spellcheck="false">
                            <input id="tm-font-picker" class="tm-color-picker" type="color" value="#eaeaea" title="点击选择字体颜色">
                        </span>
                    </label>
                    <label class="tm-field tm-field-inline">背景颜色
                        <span class="tm-color-row">
                            <input id="tm-set-bg-color" class="text_pole" type="text" placeholder="#20233a" maxlength="7" spellcheck="false">
                            <input id="tm-bg-picker" class="tm-color-picker" type="color" value="#20233a" title="点击选择背景颜色">
                        </span>
                    </label>
                </div>
                <label class="tm-field">
                    <span class="tm-field-label"><span>窗口透明度</span><span class="tm-opacity-value" id="tm-opacity-value">82%</span></span>
                    <input id="tm-set-opacity" class="tm-range" type="range" min="0" max="100" step="1">
                </label>
                <div class="tm-batch-row">
                    <button type="button" class="menu_button tm-add tm-reset-theme" id="tm-reset-theme">恢复默认外观</button>
                    <button type="button" class="menu_button tm-add tm-reset-theme" id="tm-reset-layout">重置窗口位置</button>
                </div>
                <div class="tm-collapsible tm-collapsed" id="tm-sec-redirects" data-section="redirects">
                    <button type="button" class="tm-collapsible-head" aria-expanded="false">
                        <span class="tm-collapsible-title">模型重定向<span class="tm-collapsible-count" id="tm-count-redirects">0</span></span>
                        ${ICONS.chevron}
                    </button>
                    <div class="tm-collapsible-body">
                        <div class="tm-subnote">将读取到的模型名按目标模型计费（如 deepseek-v4-flash → deepseek-v4.1-flash）</div>
                        <div class="tm-model-list" id="tm-redirect-list"></div>
                        <button type="button" class="menu_button tm-add" id="tm-add-redirect">＋ 添加重定向</button>
                    </div>
                </div>
                <div class="tm-collapsible tm-collapsed" id="tm-sec-custom" data-section="custom">
                    <button type="button" class="tm-collapsible-head" aria-expanded="false">
                        <span class="tm-collapsible-title">自定义模型<span class="tm-collapsible-count" id="tm-count-custom">0</span></span>
                        ${ICONS.chevron}
                    </button>
                    <div class="tm-collapsible-body">
                        <div class="tm-subnote">名称完全一致且启用时按自定义费率计费（单位：美元 / 百万 token）</div>
                        <div class="tm-model-list" id="tm-custom-list"></div>
                        <button type="button" class="menu_button tm-add" id="tm-add-custom">＋ 添加自定义模型</button>
                    </div>
                </div>
                <div class="tm-collapsible tm-collapsed" id="tm-sec-fuzzy" data-section="fuzzy">
                    <button type="button" class="tm-collapsible-head" aria-expanded="false">
                        <span class="tm-collapsible-title">模糊匹配模型<span class="tm-collapsible-count" id="tm-count-fuzzy">0</span></span>
                        ${ICONS.chevron}
                    </button>
                    <div class="tm-collapsible-body">
                        <div class="tm-subnote">自动识别未精确命中的模型（支持关键词与 * 通配符）；留空字段自动沿用价格库匹配结果，任意填写即可只覆盖对应价格或目标模型（美元 / 百万 token）</div>
                        <div class="tm-model-list" id="tm-fuzzy-list"></div>
                        <button type="button" class="menu_button tm-add" id="tm-add-fuzzy">＋ 添加模糊匹配</button>
                    </div>
                </div>
                <div class="tm-settings-section">批量修正数值</div>
                <div class="tm-subnote">用于回填历史记录的错误数值；新记录会自动采用 API 返回的真实 usage</div>
                <div class="tm-batch-row">
                    <label class="tm-field tm-field-inline">类型
                        <select id="tm-batch-kind" class="text_pole">
                            <option value="all">全部</option>
                            <option value="main">主生成</option>
                            <option value="plot">剧情推进</option>
                            <option value="fill">填表</option>
                            <option value="other">其他</option>
                        </select>
                    </label>
                    <label class="tm-field tm-field-inline">字段
                        <select id="tm-batch-field" class="text_pole">
                            <option value="input">输入</option>
                            <option value="output">输出</option>
                            <option value="cachedInput">缓存命中</option>
                            <option value="cacheWriteInput">缓存写入</option>
                        </select>
                    </label>
                </div>
                <div class="tm-batch-row">
                    <label class="tm-field tm-field-inline">仅当当前值 =
                        <input id="tm-batch-match" class="text_pole" type="number" min="0" step="1" placeholder="留空 = 不限">
                    </label>
                    <label class="tm-field tm-field-inline">新值
                        <input id="tm-batch-value" class="text_pole" type="number" min="0" step="1" placeholder="必填">
                    </label>
                </div>
                <button type="button" class="menu_button tm-add" id="tm-batch-apply">应用批量修正</button>
                <div class="tm-price-status" id="tm-price-status">未加载价格库</div>
                <div class="tm-actions">
                    <div id="tm-save-settings" class="menu_button tm-action-primary" title="保存模型、汇率、分类标记、重定向、自定义模型与模糊匹配规则，并按新配置重新计算全部请求的费用（外观已自动保存）">保存设置</div>
                    <div id="tm-update-prices" class="menu_button" title="从 LiteLLM 官方价格库拉取最新模型价格并缓存到本地（需联网）">更新价格库</div>
                    <div id="tm-recount" class="menu_button" title="按当前聊天内容重新分词，统计所有楼层的 token 消耗">重新统计</div>
                    <div id="tm-refresh" class="menu_button" title="重新扫描附加调用（剧情 / 填表）窗口并刷新面板显示">刷新扫描</div>
                    <div id="tm-clear" class="menu_button tm-danger" title="清空当前聊天的全部 token 统计，操作不可恢复，需输入确认">清空本聊天</div>
                </div>
                <details class="tm-help">
                    <summary>按钮说明</summary>
                    <div class="tm-help-body">
                        <div><b>保存设置</b>：保存模型、汇率、分类标记、重定向、自定义与模糊匹配配置，并重算全部费用（外观改动即时自动保存）。</div>
                        <div><b>更新价格库</b>：从 LiteLLM 拉取最新模型价格并缓存到本地（需联网）。</div>
                        <div><b>重新统计</b>：按当前聊天内容重新分词，更新各楼层输出 token。</div>
                        <div><b>刷新扫描</b>：重新扫描附加调用窗口并刷新面板显示。</div>
                        <div><b>清空本聊天</b>：清空当前聊天的全部统计数据，需输入「清空」确认。</div>
                    </div>
                </details>
            </div>
        </div>
        <div class="tm-resize tm-resize-bl" title="拖拽调整大小"></div>
        <div class="tm-resize tm-resize-br" title="拖拽调整大小"></div>`;
    return panel;
}

function bindPanelEvents(panel) {
    panel.querySelector('.tm-collapse').addEventListener('click', () => {
        const collapsed = panel.classList.toggle('tm-collapsed');
        const settings = getSettings();
        settings.collapsed = collapsed;
        saveSettings();
        if (!collapsed) {
            if (panelDirty) {
                refreshPanel();
            }
            fitPanelToViewport(panel);
        }
    });

    panel.querySelector('.tm-close').addEventListener('click', () => setPanelVisible(false));

    const settingsPage = document.getElementById('tm-settings-page');
    const gearBtn = document.getElementById('tm-settings-toggle');
    const toggleSettings = (open) => {
        settingsPage?.classList.toggle('tm-hidden', !open);
        gearBtn?.classList.toggle('tm-icon-active', Boolean(open));
        // Appearance is applied and persisted live, so closing the page must
        // not revert it; re-syncing keeps the panel in line with the settings.
        if (open) {
            if (!settingsDirty) {
                refreshFuzzyListFromSettings();
            } else {
                refreshAllFuzzyRowPreviews();
            }
            updateAllModelHints();
        } else {
            applyPanelTheme(panel);
        }
    };
    gearBtn?.addEventListener('click', () => {
        closeExportMenu();
        toggleSettings(settingsPage?.classList.contains('tm-hidden'));
    });
    panel.querySelector('.tm-settings-close')?.addEventListener('click', () => toggleSettings(false));

    document.getElementById('tm-banner-update-prices')?.addEventListener('click', handleUpdatePrices);

    clearWindowListeners();
    bindExportMenu(panel);
    bindTabbar(panel);
    bindFilters(panel);
    bindRequestEvents(panel);
    setActiveTab(panel, getSettings().activeTab, { persist: false });
    applyPanelTheme(panel);

    bindDrag(panel);
    bindResize(panel);
    bindShortcuts(panel, toggleSettings);
    const onViewportChange = () => fitPanelToViewport(panel);
    addWindowListener('resize', onViewportChange);
    addWindowListener('orientationchange', onViewportChange);
    if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
        const vv = window.visualViewport;
        vv.addEventListener('resize', onViewportChange);
        windowCleanup.push(() => vv.removeEventListener('resize', onViewportChange));
    }
    bindSettingsInputs();
}

function bindShortcuts(panel, toggleSettings) {
    addWindowListener('keydown', event => {
        if (event.key !== 'Escape') {
            return;
        }
        if (panel.classList.contains('tm-hidden')) {
            return;
        }
        const exportMenu = document.getElementById('tm-export-menu');
        if (exportMenu && !exportMenu.classList.contains('tm-hidden')) {
            closeExportMenu();
            return;
        }
        if (pendingImport) {
            hideImportConfirm();
            return;
        }
        if (editingRequestId !== null) {
            closeActiveRequestEditor();
            return;
        }
        const settingsPage = document.getElementById('tm-settings-page');
        if (settingsPage && !settingsPage.classList.contains('tm-hidden')) {
            toggleSettings(false);
        }
    });
}

function closeExportMenu() {
    document.getElementById('tm-export-menu')?.classList.add('tm-hidden');
}

function hideImportConfirm() {
    pendingImport = null;
    const bar = document.getElementById('tm-import-confirm');
    bar?.classList.add('tm-hidden');
}

function showImportConfirm(parsed, filename, existingCount) {
    pendingImport = { records: parsed.records, filename, format: parsed.format };
    const bar = document.getElementById('tm-import-confirm');
    const info = document.getElementById('tm-import-info');
    if (info) {
        const label = filename ? `${filename}（${parsed.format.toUpperCase()}）` : parsed.format.toUpperCase();
        info.textContent = `已解析 ${label}：共 ${parsed.records.length} 条记录（当前聊天已有 ${existingCount} 条）`;
    }
    bar?.classList.remove('tm-hidden');
}

async function executeImport(records, mode) {
    hideImportConfirm();
    const result = await importRequests(records, { mode });
    refreshPanel({ resetPage: true, force: true });
    if (!settingsDirty) {
        refreshFuzzyListFromSettings();
    }
    if (typeof toastr !== 'undefined') {
        if (mode === 'replace') {
            toastr.success(`已覆盖导入 ${result.imported} 条记录`);
        } else if (result.skipped > 0) {
            toastr.success(`已合并导入 ${result.imported} 条记录（跳过 ${result.skipped} 条重复）`);
        } else {
            toastr.success(`已导入 ${result.imported} 条记录`);
        }
    }
    return result;
}

async function handleImportFileText(rawText, filename = '') {
    const parsed = parseImportedText(rawText, filename);
    if (!parsed.ok) {
        if (typeof toastr !== 'undefined') {
            toastr.error(`导入失败：${parsed.error}`);
        }
        return false;
    }
    if (parsed.records.length === 0) {
        if (typeof toastr !== 'undefined') {
            toastr.warning('文件中没有可导入的流水记录');
        }
        return false;
    }
    const existingCount = listRequests().length;
    if (existingCount === 0) {
        await executeImport(parsed.records, 'merge');
        return true;
    }
    showImportConfirm(parsed, filename, existingCount);
    return true;
}

function bindExportMenu(panel) {
    const toggle = document.getElementById('tm-export-toggle');
    const menu = document.getElementById('tm-export-menu');
    const fileInput = document.getElementById('tm-import-file');
    const importConfirm = document.getElementById('tm-import-confirm');
    if (!toggle || !menu) {
        return;
    }

    toggle.addEventListener('click', event => {
        event.stopPropagation();
        menu.classList.toggle('tm-hidden');
    });

    menu.addEventListener('click', event => {
        const button = event.target.closest('[data-export]');
        if (!button) {
            return;
        }
        closeExportMenu();
        const mode = button.dataset.export;
        if (mode === 'markdown') {
            void handleCopyMarkdownSummary();
        } else if (mode === 'json') {
            handleExportJson();
        } else if (mode === 'csv') {
            handleExportCsv();
        } else if (mode === 'import') {
            if (fileInput) {
                fileInput.value = '';
                fileInput.click();
            }
        }
    });

    fileInput?.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        if (!file) {
            return;
        }
        try {
            const text = await file.text();
            await handleImportFileText(text, file.name);
        } catch (error) {
            console.error('[TokenMonitor] import read failed:', error);
            if (typeof toastr !== 'undefined') {
                toastr.error('读取导入文件失败');
            }
        } finally {
            fileInput.value = '';
        }
    });

    importConfirm?.addEventListener('click', event => {
        const btn = event.target.closest('[data-import-mode]');
        if (!btn) {
            return;
        }
        const mode = btn.dataset.importMode;
        if (mode === 'cancel' || !pendingImport) {
            hideImportConfirm();
            return;
        }
        const { records } = pendingImport;
        void executeImport(records, mode === 'replace' ? 'replace' : 'merge');
    });

    addWindowListener('click', event => {
        if (!menu.classList.contains('tm-hidden')
            && !event.target?.closest?.('#tm-export-menu')
            && !event.target?.closest?.('#tm-export-toggle')) {
            closeExportMenu();
        }
    });
}

function buildExportSnapshot() {
    const settings = getSettings();
    const rate = Number(settings.rate) || 1;
    const entries = listRequests();
    const pricedById = priceAllEntries(entries, rate, settings);
    return { settings, rate, entries, pricedById };
}

function formatSummaryMarkdown({ rate, entries, pricedById }) {
    const totals = sumTokens(entries);
    const totalPriced = sumRecordsCost(entries, pricedById);
    const totalCost = totalPriced.cost === null ? '—' : formatCost(totalPriced.cost, rate);

    const lines = [
        '### Token 消耗汇总',
        `- **总花费**：${totalCost}${totalPriced.unknownCount > 0 ? `（含 ${totalPriced.unknownCount} 条未计价）` : ''}`,
        `- **总请求**：${totals.calls} 次`,
        `- **总 Tokens**：${formatNumber(totals.input + totals.output)}（输入 ${formatNumber(totals.input)} / 输出 ${formatNumber(totals.output)} / 缓存命中 ${formatNumber(totals.cached)} [${formatCacheRate(totals.cached, totals.input)}]${totals.cacheWrite > 0 ? ` / 缓存写入 ${formatNumber(totals.cacheWrite)}` : ''}）`,
        '',
        '| 分类 | 请求数 | 输入 | 输出 | 缓存命中 | 命中率 | 估算费用 |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ];

    for (const kind of KIND_ORDER) {
        const own = entries.filter(entry => (entry.kind in KIND_META ? entry.kind : 'other') === kind);
        const t = sumTokens(own);
        const p = sumRecordsCost(own, pricedById);
        const c = p.cost === null ? '—' : formatCost(p.cost, rate);
        lines.push(`| ${KIND_META[kind].label} | ${t.calls} | ${formatNumber(t.input)} | ${formatNumber(t.output)} | ${formatNumber(t.cached)} | ${formatCacheRate(t.cached, t.input)} | ${c} |`);
    }

    return lines.join('\n');
}

async function copyText(text) {
    if (navigator?.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            /* fall through */
        }
    }
    try {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        return Boolean(ok);
    } catch {
        return false;
    }
}

async function handleCopyMarkdownSummary() {
    const snapshot = buildExportSnapshot();
    const markdown = formatSummaryMarkdown(snapshot);
    const ok = await copyText(markdown);
    if (typeof toastr !== 'undefined') {
        if (ok) {
            toastr.success('已复制 Markdown 汇总到剪贴板');
        } else {
            toastr.error('复制失败，请检查浏览器剪贴板权限');
        }
    }
}

function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportStamp() {
    return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function handleExportJson() {
    const { rate, entries, pricedById } = buildExportSnapshot();
    const currency = rate === 1 ? 'USD' : 'CNY';
    const totals = sumTokens(entries);
    const totalPriced = sumRecordsCost(entries, pricedById);
    const payload = {
        exportedAt: new Date().toISOString(),
        currency,
        rate,
        summary: {
            ...totals,
            totalTokens: totals.input + totals.output,
            cost: totalPriced.cost,
            unpricedCount: totalPriced.unknownCount,
        },
        requests: entries.map(entry => {
            const priced = pricedById.get(entry.id);
            return {
                ...entry,
                pricingModel: priced?.found ? priced.pricingModel : null,
                cost: priced?.found ? Number(priced.cost.toFixed(6)) : null,
            };
        }),
    };
    downloadFile(`token-monitor-${exportStamp()}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
    if (typeof toastr !== 'undefined') {
        toastr.success(`已导出 ${entries.length} 条记录（JSON）`);
    }
}

function csvCell(value) {
    const str = value === null || value === undefined ? '' : String(value);
    if (/[",\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

function handleExportCsv() {
    const { rate, entries, pricedById } = buildExportSnapshot();
    const currency = rate === 1 ? 'USD' : 'CNY';
    const header = ['ID', '时间', '分类', '楼层', '请求模型', '计价模型', '输入', '输出', '缓存命中', '缓存写入', `估算费用(${currency})`];
    const lines = [header.map(csvCell).join(',')];

    for (const entry of entries) {
        const priced = pricedById.get(entry.id);
        const kindLabel = KIND_META[entry.kind]?.label ?? KIND_META.other.label;
        const time = Number.isFinite(Number(entry.ts)) ? new Date(Number(entry.ts)).toISOString() : '';
        lines.push([
            entry.id,
            time,
            kindLabel,
            Number.isInteger(entry.floor) ? entry.floor : '',
            entry.model || '',
            priced?.found ? priced.pricingModel : '',
            entry.input ?? '',
            entry.output ?? '',
            entry.cachedInput ?? 0,
            entry.cacheWriteInput ?? 0,
            priced?.found ? priced.cost.toFixed(6) : '',
        ].map(csvCell).join(','));
    }

    // UTF-8 BOM so Excel opens Chinese columns cleanly.
    downloadFile(`token-monitor-${exportStamp()}.csv`, `\uFEFF${lines.join('\r\n')}`, 'text/csv;charset=utf-8');
    if (typeof toastr !== 'undefined') {
        toastr.success(`已导出 ${entries.length} 条记录（CSV）`);
    }
}

/** Switch between the 流水 (requests) and 分类 (summary) panes. */
function setActiveTab(panel, tab, { persist = true } = {}) {
    const valid = tab === 'summary' ? 'summary' : 'requests';
    panel.querySelectorAll('.tm-tab').forEach(button => {
        button.classList.toggle('tm-active', button.dataset.tab === valid);
    });
    document.getElementById('tm-pane-requests')?.classList.toggle('tm-hidden', valid !== 'requests');
    document.getElementById('tm-pane-summary')?.classList.toggle('tm-hidden', valid !== 'summary');

    if (persist) {
        const settings = getSettings();
        settings.activeTab = valid;
        saveSettings();
        refreshPanel();
    }
}

function bindTabbar(panel) {
    panel.querySelectorAll('.tm-tab').forEach(button => {
        button.addEventListener('click', () => setActiveTab(panel, button.dataset.tab));
    });
}

/**
 * Category filter chips. Clicking a category narrows the request list; clicking
 * the active chip again (or 全部 / 清除) removes the filter. Filters are
 * non-destructive and always show their state, so a stray click is harmless.
 */
function bindFilters(panel) {
    const body = panel.querySelector('.tm-body');
    body?.addEventListener('click', event => {
        const settings = getSettings();

        const chip = event.target.closest('.tm-filter-chip');
        if (chip) {
            const kind = chip.dataset.kind;
            if (!kind || kind === 'all') {
                settings.requestFilter = null;
            } else {
                settings.requestFilter = settings.requestFilter === kind ? null : kind;
            }
            visibleRequestLimit = REQUEST_PAGE_SIZE;
            saveSettings();
            setActiveTab(panel, 'requests', { persist: false });
            settings.activeTab = 'requests';
            refreshPanel();
            return;
        }

        const catCard = event.target.closest('.tm-cat-card[data-kind]');
        if (catCard) {
            const kind = catCard.dataset.kind;
            if (kind && kind in KIND_META) {
                settings.requestFilter = kind;
                visibleRequestLimit = REQUEST_PAGE_SIZE;
                settings.activeTab = 'requests';
                saveSettings();
                setActiveTab(panel, 'requests', { persist: false });
                refreshPanel();
            }
            return;
        }

        if (event.target.closest('.tm-filter-clear')) {
            settings.requestFilter = null;
            visibleRequestLimit = REQUEST_PAGE_SIZE;
            saveSettings();
            refreshPanel();
        }
    });
}

const MIN_PANEL_WIDTH = 320;
const MIN_PANEL_HEIGHT = 220;

function clampSize(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

/**
 * Visible viewport size in CSS pixels.
 * Uses `visualViewport` on mobile/tablet (unless pinch-zoomed) so browser toolbars
 * and on-screen keyboards are respected, falling back to `clientWidth`/`innerWidth`.
 */
function getViewportSize() {
    const vv = window.visualViewport;
    const useVv = Boolean(vv && (!Number.isFinite(vv.scale) || vv.scale <= 1.02));
    const docEl = typeof document !== 'undefined' ? document.documentElement : null;
    const width = Math.round((useVv ? vv.width : 0) || docEl?.clientWidth || window.innerWidth || 1280);
    const height = Math.round((useVv ? vv.height : 0) || docEl?.clientHeight || window.innerHeight || 800);
    return {
        width: Math.max(240, width),
        height: Math.max(200, height),
    };
}

function getPanelBounds(panel) {
    const vp = getViewportSize();
    const maxW = Math.max(200, vp.width - VIEWPORT_MARGIN * 2);
    const maxH = Math.max(160, vp.height - VIEWPORT_MARGIN * 2);
    const rect = typeof panel?.getBoundingClientRect === 'function' ? panel.getBoundingClientRect() : null;
    const inlineW = parseFloat(panel?.style?.width);
    const inlineH = parseFloat(panel?.style?.height);
    const collapsed = Boolean(panel?.classList?.contains('tm-collapsed'));

    const rawW = (rect && rect.width > 0 ? rect.width : 0)
        || (Number.isFinite(inlineW) && inlineW > 0 ? inlineW : 0)
        || DEFAULT_PANEL_WIDTH;
    const rawH = (rect && rect.height > 0 ? rect.height : 0)
        || (collapsed ? 52 : ((Number.isFinite(inlineH) && inlineH > 0 ? inlineH : 0) || Math.round(vp.height * 0.72)));

    return {
        vp,
        maxW,
        maxH,
        width: Math.min(Math.round(rawW), maxW),
        height: Math.min(Math.round(rawH), maxH),
    };
}

/** Clamp a top-left coordinate so the *entire* panel stays inside the viewport. */
function clampPositionToViewport(x, y, panel = null) {
    const { vp, width, height } = getPanelBounds(panel);
    const maxX = Math.max(VIEWPORT_MARGIN, vp.width - width - VIEWPORT_MARGIN);
    const maxY = Math.max(VIEWPORT_MARGIN, vp.height - height - VIEWPORT_MARGIN);
    return {
        x: Math.round(clampSize(x, VIEWPORT_MARGIN, maxX)),
        y: Math.round(clampSize(y, VIEWPORT_MARGIN, maxY)),
    };
}

/**
 * Resolve a saved position onto the current viewport.
 * When a position came from another screen size and carries normalized ratios
 * (`rx`, `ry` in [0, 1]), map it proportionally so edge/corner placement stays
 * intact across monitors, laptops, tablets and phones.
 */
function resolveSavedPosition(position, panel) {
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) {
        return null;
    }
    const { vp, width, height } = getPanelBounds(panel);
    const maxX = Math.max(VIEWPORT_MARGIN, vp.width - width - VIEWPORT_MARGIN);
    const maxY = Math.max(VIEWPORT_MARGIN, vp.height - height - VIEWPORT_MARGIN);
    const travelX = Math.max(0, maxX - VIEWPORT_MARGIN);
    const travelY = Math.max(0, maxY - VIEWPORT_MARGIN);

    const hasRatios = Number.isFinite(position.rx) && Number.isFinite(position.ry);
    const differentViewport = Number.isFinite(position.vw) && Number.isFinite(position.vh)
        && (Math.abs(position.vw - vp.width) > 4 || Math.abs(position.vh - vp.height) > 4);

    if (hasRatios && differentViewport) {
        const rx = clampSize(position.rx, 0, 1);
        const ry = clampSize(position.ry, 0, 1);
        return {
            x: Math.round(VIEWPORT_MARGIN + rx * travelX),
            y: Math.round(VIEWPORT_MARGIN + ry * travelY),
        };
    }

    return {
        x: Math.round(clampSize(position.x, VIEWPORT_MARGIN, maxX)),
        y: Math.round(clampSize(position.y, VIEWPORT_MARGIN, maxY)),
    };
}

function buildSavedPosition(x, y, panel) {
    const { vp, width, height } = getPanelBounds(panel);
    const maxX = Math.max(VIEWPORT_MARGIN, vp.width - width - VIEWPORT_MARGIN);
    const maxY = Math.max(VIEWPORT_MARGIN, vp.height - height - VIEWPORT_MARGIN);
    const clampedX = Math.round(clampSize(x, VIEWPORT_MARGIN, maxX));
    const clampedY = Math.round(clampSize(y, VIEWPORT_MARGIN, maxY));
    const travelX = Math.max(0, maxX - VIEWPORT_MARGIN);
    const travelY = Math.max(0, maxY - VIEWPORT_MARGIN);
    const rx = travelX > 0 ? clampSize((clampedX - VIEWPORT_MARGIN) / travelX, 0, 1) : 0;
    const ry = travelY > 0 ? clampSize((clampedY - VIEWPORT_MARGIN) / travelY, 0, 1) : 0;
    return {
        x: clampedX,
        y: clampedY,
        rx: Number(rx.toFixed(4)),
        ry: Number(ry.toFixed(4)),
        vw: vp.width,
        vh: vp.height,
    };
}

function getEffectiveSavedLayout() {
    const local = loadDeviceLayout();
    const settings = getSettings();
    return {
        position: local.position ?? settings.panelPosition ?? null,
        size: local.size ?? settings.panelSize ?? null,
    };
}

function persistPanelLayout({ position, size }) {
    const settings = getSettings();
    if (position !== undefined) {
        settings.panelPosition = position;
    }
    if (size !== undefined) {
        settings.panelSize = size;
    }
    saveDeviceLayout({ position, size });
    saveSettings();
}

/**
 * Keep both size and position strictly inside the current visible viewport.
 * Runs on show, un-collapse, window resize, orientation change and visualViewport
 * resize, without overwriting the saved coordinates of another device.
 */
function fitPanelToViewport(panel) {
    if (!panel || panel.classList.contains('tm-hidden')) {
        return;
    }

    const { vp, maxW, maxH } = getPanelBounds(panel);
    const { position, size } = getEffectiveSavedLayout();

    if (size && Number.isFinite(size.w) && Number.isFinite(size.h)) {
        const minW = Math.min(MIN_PANEL_WIDTH, maxW);
        const minH = Math.min(MIN_PANEL_HEIGHT, maxH);
        panel.style.width = `${Math.round(clampSize(size.w, minW, maxW))}px`;
        panel.style.height = `${Math.round(clampSize(size.h, minH, maxH))}px`;
        panel.classList.add('tm-resized');
    } else if (panel.style.width) {
        const curW = parseFloat(panel.style.width);
        if (Number.isFinite(curW) && curW > maxW) {
            panel.style.width = `${Math.round(maxW)}px`;
        }
    }

    if (panel.style.left && panel.style.left !== 'auto') {
        const left = parseFloat(panel.style.left);
        const top = parseFloat(panel.style.top);
        if (Number.isFinite(left) && Number.isFinite(top)) {
            const clamped = clampPositionToViewport(left, top, panel);
            panel.style.left = `${clamped.x}px`;
            panel.style.top = `${clamped.y}px`;
            return;
        }
    }

    if (position) {
        const resolved = resolveSavedPosition(position, panel);
        if (resolved) {
            panel.style.left = `${resolved.x}px`;
            panel.style.top = `${resolved.y}px`;
            panel.style.right = 'auto';
            panel.style.bottom = 'auto';
        }
        return;
    }

    // Default CSS anchor (`right: 20px; bottom: 20px`): verify it fits on narrow
    // mobile viewports where 20px margins would squeeze or shift the panel.
    const rect = typeof panel.getBoundingClientRect === 'function' ? panel.getBoundingClientRect() : null;
    if (rect && (rect.left < VIEWPORT_MARGIN || rect.top < VIEWPORT_MARGIN
        || rect.right > vp.width - VIEWPORT_MARGIN || rect.bottom > vp.height - VIEWPORT_MARGIN)) {
        const clamped = clampPositionToViewport(rect.left, rect.top, panel);
        panel.style.left = `${clamped.x}px`;
        panel.style.top = `${clamped.y}px`;
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
    }
}

export function resetPanelLayout() {
    clearDeviceLayout();
    const settings = getSettings();
    settings.panelPosition = null;
    settings.panelSize = null;
    saveSettings();

    const panel = document.getElementById(PANEL_ID);
    if (!panel) {
        return;
    }
    panel.classList.remove('tm-resized');
    panel.style.left = '';
    panel.style.top = '';
    panel.style.right = '';
    panel.style.bottom = '';
    panel.style.width = '';
    panel.style.height = '';
    fitPanelToViewport(panel);
}

function eventPoint(event) {
    if (event?.touches?.length) {
        return { x: event.touches[0].clientX, y: event.touches[0].clientY };
    }
    if (event?.changedTouches?.length) {
        return { x: event.changedTouches[0].clientX, y: event.changedTouches[0].clientY };
    }
    return { x: event?.clientX ?? 0, y: event?.clientY ?? 0 };
}

function bindDrag(panel) {
    const header = panel.querySelector('.tm-header');
    if (!header) {
        return;
    }
    const usePointer = typeof PointerEvent !== 'undefined';

    let dragging = false;
    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let originX = 0;
    let originY = 0;

    const beginDrag = (event, isTouchFallback = false) => {
        if (event.target?.closest?.('.tm-icon')) {
            return;
        }
        if (usePointer && !isTouchFallback && event.pointerType === 'mouse' && event.button !== 0) {
            return;
        }
        if (isTouchFallback && event.touches && event.touches.length > 1) {
            return;
        }
        const rect = panel.getBoundingClientRect();
        const pt = eventPoint(event);
        dragging = true;
        activePointerId = usePointer && !isTouchFallback ? event.pointerId : null;
        startX = pt.x;
        startY = pt.y;
        originX = rect.left;
        originY = rect.top;
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
        panel.style.left = `${Math.round(originX)}px`;
        panel.style.top = `${Math.round(originY)}px`;

        if (activePointerId !== null && typeof header.setPointerCapture === 'function') {
            try {
                header.setPointerCapture(activePointerId);
            } catch {
                /* ignore */
            }
        }
        if (event.cancelable !== false) {
            event.preventDefault();
        }
    };

    const moveDrag = (event, isTouchFallback = false) => {
        if (!dragging) {
            return;
        }
        if (usePointer && !isTouchFallback && activePointerId !== null && event.pointerId !== activePointerId) {
            return;
        }
        const pt = eventPoint(event);
        const clamped = clampPositionToViewport(originX + (pt.x - startX), originY + (pt.y - startY), panel);
        panel.style.left = `${clamped.x}px`;
        panel.style.top = `${clamped.y}px`;
        if (event.cancelable !== false) {
            event.preventDefault();
        }
    };

    const finishDrag = (event, isTouchFallback = false) => {
        if (!dragging) {
            return;
        }
        if (usePointer && !isTouchFallback && activePointerId !== null
            && event?.pointerId !== undefined && event.pointerId !== activePointerId) {
            return;
        }
        const capturedId = activePointerId;
        dragging = false;
        activePointerId = null;
        if (capturedId !== null && typeof header.releasePointerCapture === 'function') {
            try {
                header.releasePointerCapture(capturedId);
            } catch {
                /* ignore */
            }
        }
        const rect = panel.getBoundingClientRect();
        const saved = buildSavedPosition(rect.left, rect.top, panel);
        panel.style.left = `${saved.x}px`;
        panel.style.top = `${saved.y}px`;
        persistPanelLayout({ position: saved });
    };

    if (usePointer) {
        header.addEventListener('pointerdown', event => beginDrag(event, false));
        header.addEventListener('lostpointercapture', event => finishDrag(event, false));
        addWindowListener('pointermove', event => moveDrag(event, false));
        addWindowListener('pointerup', event => finishDrag(event, false));
        addWindowListener('pointercancel', event => finishDrag(event, false));
        // iOS Safari & some Android WebViews still require a non-passive
        // `touchmove` preventDefault while a touch drag is active to stop the
        // page from scrolling or triggering pull-to-refresh.
        addWindowListener('touchmove', event => {
            if (dragging && event.cancelable !== false) {
                event.preventDefault();
            }
        }, { passive: false });
    } else {
        header.addEventListener('mousedown', event => beginDrag(event, false));
        addWindowListener('mousemove', event => moveDrag(event, false));
        addWindowListener('mouseup', event => finishDrag(event, false));
        header.addEventListener('touchstart', event => beginDrag(event, true), { passive: false });
        addWindowListener('touchmove', event => moveDrag(event, true), { passive: false });
        addWindowListener('touchend', event => finishDrag(event, true));
        addWindowListener('touchcancel', event => finishDrag(event, true));
    }
}

/** Resize via the bottom-left / bottom-right corner handles (mouse + touch). */
function bindResize(panel) {
    const usePointer = typeof PointerEvent !== 'undefined';

    let resizing = null;

    const startResize = (mode, handle, event, isTouchFallback = false) => {
        if (usePointer && !isTouchFallback && event.pointerType === 'mouse' && event.button !== 0) {
            return;
        }
        if (isTouchFallback && event.touches && event.touches.length > 1) {
            return;
        }
        if (event.cancelable !== false) {
            event.preventDefault();
        }
        event.stopPropagation();
        const rect = panel.getBoundingClientRect();
        const pt = eventPoint(event);
        // switch to left/top anchoring so the resize math is stable
        panel.style.left = `${Math.round(rect.left)}px`;
        panel.style.top = `${Math.round(rect.top)}px`;
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
        const pointerId = usePointer && !isTouchFallback ? event.pointerId : null;
        resizing = {
            mode,
            handle,
            pointerId,
            startX: pt.x,
            startY: pt.y,
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
        };
        panel.classList.add('tm-resized');
        if (pointerId !== null && typeof handle?.setPointerCapture === 'function') {
            try {
                handle.setPointerCapture(pointerId);
            } catch {
                /* ignore */
            }
        }
    };

    const moveResize = (event, isTouchFallback = false) => {
        if (!resizing) {
            return;
        }
        if (usePointer && !isTouchFallback && resizing.pointerId !== null && event.pointerId !== resizing.pointerId) {
            return;
        }
        const pt = eventPoint(event);
        const dx = pt.x - resizing.startX;
        const dy = pt.y - resizing.startY;
        const vp = getViewportSize();
        const maxWidth = Math.max(200, vp.width - VIEWPORT_MARGIN * 2);
        const maxHeight = Math.max(160, vp.height - VIEWPORT_MARGIN * 2);
        const minWidth = Math.min(MIN_PANEL_WIDTH, maxWidth);
        const minHeight = Math.min(MIN_PANEL_HEIGHT, maxHeight);

        const width = clampSize(
            resizing.mode === 'br' ? resizing.width + dx : resizing.width - dx,
            minWidth,
            maxWidth,
        );
        const height = clampSize(resizing.height + dy, minHeight, maxHeight);

        panel.style.width = `${Math.round(width)}px`;
        panel.style.height = `${Math.round(height)}px`;
        // bottom-left resize keeps the right edge fixed while staying inside viewport
        const nextLeft = resizing.mode === 'bl' ? resizing.left + (resizing.width - width) : resizing.left;
        const maxLeft = Math.max(VIEWPORT_MARGIN, vp.width - width - VIEWPORT_MARGIN);
        panel.style.left = `${Math.round(clampSize(nextLeft, VIEWPORT_MARGIN, maxLeft))}px`;
        if (event.cancelable !== false) {
            event.preventDefault();
        }
    };

    const finishResize = (event, isTouchFallback = false) => {
        if (!resizing) {
            return;
        }
        if (usePointer && !isTouchFallback && resizing.pointerId !== null
            && event?.pointerId !== undefined && event.pointerId !== resizing.pointerId) {
            return;
        }
        const { handle, pointerId } = resizing;
        resizing = null;
        if (pointerId !== null && typeof handle?.releasePointerCapture === 'function') {
            try {
                handle.releasePointerCapture(pointerId);
            } catch {
                /* ignore */
            }
        }
        const rect = panel.getBoundingClientRect();
        const vp = getViewportSize();
        const savedPos = buildSavedPosition(rect.left, rect.top, panel);
        panel.style.left = `${savedPos.x}px`;
        panel.style.top = `${savedPos.y}px`;
        persistPanelLayout({
            size: { w: Math.round(rect.width), h: Math.round(rect.height), vw: vp.width, vh: vp.height },
            position: savedPos,
        });
    };

    const bl = panel.querySelector('.tm-resize-bl');
    const br = panel.querySelector('.tm-resize-br');
    if (usePointer) {
        bl?.addEventListener('pointerdown', event => startResize('bl', bl, event, false));
        br?.addEventListener('pointerdown', event => startResize('br', br, event, false));
        bl?.addEventListener('lostpointercapture', event => finishResize(event, false));
        br?.addEventListener('lostpointercapture', event => finishResize(event, false));
        addWindowListener('pointermove', event => moveResize(event, false));
        addWindowListener('pointerup', event => finishResize(event, false));
        addWindowListener('pointercancel', event => finishResize(event, false));
        addWindowListener('touchmove', event => {
            if (resizing && event.cancelable !== false) {
                event.preventDefault();
            }
        }, { passive: false });
    } else {
        bl?.addEventListener('mousedown', event => startResize('bl', bl, event, false));
        br?.addEventListener('mousedown', event => startResize('br', br, event, false));
        addWindowListener('mousemove', event => moveResize(event, false));
        addWindowListener('mouseup', event => finishResize(event, false));
        bl?.addEventListener('touchstart', event => startResize('bl', bl, event, true), { passive: false });
        br?.addEventListener('touchstart', event => startResize('br', br, event, true), { passive: false });
        addWindowListener('touchmove', event => moveResize(event, true), { passive: false });
        addWindowListener('touchend', event => finishResize(event, true));
        addWindowListener('touchcancel', event => finishResize(event, true));
    }
}

/* ------------------------------------------------------------------ *
 * Model redirects & custom models (settings list editors)
 *
 * Both are drafts like the rest of the form: rows are edited in place and
 * persisted to the settings only when 保存设置 is pressed.
 * ------------------------------------------------------------------ */

function normalizeRedirects(value) {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .filter(item => item && typeof item === 'object')
        .map(item => ({ from: String(item.from ?? ''), to: String(item.to ?? '') }));
}

function normalizeCustomModels(value) {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .filter(item => item && typeof item === 'object')
        .map(item => ({
            name: String(item.name ?? ''),
            input: item.input ?? '',
            output: item.output ?? '',
            cacheRead: item.cacheRead ?? '',
            cacheWrite: item.cacheWrite ?? '',
            enabled: item.enabled !== false,
        }));
}

function redirectRowHtml(row) {
    return `
        <div class="tm-model-row tm-redirect-row">
            <input class="text_pole tm-in-from" type="text" placeholder="读取到的模型名" value="${escapeHtml(row.from)}" spellcheck="false">
            <span class="tm-arrow">→</span>
            <input class="text_pole tm-in-to" type="text" placeholder="计费模型名" value="${escapeHtml(row.to)}" spellcheck="false">
            <button type="button" class="tm-row-del" title="删除该行" aria-label="删除">✕</button>
        </div>`;
}

function customRowHtml(row) {
    return `
        <div class="tm-model-row tm-custom-row">
            <input class="text_pole tm-in-name" type="text" placeholder="模型名（需完全一致）" value="${escapeHtml(row.name)}" spellcheck="false">
            <label class="tm-mini tm-in-enabled-wrap" title="启用后该模型才按自定义费率计费">
                <input type="checkbox" class="tm-in-enabled"${row.enabled ? ' checked' : ''}> 启用
            </label>
            <input class="text_pole tm-in-num tm-in-input" type="number" min="0" step="0.000001" placeholder="输入价 /百万" value="${escapeHtml(row.input)}">
            <input class="text_pole tm-in-num tm-in-output" type="number" min="0" step="0.000001" placeholder="输出价 /百万" value="${escapeHtml(row.output)}">
            <input class="text_pole tm-in-num tm-in-cache-read" type="number" min="0" step="0.000001" placeholder="缓存读价（可选）" value="${escapeHtml(row.cacheRead)}">
            <input class="text_pole tm-in-num tm-in-cache-write" type="number" min="0" step="0.000001" placeholder="缓存写价（可选）" value="${escapeHtml(row.cacheWrite)}">
            <button type="button" class="tm-row-del" title="删除该行" aria-label="删除">✕</button>
        </div>`;
}

function normalizeFuzzyModels(value) {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .filter(item => item && typeof item === 'object')
        .map(item => ({
            pattern: String(item.pattern ?? ''),
            targetModel: String(item.targetModel ?? ''),
            input: item.input ?? '',
            output: item.output ?? '',
            cacheRead: item.cacheRead ?? '',
            cacheWrite: item.cacheWrite ?? '',
            enabled: item.enabled !== false,
            auto: Boolean(item.auto),
            autoPattern: String(item.autoPattern ?? item.pattern ?? ''),
            sampleModel: String(item.sampleModel ?? ''),
        }));
}

function formatPerMillionPlain(perToken) {
    if (!Number.isFinite(perToken)) {
        return '';
    }
    const perMillion = perToken * 1e6;
    const text = perMillion.toFixed(4).replace(/\.?0+$/, '');
    return text || '0';
}

function fuzzyRowHasOverrides(row) {
    if (row.auto && String(row.pattern ?? '').trim() !== String(row.autoPattern ?? '').trim()) {
        return true;
    }
    if (row.enabled === false) {
        return true;
    }
    return Boolean(
        String(row.targetModel ?? '').trim()
        || String(row.input ?? '').trim() !== ''
        || String(row.output ?? '').trim() !== ''
        || String(row.cacheRead ?? '').trim() !== ''
        || String(row.cacheWrite ?? '').trim() !== ''
    );
}

function shouldPersistFuzzyRow(row) {
    return Boolean(String(row.pattern ?? '').trim()) && (!row.auto || fuzzyRowHasOverrides(row));
}

function fuzzyRowHtml(row, customModels) {
    const preview = previewFuzzyRule(row, { customModels, sampleModel: row.sampleModel || row.pattern });
    const overridden = fuzzyRowHasOverrides(row);
    const hasCustomPrice = preview.hasPriceOverride;
    const base = preview.basePrice;

    const targetPlaceholder = preview.autoModel
        ? `目标模型（自动：${preview.autoModel}）`
        : '目标模型（留空 = 自动匹配）';
    const inPh = base ? `输入 自动:${formatPerMillionPlain(base.inputCost)}` : '输入价 /百万';
    const outPh = base ? `输出 自动:${formatPerMillionPlain(base.outputCost)}` : '输出价 /百万';
    const crVal = base ? (Number.isFinite(base.cacheReadCost) ? base.cacheReadCost : base.inputCost) : null;
    const cwVal = base ? (Number.isFinite(base.cacheWriteCost) ? base.cacheWriteCost : base.inputCost) : null;
    const crPh = crVal !== null ? `缓读 自动:${formatPerMillionPlain(crVal)}` : '缓读价（可选）';
    const cwPh = cwVal !== null ? `缓写 自动:${formatPerMillionPlain(cwVal)}` : '缓写价（可选）';

    let statusText = '未自动匹配价格库，可指定目标模型或手动填价';
    if (preview.baseModel) {
        if (hasCustomPrice) {
            statusText = `基准：${preview.baseModel}（含手动覆盖）`;
        } else if (preview.hasTargetOverride) {
            statusText = `指定目标：${preview.baseModel}`;
        } else {
            statusText = `自动匹配：${preview.baseModel}`;
        }
    } else if (hasCustomPrice) {
        statusText = '仅使用手动填写的单价';
    }

    const badgeText = !overridden ? '自动' : (hasCustomPrice && base ? '部分覆盖' : '已编辑');
    const badgeCls = overridden ? 'tm-fuzzy-tag-edited' : 'tm-fuzzy-tag-auto';
    const showReset = overridden;

    return `
        <div class="tm-model-row tm-fuzzy-row" data-auto="${row.auto ? '1' : '0'}" data-auto-pattern="${escapeHtml(row.autoPattern || row.pattern)}" data-sample-model="${escapeHtml(row.sampleModel || '')}">
            <div class="tm-fuzzy-top">
                <input class="text_pole tm-in-pattern" type="text" placeholder="模型名片段或 * 通配符（如 claude-sonnet-4）" value="${escapeHtml(row.pattern)}" spellcheck="false">
                <span class="tm-fuzzy-tag ${badgeCls}">${badgeText}</span>
                ${showReset ? '<button type="button" class="tm-row-reset" title="恢复自动匹配（清空手动覆盖）" aria-label="恢复自动">↺</button>' : ''}
                ${row.auto ? '' : '<button type="button" class="tm-row-del" title="删除该规则" aria-label="删除">✕</button>'}
            </div>
            <div class="tm-fuzzy-meta">${escapeHtml(statusText)}</div>
            <div class="tm-fuzzy-target-row">
                <input class="text_pole tm-in-target${String(row.targetModel ?? '').trim() ? ' tm-is-override' : ''}" type="text" placeholder="${escapeHtml(targetPlaceholder)}" value="${escapeHtml(row.targetModel)}" spellcheck="false">
                <label class="tm-mini tm-in-enabled-wrap" title="启用后才应用该模糊匹配规则">
                    <input type="checkbox" class="tm-in-enabled"${row.enabled ? ' checked' : ''}> 启用
                </label>
            </div>
            <div class="tm-fuzzy-nums">
                <input class="text_pole tm-in-num tm-in-input${String(row.input ?? '').trim() !== '' ? ' tm-is-override' : ''}" type="number" min="0" step="0.000001" placeholder="${escapeHtml(inPh)}" value="${escapeHtml(row.input)}" title="输入价（美元 / 百万 token，留空则沿用自动匹配）">
                <input class="text_pole tm-in-num tm-in-output${String(row.output ?? '').trim() !== '' ? ' tm-is-override' : ''}" type="number" min="0" step="0.000001" placeholder="${escapeHtml(outPh)}" value="${escapeHtml(row.output)}" title="输出价（美元 / 百万 token，留空则沿用自动匹配）">
                <input class="text_pole tm-in-num tm-in-cache-read${String(row.cacheRead ?? '').trim() !== '' ? ' tm-is-override' : ''}" type="number" min="0" step="0.000001" placeholder="${escapeHtml(crPh)}" value="${escapeHtml(row.cacheRead)}" title="缓存读价（美元 / 百万 token，留空则沿用自动匹配）">
                <input class="text_pole tm-in-num tm-in-cache-write${String(row.cacheWrite ?? '').trim() !== '' ? ' tm-is-override' : ''}" type="number" min="0" step="0.000001" placeholder="${escapeHtml(cwPh)}" value="${escapeHtml(row.cacheWrite)}" title="缓存写价（美元 / 百万 token，留空则沿用自动匹配）">
            </div>
        </div>`;
}

/**
 * Combine user-saved fuzzy rules with auto-discovered fuzzy/unmatched models
 * from the active chat so the user immediately sees automatic match results and
 * can edit any field (or leave them untouched to keep automatic matching).
 */
function buildFuzzyDisplayRows(savedRules, customModels, modelRedirects) {
    const saved = normalizeFuzzyModels(savedRules).map(item => ({
        ...item,
        auto: false,
        autoPattern: item.pattern,
    }));

    const customExact = new Set(
        normalizeCustomModels(customModels)
            .filter(item => item.enabled !== false && item.name)
            .map(item => item.name.trim().toLowerCase()),
    );
    const redirectExact = new Set(
        normalizeRedirects(modelRedirects)
            .filter(item => item.from && item.to)
            .map(item => item.from.trim().toLowerCase()),
    );

    const seenModels = new Set();
    const autoRows = [];
    const requests = listRequests().reverse();

    for (const entry of requests) {
        const model = String(entry.model ?? '').trim();
        const lower = model.toLowerCase();
        if (!lower || seenModels.has(lower)) {
            continue;
        }
        seenModels.add(lower);

        if (customExact.has(lower) || redirectExact.has(lower)) {
            continue;
        }

        // If a saved rule (enabled or disabled) already covers this model, attach
        // it as a sample model so the rule previews against the real captured name.
        const coveredSaved = saved.find(rule => rule.pattern && (
            rule.pattern.trim().toLowerCase() === lower
            || findMatchingFuzzyRule(model, [{ ...rule, enabled: true }])
        ));
        if (coveredSaved) {
            if (!coveredSaved.sampleModel) {
                coveredSaved.sampleModel = model;
            }
            continue;
        }

        // Exact LiteLLM hits don't need fuzzy rules; surface fuzzy or unmatched models.
        const resolved = resolvePrice(model);
        if (resolved.found && !resolved.fuzzy) {
            continue;
        }

        autoRows.push({
            pattern: model,
            targetModel: '',
            input: '',
            output: '',
            cacheRead: '',
            cacheWrite: '',
            enabled: true,
            auto: true,
            autoPattern: model,
            sampleModel: model,
        });
    }

    return [...saved, ...autoRows];
}

function getDraftCustomModelNames() {
    const domRows = readCustomModelsFromDom();
    const source = domRows.length > 0 ? domRows : normalizeCustomModels(getSettings().customModels);
    return source
        .filter(item => item.enabled !== false && item.name)
        .map(item => item.name);
}

function getDraftBillingConfig() {
    const redirects = readRedirectsFromDom().filter(item => item.from && item.to);
    const customs = readCustomModelsFromDom().filter(item => item.name);
    const fuzzies = readSavedFuzzyModelsFromDom();
    const saved = getSettings();
    const redirectList = document.getElementById('tm-redirect-list');
    const customList = document.getElementById('tm-custom-list');
    const fuzzyList = document.getElementById('tm-fuzzy-list');
    return {
        modelRedirects: redirectList ? redirects : normalizeRedirects(saved.modelRedirects),
        customModels: customList ? customs : normalizeCustomModels(saved.customModels),
        fuzzyModels: fuzzyList ? fuzzies : normalizeFuzzyModels(saved.fuzzyModels),
    };
}

function describeModelMatch(modelName, billing) {
    const name = String(modelName ?? '').trim();
    if (!name) {
        return { text: '', cls: '' };
    }

    const target = resolveBillingTarget(name, billing);
    if (target.found && target.type === 'custom') {
        return target.redirectedFrom
            ? { text: `✓ 重定向至自定义模型：${target.model}`, cls: 'tm-hint-ok' }
            : { text: '✓ 已匹配自定义模型', cls: 'tm-hint-ok' };
    }
    if (target.found && target.type === 'fuzzy') {
        const suffix = target.hasOverride ? '（含自定义覆盖）' : '（自动匹配）';
        return target.redirectedFrom
            ? { text: `✓ 重定向并命中模糊规则「${target.fuzzyPattern}」→ ${target.model}${suffix}`, cls: 'tm-hint-ok' }
            : { text: `✓ 命中模糊规则「${target.fuzzyPattern}」→ ${target.model}${suffix}`, cls: 'tm-hint-ok' };
    }
    if (target.found && target.type === 'catalogue') {
        const resolved = resolvePrice(target.model);
        if (resolved.found) {
            return {
                text: resolved.fuzzy
                    ? `≈ 重定向并模糊匹配：${resolved.key}`
                    : `✓ 重定向至价格库：${target.model}`,
                cls: resolved.fuzzy ? 'tm-hint-fuzzy' : 'tm-hint-ok',
            };
        }
        return { text: `⚠ 重定向目标「${target.model}」未在价格库中找到`, cls: 'tm-hint-warn' };
    }

    const resolved = resolvePrice(name);
    if (resolved.found) {
        return resolved.fuzzy
            ? { text: `≈ 模糊匹配价格库：${resolved.key}`, cls: 'tm-hint-fuzzy' }
            : { text: '✓ 已匹配价格库', cls: 'tm-hint-ok' };
    }
    if (getPriceMeta().count === 0) {
        return { text: 'ℹ 价格库尚未加载，请先点击「更新价格库」', cls: 'tm-hint-warn' };
    }
    return { text: '⚠ 未在价格库中找到，可能无法计价', cls: 'tm-hint-warn' };
}

function updateSectionCounts() {
    const redirectCount = document.getElementById('tm-count-redirects');
    if (redirectCount) {
        redirectCount.textContent = String(readRedirectsFromDom().length);
    }
    const customCount = document.getElementById('tm-count-custom');
    if (customCount) {
        customCount.textContent = String(readCustomModelsFromDom().length);
    }
    const fuzzyCount = document.getElementById('tm-count-fuzzy');
    if (fuzzyCount) {
        const all = readAllFuzzyRowsFromDom();
        const edited = all.filter(fuzzyRowHasOverrides).length;
        fuzzyCount.textContent = edited > 0
            ? `${all.length} · ${edited}已编辑`
            : String(all.length);
    }
}

function updateAllModelHints() {
    const billing = getDraftBillingConfig();
    const pairs = [
        ['tm-set-model', 'tm-hint-model'],
        ['tm-set-plot-model', 'tm-hint-plot-model'],
        ['tm-set-fill-model', 'tm-hint-fill-model'],
    ];
    for (const [inputId, hintId] of pairs) {
        const input = document.getElementById(inputId);
        const hint = document.getElementById(hintId);
        if (!input || !hint) {
            continue;
        }
        const info = describeModelMatch(input.value, billing);
        hint.textContent = info.text;
        hint.className = `tm-model-hint${info.cls ? ` ${info.cls}` : ''}`;
    }
}

function setSettingsDirty(dirty) {
    settingsDirty = Boolean(dirty);
    const button = document.getElementById('tm-save-settings');
    if (!button) {
        return;
    }
    button.classList.toggle('tm-dirty', settingsDirty);
    button.textContent = settingsDirty ? '保存设置 · 未保存' : '保存设置';
}

function renderRedirects(rows) {
    const container = document.getElementById('tm-redirect-list');
    if (!container) {
        return;
    }
    destroyRedirectCombos();
    container.innerHTML = rows.length
        ? rows.map(redirectRowHtml).join('')
        : '<div class="tm-model-empty">暂无重定向</div>';

    // Attach typeahead autocomplete to every redirect target input so users do
    // not have to type LiteLLM model keys from memory.
    const targets = container.querySelectorAll('.tm-in-to');
    for (const input of targets) {
        redirectCombos.push(attachModelCombo(input, {
            getExtraModels: getDraftCustomModelNames,
            onCommit: () => {
                setSettingsDirty(true);
                updateAllModelHints();
            },
        }));
    }
    updateSectionCounts();
}

function renderCustomModels(rows) {
    const container = document.getElementById('tm-custom-list');
    if (!container) {
        return;
    }
    container.innerHTML = rows.length
        ? rows.map(customRowHtml).join('')
        : '<div class="tm-model-empty">暂无自定义模型</div>';
    updateSectionCounts();
}

function readFuzzyRowFromElement(rowEl) {
    return {
        pattern: rowEl.querySelector('.tm-in-pattern')?.value.trim() ?? '',
        targetModel: rowEl.querySelector('.tm-in-target')?.value.trim() ?? '',
        input: rowEl.querySelector('.tm-in-input')?.value.trim() ?? '',
        output: rowEl.querySelector('.tm-in-output')?.value.trim() ?? '',
        cacheRead: rowEl.querySelector('.tm-in-cache-read')?.value.trim() ?? '',
        cacheWrite: rowEl.querySelector('.tm-in-cache-write')?.value.trim() ?? '',
        enabled: rowEl.querySelector('.tm-in-enabled')?.checked !== false,
        auto: rowEl.getAttribute('data-auto') === '1',
        autoPattern: rowEl.getAttribute('data-auto-pattern') ?? '',
        sampleModel: rowEl.getAttribute('data-sample-model') ?? '',
    };
}

function readAllFuzzyRowsFromDom() {
    const container = document.getElementById('tm-fuzzy-list');
    if (!container) {
        return [];
    }
    return [...container.querySelectorAll('.tm-fuzzy-row')].map(readFuzzyRowFromElement);
}

/**
 * Only persist fuzzy rows that the user manually created or edited.
 * Untouched auto-discovered rows stay live so catalogue updates flow through.
 */
function readSavedFuzzyModelsFromDom() {
    return readAllFuzzyRowsFromDom()
        .filter(shouldPersistFuzzyRow)
        .map(({ pattern, targetModel, input, output, cacheRead, cacheWrite, enabled }) => ({
            pattern,
            targetModel,
            input,
            output,
            cacheRead,
            cacheWrite,
            enabled,
        }));
}

function refreshFuzzyRowPreview(rowEl) {
    const row = readFuzzyRowFromElement(rowEl);
    const customModels = readCustomModelsFromDom().filter(item => item.name);
    const preview = previewFuzzyRule(row, { customModels, sampleModel: row.sampleModel || row.pattern });
    const overridden = fuzzyRowHasOverrides(row);
    const base = preview.basePrice;

    const tag = rowEl.querySelector('.tm-fuzzy-tag');
    if (tag) {
        tag.textContent = !overridden ? '自动' : (preview.hasPriceOverride && base ? '部分覆盖' : '已编辑');
        tag.className = `tm-fuzzy-tag ${overridden ? 'tm-fuzzy-tag-edited' : 'tm-fuzzy-tag-auto'}`;
    }

    const meta = rowEl.querySelector('.tm-fuzzy-meta');
    if (meta) {
        if (preview.baseModel) {
            if (preview.hasPriceOverride) {
                meta.textContent = `基准：${preview.baseModel}（含手动覆盖）`;
            } else if (preview.hasTargetOverride) {
                meta.textContent = `指定目标：${preview.baseModel}`;
            } else {
                meta.textContent = `自动匹配：${preview.baseModel}`;
            }
        } else if (preview.hasPriceOverride) {
            meta.textContent = '仅使用手动填写的单价';
        } else {
            meta.textContent = '未自动匹配价格库，可指定目标模型或手动填价';
        }
    }

    const targetEl = rowEl.querySelector('.tm-in-target');
    if (targetEl) {
        targetEl.placeholder = preview.autoModel
            ? `目标模型（自动：${preview.autoModel}）`
            : '目标模型（留空 = 自动匹配）';
        targetEl.classList.toggle('tm-is-override', Boolean(row.targetModel));
    }

    const crVal = base ? (Number.isFinite(base.cacheReadCost) ? base.cacheReadCost : base.inputCost) : null;
    const cwVal = base ? (Number.isFinite(base.cacheWriteCost) ? base.cacheWriteCost : base.inputCost) : null;
    const numPairs = [
        ['.tm-in-input', row.input, base ? `输入 自动:${formatPerMillionPlain(base.inputCost)}` : '输入价 /百万'],
        ['.tm-in-output', row.output, base ? `输出 自动:${formatPerMillionPlain(base.outputCost)}` : '输出价 /百万'],
        ['.tm-in-cache-read', row.cacheRead, crVal !== null ? `缓读 自动:${formatPerMillionPlain(crVal)}` : '缓读价（可选）'],
        ['.tm-in-cache-write', row.cacheWrite, cwVal !== null ? `缓写 自动:${formatPerMillionPlain(cwVal)}` : '缓写价（可选）'],
    ];
    for (const [sel, val, ph] of numPairs) {
        const el = rowEl.querySelector(sel);
        if (!el) {
            continue;
        }
        el.placeholder = ph;
        el.classList.toggle('tm-is-override', val !== '');
    }

    const topRow = rowEl.querySelector('.tm-fuzzy-top');
    const existingReset = rowEl.querySelector('.tm-row-reset');
    const shouldShowReset = overridden;
    if (shouldShowReset && !existingReset && topRow) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tm-row-reset';
        btn.title = '恢复自动匹配（清空手动覆盖）';
        btn.setAttribute('aria-label', '恢复自动');
        btn.textContent = '↺';
        const delBtn = topRow.querySelector('.tm-row-del');
        if (delBtn) {
            topRow.insertBefore(btn, delBtn);
        } else {
            topRow.appendChild(btn);
        }
    } else if (!shouldShowReset && existingReset) {
        existingReset.remove();
    }
    updateSectionCounts();
}

function refreshAllFuzzyRowPreviews() {
    const container = document.getElementById('tm-fuzzy-list');
    if (!container) {
        return;
    }
    for (const rowEl of container.querySelectorAll('.tm-fuzzy-row')) {
        refreshFuzzyRowPreview(rowEl);
    }
}

function renderFuzzyModels(rows) {
    const container = document.getElementById('tm-fuzzy-list');
    if (!container) {
        return;
    }
    destroyFuzzyCombos();
    const customModels = readCustomModelsFromDom().filter(item => item.name);
    container.innerHTML = rows.length
        ? rows.map(row => fuzzyRowHtml(row, customModels)).join('')
        : '<div class="tm-model-empty">当前无待模糊匹配的模型，可点击下方手动添加规则</div>';

    for (const rowEl of container.querySelectorAll('.tm-fuzzy-row')) {
        const targetInput = rowEl.querySelector('.tm-in-target');
        if (targetInput) {
            fuzzyCombos.push(attachModelCombo(targetInput, {
                getExtraModels: getDraftCustomModelNames,
                onCommit: () => {
                    refreshFuzzyRowPreview(rowEl);
                    setSettingsDirty(true);
                    updateAllModelHints();
                },
            }));
        }
    }
    updateSectionCounts();
}

function refreshFuzzyListFromSettings() {
    const settings = getSettings();
    const rows = buildFuzzyDisplayRows(
        settings.fuzzyModels,
        settings.customModels,
        settings.modelRedirects,
    );
    renderFuzzyModels(rows);
}

function readRedirectsFromDom() {
    const container = document.getElementById('tm-redirect-list');
    if (!container) {
        return [];
    }
    return [...container.querySelectorAll('.tm-redirect-row')].map(row => ({
        from: row.querySelector('.tm-in-from')?.value.trim() ?? '',
        to: row.querySelector('.tm-in-to')?.value.trim() ?? '',
    }));
}

function readCustomModelsFromDom() {
    const container = document.getElementById('tm-custom-list');
    if (!container) {
        return [];
    }
    return [...container.querySelectorAll('.tm-custom-row')].map(row => ({
        name: row.querySelector('.tm-in-name')?.value.trim() ?? '',
        input: row.querySelector('.tm-in-input')?.value.trim() ?? '',
        output: row.querySelector('.tm-in-output')?.value.trim() ?? '',
        cacheRead: row.querySelector('.tm-in-cache-read')?.value.trim() ?? '',
        cacheWrite: row.querySelector('.tm-in-cache-write')?.value.trim() ?? '',
        enabled: row.querySelector('.tm-in-enabled')?.checked !== false,
    }));
}

function rowIndex(container, target) {
    const row = target.closest('.tm-model-row');
    return row ? [...container.children].indexOf(row) : -1;
}

function expandCollapsibleSection(sectionId) {
    const section = document.getElementById(sectionId);
    if (!section) {
        return;
    }
    section.classList.remove('tm-collapsed');
    section.querySelector('.tm-collapsible-head')?.setAttribute('aria-expanded', 'true');
}

function bindCollapsibleSections() {
    const body = document.getElementById('tm-settings-body');
    if (!body) {
        return;
    }
    body.addEventListener('click', event => {
        const head = event.target?.closest?.('.tm-collapsible-head');
        if (!head) {
            return;
        }
        const section = head.closest('.tm-collapsible');
        if (!section) {
            return;
        }
        const collapsed = section.classList.toggle('tm-collapsed');
        head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    });
}

function bindModelListEditors(settings) {
    bindCollapsibleSections();
    renderRedirects(normalizeRedirects(settings.modelRedirects));
    renderCustomModels(normalizeCustomModels(settings.customModels));
    renderFuzzyModels(buildFuzzyDisplayRows(
        settings.fuzzyModels,
        settings.customModels,
        settings.modelRedirects,
    ));

    const redirectList = document.getElementById('tm-redirect-list');
    document.getElementById('tm-add-redirect')?.addEventListener('click', () => {
        expandCollapsibleSection('tm-sec-redirects');
        const rows = readRedirectsFromDom();
        rows.push({ from: '', to: '' });
        renderRedirects(rows);
        setSettingsDirty(true);
    });
    redirectList?.addEventListener('click', event => {
        if (!event.target.closest('.tm-row-del')) {
            return;
        }
        const rows = readRedirectsFromDom();
        const index = rowIndex(redirectList, event.target);
        if (index >= 0) {
            rows.splice(index, 1);
        }
        renderRedirects(rows);
        setSettingsDirty(true);
        updateAllModelHints();
    });
    redirectList?.addEventListener('input', () => {
        setSettingsDirty(true);
        updateAllModelHints();
    });

    const customList = document.getElementById('tm-custom-list');
    document.getElementById('tm-add-custom')?.addEventListener('click', () => {
        expandCollapsibleSection('tm-sec-custom');
        const rows = readCustomModelsFromDom();
        rows.push({ name: '', input: '', output: '', cacheRead: '', cacheWrite: '', enabled: true });
        renderCustomModels(rows);
        setSettingsDirty(true);
    });
    customList?.addEventListener('click', event => {
        if (!event.target.closest('.tm-row-del')) {
            return;
        }
        const rows = readCustomModelsFromDom();
        const index = rowIndex(customList, event.target);
        if (index >= 0) {
            rows.splice(index, 1);
        }
        renderCustomModels(rows);
        setSettingsDirty(true);
        refreshAllFuzzyRowPreviews();
        updateAllModelHints();
    });
    customList?.addEventListener('input', () => {
        setSettingsDirty(true);
        refreshAllFuzzyRowPreviews();
        updateAllModelHints();
    });
    customList?.addEventListener('change', () => {
        setSettingsDirty(true);
        refreshAllFuzzyRowPreviews();
        updateAllModelHints();
    });

    const fuzzyList = document.getElementById('tm-fuzzy-list');
    document.getElementById('tm-add-fuzzy')?.addEventListener('click', () => {
        expandCollapsibleSection('tm-sec-fuzzy');
        const rows = readAllFuzzyRowsFromDom();
        rows.unshift({
            pattern: '',
            targetModel: '',
            input: '',
            output: '',
            cacheRead: '',
            cacheWrite: '',
            enabled: true,
            auto: false,
            autoPattern: '',
            sampleModel: '',
        });
        renderFuzzyModels(rows);
        setSettingsDirty(true);
    });
    fuzzyList?.addEventListener('click', event => {
        const rowEl = event.target.closest('.tm-fuzzy-row');
        if (!rowEl) {
            return;
        }
        if (event.target.closest('.tm-row-del')) {
            const rows = readAllFuzzyRowsFromDom();
            const index = rowIndex(fuzzyList, event.target);
            if (index >= 0) {
                rows.splice(index, 1);
            }
            renderFuzzyModels(rows);
            setSettingsDirty(true);
            updateAllModelHints();
            return;
        }
        if (event.target.closest('.tm-row-reset')) {
            const isAuto = rowEl.getAttribute('data-auto') === '1';
            if (isAuto) {
                const patternEl = rowEl.querySelector('.tm-in-pattern');
                if (patternEl) {
                    patternEl.value = rowEl.getAttribute('data-auto-pattern') ?? '';
                }
            }
            for (const sel of ['.tm-in-target', '.tm-in-input', '.tm-in-output', '.tm-in-cache-read', '.tm-in-cache-write']) {
                const inputEl = rowEl.querySelector(sel);
                if (inputEl) {
                    inputEl.value = '';
                }
            }
            const enabledEl = rowEl.querySelector('.tm-in-enabled');
            if (enabledEl) {
                enabledEl.checked = true;
            }
            refreshFuzzyRowPreview(rowEl);
            setSettingsDirty(true);
            updateAllModelHints();
        }
    });
    const onFuzzyEdit = event => {
        const rowEl = event.target.closest('.tm-fuzzy-row');
        if (rowEl) {
            refreshFuzzyRowPreview(rowEl);
        }
        setSettingsDirty(true);
        updateAllModelHints();
    };
    fuzzyList?.addEventListener('input', onFuzzyEdit);
    fuzzyList?.addEventListener('change', onFuzzyEdit);
}

function bindSettingsInputs() {
    const settings = getSettings();
    const markers = loadMarkers();

    const modelInput = document.getElementById('tm-set-model');
    const plotModelInput = document.getElementById('tm-set-plot-model');
    const fillModelInput = document.getElementById('tm-set-fill-model');
    const rateInput = document.getElementById('tm-set-rate');
    const modeSelect = document.getElementById('tm-set-mode');
    const plotMarkers = document.getElementById('tm-set-plot-markers');
    const fillMarkers = document.getElementById('tm-set-fill-markers');
    const fontColorInput = document.getElementById('tm-set-font-color');
    const bgColorInput = document.getElementById('tm-set-bg-color');
    const fontPicker = document.getElementById('tm-font-picker');
    const bgPicker = document.getElementById('tm-bg-picker');
    const opacityInput = document.getElementById('tm-set-opacity');
    const opacityValue = document.getElementById('tm-opacity-value');

    modelInput.value = settings.mainGenModel ?? '';
    plotModelInput.value = settings.plotModel ?? '';
    fillModelInput.value = settings.fillModel ?? '';
    rateInput.value = String(settings.rate ?? 1);
    modeSelect.value = settings.classifyMode ?? 'auto';
    plotMarkers.value = markers.plotMarkers.join('\n');
    fillMarkers.value = markers.fillMarkers.join('\n');

    const initialFont = normalizeHexColor(settings.fontColor) || DEFAULT_FONT_COLOR;
    const initialBg = normalizeHexColor(settings.bgColor) || DEFAULT_BG_COLOR;
    const initialOpacity = clampSize(Number(settings.bgOpacity ?? DEFAULT_BG_OPACITY), 0, 100);
    fontColorInput.value = initialFont;
    bgColorInput.value = initialBg;
    if (fontPicker) {
        fontPicker.value = initialFont;
    }
    if (bgPicker) {
        bgPicker.value = initialBg;
    }
    opacityInput.value = String(initialOpacity);
    opacityValue.textContent = `${opacityInput.value}%`;

    // Appearance is applied immediately and persisted on change (unlike the model
    // fields, which are a draft until 保存设置): a slider drag or hex edit then
    // survives closing/reopening the settings page and a browser reload.
    //
    // Input events are coalesced into one animation frame — writing CSS custom
    // properties on every `input` event made fast drags stutter and could leave
    // the slider behind the cursor.
    let themeFrame = 0;
    let pendingTheme = null;

    const commitTheme = () => {
        themeFrame = 0;
        const values = pendingTheme;
        pendingTheme = null;
        if (!values) {
            return;
        }
        const current = getSettings();
        if (values.fontColor !== undefined) {
            current.fontColor = values.fontColor;
        }
        if (values.bgColor !== undefined) {
            current.bgColor = values.bgColor;
        }
        if (values.bgOpacity !== undefined) {
            current.bgOpacity = values.bgOpacity;
        }
        applyThemeValues(document.getElementById(PANEL_ID), values);
        saveSettings();
    };

    const scheduleThemeCommit = (partial) => {
        pendingTheme = { ...(pendingTheme ?? {}), ...partial };
        if (themeFrame) {
            return;
        }
        if (typeof requestAnimationFrame === 'function') {
            let pending = true;
            const id = requestAnimationFrame(() => {
                pending = false;
                commitTheme();
            });
            themeFrame = pending ? id : 0;
        } else {
            themeFrame = setTimeout(commitTheme, 16);
        }
    };

    // Never overwrite the hex text input while the user is mid-edit: only apply
    // when the value parses as a valid 3/6-digit hex, and normalize on blur.
    fontColorInput.addEventListener('input', () => {
        const valid = normalizeHexColor(fontColorInput.value);
        if (!valid) {
            return;
        }
        if (fontPicker) {
            fontPicker.value = valid;
        }
        scheduleThemeCommit({ fontColor: valid });
    });
    fontColorInput.addEventListener('blur', () => {
        const valid = normalizeHexColor(fontColorInput.value) || storedTheme().fontColor;
        fontColorInput.value = valid;
        if (fontPicker) {
            fontPicker.value = valid;
        }
        scheduleThemeCommit({ fontColor: valid });
    });

    bgColorInput.addEventListener('input', () => {
        const valid = normalizeHexColor(bgColorInput.value);
        if (!valid) {
            return;
        }
        if (bgPicker) {
            bgPicker.value = valid;
        }
        scheduleThemeCommit({ bgColor: valid });
    });
    bgColorInput.addEventListener('blur', () => {
        const valid = normalizeHexColor(bgColorInput.value) || storedTheme().bgColor;
        bgColorInput.value = valid;
        if (bgPicker) {
            bgPicker.value = valid;
        }
        scheduleThemeCommit({ bgColor: valid });
    });

    fontPicker?.addEventListener('input', () => {
        const valid = normalizeHexColor(fontPicker.value) || DEFAULT_FONT_COLOR;
        fontColorInput.value = valid;
        scheduleThemeCommit({ fontColor: valid });
    });
    bgPicker?.addEventListener('input', () => {
        const valid = normalizeHexColor(bgPicker.value) || DEFAULT_BG_COLOR;
        bgColorInput.value = valid;
        scheduleThemeCommit({ bgColor: valid });
    });

    opacityInput.addEventListener('input', () => {
        const value = clampSize(Number(opacityInput.value), 0, 100);
        opacityValue.textContent = `${value}%`;
        scheduleThemeCommit({ bgOpacity: value });
    });

    document.getElementById('tm-reset-theme')?.addEventListener('click', () => {
        fontColorInput.value = DEFAULT_FONT_COLOR;
        bgColorInput.value = DEFAULT_BG_COLOR;
        if (fontPicker) {
            fontPicker.value = DEFAULT_FONT_COLOR;
        }
        if (bgPicker) {
            bgPicker.value = DEFAULT_BG_COLOR;
        }
        opacityInput.value = String(DEFAULT_BG_OPACITY);
        opacityValue.textContent = `${DEFAULT_BG_OPACITY}%`;
        const current = getSettings();
        current.fontColor = DEFAULT_FONT_COLOR;
        current.bgColor = DEFAULT_BG_COLOR;
        current.bgOpacity = DEFAULT_BG_OPACITY;
        applyPanelTheme();
        saveSettings();
        if (typeof toastr !== 'undefined') {
            toastr.success('已恢复默认外观');
        }
    });

    document.getElementById('tm-reset-layout')?.addEventListener('click', () => {
        resetPanelLayout();
        if (typeof toastr !== 'undefined') {
            toastr.success('已重置窗口位置与大小');
        }
    });

    // Draft change tracking for non-appearance settings.
    const markDraftDirty = () => {
        setSettingsDirty(true);
        updateAllModelHints();
    };
    for (const el of [modelInput, plotModelInput, fillModelInput, rateInput, plotMarkers, fillMarkers]) {
        el.addEventListener('input', markDraftDirty);
    }
    modeSelect.addEventListener('change', markDraftDirty);

    // The form is only a draft: nothing is stored or applied until 保存设置
    // is pressed, which also re-prices every request with the new models/rate.
    destroyCombos();
    combos = [modelInput, plotModelInput, fillModelInput].map(input => attachModelCombo(input, {
        getExtraModels: getDraftCustomModelNames,
        onCommit: markDraftDirty,
    }));
    bindModelListEditors(settings);
    setSettingsDirty(false);
    updateAllModelHints();

    document.getElementById('tm-save-settings')?.addEventListener('click', handleSaveSettings);
    document.getElementById('tm-update-prices')?.addEventListener('click', handleUpdatePrices);
    document.getElementById('tm-refresh')?.addEventListener('click', () => {
        rescanAuxFrames();
        refreshPanel({ force: true });
        if (typeof toastr !== 'undefined') {
            toastr.info('已重新扫描并刷新面板');
        }
    });
    document.getElementById('tm-recount')?.addEventListener('click', handleRecountChat);
    document.getElementById('tm-clear')?.addEventListener('click', handleClearChat);
    document.getElementById('tm-batch-apply')?.addEventListener('click', handleBatchFix);
}

async function handleRecountChat() {
    const button = document.getElementById('tm-recount');
    if (button?.classList.contains('disabled')) {
        return;
    }
    const prevText = button?.textContent;
    if (button) {
        button.classList.add('disabled');
        button.textContent = '统计中…';
    }
    try {
        await recomputeChat();
        refreshPanel({ force: true });
        if (typeof toastr !== 'undefined') {
            toastr.success('已完成重新统计');
        }
    } catch (error) {
        console.error('[TokenMonitor] recount failed:', error);
        if (typeof toastr !== 'undefined') {
            toastr.error('重新统计失败，请查看控制台日志');
        }
    } finally {
        if (button) {
            button.classList.remove('disabled');
            button.textContent = prevText || '重新统计';
        }
    }
}

/**
 * Wipe the chat's token data — only after the user typed the confirmation
 * phrase. Destructive and irreversible, hence the explicit confirmation.
 */
async function handleClearChat() {
    const confirmed = await confirmChatClear();
    if (!confirmed) {
        return;
    }
    visibleRequestLimit = REQUEST_PAGE_SIZE;
    editingRequestId = null;
    clearChatTokenData();
    refreshPanel({ force: true });
    if (typeof toastr !== 'undefined') {
        toastr.success('已清空当前聊天的 token 统计');
    }
}

/**
 * Ask for a typed confirmation before clearing.
 * Prefers SillyTavern's dialog system, falls back to the browser prompt.
 * @returns {Promise<boolean>} true only when the exact phrase was typed
 */
async function confirmChatClear() {
    const warning = '即将清空当前聊天的<b>全部</b> token 消耗数据（请求流水、楼层统计与汇总），<b>操作无法复原</b>。';
    const context = ctx();
    const Popup = context?.Popup;
    const POPUP_TYPE = context?.POPUP_TYPE;
    const POPUP_RESULT = context?.POPUP_RESULT;

    if (typeof Popup === 'function' && POPUP_TYPE && POPUP_RESULT) {
        try {
            const popup = new Popup(
                `${warning}<br><br>请输入「<b>${CLEAR_PHRASE}</b>」以确认：`,
                POPUP_TYPE.INPUT,
                '',
                {
                    okButton: '确认清空',
                    cancelButton: '取消',
                    placeholder: `输入「${CLEAR_PHRASE}」以确认`,
                    onClosing: (instance) => {
                        if (instance?.result !== POPUP_RESULT.AFFIRMATIVE) {
                            return true;
                        }
                        if (String(instance?.mainInput?.value ?? '').trim() === CLEAR_PHRASE) {
                            return true;
                        }
                        if (typeof toastr !== 'undefined') {
                            toastr.warning(`请准确输入「${CLEAR_PHRASE}」后再确认`);
                        }
                        return false;
                    },
                },
            );
            const value = await popup.show();
            return typeof value === 'string' && value.trim() === CLEAR_PHRASE;
        } catch (error) {
            console.warn('[TokenMonitor] popup failed, falling back to browser dialog:', error);
        }
    }

    const typed = window.prompt(
        `警告：这会清空当前聊天的全部 token 消耗数据，且无法复原。\n请输入「${CLEAR_PHRASE}」以确认：`,
        '',
    );
    return String(typed ?? '').trim() === CLEAR_PHRASE;
}

function applyClassification() {
    const settings = getSettings();
    const markers = loadMarkers();
    setMarkerConfig({
        mode: settings.classifyMode ?? 'auto',
        plotMarkers: markers.plotMarkers,
        fillMarkers: markers.fillMarkers,
    });
}

/** Persist the settings form and re-price everything with the saved values. */
function handleSaveSettings() {
    const current = getSettings();
    current.mainGenModel = document.getElementById('tm-set-model').value.trim();
    current.plotModel = document.getElementById('tm-set-plot-model').value.trim();
    current.fillModel = document.getElementById('tm-set-fill-model').value.trim();
    current.rate = Number(document.getElementById('tm-set-rate').value) || 1;
    current.classifyMode = document.getElementById('tm-set-mode').value === 'markers-only' ? 'markers-only' : 'auto';
    current.fontColor = normalizeHexColor(document.getElementById('tm-set-font-color').value) || DEFAULT_FONT_COLOR;
    current.bgColor = normalizeHexColor(document.getElementById('tm-set-bg-color').value) || DEFAULT_BG_COLOR;
    current.bgOpacity = clampSize(Number(document.getElementById('tm-set-opacity').value), 0, 100);
    current.modelRedirects = readRedirectsFromDom().filter(item => item.from && item.to);
    current.customModels = readCustomModelsFromDom().filter(item => item.name);
    current.fuzzyModels = readSavedFuzzyModelsFromDom();
    saveSettings();

    saveMarkers({
        plotMarkers: parseMarkers(document.getElementById('tm-set-plot-markers').value),
        fillMarkers: parseMarkers(document.getElementById('tm-set-fill-markers').value),
    });
    applyClassification();
    applyPanelTheme();
    setSettingsDirty(false);
    refreshFuzzyListFromSettings();
    updateAllModelHints();

    // Costs are computed at display time, so a refresh re-prices every request
    // record with the just-saved models and exchange rate.
    refreshPanel({ force: true });
    if (typeof toastr !== 'undefined') {
        toastr.success('设置已保存，费用已按当前配置重新计算');
    }
}

async function handleUpdatePrices() {
    const button = document.getElementById('tm-update-prices');
    const bannerBtn = document.getElementById('tm-banner-update-prices');
    if (button?.classList.contains('disabled')) {
        return;
    }
    button?.classList.add('disabled');
    if (bannerBtn) {
        bannerBtn.disabled = true;
        bannerBtn.textContent = '更新中…';
    }
    try {
        const result = await updatePrices();
        if (result.ok) {
            if (typeof toastr !== 'undefined') {
                toastr.success(`价格库已更新（${result.count} 条）`);
            }
        } else if (typeof toastr !== 'undefined') {
            toastr.error(`价格库更新失败：${result.error}`);
        }
    } finally {
        button?.classList.remove('disabled');
        if (bannerBtn) {
            bannerBtn.disabled = false;
            bannerBtn.textContent = '立即更新';
        }
        updatePriceStatus();
        updatePriceBanner();
        if (settingsDirty) {
            refreshAllFuzzyRowPreviews();
        } else {
            refreshFuzzyListFromSettings();
        }
        updateAllModelHints();
        refreshPanel({ force: true });
    }
}

/**
 * Batch-fix one numeric field across request records.
 *
 * Old records written before the response parser was fixed can hold wrong
 * values (e.g. a constant input of 64). The real numbers are gone, but values
 * read from the provider's dashboard can be applied here — optionally only to
 * records whose current value matches.
 */
function handleBatchFix() {
    const kind = document.getElementById('tm-batch-kind').value;
    const field = document.getElementById('tm-batch-field').value;
    const matchRaw = document.getElementById('tm-batch-match').value.trim();
    const valueRaw = document.getElementById('tm-batch-value').value.trim();

    const allowed = ['input', 'output', 'cachedInput', 'cacheWriteInput'];
    if (!allowed.includes(field)) {
        return;
    }
    if (valueRaw === '') {
        if (typeof toastr !== 'undefined') {
            toastr.warning('请填写「新值」');
        }
        return;
    }

    const value = Number(valueRaw);
    if (!Number.isFinite(value) || value < 0) {
        if (typeof toastr !== 'undefined') {
            toastr.warning('「新值」必须是不小于 0 的数字');
        }
        return;
    }
    const match = matchRaw === '' ? null : Number(matchRaw);
    if (match !== null && (!Number.isFinite(match) || match < 0)) {
        if (typeof toastr !== 'undefined') {
            toastr.warning('「仅当当前值」必须是不小于 0 的数字');
        }
        return;
    }

    const updates = [];
    const rounded = Math.round(value);
    for (const entry of listRequests()) {
        const entryKind = entry.kind in KIND_META ? entry.kind : 'other';
        if (kind !== 'all' && entryKind !== kind) {
            continue;
        }
        const current = entry[field];
        if (match !== null && (current ?? null) !== match) {
            continue;
        }
        updates.push({ id: entry.id, fields: { [field]: rounded } });
    }

    const changed = patchRequestsBatch(updates);

    refreshPanel({ force: true });
    if (typeof toastr !== 'undefined') {
        if (changed > 0) {
            toastr.success(`已修正 ${changed} 条记录`);
        } else {
            toastr.warning('没有匹配的记录');
        }
    }
}

function updatePriceBanner() {
    const banner = document.getElementById('tm-price-banner');
    if (!banner) {
        return;
    }
    banner.classList.toggle('tm-hidden', getPriceMeta().count > 0);
}

function updatePriceStatus() {
    const element = document.getElementById('tm-price-status');
    if (!element) {
        return;
    }
    const meta = getPriceMeta();
    if (!meta.count) {
        element.textContent = '未加载价格库';
        return;
    }
    const time = meta.updatedAt ? new Date(meta.updatedAt).toLocaleString() : '未知时间';
    element.textContent = `已加载 ${meta.count} 条 · ${time}`;
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

function formatRequestTime(ts) {
    const date = new Date(Number(ts) || 0);
    if (Number.isNaN(date.getTime())) {
        return '—';
    }
    return date.toLocaleTimeString([], { hour12: false });
}

function sumTokens(entries) {
    const totals = { calls: 0, input: 0, output: 0, cached: 0, cacheWrite: 0 };
    for (const entry of entries) {
        totals.calls += 1;
        totals.input += entry.input ?? 0;
        totals.output += entry.output ?? 0;
        totals.cached += entry.cachedInput ?? 0;
        totals.cacheWrite += entry.cacheWriteInput ?? 0;
    }
    return totals;
}

function formatCacheRate(cached, input) {
    const total = Number(input);
    const hit = Number(cached);
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(hit)) {
        return '—';
    }
    return `${Math.min(100, (hit / total) * 100).toFixed(1)}%`;
}

/** Per-token price → human readable "$x.xx / 百万 token". */
function formatRatePerMillion(perToken) {
    if (!Number.isFinite(perToken)) {
        return null;
    }
    const perMillion = perToken * 1e6;
    let text = perMillion.toFixed(4).replace(/\.?0+$/, '');
    if (!text) {
        text = '0';
    }
    return `$${text} / 百万 token`;
}

/** Tooltip for the per-request model name: the rates actually used to bill it. */
function modelPriceTooltip(priced) {
    const price = priced.price ?? {};
    const cacheRead = Number.isFinite(price.cacheReadCost)
        ? formatRatePerMillion(price.cacheReadCost)
        : '同输入价';
    const cacheWrite = Number.isFinite(price.cacheWriteCost)
        ? formatRatePerMillion(price.cacheWriteCost)
        : '同输入价';

    const lines = [`模型：${priced.pricingModel || '—'}`];
    if (priced.redirectedFrom) {
        lines.push(`（已从 ${priced.redirectedFrom} 重定向）`);
    }
    if (priced.fuzzyPattern) {
        lines.push(`（模糊规则：${priced.fuzzyPattern}${priced.hasFuzzyOverride ? ' · 含手动覆盖' : ' · 自动匹配'}）`);
    }
    lines.push(`输入：${formatRatePerMillion(price.inputCost) ?? '—'}`);
    lines.push(`输出：${formatRatePerMillion(price.outputCost) ?? '—'}`);
    lines.push(`缓存读：${cacheRead}`);
    lines.push(`缓存写：${cacheWrite}`);
    return lines.join('\n');
}

function cacheHitRatio(cached, input) {
    const total = Number(input);
    const hit = Number(cached);
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(hit) || hit <= 0) {
        return 0;
    }
    return Math.min(100, (hit / total) * 100);
}

function metricsHtml(totals) {
    const ratio = cacheHitRatio(totals.cached, totals.input);
    const cachedClass = totals.cached > 0 ? ' tm-metric-cache' : ' tm-metric-dim';
    const rateClass = ratio >= 50 ? ' tm-metric-good' : (ratio > 0 ? ' tm-metric-cache' : ' tm-metric-dim');
    const write = totals.cacheWrite > 0
        ? `<span class="tm-metric tm-metric-write" title="缓存写入"><span class="tm-k">缓写</span><b>${formatNumber(totals.cacheWrite)}</b></span>`
        : '';
    return `
        <span class="tm-metric" title="输入 token"><span class="tm-k">入</span><b>${formatNumber(totals.input)}</b></span>
        <span class="tm-metric" title="输出 token"><span class="tm-k">出</span><b>${formatNumber(totals.output)}</b></span>
        <span class="tm-metric${cachedClass}" title="缓存命中 token"><span class="tm-k">缓读</span><b>${formatNumber(totals.cached)}</b></span>
        ${write}
        <span class="tm-metric${rateClass}" title="缓存命中率"><span class="tm-k">命中</span><b>${formatCacheRate(totals.cached, totals.input)}</b></span>`;
}

/** 合计条：主生成 + 剧情推进 + 填表 + 其他的总和，常驻显示（两行紧凑 KPI + 命中率细条）。 */
function renderTotal(entries, pricedById, rate) {
    const container = document.getElementById('tm-total');
    if (!container) {
        return;
    }

    const totals = sumTokens(entries);
    const priced = sumRecordsCost(entries, pricedById);
    const costText = priced.cost === null ? '—' : formatCost(priced.cost, rate);
    const ratio = cacheHitRatio(totals.cached, totals.input);
    const warn = priced.unknownCount > 0
        ? `<span class="tm-unpriced-warn" title="有 ${priced.unknownCount} 条非零请求未匹配到模型费率，未计入总花费">${priced.unknownCount}条未计价</span>`
        : '';

    container.innerHTML = `
        <div class="tm-total-card">
            <div class="tm-total-top">
                <div class="tm-total-primary">
                    <span class="tm-total-cost">${costText}</span>
                    ${warn}
                </div>
                <div class="tm-total-meta">
                    <span><b>${totals.calls}</b> 次</span>
                    <span class="tm-sep">·</span>
                    <span><b>${formatNumber(totals.input + totals.output)}</b> tok</span>
                </div>
            </div>
            <div class="tm-metrics tm-total-metrics">${metricsHtml(totals)}</div>
            <div class="tm-cache-bar" title="总缓存命中率 ${formatCacheRate(totals.cached, totals.input)}"><div class="tm-cache-bar-fill" style="width:${ratio.toFixed(1)}%"></div></div>
        </div>`;
}

/** 分类区：各类的总和，渲染进「分类」标签页；点击卡片可跳转筛选对应流水。 */
function renderCategories(entries, pricedById, rate) {
    const container = document.getElementById('tm-cats');
    if (!container) {
        return;
    }

    container.innerHTML = KIND_ORDER.map(kind => {
        const own = entries.filter(entry => (entry.kind in KIND_META ? entry.kind : 'other') === kind);
        const totals = sumTokens(own);
        const priced = sumRecordsCost(own, pricedById);
        const costText = priced.cost === null ? '—' : formatCost(priced.cost, rate);
        const meta = KIND_META[kind];
        const ratio = cacheHitRatio(totals.cached, totals.input);
        const warn = priced.unknownCount > 0
            ? `<span class="tm-cat-warn" title="有 ${priced.unknownCount} 条请求未匹配到模型费率">${priced.unknownCount}条未计价</span>`
            : '';
        return `
            <div class="tm-cat-card tm-accent-${kind}" data-kind="${kind}" title="点击查看「${meta.label}」流水">
                <div class="tm-cat-head">
                    <span class="tm-cat-name"><span class="tm-dot tm-dot-${kind}"></span>${meta.label}</span>
                    <span class="tm-cat-cost">${costText}</span>
                </div>
                <div class="tm-cat-sub">
                    <span><b>${totals.calls}</b> 次 · <b>${formatNumber(totals.input + totals.output)}</b> tok</span>
                    ${warn}
                </div>
                <div class="tm-metrics tm-metrics-mini">${metricsHtml(totals)}</div>
                <div class="tm-cache-bar"><div class="tm-cache-bar-fill" style="width:${ratio.toFixed(1)}%"></div></div>
            </div>`;
    }).join('');
}

/**
 * 筛选 chips：全部 + 四种类型，显示各类请求数。点击筛选流水，点击激活项或
 * 「全部」取消。
 */
function renderFilters(entries, settings) {
    const container = document.getElementById('tm-filters');
    if (!container) {
        return;
    }

    const counts = { all: entries.length };
    for (const kind of KIND_ORDER) {
        counts[kind] = 0;
    }
    for (const entry of entries) {
        const kind = entry.kind in KIND_META ? entry.kind : 'other';
        counts[kind] += 1;
    }

    const chip = (kind, label, count) => {
        const isActive = kind === 'all' ? !settings.requestFilter : settings.requestFilter === kind;
        const dot = kind === 'all' ? '' : `<span class="tm-dot tm-dot-${kind}"></span>`;
        return `<button type="button" class="tm-filter-chip tm-chip-${kind}${isActive ? ' tm-active' : ''}" data-kind="${kind}">`
            + `${dot}<span class="tm-filter-label">${label}</span>`
            + `<span class="tm-filter-count">${count}</span></button>`;
    };

    container.innerHTML = [
        chip('all', '全部', counts.all),
        ...KIND_ORDER.map(kind => chip(kind, KIND_META[kind].short, counts[kind])),
    ].join('');
}

function updateFilterStatus(filter, filteredEntries, pricedById, rate) {
    const element = document.getElementById('tm-filter-status');
    if (!element) {
        return;
    }
    if (!filter || !(filter in KIND_META)) {
        element.classList.add('tm-hidden');
        element.innerHTML = '';
        return;
    }
    const meta = KIND_META[filter];
    const totals = sumTokens(filteredEntries);
    const priced = sumRecordsCost(filteredEntries, pricedById);
    const costText = priced.cost === null ? '—' : formatCost(priced.cost, rate);
    element.classList.remove('tm-hidden');
    element.innerHTML = `<span class="tm-filter-status-text"><span class="tm-dot tm-dot-${filter}"></span><b>${meta.label}</b> · ${filteredEntries.length} 条 · ${formatNumber(totals.input + totals.output)} tok · <b>${costText}</b></span>`
        + '<button type="button" class="tm-filter-clear" title="清除筛选">清除</button>';
}

function buildRequestEditorHtml(entry) {
    const kind = entry.kind in KIND_META ? entry.kind : 'other';
    const kindOptions = KIND_ORDER.map(key => (
        `<option value="${key}"${key === kind ? ' selected' : ''}>${KIND_META[key].label}</option>`
    )).join('');

    return `
        <div class="tm-request-editor">
            <label class="tm-edit-field">分类
                <select class="text_pole tm-edit-kind">${kindOptions}</select>
            </label>
            <label class="tm-edit-field">模型名
                <input class="text_pole tm-edit-model" type="text" placeholder="留空 = 未知" value="${escapeHtml(entry.model || '')}" spellcheck="false">
            </label>
            <label class="tm-edit-field">输入
                <input class="text_pole tm-edit-input" type="number" min="0" step="1" placeholder="未知" value="${entry.input ?? ''}">
            </label>
            <label class="tm-edit-field">输出
                <input class="text_pole tm-edit-output" type="number" min="0" step="1" placeholder="未知" value="${entry.output ?? ''}">
            </label>
            <label class="tm-edit-field">缓存命中
                <input class="text_pole tm-edit-cached" type="number" min="0" step="1" value="${entry.cachedInput ?? 0}">
            </label>
            <label class="tm-edit-field">缓存写入
                <input class="text_pole tm-edit-cache-write" type="number" min="0" step="1" value="${entry.cacheWriteInput ?? 0}">
            </label>
            <div class="tm-edit-actions">
                <button type="button" class="tm-edit-btn tm-edit-del" data-action="edit-delete" title="删除这条请求记录">删除</button>
                <span class="tm-edit-hint">留空 = 未知</span>
                <button type="button" class="tm-edit-btn" data-action="edit-cancel">取消</button>
                <button type="button" class="tm-edit-btn tm-edit-save" data-action="edit-save">保存</button>
            </div>
        </div>`;
}

function closeActiveRequestEditor() {
    editingRequestId = null;
    const container = document.getElementById('tm-requests');
    container?.querySelectorAll?.('.tm-request-editor').forEach(el => el.remove());
}

function openRequestEditor(card, entry) {
    closeActiveRequestEditor();
    if (!card || !entry) {
        return;
    }
    editingRequestId = entry.id;
    const wrapper = document.createElement('div');
    wrapper.innerHTML = buildRequestEditorHtml(entry).trim();
    const editor = wrapper.firstElementChild;
    if (editor) {
        card.appendChild(editor);
    }
}

/**
 * 明细区：每条 AI 请求一张卡片（含同一楼层的每次重新生成）。最新的请求/楼层
 * 显示在最上方，较旧的靠下；可按分类筛选并按页加载。每张卡片：
 * 类型 / 楼层、时间、输入、输出、缓存命中、（缓存写入）、命中率、模型、成本。
 */
function renderRequests(all, pricedById, rate, settings) {
    const container = document.getElementById('tm-requests');
    if (!container) {
        return;
    }

    const filter = settings.requestFilter;
    const entries = filter ? all.filter(entry => (entry.kind in KIND_META ? entry.kind : 'other') === filter) : all;

    updateFilterStatus(filter, entries, pricedById, rate);

    // Don't clobber the list while the user is actively typing inside an inline
    // editor; the editor save/cancel action triggers a fresh render immediately.
    if (editingRequestId !== null && typeof container.querySelector === 'function'
        && container.querySelector('.tm-request-editor:focus-within')) {
        return;
    }

    if (entries.length === 0) {
        editingRequestId = null;
        container.innerHTML = `<div class="tm-empty">${filter ? '该分类暂无请求记录' : '本聊天暂无请求记录'}</div>`;
        return;
    }

    // Re-generation labels are counted in chronological order, then the rows are
    // reversed so the newest request/floor sits at the top of the list.
    const regenCounter = new Map();
    const decorated = entries.map(entry => {
        const kind = entry.kind in KIND_META ? entry.kind : 'other';
        const floorKnown = Number.isInteger(entry.floor);
        let regen = '';
        if (kind === 'main' && floorKnown) {
            const seen = (regenCounter.get(entry.floor) ?? 0) + 1;
            regenCounter.set(entry.floor, seen);
            if (seen > 1) {
                regen = `<span class="tm-regen" title="本楼第 ${seen} 次生成">↻${seen}</span>`;
            }
        }
        return { entry, kind, floorKnown, regen };
    }).reverse();

    const visible = decorated.slice(0, visibleRequestLimit);
    const remaining = decorated.length - visible.length;

    const rows = visible.map(({ entry, kind, floorKnown, regen }) => {
        const meta = KIND_META[kind];
        const priced = pricedById.get(entry.id) ?? { found: false };
        const costText = priced.found ? formatCost(priced.cost, rate) : '—';
        const costTitle = !priced.found
            ? '未能在价格库中匹配到模型，无法计价'
            : (priced.redirectedFrom
                ? `按 ${priced.pricingModel} 计价（已从 ${priced.redirectedFrom} 重定向）`
                : (priced.source === 'captured'
                    ? (entry.model || '')
                    : `按 ${priced.pricingModel} 计价${entry.model ? `（请求模型：${entry.model}）` : ''}`));

        const floorText = floorKnown ? `#${entry.floor}` : '未归层';
        const modelText = entry.model || '—';
        const modelTitle = priced.found
            ? modelPriceTooltip(priced)
            : `${modelText}（未匹配到价格库，无法计价）`;
        const input = entry.input ?? 0;
        const cached = entry.cachedInput ?? 0;
        const cacheWrite = entry.cacheWriteInput ?? 0;
        const ratio = cacheHitRatio(cached, input);
        const cachedClass = cached > 0 ? ' tm-metric-cache' : ' tm-metric-dim';
        const rateClass = ratio >= 50 ? ' tm-metric-good' : (ratio > 0 ? ' tm-metric-cache' : ' tm-metric-dim');
        const writeHtml = cacheWrite > 0
            ? `<span class="tm-metric tm-metric-write" title="缓存写入"><span class="tm-k">缓写</span><b>${formatNumber(cacheWrite)}</b></span>`
            : '';
        const editorHtml = editingRequestId === entry.id ? buildRequestEditorHtml(entry) : '';

        return `
            <div class="tm-request tm-accent-${kind}" data-floor="${floorKnown ? entry.floor : ''}" data-id="${entry.id}">
                <div class="tm-request-head">
                    <span class="tm-request-kind">
                        <span class="tm-badge tm-badge-${kind}">${meta.short}</span>
                        <span class="tm-request-floor${floorKnown ? '' : ' tm-floor-none'}" title="${floorKnown ? `点击跳转到第 ${entry.floor} 楼` : '未能归属到具体楼层'}">${floorText}</span>${regen}
                    </span>
                    <span class="tm-request-head-right">
                        <span class="tm-request-time">${formatRequestTime(entry.ts)}</span>
                        <button type="button" class="tm-row-edit" data-action="edit" title="编辑或删除这条记录" aria-label="编辑">${ICONS.edit}</button>
                    </span>
                </div>
                <div class="tm-metrics tm-request-metrics">
                    <span class="tm-metric" title="输入 token"><span class="tm-k">入</span><b>${entry.input === null ? '—' : formatNumber(entry.input)}</b></span>
                    <span class="tm-metric" title="输出 token"><span class="tm-k">出</span><b>${entry.output === null ? '—' : formatNumber(entry.output)}</b></span>
                    <span class="tm-metric${cachedClass}" title="缓存命中 token"><span class="tm-k">缓读</span><b>${formatNumber(cached)}</b></span>
                    ${writeHtml}
                    <span class="tm-metric${rateClass}" title="缓存命中率"><span class="tm-k">命中</span><b>${formatCacheRate(cached, input)}</b></span>
                </div>
                <div class="tm-request-foot">
                    <span class="tm-request-model" title="${escapeHtml(modelTitle)}">${escapeHtml(modelText)}</span>
                    <span class="tm-request-cost${priced.found ? '' : ' tm-cost-unknown'}" title="${escapeHtml(costTitle)}">${costText}</span>
                </div>
                ${editorHtml}
            </div>`;
    });

    if (remaining > 0) {
        rows.push(`
            <div class="tm-load-more">
                <button type="button" class="tm-load-more-btn" data-action="load-more">显示更多（剩余 ${remaining} 条）</button>
                <button type="button" class="tm-load-more-btn" data-action="load-all">全部显示</button>
            </div>`);
    }

    container.innerHTML = rows.join('');
}

/**
 * Lazy-mounted record editor + pagination + click-to-scroll.
 *
 * Delegated on the list container so it survives re-renders. Clicks inside the
 * editor never trigger the floor jump.
 */
function bindRequestEvents() {
    const container = document.getElementById('tm-requests');
    if (!container) {
        return;
    }

    container.addEventListener('click', event => {
        const actionEl = event.target.closest('[data-action]');
        const action = actionEl?.dataset.action;

        if (action === 'load-more') {
            visibleRequestLimit += REQUEST_PAGE_SIZE;
            refreshPanel({ force: true });
            return;
        }
        if (action === 'load-all') {
            visibleRequestLimit = Number.MAX_SAFE_INTEGER;
            refreshPanel({ force: true });
            return;
        }

        const card = event.target.closest('.tm-request');
        if (!card) {
            return;
        }

        if (action === 'edit') {
            const id = Number(card.getAttribute('data-id'));
            if (editingRequestId === id) {
                closeActiveRequestEditor();
            } else {
                const entry = latestEntriesById.get(id) ?? listRequests().find(item => item.id === id);
                openRequestEditor(card, entry);
            }
            event.stopPropagation();
            return;
        }

        if (action === 'edit-cancel') {
            closeActiveRequestEditor();
            return;
        }

        if (action === 'edit-save') {
            saveRequestEdits(card);
            return;
        }

        if (action === 'edit-delete') {
            handleDeleteRequest(card, actionEl);
            return;
        }

        // don't scroll when interacting with the editor inputs
        if (event.target.closest('.tm-request-editor')) {
            return;
        }

        const floor = card.getAttribute('data-floor');
        if (floor !== '' && floor !== null) {
            scrollChatToFloor(floor);
        }
    });
}

function handleDeleteRequest(card, button) {
    const id = Number(card.getAttribute('data-id'));
    if (!Number.isFinite(id)) {
        return;
    }
    if (button.dataset.confirm !== '1') {
        button.dataset.confirm = '1';
        button.textContent = '确认删除？';
        button.classList.add('tm-edit-del-confirm');
        return;
    }
    editingRequestId = null;
    const removed = deleteRequest(id);
    refreshPanel({ force: true });
    if (removed && typeof toastr !== 'undefined') {
        toastr.success('已删除该条记录');
    }
}

function readEditedCount(input, { allowNull = false } = {}) {
    const raw = String(input?.value ?? '').trim();
    if (raw === '') {
        return allowNull ? null : 0;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0) {
        return undefined;
    }
    return Math.round(num);
}

function saveRequestEdits(card) {
    const id = Number(card.getAttribute('data-id'));
    if (!Number.isFinite(id)) {
        return;
    }

    const kind = card.querySelector('.tm-edit-kind')?.value;
    const model = String(card.querySelector('.tm-edit-model')?.value ?? '').trim();
    const input = readEditedCount(card.querySelector('.tm-edit-input'), { allowNull: true });
    const output = readEditedCount(card.querySelector('.tm-edit-output'), { allowNull: true });
    const cachedInput = readEditedCount(card.querySelector('.tm-edit-cached'));
    const cacheWriteInput = readEditedCount(card.querySelector('.tm-edit-cache-write'));

    if ([input, output, cachedInput, cacheWriteInput].some(value => value === undefined)) {
        if (typeof toastr !== 'undefined') {
            toastr.warning('请输入不小于 0 的整数');
        }
        return;
    }

    const fields = { model, input, output, cachedInput, cacheWriteInput };
    if (kind && kind in KIND_META) {
        fields.kind = kind;
    }

    editingRequestId = null;
    patchRequest(id, fields);
    refreshPanel({ force: true });
    if (typeof toastr !== 'undefined') {
        toastr.success('该条记录已更新');
    }
}

/**
 * Scroll the chat to a floor, aligning the message to the top of SillyTavern's
 * chat container (#chat).
 *
 * `element.scrollIntoView()` is deliberately avoided: it also scrolls outer
 * containers of SillyTavern's fixed layout and, with `block: 'center'`, lands in
 * the middle of the message and pushes the whole page (input box included) up,
 * leaving blank space at the bottom. Scrolling only #chat keeps the rest of the
 * layout untouched.
 */
function scrollChatToFloor(floor) {
    const target = document.querySelector(`.mes[mesid="${floor}"]`);
    if (!target) {
        return;
    }

    const chat = document.getElementById('chat');
    if (chat && chat.scrollHeight > chat.clientHeight) {
        const offset = target.getBoundingClientRect().top - chat.getBoundingClientRect().top;
        const top = Math.max(0, chat.scrollTop + offset);
        if (typeof chat.scrollTo === 'function') {
            chat.scrollTo({ top, behavior: 'smooth' });
        } else {
            chat.scrollTop = top;
        }
        return;
    }

    // Fall back to the nearest scrollable ancestor, still aligned to the top.
    let scroller = target.parentElement;
    while (scroller && scroller !== document.body) {
        const style = window.getComputedStyle(scroller);
        if (/(auto|scroll|overlay)/.test(style.overflowY) && scroller.scrollHeight > scroller.clientHeight) {
            const offset = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
            scroller.scrollTop = Math.max(0, scroller.scrollTop + offset);
            return;
        }
        scroller = scroller.parentElement;
    }
}

export function refreshPanel({ resetPage = false, force = false } = {}) {
    if (resetPage) {
        visibleRequestLimit = REQUEST_PAGE_SIZE;
        editingRequestId = null;
    }

    const panel = document.getElementById(PANEL_ID);
    if (!panel) {
        return;
    }

    // Skip expensive pricing & DOM rebuilds while the panel is hidden or
    // collapsed; opening or expanding refreshes immediately.
    if (!force && (panel.classList.contains('tm-hidden') || panel.classList.contains('tm-collapsed'))) {
        panelDirty = true;
        return;
    }

    panelDirty = false;
    const settings = getSettings();
    const rate = Number(settings.rate) || 1;
    const entries = listRequests();
    latestEntriesById = new Map(entries.map(entry => [entry.id, entry]));
    const pricedById = priceAllEntries(entries, rate, settings);

    updatePriceBanner();
    renderTotal(entries, pricedById, rate);
    if (settings.activeTab === 'summary') {
        renderCategories(entries, pricedById, rate);
    } else {
        renderFilters(entries, settings);
        renderRequests(entries, pricedById, rate, settings);
    }
    updatePriceStatus();
}

/* ------------------------------------------------------------------ *
 * Visibility
 * ------------------------------------------------------------------ */

export function setPanelVisible(visible, { persist = true } = {}) {
    let panel = document.getElementById(PANEL_ID);
    if (!panel) {
        if (!visible) {
            return;
        }
        panel = buildPanelSkeleton();
        document.body.appendChild(panel);
        applySavedPosition(panel);
        applySavedSize(panel);
        if (getSettings().collapsed) {
            panel.classList.add('tm-collapsed');
        }
        bindPanelEvents(panel);
    }

    panel.classList.toggle('tm-hidden', !visible);

    if (persist) {
        const settings = getSettings();
        settings.panelVisible = Boolean(visible);
        saveSettings();
    }
    if (visible) {
        refreshPanel();
        applySavedSize(panel);
        applySavedPosition(panel);
        fitPanelToViewport(panel);
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => fitPanelToViewport(panel));
        }
    } else {
        closeExportMenu();
    }
}

export function togglePanel() {
    const panel = document.getElementById(PANEL_ID);
    const currentlyVisible = panel ? !panel.classList.contains('tm-hidden') : Boolean(getSettings().panelVisible);
    setPanelVisible(!currentlyVisible);
}

function applySavedPosition(panel) {
    const { position } = getEffectiveSavedLayout();
    const resolved = resolveSavedPosition(position, panel);
    if (resolved) {
        panel.style.left = `${resolved.x}px`;
        panel.style.top = `${resolved.y}px`;
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
    }
}

function applySavedSize(panel) {
    const { size } = getEffectiveSavedLayout();
    if (size && Number.isFinite(size.w) && Number.isFinite(size.h)) {
        const vp = getViewportSize();
        const maxW = Math.max(200, vp.width - VIEWPORT_MARGIN * 2);
        const maxH = Math.max(160, vp.height - VIEWPORT_MARGIN * 2);
        const minW = Math.min(MIN_PANEL_WIDTH, maxW);
        const minH = Math.min(MIN_PANEL_HEIGHT, maxH);
        panel.style.width = `${Math.round(clampSize(size.w, minW, maxW))}px`;
        panel.style.height = `${Math.round(clampSize(size.h, minH, maxH))}px`;
        panel.classList.add('tm-resized');
    }
}

/* ------------------------------------------------------------------ *
 * Lifecycle
 * ------------------------------------------------------------------ */

export function mountPanel() {
    if (bound) {
        return;
    }
    bound = true;

    addMenuEntry();
    registerSlashCommand();
    applyClassification();

    for (const panel of document.querySelectorAll(`#${PANEL_ID}`)) {
        panel.remove();
    }
    const panel = buildPanelSkeleton();
    document.body.appendChild(panel);
    applySavedSize(panel);
    applySavedPosition(panel);
    if (getSettings().collapsed) {
        panel.classList.add('tm-collapsed');
    }
    bindPanelEvents(panel);

    setPanelVisible(Boolean(getSettings().panelVisible), { persist: false });
}

export function unmountPanel() {
    bound = false;
    editingRequestId = null;
    pendingImport = null;
    panelDirty = false;
    settingsDirty = false;
    latestEntriesById.clear();
    clearWindowListeners();
    unregisterSlashCommand();
    destroyCombos();
    document.getElementById(PANEL_ID)?.remove();
    document.getElementById(MENU_ID)?.remove();
    document.getElementById(FAB_ID)?.remove();
}
