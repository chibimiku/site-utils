// ==UserScript==
// @name         Pixiv Auto Like (Human-like Activity)
// @namespace    https://github.com/chibimiku/site-utils
// @version      1.19
// @description  Turns the pixiv "new works from followed users" page into a numbered contact sheet, asks a DeepSeek vision model which works are worth a like, and likes them the way a human would - once an hour. Already-liked works are skipped, max 7 per page and 3 pages, with cross-tab mutex, cooldown countdown, manual trigger and a locally stored API key. Every cycle reloads page 1 and walks the list from the top, so a tab never gets stuck on a later page. Ships structured diagnostics that write the scene to local files.
// @author       chibimiku
// @match        https://www.pixiv.net/bookmark_new_illust.php*
// @icon         https://www.pixiv.net/favicon.ico
// @updateURL    http://127.0.0.1:3080/userscripts/Pixiv-auto-like.user.js
// @downloadURL  http://127.0.0.1:3080/userscripts/Pixiv-auto-like.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @connect      api.deepseek.com
// @connect      i.pximg.net
// @connect      www.pixiv.net
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    /* =========================================================================
     * 0. Overview
     * -------------------------------------------------------------------------
     * Pipeline: wait for the work grid -> collect this page's works (visual order) ->
     *           fetch thumbnails into a numbered contact sheet -> let the DeepSeek vision
     *           model pick the numbers worth a like -> verify "already liked?" -> like
     *           each one through pixiv's own like endpoint -> next page (3 pages, 7 each).
     *
     * Safety:
     *   - The API key lives only in Tampermonkey local storage (GM_setValue). It never
     *     touches the page localStorage, never lands in the repo, never reaches the log.
     *   - The key is only sent to the Base URL from settings (default https://api.deepseek.com).
     * ========================================================================= */

    // ==================== Constants ====================
    const PREFIX = 'pll:';                 // localStorage prefix for cross-tab coordination
    const GMK = {
        settings: 'pll_settings',
        history: 'pll_liked_history',      // works this script already liked (extra guard)
        usage: 'pll_token_usage',
    };
    const LOCK_TTL = 40 * 1000;            // leader heartbeat expiry
    const RUN_TTL = 4 * 60 * 1000;         // run record expiry (refreshed across navigations)
    const RESUME_TTL = 15 * 60 * 1000;     // how long a resume point stays valid
    const TICK_MS = 1000;
    const MAX_LOG = 120;
    const PAGE1_NAV_DELAY = 1200;          // let the panel paint the "back to page 1" state first
    const WANT_RUN_TTL = 3 * 60 * 1000;    // how long a handed-over trigger stays valid
    const STALE_PAGE_MS = 5 * 60 * 1000;   // a page older than this is reloaded before a cycle

    const PAGE_NOW = (() => {
        const m = location.search.match(/[?&]p=(\d+)/);
        const n = m ? parseInt(m[1], 10) : 1;
        return Number.isFinite(n) && n > 0 ? n : 1;
    })();

    const TAB_ID = (() => {
        // sessionStorage is per-tab and survives reloads, so it identifies "this tab"
        try {
            let id = sessionStorage.getItem('pll_tab_id');
            if (!id) {
                id = 'tab-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
                sessionStorage.setItem('pll_tab_id', id);
            }
            return id;
        } catch (e) {
            return 'tab-' + Math.random().toString(36).slice(2, 10);
        }
    })();

    // ==================== Default settings ====================
    const DEFAULT_SYSTEM_PROMPT = [
        '你是一个帮 pixiv 用户「像真人一样」浏览关注流并随手点赞的助手。',
        '用户会给你一张（或几张）作品拼图截图：每件作品的缩略图左上角有一个白色圆形编号，编号与随后给出的文字清单一一对应。',
        '你的任务：挑出这位用户看完之后真的会想点赞的作品。',
        '',
        '判断原则：',
        '1. 优先有完成度的插画、角色图、有明确构图和情绪的图；',
        '2. 跳过：纯文字/排版/表格图、照片或写实三维渲染、明显未完成的草稿或线稿、纯色块与素材拼贴、截图类内容、画面大面积空白；',
        '3. 口味要有分布，不要全选同一类；宁少勿滥，不要每张都点；',
        '4. 文字清单里标记「已赞」的编号一律不能选；',
        '5. 只能选清单里真实存在的编号，不要编造；',
        '6. 理由要像人话，8 个字以内（例如「构图很用心」「表情很戳」）。',
        '',
        '只输出 JSON，不要任何解释文字，格式：',
        '{"picks":[{"i":3,"why":"构图很用心"},{"i":8,"why":"表情很戳"}],"note":"可选的整体印象"}',
    ].join('\n');

    const DEFAULT_SETTINGS = {
        apiKey: '',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-flash',
        autoEnabled: true,       // run automatically while unattended
        cooldownMin: 60,         // cooldown between runs (minutes)
        jitterMin: 5,            // extra jitter (minutes) so the timing is not robotic
        maxPages: 3,             // max pages per run
        minPicks: 3,             // suggested minimum likes per page (hint for the model)
        maxPicks: 7,             // hard cap of likes per page
        dailyCap: 120,           // daily cap for the chosen action (bookmark or like)
        skipR18: true,           // skip R18 works
        skipManga: false,        // skip manga
        likeDelayMin: 1500,      // min delay between likes (ms)
        likeDelayMax: 5000,      // max delay between likes (ms)
        notify: true,            // system notification on finish / error
        sheetCols: 4,            // contact sheet columns
        sheetRows: 3,            // contact sheet rows
        maxCells: 72,            // max works per page submitted to the model
        maxSheets: 6,            // max contact sheets per request
        thumbQuality: 0.8,       // contact sheet JPEG quality
        preference: '',          // extra taste notes from the user
        systemPrompt: DEFAULT_SYSTEM_PROMPT,
        debugUpload: true,       // upload structured diagnostics to the local collector
        debugEndpoint: 'http://127.0.0.1:8799',
        thinkingEnabled: false,  // DeepSeek thinking mode (default on server side; off here)
        maxTokens: 2048,         // output ceiling; only a cap, billing is per token generated
        likeMode: 'bookmark',    // 'bookmark' = click the card button (what this page offers), 'api' = like endpoint
    };

    // ==================== Storage helpers ====================
    function gmGet(key, def) {
        try {
            const v = GM_getValue(key, undefined);
            return v === undefined ? def : v;
        } catch (e) {
            try {
                const raw = localStorage.getItem(PREFIX + key);
                return raw === null ? def : JSON.parse(raw);
            } catch (e2) { return def; }
        }
    }
    function gmSet(key, val) {
        try { GM_setValue(key, val); } catch (e) { /* ignore */ }
    }

    const LS = {
        get(k) {
            try {
                const raw = localStorage.getItem(PREFIX + k);
                return raw ? JSON.parse(raw) : null;
            } catch (e) { return null; }
        },
        set(k, v) {
            try { localStorage.setItem(PREFIX + k, JSON.stringify(v)); } catch (e) { /* ignore */ }
        },
        del(k) {
            try { localStorage.removeItem(PREFIX + k); } catch (e) { /* ignore */ }
        },
    };
    const LSK = {
        lock: 'lock',        // { id, hb }
        run: 'run',          // { runId, owner, page, phase, startedAt, hb, liked }
        abort: 'abort',      // runId
        resume: 'resume',    // { runId, page, ts, liked:[] }
        wantRun: 'wantRun',  // { ts, kind, from, why } - a trigger handed to the fresh page-1 load
        lastRun: 'lastRun',  // timestamp
        lastResult: 'lastResult', // { ts, liked, pages, error }
        daily: 'daily',      // { date, likes }
        pos: 'panelPos',
        open: 'panelOpen',
    };

    // ==================== Settings I/O ====================
    // Saved settings always win over defaults, so changing a default in a new version
    // would never reach an existing install. Migrations fix that: they bump a value
    // only when it still equals the *previous* default (= the user never touched it),
    // and leave real user choices alone.
    const SETTINGS_VERSION = 1;
    const SETTINGS_MIGRATIONS = [
        {
            to: 1,
            note: '每日上限默认值 40 → 120',
            apply(s) {
                if (s.dailyCap === 40) { s.dailyCap = 120; return true; }
                return false;
            },
        },
    ];

    function applySettingsMigrations(s) {
        const from = Number(s.settingsVersion) || 0;
        if (from >= SETTINGS_VERSION) return [];
        const notes = [];
        for (const m of SETTINGS_MIGRATIONS) {
            if (from >= m.to) continue;
            try { if (m.apply(s)) notes.push(m.note); } catch (e) { /* ignore */ }
        }
        s.settingsVersion = SETTINGS_VERSION;
        return notes;
    }

    let pendingMigrations = [];
    let settings = Object.assign({}, DEFAULT_SETTINGS, gmGet(GMK.settings, {}) || {});
    pendingMigrations = applySettingsMigrations(settings);
    if (pendingMigrations.length) gmSet(GMK.settings, settings);

    function saveSettings(patch) {
        settings = Object.assign({}, settings, patch || {});
        settings.settingsVersion = SETTINGS_VERSION;
        gmSet(GMK.settings, settings);
    }
    // Re-read from GM storage: another tab (or an earlier page load) may have saved
    // something since this tab booted, and the panel form is auto-saved on every edit.
    function reloadSettings() {
        const stored = gmGet(GMK.settings, null);
        if (stored && typeof stored === 'object') {
            settings = Object.assign({}, DEFAULT_SETTINGS, stored);
            const notes = applySettingsMigrations(settings);
            if (notes.length) {
                gmSet(GMK.settings, settings);
                notes.forEach((n) => log('设置迁移：' + n, 'ok'));
            }
        }
        return settings;
    }
    // The panel auto-saves, but a click can land inside the debounce window: always
    // flush the form into settings right before the key is actually needed.
    function commitForm() {
        if (!UI.built || !UI.shadow) return false;
        try {
            const patch = readForm(true);
            const changed = Object.keys(patch).some((k) => patch[k] !== settings[k]);
            if (changed) {
                saveSettings(patch);
                return true;
            }
        } catch (e) { /* form not ready */ }
        return false;
    }
    // Accept the names people actually type and turn them into the official one.
    const MODEL_ALIASES = {
        flash: 'deepseek-flash',
        'v4-flash': 'deepseek-flash',
        'v41-flash': 'deepseek-flash',
        'v4.1-flash': 'deepseek-flash',
        'deepseek-flash': 'deepseek-flash',
        'deepseek-v4-flash': 'deepseek-flash',
        'deepseek-v41-flash': 'deepseek-flash',
        'deepseek-v4.1-flash': 'deepseek-flash',
        'deepseek-v4-flash-vision': 'deepseek-flash',
        'deepseek-v4-flash-vision-exp': 'deepseek-flash',
        'deepseek-v4-flash-vision-exp-': 'deepseek-flash',
    };
    function normalizeModel(name) {
        const raw = String(name == null ? '' : name).trim();
        if (!raw) return DEFAULT_SETTINGS.model;
        return MODEL_ALIASES[raw.toLowerCase().replace(/\s+/g, '')] || raw;
    }

    // ==================== Logging ====================
    // Pagination reloads the page, so both the panel log and the diagnostic buffer are
    // mirrored into sessionStorage (per tab, survives a reload) and restored on boot.
    const logs = [];
    const SESSION_LOG_KEY = 'pll_log_tail';
    const SESSION_DBG_KEY = 'pll_dbg_tail';
    let persistTimer = null;

    function schedulePersist() {
        if (persistTimer) return;
        persistTimer = setTimeout(() => {
            persistTimer = null;
            try { sessionStorage.setItem(SESSION_LOG_KEY, JSON.stringify(logs.slice(-120))); } catch (e) { /* quota */ }
            try { sessionStorage.setItem(SESSION_DBG_KEY, JSON.stringify(DBG.buffer.slice(-120))); } catch (e) { /* quota */ }
        }, 800);
    }

    function restorePersisted() {
        const SEP = '—— 翻页前的日志';
        try {
            const raw = sessionStorage.getItem(SESSION_LOG_KEY);
            const arr = raw ? JSON.parse(raw) : null;
            if (Array.isArray(arr) && arr.length) {
                // Drop separators from previous restores, otherwise they pile up on
                // every navigation (and the log grows without bound).
                const fresh = arr.filter((l) => l && l.line && l.line.indexOf(SEP) !== 0);
                if (fresh.length) {
                    logs.push({ line: SEP + '（' + fresh.length + ' 条，本页继续）——', level: 'info' });
                    for (const l of fresh) logs.push({ line: l.line, level: l.level || 'info' });
                }
            }
        } catch (e) { /* ignore */ }
        try {
            const raw2 = sessionStorage.getItem(SESSION_DBG_KEY);
            const arr2 = raw2 ? JSON.parse(raw2) : null;
            if (Array.isArray(arr2) && arr2.length) DBG.buffer = arr2.slice(-120);
        } catch (e) { /* ignore */ }
    }

    function log(msg, level) {
        const t = new Date();
        const line = '[' + t.toTimeString().slice(0, 8) + '] ' + msg;
        logs.push({ line, level: level || 'info' });
        if (logs.length > MAX_LOG) logs.shift();
        if (level === 'error') console.warn('[pixiv-auto-like]', msg);
        else console.log('[pixiv-auto-like]', msg);
        renderLog();
        schedulePersist();
    }
    const warn = (m) => log(m, 'warn');
    const err = (m) => log(m, 'error');

    // ==================== Diagnostics ====================
    // Structured events go to the local collector (servers/pixiv_debug_server.py,
    // default 127.0.0.1:8799), which writes debug/pixiv-live-like/collector/
    // {events.jsonl, latest.json, sheets/*} - a failed run can then be diagnosed by
    // reading those files. The API key never enters an event; scrub() masks it anyway.
    const DBG = {
        session: 'sess-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
        seq: 0,
        buffer: [],          // kept locally for "copy / download diagnostics"
        queue: [],           // waiting to be uploaded
        timer: null,
        uploading: false,
        okCount: 0,
        failCount: 0,
        failStreak: 0,
        backoffUntil: 0,
        lastError: '',
        lastOkAt: 0,
        sheetsSent: 0,
        runStartedAt: 0,
        collectorUp: null,   // is the collector reachable (null = not probed yet)
    };
    const DBG_MAX = 500;

    function dbgEndpoint() {
        return String(settings.debugEndpoint || DEFAULT_SETTINGS.debugEndpoint).replace(/\/+$/, '');
    }

    function dbgScrub(v, depth) {
        depth = depth || 0;
        try {
            if (v === null || v === undefined) return v;
            if (typeof v === 'string') {
                let s = v;
                const key = settings.apiKey;
                if (key && s.indexOf(key) >= 0) s = s.split(key).join('***');
                if (s.length > 4000) s = s.slice(0, 4000) + '…[截断 ' + (s.length - 4000) + ' 字]';
                return s;
            }
            if (typeof v === 'number' || typeof v === 'boolean') return v;
            if (depth > 4) return '…';
            if (Array.isArray(v)) return v.slice(0, 200).map((x) => dbgScrub(x, depth + 1));
            if (typeof v === 'object') {
                const out = {};
                let n = 0;
                for (const k of Object.keys(v)) {
                    if (n++ >= 60) { out['…'] = '字段过多已截断'; break; }
                    out[k] = dbgScrub(v[k], depth + 1);
                }
                return out;
            }
            return String(v);
        } catch (e) { return '[无法序列化]'; }
    }

    function dbg(event, data) {
        try {
            const rec = {
                t: Date.now(),
                iso: new Date().toISOString(),
                seq: ++DBG.seq,
                session: DBG.session,
                tab: TAB_ID,
                page: PAGE_NOW,
                path: location.pathname + location.search,
                event,
                data: dbgScrub(data),
            };
            DBG.buffer.push(rec);
            if (DBG.buffer.length > DBG_MAX) DBG.buffer.shift();
            if (settings.debugUpload) {
                DBG.queue.push(rec);
                if (DBG.queue.length >= 10) dbgFlush();
                else if (!DBG.timer) DBG.timer = setTimeout(() => dbgFlush(), 4000);
            }
            schedulePersist();
        } catch (e) { /* diagnostics must never break the run */ }
    }

    function dbgErr(event, e, extra) {
        dbg(event, Object.assign({
            message: (e && e.message) || String(e),
            stack: (e && e.stack) ? String(e.stack).split('\n').slice(0, 4).join(' | ') : '',
        }, extra || {}));
    }

    function dbgMaskedSettings() {
        const s = Object.assign({}, settings);
        s.apiKey = settings.apiKey ? ('（已设置，长度 ' + settings.apiKey.length + '，前缀 ' + settings.apiKey.slice(0, 3) + '）') : '（未设置）';
        if (s.systemPrompt && s.systemPrompt.length > 300) s.systemPrompt = s.systemPrompt.slice(0, 300) + '…';
        return s;
    }

    function dbgEnv() {
        let tm = '';
        try { if (typeof GM_info !== 'undefined') tm = (GM_info.scriptHandler || '?') + ' ' + (GM_info.version || '?'); } catch (e) { /* ignore */ }
        return {
            version: scriptVersion(),
            tm,
            ua: navigator.userAgent,
            viewport: window.innerWidth + 'x' + window.innerHeight,
            href: location.href,
            page: PAGE_NOW,
            title: document.title,
            leader: isLeader(),
            loggedIn: loggedIn(),
            cookies: {
                phpsessid: /(?:^|;\s*)PHPSESSID=/.test(document.cookie),
                xsrf: !!csrfToken(),
                cookieLen: (document.cookie || '').length,
            },
            csrf: csrfInfo(),
            settings: dbgMaskedSettings(),
        };
    }

    function dbgSnapshot(reason, extra) {
        dbg('snapshot', Object.assign({ reason }, dbgEnv(), extra || {}));
    }

    async function dbgFlush() {
        if (DBG.timer) { clearTimeout(DBG.timer); DBG.timer = null; }
        if (!settings.debugUpload || DBG.uploading || !DBG.queue.length) return;
        if (Date.now() < DBG.backoffUntil) {
            if (!DBG.timer) DBG.timer = setTimeout(() => dbgFlush(), 5000);
            return;
        }
        DBG.uploading = true;
        const batch = DBG.queue.splice(0, 60);
        try {
            const r = await gmRequest({
                method: 'POST',
                url: dbgEndpoint() + '/debug',
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({ session: DBG.session, tab: TAB_ID, events: batch }),
                responseType: 'text',
                timeout: 8000,
            });
            if (r.status >= 200 && r.status < 300) {
                DBG.okCount += batch.length;
                DBG.lastOkAt = Date.now();
                DBG.failStreak = 0;
                DBG.lastError = '';
            } else {
                throw new Error('HTTP ' + r.status);
            }
        } catch (e) {
            DBG.failStreak++;
            DBG.failCount += batch.length;
            DBG.lastError = (e && e.message) || String(e);
            if (DBG.failStreak === 3) log('诊断上报连续失败（' + DBG.lastError + '），已降频重试；收集服务没开可以忽略', 'warn');
            if (DBG.failStreak >= 3) DBG.backoffUntil = Date.now() + 60000;
            DBG.queue = batch.concat(DBG.queue);
            if (DBG.queue.length > 300) DBG.queue.splice(0, DBG.queue.length - 300);
        } finally {
            DBG.uploading = false;
            if (DBG.queue.length && !DBG.timer) DBG.timer = setTimeout(() => dbgFlush(), 3000);
            refreshStatus();
        }
    }

    // Store the contact sheets the model actually saw (eyeball its picks against them)
    async function dbgSheet(name, dataUrl) {
        if (!settings.debugUpload || !dataUrl) return;
        if (dataUrl.length > 4 * 1024 * 1024) { dbg('sheet.skip', { name, reason: '图片过大', chars: dataUrl.length }); return; }
        try {
            const r = await gmRequest({
                method: 'POST',
                url: dbgEndpoint() + '/sheet',
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({ session: DBG.session, tab: TAB_ID, name, dataUrl }),
                responseType: 'text',
                timeout: 20000,
            });
            if (r.status >= 200 && r.status < 300) {
                DBG.sheetsSent++;
                let file = '';
                try { file = JSON.parse(r.responseText).file || ''; } catch (e2) { /* ignore */ }
                dbg('sheet.saved', { name, file });
            } else {
                dbg('sheet.fail', { name, status: r.status });
            }
        } catch (e) {
            dbg('sheet.fail', { name, message: (e && e.message) || String(e) });
        }
    }

    function dbgBundle(reason) {
        return {
            generatedAt: new Date().toISOString(),
            reason: reason || 'manual',
            env: dbgEnv(),
            state: {
                running: state.running,
                navigating: state.navigating,
                phase: state.phase,
                page: state.page,
                runId: state.runId,
                likedThisRun: state.likedThisRun,
                lastError: state.lastError,
            },
            run: { local: LS.get(LSK.run), resume: LS.get(LSK.resume), lock: LS.get(LSK.lock), lastRun: LS.get(LSK.lastRun), lastResult: LS.get(LSK.lastResult), daily: LS.get(LSK.daily) },
            likes: { historyCount: Object.keys(likedHistory()).length, todayLikes: dailyInfo().likes, mode: settings.likeMode },
            bookmarksByScript: rememberedBookmarks(),
            upload: {
                enabled: !!settings.debugUpload,
                endpoint: dbgEndpoint(),
                ok: DBG.okCount,
                fail: DBG.failCount,
                lastError: DBG.lastError,
                lastOkAt: DBG.lastOkAt,
                sheetsSent: DBG.sheetsSent,
                queued: DBG.queue.length,
            },
            events: DBG.buffer,
            panelLog: logs.map((l) => l.line),
        };
    }

    function dbgExportText() {
        return JSON.stringify(dbgBundle('manual-export'), null, 2);
    }

    function dbgCopy() {
        const text = dbgExportText();
        try {
            if (typeof GM_setClipboard === 'function') {
                GM_setClipboard(text, 'text');
                log('诊断 JSON（' + text.length + ' 字）已复制到剪贴板，直接粘贴给 AI 即可', 'ok');
                return;
            }
        } catch (e) { /* fall back to the download below */ }
        dbgDownload();
    }

    function dbgDownload() {
        try {
            const text = dbgExportText();
            const blob = new Blob([text], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'pixiv-live-like-debug-' + stamp + '.json';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
            log('诊断 JSON 已下载（' + text.length + ' 字）', 'ok');
        } catch (e) {
            err('诊断导出失败：' + ((e && e.message) || e));
        }
    }

    async function dbgUploadNow() {
        if (!settings.debugUpload) { warn('诊断上报是关着的，先在设置里打开'); return; }
        dbgSnapshot('manual-upload');
        if (state.lastSheetUrl) dbgSheet('p' + PAGE_NOW + '-manual', state.lastSheetUrl);
        await dbgFlush();
        await dbgFlush();
        if (DBG.lastError) warn('上传后仍有失败：' + DBG.lastError);
        else log('诊断已上报（本次累计成功 ' + DBG.okCount + ' 条）', 'ok');
    }

    // ==================== Small helpers ====================
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const rand = (min, max) => min + Math.random() * (max - min);
    function fmtClock(ts) {
        const d = new Date(ts);
        return d.toTimeString().slice(0, 8);
    }
    function fmtLeft(ms) {
        if (ms <= 0) return '已到期';
        const s = Math.floor(ms / 1000);
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const ss = s % 60;
        if (h > 0) return h + ' 小时 ' + String(m).padStart(2, '0') + ' 分';
        if (m > 0) return m + ' 分 ' + String(ss).padStart(2, '0') + ' 秒';
        return ss + ' 秒';
    }
    function fmtAgo(ts) {
        if (!ts) return '从未';
        const diff = Date.now() - ts;
        if (diff < 60 * 1000) return '刚刚';
        if (diff < 3600 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
        if (diff < 24 * 3600 * 1000) return Math.floor(diff / 3600000) + ' 小时前';
        return Math.floor(diff / 86400000) + ' 天前';
    }
    function wellFormedText(value) {
        const text = String(value == null ? '' : value);
        if (typeof text.toWellFormed === 'function') return text.toWellFormed();
        return text.replace(/[\uD800-\uDFFF]/g, (unit, index) => {
            const code = unit.charCodeAt(0);
            const neighbor = text.charCodeAt(code <= 0xDBFF ? index + 1 : index - 1);
            const paired = code <= 0xDBFF ? neighbor >= 0xDC00 && neighbor <= 0xDFFF : neighbor >= 0xD800 && neighbor <= 0xDBFF;
            return paired ? unit : '\uFFFD';
        });
    }
    function stringifyModelPayload(payload) {
        // Strict JSON decoders reject lone UTF-16 surrogates, although JS
        // JSON.stringify emits them as escapes. Keep every string valid Unicode.
        return JSON.stringify(payload, (_key, value) => typeof value === 'string' ? wellFormedText(value) : value);
    }
    function truncate(s, n) {
        const points = Array.from(wellFormedText(s).replace(/\s+/g, ' ').trim());
        return points.length > n ? points.slice(0, Math.max(0, n - 1)).join('') + '…' : points.join('');
    }
    function todayStr() {
        const d = new Date();
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
    // Deterministic jitter derived from a seed, so every tab agrees on the countdown
    function seededJitter(seed, maxMin) {
        if (!maxMin || maxMin <= 0) return 0;
        let h = 2166136261;
        const s = String(seed);
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        const n = Math.abs(h) % (maxMin * 60);
        return n * 1000;
    }
    // Best-effort JSON extraction (tolerates ``` fences and surrounding prose)
    function extractJson(text) {
        if (!text) return null;
        const raw = String(text).trim();
        const tryParse = (s) => { try { return JSON.parse(s); } catch (e) { return null; } };
        let v = tryParse(raw);
        if (v) return v;
        const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
        if (fenced) {
            v = tryParse(fenced[1].trim());
            if (v) return v;
        }
        const start = raw.indexOf('{');
        const end = raw.lastIndexOf('}');
        if (start >= 0 && end > start) {
            v = tryParse(raw.slice(start, end + 1));
            if (v) return v;
        }
        return null;
    }
    // Fallback: scrape every number as a candidate index
    function extractIndicesFallback(text) {
        const out = [];
        const re = /"i"\s*:\s*(\d+)/g;
        let m;
        while ((m = re.exec(text))) out.push(parseInt(m[1], 10));
        if (out.length) return out;
        const re2 = /#(\d+)/g;
        while ((m = re2.exec(text))) out.push(parseInt(m[1], 10));
        return out;
    }

    // ==================== Daily counters / like history ====================
    function dailyInfo() {
        const d = todayStr();
        let o = LS.get(LSK.daily);
        if (!o || o.date !== d) o = { date: d, likes: 0 };
        return o;
    }
    function addDaily(n) {
        const o = dailyInfo();
        o.likes = (o.likes || 0) + n;
        LS.set(LSK.daily, o);
    }
    function likedHistory() {
        const h = gmGet(GMK.history, {}) || {};
        return h && typeof h === 'object' ? h : {};
    }
    function rememberLiked(id) {
        const h = likedHistory();
        h[id] = Date.now();
        // keep only the most recent 3000 entries
        const keys = Object.keys(h);
        if (keys.length > 3000) {
            keys.sort((a, b) => h[a] - h[b]);
            for (const k of keys.slice(0, keys.length - 3000)) delete h[k];
        }
        gmSet(GMK.history, h);
    }
    function wasLikedBefore(id) {
        return !!likedHistory()[id];
    }
    function usageInfo() {
        const d = todayStr();
        let u = gmGet(GMK.usage, null);
        if (!u || u.date !== d) u = { date: d, prompt: 0, completion: 0, calls: 0 };
        return u;
    }
    function addUsage(p, c) {
        const u = usageInfo();
        u.prompt += p || 0;
        u.completion += c || 0;
        u.calls += 1;
        gmSet(GMK.usage, u);
    }

    // ==================== Cross-tab coordination ====================
    function readLock() { return LS.get(LSK.lock); }
    function freshLock() {
        const l = readLock();
        if (!l || !l.hb) return null;
        return (Date.now() - l.hb < LOCK_TTL) ? l : null;
    }
    function isLeader() {
        const l = freshLock();
        return !!l && l.id === TAB_ID;
    }
    function claimLock(force) {
        const l = freshLock();
        if (l && l.id !== TAB_ID && !force) return false;
        LS.set(LSK.lock, { id: TAB_ID, hb: Date.now() });
        // read back to verify, lowering the odds of two tabs claiming at once
        const back = readLock();
        return !!back && back.id === TAB_ID;
    }
    function readRun() { return LS.get(LSK.run); }
    function freshRun() {
        const r = readRun();
        if (!r) return null;
        return (Date.now() - (r.hb || r.startedAt || 0) < RUN_TTL) ? r : null;
    }
    function runStatus() {
        const r = freshRun();
        if (!r) return { active: false, mine: false };
        return { active: true, mine: r.owner === TAB_ID, run: r };
    }
    function publishRun(patch) {
        const r = readRun() || {};
        const next = Object.assign({}, r, patch, { hb: Date.now() });
        LS.set(LSK.run, next);
        return next;
    }
    function clearRun() { LS.del(LSK.run); LS.del(LSK.abort); }
    function requestAbort() {
        const r = freshRun();
        if (r) LS.set(LSK.abort, r.runId);
    }
    function abortRequested(runId) {
        return LS.get(LSK.abort) === runId;
    }

    // ==================== Run state (this tab) ====================
    const state = {
        running: false,
        navigating: false,
        phase: '空闲',
        runId: null,
        page: PAGE_NOW,
        likedThisRun: 0,
        likedThisPage: 0,
        picksTotal: 0,
        lastSheetUrl: null,
        lastError: '',
    };

    // ==================== Panel UI ====================
    const UI = {
        root: null,
        shadow: null,
        els: {},
        built: false,
    };

    const PANEL_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap {
      position: fixed; right: 14px; bottom: 14px; width: 344px; z-index: 2147483000;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      font-size: 12px; line-height: 1.5; color: #e9e9f2;
      background: rgba(24,24,30,.96); border: 1px solid #3a3a48; border-radius: 10px;
      box-shadow: 0 10px 30px rgba(0,0,0,.45); overflow: hidden;
    }
    .wrap.collapsed .body, .wrap.collapsed .foot { display: none; }
    .head {
      display: flex; align-items: center; gap: 6px; padding: 8px 10px; cursor: move;
      background: linear-gradient(90deg, #2a2a38, #34344a); user-select: none;
    }
    .head .title { font-weight: 700; font-size: 13px; flex: 1; }
    .head .ver { font-weight: 400; font-size: 11px; color: #98a2b3; }
    .head .mini { display: none; font-size: 11px; color: #fbbf24; max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .wrap.collapsed .head .mini { display: inline-block; }
    .head .dot { width: 8px; height: 8px; border-radius: 50%; background: #6b7280; }
    .head .dot.leader { background: #22c55e; }
    .head .dot.running { background: #f59e0b; animation: pulse 1s infinite; }
    @keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: .3 } }
    .head button {
      all: unset; cursor: pointer; padding: 0 6px; color: #cbd5e1; font-size: 13px;
      border-radius: 4px; line-height: 18px;
    }
    .head button:hover { background: #4b4b63; color: #fff; }
    .body { padding: 8px 10px; max-height: 62vh; overflow-y: auto; }
    .row { display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; }
    .row .k { color: #98a2b3; flex: none; }
    .row .v { text-align: right; word-break: break-all; }
    .v.good { color: #4ade80; } .v.warn { color: #fbbf24; } .v.bad { color: #f87171; }
    .btns { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 4px; }
    .btns button {
      all: unset; cursor: pointer; padding: 5px 9px; border-radius: 6px;
      background: #3a3a4e; color: #e9e9f2; border: 1px solid #4c4c63; font-size: 12px;
    }
    .btns button:hover { background: #4a4a63; }
    .btns button.primary { background: #ff5a8a; border-color: #ff5a8a; color: #fff; font-weight: 700; }
    .btns button.primary:hover { background: #ff729b; }
    .btns button:disabled { opacity: .45; cursor: not-allowed; }
    .sect { margin-top: 8px; border-top: 1px solid #33333f; padding-top: 8px; }
    .sect > summary { cursor: pointer; color: #cbd5e1; font-weight: 700; }
    label.f { display: block; margin: 6px 0; }
    label.f span { display: block; color: #98a2b3; margin-bottom: 3px; }
    input[type=text], input[type=password], input[type=number], textarea {
      display: block; box-sizing: border-box; width: 100%; margin: 0;
      padding: 5px 7px; background: #16161d; color: #e9e9f2;
      border: 1px solid #44445a; border-radius: 6px; font-size: 12px;
      font-family: inherit; line-height: 1.4; outline: none;
      pointer-events: auto; user-select: text; -webkit-user-select: text;
    }
    /* Native appearance on purpose: unset-ing everything on a <select> breaks the
       dropdown in Firefox, which is why the panel felt "uneditable". */
    select {
      display: block; box-sizing: border-box; width: 100%; margin: 0;
      padding: 4px 6px; background: #16161d; color: #e9e9f2;
      border: 1px solid #44445a; border-radius: 6px; font-size: 12px;
      font-family: inherit; pointer-events: auto;
    }
    input:focus, textarea:focus, select:focus { border-color: #ff5a8a; }
    input[type=checkbox] { accent-color: #ff5a8a; }
    textarea { min-height: 56px; resize: vertical; white-space: pre-wrap; }
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .hint { color: #7d8797; font-size: 11px; margin: 4px 0 0; }
    .log {
      white-space: pre-wrap; word-break: break-all; background: #12121a; border: 1px solid #33333f;
      border-radius: 6px; padding: 5px 6px; max-height: 132px; overflow-y: auto; color: #b9c0cc;
      font-family: ui-monospace, Consolas, monospace; font-size: 11px;
    }
    .log .warn { color: #fbbf24; } .log .error { color: #f87171; } .log .ok { color: #4ade80; }
    .preview { margin-top: 6px; }
    .preview img { width: 100%; border-radius: 6px; border: 1px solid #33333f; cursor: zoom-in; display: block; }
    .foot { padding: 6px 10px; color: #7d8797; font-size: 11px; border-top: 1px solid #33333f; }
    `;

    // Keep the whole panel inside the viewport. A 344px panel always fits on a normal
    // screen, and this is what stops it from being dragged half off-screen (which made
    // the settings look uneditable).
    function clampToViewport(left, top) {
        const w = (UI.wrap && UI.wrap.offsetWidth) || 344;
        const h = (UI.wrap && UI.wrap.offsetHeight) || 60;
        const maxLeft = Math.max(0, window.innerWidth - w);
        const maxTop = Math.max(0, window.innerHeight - Math.min(h, 140));
        const l = Number.isFinite(left) ? left : 0;
        const t = Number.isFinite(top) ? top : 0;
        return {
            left: Math.min(Math.max(0, l), maxLeft),
            top: Math.min(Math.max(0, t), maxTop),
        };
    }

    function applyPos(left, top) {
        const wrap = UI.wrap;
        if (!wrap) return;
        wrap.style.left = Math.round(left) + 'px';
        wrap.style.top = Math.round(top) + 'px';
        wrap.style.right = 'auto';
        wrap.style.bottom = 'auto';
    }

    // Escape hatch: also reachable from the Tampermonkey menu, in case the panel ever
    // ends up somewhere awkward.
    function resetPanelPos() {
        LS.del(LSK.pos);
        const wrap = UI.wrap;
        if (wrap) {
            wrap.style.left = '';
            wrap.style.top = '';
            wrap.style.right = '';
            wrap.style.bottom = '';
        }
        log('面板位置已重置（回到右下角）', 'ok');
    }

    function buildUI() {
        if (UI.built) return;
        const host = document.createElement('div');
        host.id = 'pll-panel-host';
        host.style.cssText = 'all:initial;position:static;';
        UI.root = host;
        const sh = host.attachShadow({ mode: 'open' });
        UI.shadow = sh;
        const style = document.createElement('style');
        style.textContent = PANEL_CSS;
        sh.appendChild(style);

        const wrap = document.createElement('div');
        wrap.className = 'wrap';
        wrap.innerHTML = `
          <div class="head">
            <span class="dot"></span>
            <span class="title">Pixiv 活人感活动 <span class="ver" data-f="ver"></span></span>
            <span class="mini" data-f="mini"></span>
            <button data-act="test" title="测试 API 连通性">🧪</button>
            <button data-act="collapse" title="折叠/展开">—</button>
          </div>
          <div class="body">
            <div class="row"><span class="k">角色</span><span class="v" data-f="role">—</span></div>
            <div class="row"><span class="k">状态</span><span class="v" data-f="phase">空闲</span></div>
            <div class="row"><span class="k">上次活动</span><span class="v" data-f="last">从未</span></div>
            <div class="row"><span class="k">下次自动</span><span class="v" data-f="next">—</span></div>
            <div class="row"><span class="k">冷却剩余</span><span class="v" data-f="cool">—</span></div>
            <div class="row"><span class="k" data-f="dailyLabel">今日已赞</span><span class="v" data-f="daily">0</span></div>
            <div class="row"><span class="k">页面状态</span><span class="v" data-f="page">前台</span></div>
            <div class="row"><span class="k">今日 Token</span><span class="v" data-f="usage">0</span></div>
            <div class="row"><span class="k">API Key</span><span class="v" data-f="key">未设置</span></div>
            <div class="row"><span class="k">诊断上报</span><span class="v" data-f="dbg">—</span></div>
            <div class="btns">
              <button class="primary" data-act="run">立即触发</button>
              <button data-act="stop">停止</button>
              <button data-act="sheet">仅生成拼图</button>
              <button data-act="clear">清日志</button>
            </div>
            <div class="btns">
              <button data-act="dbgCopy">复制诊断</button>
              <button data-act="dbgDown">下载诊断</button>
              <button data-act="dbgPush">立即上传</button>
              <button data-act="dbgProbe">DOM 探测</button>
              <button data-act="likeCheck">点赞自检</button>
              <button data-act="stateSample">抓状态样本</button>
              <button data-act="undoBm">撤销脚本收藏</button>
            </div>
            <div class="preview" data-f="preview" style="display:none">
              <img alt="拼图预览">
              <div class="hint">点击图片在新标签页放大查看（仅本地，不会上传到别处）</div>
            </div>
            <details class="sect" data-f="settings">
              <summary>设置</summary>
              <label class="f"><span>DeepSeek API Key（只存本机 Tampermonkey 存储）</span>
                <input type="password" data-s="apiKey" placeholder="sk-...">
              </label>
              <div class="hint">申请地址：platform.deepseek.com → API keys。Key 不会写进仓库、不会存进网页 localStorage。</div>
              <div class="grid2">
                <label class="f"><span>Base URL</span><input type="text" data-s="baseUrl"></label>
                <label class="f"><span>模型</span><input type="text" data-s="model"></label>
              </div>
              <div class="hint">官方模型名就叫 <b>deepseek-flash</b>，它已经是 DeepSeek-V4.1-Flash；填
                v4.1-flash / v41-flash / deepseek-v4-flash-vision-exp 这类写法会自动归一成 deepseek-flash。
                设置改动会自动保存，不用点按钮。</div>
              <label class="f"><span>动作</span>
                <select data-s="likeMode">
                  <option value="bookmark">收藏（ブックマーク，点页面上那个按钮）</option>
                  <option value="api">点赞（いいね，走点赞接口）</option>
                </select>
              </label>
              <div class="hint">这两个在 pixiv 上是两件事：收藏进你的收藏夹、可打标签（bookmarkCount），
                点赞是心形计数（likeCount）。列表卡片上那个心形按钮其实是<b>收藏</b>按钮（pixiv 自己的属性就叫
                bookmark_button，点它改的是 bookmarkData），所以「收藏」= 点那个按钮、「点赞」= 走接口。
                收藏会长期留在收藏夹，建议把「每页最多」调小一点（比如 3~5）。选错了可以用面板的
                「撤销脚本收藏」批量取消。</div>
              <label class="f" style="display:flex;gap:6px;align-items:center">
                <input type="checkbox" data-s="thinkingEnabled"><span style="margin:0">思考模式（更慢更贵，默认关）</span>
              </label>
              <label class="f"><span>输出上限 max_tokens</span><input type="number" min="256" max="32768" data-s="maxTokens"></label>
              <div class="hint">只是上限，按实际生成长度计费，给足余量不花钱。完整答案约 250~400 tokens，
                默认 2048 留了冗余；一旦被截断脚本会记一条 llm.truncated 并自动加倍重试一次。
                开启思考模式时下限自动抬到 8192（思维链也算在输出里）。</div>
              <div class="grid2">
                <label class="f"><span>冷却（分钟）</span><input type="number" min="1" data-s="cooldownMin"></label>
                <label class="f"><span>抖动（分钟）</span><input type="number" min="0" data-s="jitterMin"></label>
              </div>
              <div class="grid2">
                <label class="f"><span>最多页数</span><input type="number" min="1" max="10" data-s="maxPages"></label>
                <label class="f"><span>每页最多（收藏/点赞）</span><input type="number" min="1" max="20" data-s="maxPicks"></label>
              </div>
              <div class="grid2">
                <label class="f"><span>每页最少</span><input type="number" min="0" max="20" data-s="minPicks"></label>
                <label class="f"><span>每日上限（收藏/点赞）</span><input type="number" min="1" max="2000" data-s="dailyCap"></label>
              </div>
              <label class="f"><span>点赞间隔（毫秒，最小 / 最大）</span>
                <span class="grid2">
                  <input type="number" min="200" data-s="likeDelayMin">
                  <input type="number" min="200" data-s="likeDelayMax">
                </span>
              </label>
              <div class="grid2">
                <label class="f"><span>拼图列数</span><input type="number" min="1" max="8" data-s="sheetCols"></label>
                <label class="f"><span>拼图行数</span><input type="number" min="1" max="8" data-s="sheetRows"></label>
              </div>
              <div class="grid2">
                <label class="f"><span>单页最多判断</span><input type="number" min="4" max="120" data-s="maxCells"></label>
                <label class="f"><span>单次最多拼图</span><input type="number" min="1" max="20" data-s="maxSheets"></label>
              </div>
              <label class="f"><span>口味补充（会拼进提示词）</span>
                <textarea data-s="preference" placeholder="例：偏好明日方舟/原创角色，跳过 AI 味很重的图，不喜欢大眼萌系"></textarea>
              </label>
              <label class="f" style="display:flex;gap:6px;align-items:center">
                <input type="checkbox" data-s="autoEnabled"><span style="margin:0">挂机自动触发</span>
              </label>
              <label class="f" style="display:flex;gap:6px;align-items:center">
                <input type="checkbox" data-s="skipR18"><span style="margin:0">跳过 R18</span>
              </label>
              <label class="f" style="display:flex;gap:6px;align-items:center">
                <input type="checkbox" data-s="skipManga"><span style="margin:0">跳过漫画</span>
              </label>
              <label class="f" style="display:flex;gap:6px;align-items:center">
                <input type="checkbox" data-s="notify"><span style="margin:0">完成后系统通知</span>
              </label>
              <label class="f" style="display:flex;gap:6px;align-items:center">
                <input type="checkbox" data-s="debugUpload"><span style="margin:0">诊断上报到本地收集服务</span>
              </label>
              <label class="f"><span>诊断服务地址</span><input type="text" data-s="debugEndpoint"></label>
              <div class="hint">事件写进 debug/pixiv-live-like/collector/（events.jsonl 事件流、latest.json 快照、sheets/ 拼图）。
                服务没开不影响使用；开了以后日志、现场信息、模型输入输出都能直接从文件读出来排查。</div>
              <details class="sect">
                <summary>高级：系统提示词</summary>
                <label class="f"><textarea data-s="systemPrompt" style="min-height:150px"></textarea></label>
              </details>
              <div class="btns">
                <button class="primary" data-act="save">保存设置</button>
                <button data-act="reset">恢复默认</button>
              </div>
              <div class="hint">面板：拖标题栏可移动（会自动保持在屏幕内），点标题栏的「—」折叠/展开。
                位置不对时用油猴菜单的「重置面板位置」拉回右下角。</div>
            </details>
            <details class="sect" open>
              <summary>日志</summary>
              <div class="log" data-f="log"></div>
            </details>
          </div>
          <div class="foot">编号拼图 → DeepSeek 视觉模型 → 官方点赞接口 · 多标签页自动互斥</div>
        `;
        sh.appendChild(wrap);

        // cached elements
        UI.wrap = wrap;
        sh.querySelectorAll('[data-f]').forEach((el) => { UI.els[el.getAttribute('data-f')] = el; });
        UI.logEl = sh.querySelector('[data-f="log"]');
        UI.els.log = UI.logEl;
        UI.preview = sh.querySelector('[data-f="preview"]');
        UI.previewImg = UI.preview.querySelector('img');
        UI.dot = sh.querySelector('.dot');
        UI.headDot = UI.dot;

        // collapsed state, and the running version in the header
        if (gmGet('pll_panel_collapsed', false)) wrap.classList.add('collapsed');
        const verEl = sh.querySelector('[data-f="ver"]');
        if (verEl) verEl.textContent = 'v' + scriptVersion();
        const collapseBtn = sh.querySelector('[data-act="collapse"]');
        collapseBtn.addEventListener('click', () => {
            // Keep the panel's BOTTOM edge fixed while collapsing/expanding, so the
            // title bar ends up at the bottom of the space the panel occupied. Only
            // needed once the panel is top-anchored (i.e. after it has been dragged).
            const before = wrap.getBoundingClientRect();
            wrap.classList.toggle('collapsed');
            const after = wrap.getBoundingClientRect();
            if (wrap.style.top) {
                const p = clampToViewport(
                    parseFloat(wrap.style.left) || 0,
                    (parseFloat(wrap.style.top) || 0) + (before.bottom - after.bottom)
                );
                applyPos(p.left, p.top);
            }
            gmSet('pll_panel_collapsed', wrap.classList.contains('collapsed'));
        });

        // dragging - always keep the whole panel inside the viewport, otherwise it can
        // be dragged half off-screen and the settings become unreachable
        const head = sh.querySelector('.head');
        const saved = LS.get(LSK.pos);
        if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
            const p = clampToViewport(saved.left, saved.top);
            applyPos(p.left, p.top);
        }
        let drag = null;
        head.addEventListener('pointerdown', (e) => {
            if (e.target.tagName === 'BUTTON') return;
            const r = wrap.getBoundingClientRect();
            drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
            head.setPointerCapture(e.pointerId);
        });
        head.addEventListener('pointermove', (e) => {
            if (!drag) return;
            const p = clampToViewport(e.clientX - drag.dx, e.clientY - drag.dy);
            applyPos(p.left, p.top);
        });
        head.addEventListener('pointerup', () => {
            if (!drag) return;
            drag = null;
            const r = wrap.getBoundingClientRect();
            LS.set(LSK.pos, { left: Math.round(r.left), top: Math.round(r.top) });
        });
        // a window that shrank (or a saved position from a bigger screen) must not
        // leave the panel outside the viewport
        window.addEventListener('resize', () => {
            if (!wrap.style.top) return;
            const p = clampToViewport(parseFloat(wrap.style.left) || 0, parseFloat(wrap.style.top) || 0);
            applyPos(p.left, p.top);
        });

        // click the preview to open it full size
        UI.previewImg.addEventListener('click', () => {
            if (state.lastSheetUrl) window.open(state.lastSheetUrl, '_blank');
        });

        // buttons
        sh.querySelector('[data-act="run"]').addEventListener('click', () => manualTrigger());
        sh.querySelector('[data-act="stop"]').addEventListener('click', () => {
            if (!state.running) { log('当前没有进行中的活动'); return; }
            requestAbort();
            warn('已请求停止，将在当前步骤结束后停下');
        });
        sh.querySelector('[data-act="sheet"]').addEventListener('click', () => debugSheetOnly());
        sh.querySelector('[data-act="clear"]').addEventListener('click', () => { logs.length = 0; renderLog(); });
        sh.querySelector('[data-act="dbgCopy"]').addEventListener('click', () => dbgCopy());
        sh.querySelector('[data-act="dbgDown"]').addEventListener('click', () => dbgDownload());
        sh.querySelector('[data-act="dbgPush"]').addEventListener('click', () => dbgUploadNow());
        sh.querySelector('[data-act="likeCheck"]').addEventListener('click', () => likeSelfCheck());
        sh.querySelector('[data-act="stateSample"]').addEventListener('click', () => captureStateSamples(6));
        sh.querySelector('[data-act="undoBm"]').addEventListener('click', () => undoScriptBookmarks());
        sh.querySelector('[data-act="dbgProbe"]').addEventListener('click', () => {
            const probe = domProbe();
            log('DOM 探测：锚点 ' + probe.anchorCount + ' 个 · 图片 ' + probe.imgCount
                + ' 个 · 疑似登录页 ' + probe.looksLikeLogin, 'ok');
            const cands = collectCandidates();
            log('采集结果：' + cands.length + ' 件 · 统计 ' + JSON.stringify(collectStats));
            dbg('debug.probe', { probe, stats: collectStats, kept: cands.length, sample: cands.slice(0, 10).map((c) => ({ id: c.id, alt: c.alt, rect: c.rect })) });
            refreshStatus();
        });
        sh.querySelector('[data-act="test"]').addEventListener('click', () => testApi());
        sh.querySelector('[data-act="save"]').addEventListener('click', () => {
            saveSettings(readForm(false));
            log('设置已保存', 'ok');
            fillForm();
            refreshStatus();
        });
        sh.querySelector('[data-act="reset"]').addEventListener('click', () => {
            saveSettings(Object.assign({}, DEFAULT_SETTINGS, { apiKey: settings.apiKey }));
            fillForm();
            log('已恢复默认设置（保留 API Key）', 'ok');
        });

        // Auto-save the settings form as soon as anything changes (500ms debounce), so
        // nobody has to scroll to the bottom and hunt for the save button.
        const settingsSect = sh.querySelector('[data-f="settings"]');
        const autoSave = () => {
            if (UI.autoSaveTimer) clearTimeout(UI.autoSaveTimer);
            UI.autoSaveTimer = setTimeout(() => {
                UI.autoSaveTimer = null;
                try {
                    saveSettings(readForm(true));
                    UI.lastAutoSave = Date.now();
                    log('设置已自动保存', 'ok');
                    refreshStatus();
                } catch (e) {
                    warn('自动保存失败：' + ((e && e.message) || e));
                }
            }, 500);
        };
        settingsSect.addEventListener('input', autoSave);
        settingsSect.addEventListener('change', autoSave);

        const mount = () => {
            if (!document.body) { setTimeout(mount, 100); return; }
            document.body.appendChild(host);
        };
        mount();
        UI.built = true;
        fillForm();
        renderLog();
    }

    // patchOnly = true  -> auto-save: keep the previous value for empty fields, so a
    //                      half-typed field never wipes a setting
    // patchOnly = false -> the "save settings" button: empty falls back to the default
    //                      (an empty apiKey field means "clear the key")
    function readForm(patchOnly) {
        const sh = UI.shadow;
        const out = {};
        const field = (n) => sh.querySelector('[data-s="' + n + '"]');
        const num = (n, def) => {
            const v = parseInt(field(n).value, 10);
            if (Number.isFinite(v)) return v;
            return patchOnly ? settings[n] : def;
        };
        const str = (n, def) => {
            const v = field(n).value.trim();
            if (v) return v;
            return patchOnly ? settings[n] : def;
        };
        const bool = (n) => field(n).checked;
        out.apiKey = str('apiKey', '');
        out.baseUrl = str('baseUrl', DEFAULT_SETTINGS.baseUrl);
        out.model = str('model', DEFAULT_SETTINGS.model);
        out.cooldownMin = Math.max(1, num('cooldownMin', 60));
        out.jitterMin = Math.max(0, num('jitterMin', 5));
        out.maxPages = Math.max(1, Math.min(10, num('maxPages', 3)));
        out.maxPicks = Math.max(1, Math.min(20, num('maxPicks', 7)));
        out.minPicks = Math.max(0, Math.min(out.maxPicks, num('minPicks', 3)));
        out.dailyCap = Math.max(1, Math.min(2000, num('dailyCap', DEFAULT_SETTINGS.dailyCap)));
        out.likeDelayMin = Math.max(200, num('likeDelayMin', 1500));
        out.likeDelayMax = Math.max(out.likeDelayMin, num('likeDelayMax', 5000));
        out.sheetCols = Math.max(1, Math.min(8, num('sheetCols', 4)));
        out.sheetRows = Math.max(1, Math.min(8, num('sheetRows', 3)));
        out.maxCells = Math.max(4, Math.min(120, num('maxCells', 72)));
        out.maxSheets = Math.max(1, Math.min(20, num('maxSheets', 6)));
        out.autoEnabled = bool('autoEnabled');
        out.skipR18 = bool('skipR18');
        out.skipManga = bool('skipManga');
        out.notify = bool('notify');
        out.debugUpload = bool('debugUpload');
        out.thinkingEnabled = bool('thinkingEnabled');
        out.likeMode = str('likeMode', 'api') === 'bookmark' ? 'bookmark' : 'api';
        out.debugEndpoint = str('debugEndpoint', DEFAULT_SETTINGS.debugEndpoint);
        out.maxTokens = Math.max(256, Math.min(32768, num('maxTokens', DEFAULT_SETTINGS.maxTokens)));
        out.preference = patchOnly
            ? (field('preference').value.trim() || settings.preference)
            : field('preference').value.trim();
        out.systemPrompt = patchOnly
            ? (field('systemPrompt').value.trim() || settings.systemPrompt)
            : (field('systemPrompt').value.trim() || DEFAULT_SYSTEM_PROMPT);
        return out;
    }

    function fillForm() {
        if (!UI.built) return;
        const sh = UI.shadow;
        const put = (n, v) => {
            const el = sh.querySelector('[data-s="' + n + '"]');
            if (!el) return;
            if (el.type === 'checkbox') el.checked = !!v;
            else el.value = v == null ? '' : v;
        };
        Object.keys(DEFAULT_SETTINGS).forEach((k) => put(k, settings[k]));
    }

    function renderLog() {
        if (!UI.built) return;
        const el = UI.els.log;
        if (!el) return;
        el.innerHTML = logs.slice(-60).map((l) => {
            const cls = l.level === 'info' ? '' : l.level;
            return '<div class="' + cls + '">' + l.line.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c])) + '</div>';
        }).join('');
        el.scrollTop = el.scrollHeight;
    }

    function setPreview(url) {
        state.lastSheetUrl = url;
        if (!UI.built) return;
        if (!url) { UI.preview.style.display = 'none'; return; }
        UI.preview.style.display = 'block';
        UI.previewImg.src = url;
    }

    // ==================== Panel refresh ====================
    function nextDueAt() {
        const last = LS.get(LSK.lastRun);
        if (!last) return null; // the first ever run is decided by the scheduler
        return last + settings.cooldownMin * 60000 + seededJitter(last, settings.jitterMin);
    }

    function refreshStatus() {
        if (!UI.built) return;
        const set = (k, text, cls) => {
            const el = UI.els[k];
            if (!el) return;
            el.textContent = text;
            el.className = 'v' + (cls ? ' ' + cls : '');
        };
        const leader = isLeader();
        const run = runStatus();

        let role = leader ? '主控（本页负责定时）' : '从属（另一标签页在负责定时）';
        if (run.active && !run.mine) role = '从属 · 另一标签页正在活动';
        if (run.active && run.mine) role = '主控 · 本页正在活动';
        set('role', role);

        let phase = state.phase;
        if (!state.running && run.active && !run.mine) {
            phase = '其它标签页运行中（第 ' + (run.run.page || 1) + ' 页 · ' + (run.run.phase || '') + '）';
        }
        set('phase', phase, state.running ? 'warn' : (state.lastError ? 'bad' : 'good'));

        // while collapsed, keep a one-line status visible in the title bar
        if (UI.els.mini) {
            UI.els.mini.textContent = state.running ? truncate(state.phase, 16)
                : (UI.wrap.classList.contains('collapsed') ? (isLeader() ? '主控 · 空闲' : '从属') : '');
        }

        const last = LS.get(LSK.lastRun);
        const res = LS.get(LSK.lastResult);
        set('last', last ? (fmtClock(last) + '（' + fmtAgo(last) + '）' + (res && res.ts === last ? ' · 赞了 ' + (res.liked || 0) + ' 个' : '')) : '从未');

        const due = nextDueAt();
        if (!settings.autoEnabled) set('next', '自动触发已关闭', 'warn');
        else if (!due) set('next', '页面加载 60 秒后（首次）', 'warn');
        else set('next', fmtClock(due) + '（还有 ' + fmtLeft(due - Date.now()) + '）');

        if (!last) set('cool', '未开始');
        else {
            const left = due - Date.now();
            set('cool', left > 0 ? fmtLeft(left) : '已冷却完毕', left > 0 ? 'warn' : 'good');
        }

        const d = dailyInfo();
        if (UI.els.dailyLabel) UI.els.dailyLabel.textContent = settings.likeMode === 'bookmark' ? '今日已收藏' : '今日已赞';
        set('daily', d.likes + ' / ' + settings.dailyCap, d.likes >= settings.dailyCap ? 'bad' : 'good');

        const pageEl = UI.els.page;
        if (pageEl) {
            // Hidden page = browser throttles our timers (1s floor, and 1/min for chained
            // timers after a few minutes). Everything still runs, just slower.
            pageEl.textContent = document.hidden
                ? '后台/已最小化 · 定时器被限速（仍会执行，只是变慢）'
                : '前台 · 定时器正常';
            pageEl.className = 'v ' + (document.hidden ? 'warn' : 'good');
        }

        const u = usageInfo();
        set('usage', (u.prompt + u.completion).toLocaleString() + '（' + u.calls + ' 次）');

        const keyEl = UI.els.key;
        if (keyEl) {
            const k = settings.apiKey || '';
            keyEl.textContent = k ? ('已设置（' + k.slice(0, 3) + '… 共 ' + k.length + ' 字）')
                : '未设置：请在设置里填入后自动保存';
            keyEl.className = 'v ' + (k ? 'good' : 'bad');
        }

        const dbgEl = UI.els.dbg;
        if (dbgEl) {
            let txt, cls;
            if (!settings.debugUpload) { txt = '已关闭（仍可复制/下载）'; cls = 'warn'; }
            else if (DBG.collectorUp === null) { txt = '检测中…'; cls = ''; }
            else if (DBG.collectorUp === false) { txt = '服务未连接'; cls = 'bad'; }
            else if (DBG.lastError) { txt = '部分失败：' + truncate(DBG.lastError, 22); cls = 'warn'; }
            else { txt = '已上传 ' + DBG.okCount + ' 条' + (DBG.sheetsSent ? ' · 拼图 ' + DBG.sheetsSent + ' 张' : '') + (DBG.queue.length ? ' · 待传 ' + DBG.queue.length : ''); cls = 'good'; }
            dbgEl.textContent = txt;
            dbgEl.className = 'v' + (cls ? ' ' + cls : '');
        }

        // header indicator light
        if (UI.headDot) {
            UI.headDot.className = 'dot' + (state.running ? ' running' : (leader ? ' leader' : ''));
        }

        // button availability
        const runBtn = UI.shadow.querySelector('[data-act="run"]');
        const stopBtn = UI.shadow.querySelector('[data-act="stop"]');
        if (runBtn) runBtn.disabled = state.running || (run.active && !run.mine);
        if (stopBtn) stopBtn.disabled = !state.running;
    }

    // ==================== pixiv API ====================
    // CSRF token for pixiv's POST endpoints. The XSRF-TOKEN cookie is often absent,
    // but the token is embedded in the page state as "token":"<32 hex>" (also in its
    // escaped form \"token\":\"...\"), which is what pixiv's own front-end reads.
    let csrfCache = { value: '', source: 'not-probed', at: 0 };
    function csrfToken(force) {
        if (!force && csrfCache.value && Date.now() - csrfCache.at < 10 * 60 * 1000) return csrfCache.value;
        const keep = (v, source) => { csrfCache = { value: v || '', source, at: Date.now() }; return csrfCache.value; };
        // 1) cookie
        try {
            const m = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
            if (m) {
                const v = decodeURIComponent(m[1]).trim();
                if (v) return keep(v, 'cookie:XSRF-TOKEN');
            }
        } catch (e) { /* ignore */ }
        // 2) page globals
        try {
            const w = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window);
            const cands = [
                w.pixiv && w.pixiv.context && w.pixiv.context.token,
                w.csrfToken, w.__csrfToken,
            ];
            for (const c of cands) if (typeof c === 'string' && c) return keep(c, 'window');
        } catch (e) { /* ignore */ }
        // 3) token embedded in the document (normal or backslash-escaped JSON)
        try {
            const html = document.documentElement ? document.documentElement.innerHTML : '';
            const m = html.match(/token\\?"\s*:\s*\\?"([A-Za-z0-9_-]{32})/i)
                || html.match(/csrf[_A-Za-z]*\\?"\s*:\s*\\?"([A-Za-z0-9_-]{16,64})/i);
            if (m) return keep(m[1], 'html-json');
        } catch (e) { /* ignore */ }
        return keep('', 'not-found');
    }
    function csrfInfo() {
        csrfToken();
        return { found: !!csrfCache.value, source: csrfCache.source, length: csrfCache.value.length };
    }

    function gmRequest(opt) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: opt.method || 'GET',
                url: opt.url,
                headers: opt.headers || {},
                data: opt.data,
                responseType: opt.responseType,
                timeout: opt.timeout || 30000,
                onload: (r) => resolve(r),
                onerror: () => reject(new Error('网络错误')),
                ontimeout: () => reject(new Error('请求超时')),
                onabort: () => reject(new Error('请求被中断')),
            });
        });
    }

    // Same-origin first: the page fetch already carries cookies; fall back to GM request
    async function sameOrigin(path, opt) {
        opt = opt || {};
        const url = path.startsWith('http') ? path : location.origin + path;
        const headers = Object.assign({ Accept: 'application/json' }, opt.headers || {});
        if (opt.method === 'POST') {
            headers['Content-Type'] = opt.contentType || 'application/json;charset=utf-8';
            if (!opt.noCsrf) {
                const t = csrfToken();
                if (t) headers['x-csrf-token'] = t;
            }
        }        let status = 0, text = '';
        try {
            const res = await fetch(url, {
                method: opt.method || 'GET',
                headers,
                credentials: 'include',
                body: opt.body,
                cache: 'no-store',
            });
            status = res.status;
            text = await res.text();
        } catch (e) {
            const r = await gmRequest({
                method: opt.method || 'GET',
                url,
                headers,
                data: opt.body,
                responseType: 'text',
                timeout: opt.timeout || 20000,
            });
            status = r.status;
            text = r.responseText || '';
        }
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* may be an empty body */ }
        return { status, ok: status >= 200 && status < 300, json, text };
    }

    async function getIllustInfo(id) {
        const r = await sameOrigin('/ajax/illust/' + id + '?lang=zh');
        if (!r.ok || !r.json || r.json.error) return null;
        const b = r.json.body || {};
        const tags = (b.tags && b.tags.tags) ? b.tags.tags.map((t) => t.tag).filter(Boolean) : [];
        return {
            likeData: !!b.likeData,
            bookmarkData: b.bookmarkData || null,
            xRestrict: Number(b.xRestrict || 0),
            illustType: Number(b.illustType || 0),
            pageCount: Number(b.pageCount || 1),
            title: b.title || b.illustTitle || '',
            userName: b.userName || '',
            tags,
        };
    }

    // Try the documented shape first. A nonexistent-but-valid id answers 404 "work not
    // found", which means the shape and the token were both accepted - so only a
    // genuine shape rejection (400/422 invalid-request) is worth a second attempt.
    async function likeViaApi(id) {
        const send = (body) => sameOrigin('/ajax/illusts/like', { method: 'POST', body });
        let r = await send(JSON.stringify({ illust_id: String(id) }));
        let shape = 'json-string';
        const shapeRejected = () => !r.json || /不正确的请求|不正なリクエスト|invalid/i.test(String(r.text || ''));
        if (shapeRejected() && r.status >= 400 && r.status !== 404) {
            r = await send(JSON.stringify({ illust_id: Number(id) }));
            shape = 'json-number';
        }
        const raw = String(r.text || '').slice(0, 300);
        const meta = { status: r.status, raw, shape, csrf: csrfInfo().source };
        if (r.json && typeof r.json.error !== 'undefined') {
            if (!r.json.error) {
                // The body carries the resulting state. error:false with is_liked:false means
                // the request was accepted but the work is not liked - which is what pixiv
                // returns for a work that is already bookmarked (the two states overlap).
                const isLiked = r.json.body && r.json.body.is_liked;
                if (isLiked === false) {
                    return Object.assign({
                        ok: false, accepted: true,
                        message: '接口接受了但没生效（该作品可能已经收藏，pixiv 的点赞与收藏是互斥状态）',
                    }, meta);
                }
                return Object.assign({ ok: true, message: r.json.message || '' }, meta);
            }
            const fail = Object.assign({ ok: false, message: r.json.message || ('HTTP ' + r.status) }, meta);
            // 404 = the work vanished between the check and the like; 400 with a login
            // message = the CSRF token was rejected. Both are real failures, not shape ones.
            if (r.status === 404) fail.message = '作品不存在或已删除（HTTP 404）';
            else if (/重新登录|再ログイン|log ?in/i.test(raw)) fail.message = '登录态/CSRF 被拒：' + (r.json.message || 'HTTP ' + r.status);
            return fail;
        }
        // Not JSON (older endpoints return an empty body) -> ambiguous, verify separately
        return Object.assign({
            ok: r.ok,
            ambiguous: true,
            message: 'HTTP ' + r.status + (raw ? ' · ' + raw.slice(0, 120) : '（空响应）'),
        }, meta);
    }

    // ==================== Collecting works from the page ====================
    // Collection stats (diagnostics): how many items each filter dropped, so a layout
    let collectStats = null;
    const newCollectStats = () => ({ anchors: 0, badHref: 0, noImg: 0, notPximg: 0, avatar: 0, placeholder: 0, tooSmall: 0, tooBig: 0, dup: 0, kept: 0 });

    function collectCandidates() {
        const found = new Map();
        const st = newCollectStats();
        collectStats = st;
        let anchors;
        try {
            anchors = document.querySelectorAll('a[href*="/artworks/"]');
        } catch (e) { return []; }
        st.anchors = anchors.length;

        for (const a of anchors) {
            const href = a.getAttribute('href') || '';
            const m = href.match(/\/artworks\/(\d+)/);
            if (!m) { st.badHref++; continue; }
            const id = m[1];
            if (a.closest('aside, footer, header, nav')) { st.badHref++; continue; }
            const img = a.querySelector('img');
            if (!img) { st.noImg++; continue; }
            const src = img.currentSrc || img.src || '';
            if (!src || src.startsWith('data:') || !/pximg\.net/.test(src)) { st.notPximg++; continue; }
            if (/\/user-profile\//.test(src)) { st.avatar++; continue; }   // user avatar
            if (/\/common\/|blank|\.gif(\?|$)/i.test(src)) { st.placeholder++; continue; } // placeholder / animated gif
            const r = a.getBoundingClientRect();
            if (r.width < 60 || r.height < 60) { st.tooSmall++; continue; }
            if (r.width > 900) { st.tooBig++; continue; } // leftover hero image from a detail page
            const rec = {
                id,
                anchor: a,
                src,
                alt: img.getAttribute('alt') || a.getAttribute('title') || '',
                rect: { top: r.top + window.scrollY, left: r.left, w: r.width, h: r.height },
            };
            const prev = found.get(id);
            if (prev) st.dup++;
            if (!prev || rec.rect.w * rec.rect.h > prev.rect.w * prev.rect.h) found.set(id, rec);
        }

        const list = Array.from(found.values());
        list.sort((x, y) => {
            const dy = x.rect.top - y.rect.top;
            if (Math.abs(dy) > 24) return dy;
            return x.rect.left - y.rect.left;
        });
        st.kept = list.length;
        return list;
    }

    // change is obvious at a glance. Pack the scene for diagnostics when nothing is found
    function domProbe() {
        const probe = {
            bodyClass: (document.body && document.body.className) ? String(document.body.className).slice(0, 200) : '',
            anchorCount: 0,
            imgCount: 0,
            looksLikeLogin: false,
            mainHtml: '',
        };
        try {
            probe.anchorCount = document.querySelectorAll('a[href*="/artworks/"]').length;
            probe.imgCount = document.querySelectorAll('img').length;
            probe.looksLikeLogin = !!document.querySelector('form[action*="login"], a[href*="login.php"], input[name="password"]');
            const main = document.querySelector('main, #root, body');
            probe.mainHtml = main ? String(main.innerHTML || '').replace(/\s+/g, ' ').slice(0, 1200) : '';
        } catch (e) { /* ignore */ }
        return probe;
    }

    // Smallest ancestor holding exactly this one work, so we never touch a neighbour
    function ownerScope(el) {
        let node = el;
        for (let i = 0; i < 5 && node && node !== document.body && node !== document.documentElement; i++) {
            const ids = new Set();
            let anchors = [];
            try { anchors = node.querySelectorAll('a[href*="/artworks/"]'); } catch (e) { anchors = []; }
            for (const a of anchors) {
                const m = (a.getAttribute('href') || '').match(/\/artworks\/(\d+)/);
                if (m) ids.add(m[1]);
                if (ids.size > 1) break;
            }
            if (ids.size === 1) return node;
            node = node.parentElement;
        }
        return el;
    }

    // Take labelled samples of the card state: the DOM reading plus the API truth, so
    // the "already actioned" rule can be checked against reality instead of guessed.
    // Read-only: one GET per sampled card, nothing is clicked.
    async function captureStateSamples(max) {
        const cands = collectCandidates();
        if (!cands.length) { warn('页面上没解析到作品，无法取样'); return; }
        const n = Math.min(max || 6, cands.length);
        log('==== 抓取状态样本（' + n + ' 件，只读不点）====');
        const samples = [];
        let agree = 0, disagree = 0, unknown = 0;
        for (let i = 0; i < n; i++) {
            const c = cands[i];
            const st = cardActionState(c);
            const info = await getIllustInfo(c.id);
            const truth = info ? !!info.bookmarkData : null;
            const sample = {
                id: c.id,
                r18: st.r18,
                domKnown: st.known,
                domActioned: st.actioned,
                fills: st.fills,
                apiBookmarked: truth,
                apiLiked: info ? info.likeData : null,
                control: (findLikeControls(ownerScope(c.anchor))[0] || {}).sig || '',
                html: truncate(String((findLikeControls(ownerScope(c.anchor))[0] || {}).el
                    ? ((findLikeControls(ownerScope(c.anchor))[0].el.closest('button') || findLikeControls(ownerScope(c.anchor))[0].el).outerHTML || '')
                    : '').replace(/\s+/g, ' '), 900),
            };
            if (truth === null) unknown++;
            else if (st.known && st.actioned === truth) agree++;
            else disagree++;
            samples.push(sample);
            log('  ID ' + c.id + ' · DOM ' + (st.known ? (st.actioned ? '已处理' : '未处理') : '读不出')
                + ' / 接口 ' + (truth === null ? '未知' : (truth ? '已收藏' : '未收藏'))
                + ' · fills ' + st.fills.join(' | '));
            await sleep(400);
        }
        dbg('dom.state.sample', { count: n, agree, disagree, unknown, samples });
        log('取样完成：DOM 与接口一致 ' + agree + ' 件，不一致 ' + disagree + ' 件，接口未知 ' + unknown
            + ' 件（已上报 dom.state.sample，可点「复制诊断」发出来）', disagree ? 'warn' : 'ok');
    }

    // A hidden page (minimised window / background tab) gets its timers throttled: a
    // 600ms sleep can take 60s once the browser applies intensive throttling. A 25s
    // wall-clock budget would then expire after a single poll and the run would wrongly
    // conclude "no works on this page", so the budget stretches while hidden.
    function gridWaitBudget(timeoutMs) {
        const base = timeoutMs || 25000;
        return document.hidden ? Math.max(base, 6 * 60 * 1000) : base;
    }

    async function waitForGrid(timeoutMs) {
        const t0 = Date.now();
        const budget = gridWaitBudget(timeoutMs);
        let last = -1, stable = 0;
        while (Date.now() - t0 < budget) {
            const n = collectCandidates().length;
            if (n > 0 && n === last) {
                stable++;
                if (stable >= 2) return n;
            } else {
                stable = 0;
            }
            last = n;
            await sleep(600);
        }
        return collectCandidates().length;
    }

    // ==================== Thumbnails / contact sheets ====================
    // Upgrade 250px thumbs to 540px so the model can actually make them out
    function biggerThumb(url) {
        return url.replace(/\/c\/\d+x\d+(_\d+)?(_\w+)?\//, '/c/540x540_70/');
    }

    function abToBase64(ab) {
        const bytes = new Uint8Array(ab);
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(bin);
    }

    async function fetchThumbDataUrl(url) {
        const withRef = { Referer: 'https://www.pixiv.net/' };
        const big = biggerThumb(url);
        const attempts = [
            { url: big, headers: withRef },
            { url, headers: withRef },
            { url, headers: {} },
        ];
        for (const a of attempts) {
            try {
                const r = await gmRequest({ url: a.url, headers: a.headers, responseType: 'arraybuffer', timeout: 20000 });
                if (r.status >= 200 && r.status < 300 && r.response && r.response.byteLength) {
                    const ct = (r.responseHeaders || '').match(/content-type:\s*([^\r\n;]+)/i);
                    const mime = ct ? ct[1].trim() : 'image/jpeg';
                    return 'data:' + mime + ';base64,' + abToBase64(r.response);
                }
            } catch (e) { /* try the next variant */ }
        }
        try {
            const r2 = await gmRequest({ url, headers: withRef, responseType: 'blob', timeout: 20000 });
            if (r2.status >= 200 && r2.status < 300 && r2.response) {
                return URL.createObjectURL(r2.response);
            }
        } catch (e) { /* ignore */ }
        return null;
    }

    function loadImage(src) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error('图片解码失败'));
            img.src = src;
        });
    }

    function drawContain(ctx, img, box) {
        const iw = img.naturalWidth || img.width;
        const ih = img.naturalHeight || img.height;
        if (!iw || !ih) return;
        const scale = Math.min(box.w / iw, box.h / ih);
        const w = iw * scale, h = ih * scale;
        const x = box.x + (box.w - w) / 2;
        const y = box.y + (box.h - h) / 2;
        ctx.drawImage(img, x, y, w, h);
    }

    function drawBadge(ctx, x, y, n) {
        const r = 26;
        ctx.save();
        ctx.beginPath();
        ctx.arc(x + r, y + r, r, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.lineWidth = 4;
        ctx.strokeStyle = '#111111';
        ctx.stroke();
        ctx.fillStyle = '#111111';
        ctx.font = 'bold 30px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(n), x + r, y + r + 1);
        ctx.restore();
    }

    async function buildSheets(cands, pageNo, onProgress) {
        const cols = Math.max(1, settings.sheetCols | 0);
        const rows = Math.max(1, settings.sheetRows | 0);
        const per = cols * rows;
        const total = Math.min(cands.length, settings.maxCells | 0);
        const cellW = 420, cellH = 525, pad = 16, headH = 64;

        // fetch thumbnails
        const queue = cands.slice(0, total);
        let done = 0;
        const conc = 6;
        let cursor = 0;
        const workers = new Array(Math.min(conc, queue.length)).fill(0).map(async () => {
            while (cursor < queue.length) {
                const i = cursor++;
                const c = queue[i];
                try {
                    c.dataUrl = await fetchThumbDataUrl(c.src);
                } catch (e) {
                    c.dataUrl = null;
                }
                done++;
                if (onProgress) onProgress(done, queue.length);
            }
        });
        await Promise.all(workers);

        const failed = queue.filter((c) => !c.dataUrl).length;
        if (failed === queue.length) throw new Error('所有缩略图都抓取失败（可能是 i.pximg.net 被拦截），已中止');

        const sheetCount = Math.max(1, Math.min(settings.maxSheets | 0, Math.ceil(total / per)));
        const sheets = [];
        for (let s = 0; s < sheetCount; s++) {
            const slice = queue.slice(s * per, Math.min(total, (s + 1) * per));
            if (!slice.length) break;
            const canvas = document.createElement('canvas');
            canvas.width = cols * cellW;
            canvas.height = headH + rows * cellH;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#101014';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            // header strip
            ctx.fillStyle = '#23232e';
            ctx.fillRect(0, 0, canvas.width, headH);
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 30px system-ui, "Microsoft YaHei", sans-serif';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText('已关注新作 · 第 ' + pageNo + ' 页 · 拼图 ' + (s + 1) + '/' + sheetCount +
                ' · 编号 ' + (s * per + 1) + '-' + (s * per + slice.length), 24, headH / 2);

            for (let i = 0; i < slice.length; i++) {
                const c = slice[i];
                const idx = s * per + i + 1;
                const cx = (i % cols) * cellW;
                const cy = headH + Math.floor(i / cols) * cellH;
                ctx.fillStyle = '#191922';
                ctx.fillRect(cx + pad / 2, cy + pad / 2, cellW - pad, cellH - pad);
                const box = { x: cx + pad, y: cy + pad, w: cellW - pad * 2, h: cellH - pad - 84 - pad };
                if (c.dataUrl) {
                    try {
                        const img = await loadImage(c.dataUrl);
                        drawContain(ctx, img, box);
                    } catch (e) {
                        ctx.fillStyle = '#2b2b36';
                        ctx.fillRect(box.x, box.y, box.w, box.h);
                    }
                } else {
                    ctx.fillStyle = '#2b2b36';
                    ctx.fillRect(box.x, box.y, box.w, box.h);
                    ctx.fillStyle = '#8b93a5';
                    ctx.font = '22px system-ui, sans-serif';
                    ctx.textAlign = 'center';
                    ctx.fillText('缩略图不可用', box.x + box.w / 2, box.y + box.h / 2);
                    ctx.textAlign = 'left';
                }
                drawBadge(ctx, box.x + 10, box.y + 10, idx);
                ctx.fillStyle = '#e8e8ef';
                ctx.font = 'bold 22px system-ui, "Microsoft YaHei", sans-serif';
                ctx.textAlign = 'left';
                ctx.fillText(truncate(c.alt || ('作品 ' + c.id), 16), cx + pad, cy + cellH - 56);
                ctx.fillStyle = '#98a2b3';
                ctx.font = '19px system-ui, "Microsoft YaHei", sans-serif';
                ctx.fillText('ID ' + c.id, cx + pad, cy + cellH - 26);
            }
            sheets.push({
                dataUrl: canvas.toDataURL('image/jpeg', Math.min(0.95, Math.max(0.4, settings.thumbQuality))),
                from: s * per + 1,
                to: s * per + slice.length,
            });
        }
        return sheets;
    }

    // ==================== LLM call ====================
    function buildMetaText(cands, sheets, pageNo) {
        const lines = [];
        lines.push('当前是「已关注用户的新作」第 ' + pageNo + ' 页，共 ' + cands.length + ' 件作品参与了拼图（已赞过的作品已从列表中剔除）。');
        lines.push('拼图共 ' + sheets.length + ' 张，编号连续；每张缩略图左上角白色圆点里的数字就是编号。');
        const cap = sheets[sheets.length - 1].to;
        for (let i = 0; i < cap; i++) {
            const c = cands[i];
            lines.push('#' + (i + 1) + ' ' + truncate(c.alt || '（无标题）', 48));
        }
        lines.push('');
        lines.push('本次请挑 ' + settings.minPicks + '~' + settings.maxPicks + ' 个（确实没有值得点的可以更少）。');
        lines.push('本次动作：' + (settings.likeMode === 'bookmark'
            ? '把作品加入你的收藏夹（会长期留着，所以请更挑剔一点，宁可少挑）'
            : '给作品点赞（いいね）'));
        if (settings.skipR18) lines.push('不要选择可能含 R18 / 敏感内容的作品。');
        lines.push('用户口味补充：' + (settings.preference ? settings.preference : '（无，按通用审美判断）'));
        return lines.join('\n');
    }

    // Output budget. max_tokens is only a ceiling (billing is per token actually
    // generated), so the sensible move is generous headroom plus truncation detection
    // instead of a tight guess. A full answer is ~250-400 tokens; 2048 leaves room for
    // a verbose model or a long pick list. Thinking mode needs a much bigger budget
    // because reasoning tokens count towards it, so it gets a floor of 8192.
    const MAX_TOKENS_DEFAULT = 2048;
    const MAX_TOKENS_CEILING = 32768;
    const THINKING_TOKENS_FLOOR = 8192;

    function llmMaxTokens(cfg) {
        const asked = Math.max(256, Math.min(MAX_TOKENS_CEILING, parseInt(cfg.maxTokens, 10) || MAX_TOKENS_DEFAULT));
        return cfg.thinkingEnabled ? Math.max(THINKING_TOKENS_FLOOR, asked) : asked;
    }

    async function callLlm(sheets, metaText) {
        const cfg = settings;
        if (!cfg.apiKey) throw new Error('还没填 DeepSeek API Key（打开面板 → 设置）');
        const base = String(cfg.baseUrl || DEFAULT_SETTINGS.baseUrl).replace(/\/+$/, '');
        const url = base + '/chat/completions';
        const model = normalizeModel(cfg.model);
        if (model !== String(cfg.model || '').trim()) {
            log('模型名 ' + cfg.model + ' 归一为官方名 ' + model);
        }
        const content = [{ type: 'text', text: metaText }];
        for (const s of sheets) {
            content.push({ type: 'image_url', image_url: { url: s.dataUrl, detail: 'original' } });
        }
        // Thinking mode is ON by default server-side with effort=high. For "pick the
        // numbers" that only burns tokens and can eat the whole max_tokens budget, so
        // it stays off unless the user asks for it (temperature is ignored when on).
        const thinking = !!cfg.thinkingEnabled;
        const body = {
            model,
            messages: [
                { role: 'system', content: cfg.systemPrompt },
                { role: 'user', content },
            ],
            max_tokens: llmMaxTokens(cfg),
            thinking: { type: thinking ? 'enabled' : 'disabled' },
            response_format: { type: 'json_object' },
            stream: false,
        };
        if (!thinking) body.temperature = 0.8;

        const send = async (payload) => {
            const r = await gmRequest({
                method: 'POST',
                url,
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: 'Bearer ' + cfg.apiKey,
                },
                data: stringifyModelPayload(payload),
                responseType: 'text',
                timeout: 180000,
            });
            return r;
        };

        // One round-trip: send, validate the transport, and report what the model said.
        const askOnce = async (payload) => {
            const started = Date.now();
            const r = await send(payload);
            if (r.status >= 400 && /response_format/i.test(r.responseText || '')) {
                // Some compatible endpoints reject json_object; retry in plain text mode
                warn('该端点不支持 response_format，改为普通模式重试');
                delete payload.response_format;
                return askOnce(payload);
            }
            const ms = Date.now() - started;
            if (r.status === 401 || r.status === 403) {
                dbg('llm.error', { status: r.status, ms, body: r.responseText });
                throw new Error('API Key 无效或无权限（HTTP ' + r.status + '）');
            }
            if (r.status === 429) {
                dbg('llm.error', { status: 429, ms, body: r.responseText });
                throw new Error('触发限流（HTTP 429），稍后再试');
            }
            if (r.status < 200 || r.status >= 300) {
                dbg('llm.error', { status: r.status, ms, body: r.responseText });
                throw new Error('接口返回 HTTP ' + r.status + '：' + truncate(r.responseText || '', 180));
            }
            let parsed;
            try { parsed = JSON.parse(r.responseText); } catch (e) {
                dbg('llm.error', { status: r.status, ms, body: r.responseText, reason: '返回不是 JSON' });
                throw new Error('接口返回不是 JSON：' + truncate(r.responseText || '', 160));
            }
            if (parsed.error) {
                dbg('llm.error', { status: r.status, ms, body: r.responseText, reason: 'error 字段' });
                throw new Error('接口报错：' + (parsed.error.message || JSON.stringify(parsed.error).slice(0, 160)));
            }
            const choice = (parsed.choices && parsed.choices[0]) || {};
            const m = choice.message || {};
            return {
                status: r.status,
                ms,
                usage: parsed.usage || {},
                finishReason: choice.finish_reason || '',
                rawText: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''),
                reasoningChars: m.reasoning_content ? String(m.reasoning_content).length : 0,
            };
        };

        log('请求模型 ' + body.model + '，携带 ' + sheets.length + ' 张拼图…');
        const reqStarted = Date.now();
        dbg('llm.request', {
            url,
            model: body.model,
            imageCount: sheets.length,
            maxTokens: body.max_tokens,
            thinking,
            payloadBytes: stringifyModelPayload(body).length,
            metaText,
            range: settings.minPicks + '~' + settings.maxPicks,
        });

        let out = await askOnce(body);
        let truncationRetried = false;
        if (out.finishReason === 'length') {
            // Cut off mid-answer: whatever survived still parses (index regex), but the
            // honest fix is to give it more room and ask again.
            warn('模型输出被 max_tokens (' + body.max_tokens + ') 截断了，加倍重试一次');
            dbg('llm.truncated', { cap: body.max_tokens, usage: out.usage, finishReason: out.finishReason, rawText: out.rawText });
            if (body.max_tokens < MAX_TOKENS_CEILING) {
                body.max_tokens = Math.min(MAX_TOKENS_CEILING, body.max_tokens * 2);
                out = await askOnce(body);
                truncationRetried = true;
                if (out.finishReason === 'length') {
                    warn('仍然被截断（' + body.max_tokens + ' tokens），先用现有结果继续');
                }
            }
        }
        const llmMs = Date.now() - reqStarted;
        const usage = out.usage;
        addUsage(usage.prompt_tokens || 0, usage.completion_tokens || 0);
        log('模型返回，prompt ' + (usage.prompt_tokens || 0) + ' / completion ' + (usage.completion_tokens || 0)
            + ' tokens' + (out.finishReason ? ' · finish=' + out.finishReason : ''));

        const text = out.rawText;
        const obj = extractJson(text);
        let picks = [];
        if (obj && Array.isArray(obj.picks)) {
            picks = obj.picks.map((p) => (typeof p === 'number' ? p : parseInt(p && p.i, 10)));
            const why = obj.picks.map((p) => (p && p.why) || '');
            picks = picks.map((n, i) => ({ i: n, why: why[i] }));
        } else {
            picks = extractIndicesFallback(text).map((n) => ({ i: n, why: '' }));
            if (picks.length) warn('模型没按 JSON 输出，已用正则兜底解析编号');
        }
        picks = picks
            .filter((p) => Number.isFinite(p.i) && p.i >= 1 && p.i <= (sheets[sheets.length - 1].to))
            .filter((p, idx, arr) => arr.findIndex((x) => x.i === p.i) === idx);
        if (obj && obj.note) log('模型印象：' + truncate(obj.note, 80));
        dbg('llm.response', {
            status: out.status,
            ms: llmMs,
            usage,
            finishReason: out.finishReason,
            reasoningChars: out.reasoningChars,
            maxTokens: body.max_tokens,
            truncationRetried,
            parsedAsJson: !!obj,
            note: obj ? obj.note : '',
            picks,
            rawText: text,
        });
        return picks;
    }

    // ==================== Liking ====================
    // The heart-shaped button in these cards is pixiv's BOOKMARK button (its own
    // data-ga4-label says "bookmark_button", and clicking it flips bookmarkData while
    // likeData stays false). So "like" and "bookmark" must be two separate modes:
    //   likeMode 'api'      -> like through the like endpoint (no side effects)
    //   likeMode 'bookmark' -> click the card button, which is what the page offers
    async function likeOne(cand, before) {
        if (settings.likeMode === 'bookmark') return await bookmarkViaClick(cand, before);
        return await likeViaApiFlow(cand, before);
    }

    // 'api' mode: like through the endpoint. Never falls back to clicking the card,
    // because that would add a bookmark the user did not ask for.
    async function likeViaApiFlow(cand, before) {
        let res = null;
        try {
            res = await likeViaApi(cand.id);
        } catch (e) {
            dbgErr('like.api', e, { id: cand.id, mode: 'api' });
            return { ok: false, how: 'api', message: '点赞接口异常：' + ((e && e.message) || e) };
        }
        dbg('like.api', {
            id: cand.id,
            status: res.status,
            raw: res.raw,
            shape: res.shape,
            csrfSource: res.csrf,
            ok: !!res.ok,
            ambiguous: !!res.ambiguous,
            message: res.message || '',
        });
        if (res.ok && !res.ambiguous) {
            // Confirm with a fresh read: the endpoint's word alone is not proof
            const chk = await getIllustInfo(cand.id);
            if (!chk || chk.likeData) return { ok: true, how: 'api(' + res.shape + ')' };
            dbg('like.api.unconfirmed', { id: cand.id, status: res.status, raw: res.raw });
            warn('接口说成功了但复核仍显示未点赞（ID ' + cand.id + '），已记录到诊断 like.api.unconfirmed');
            return { ok: false, how: 'api', message: '接口返回成功但复核未生效' };
        }
        if (res.ambiguous) {
            const chk = await getIllustInfo(cand.id);
            if (chk && chk.likeData) return { ok: true, how: 'api(核对)' };
        }
        // Do NOT click as a fallback here: that button bookmarks.
        return { ok: false, how: 'api', message: res.message || '接口点赞失败' };
    }

    // 'bookmark' mode: click the card's own button and verify bookmarkData flips.
    async function bookmarkViaClick(cand, before) {
        if (before && before.bookmarkData) return { ok: true, how: 'bookmark(已收藏)', already: true };
        const scope = ownerScope(cand.anchor);
        const controls = findLikeControls(scope);
        if (!controls.length) {
            const dump = dumpCardDom(cand);
            dbg('like.dom', Object.assign({ reason: 'no-control-found', mode: 'bookmark' }, dump));
            return { ok: false, how: 'bookmark', message: '卡片里找不到按钮（已导出 DOM 到诊断）' };
        }
        for (const c of controls) {
            const target = clickTargetFor(c.el, scope);
            try {
                realClick(target);
                await sleep(1400);
                // Prefer pixiv's own visual state; fall back to the API when unreadable
                const st = cardActionState(cand);
                if (st.known && st.actioned) {
                    rememberBookmark(cand.id);
                    dbg('like.result.path', { id: cand.id, path: 'click-bookmark(dom)', tag: c.tag, fills: st.fills });
                    return { ok: true, how: 'bookmark(dom)' };
                }
                const chk = await getIllustInfo(cand.id);
                if (chk && chk.bookmarkData) {
                    rememberBookmark(cand.id);
                    dbg('like.result.path', { id: cand.id, path: 'click-bookmark', tag: c.tag, dom: st });
                    return { ok: true, how: 'bookmark(click)' };
                }
                if (chk && chk.likeData) {
                    dbg('like.result.path', { id: cand.id, path: 'click-like', tag: c.tag });
                    return { ok: true, how: 'like(click)' };
                }
            } catch (e) {
                warn('点击按钮失败：' + ((e && e.message) || e));
            }
        }
        return { ok: false, how: 'bookmark', message: '点了 ' + controls.length + ' 个候选控件都没生效' };
    }

    // Undo helper for the works an older version accidentally bookmarked
    async function undoBookmark(cand) {
        const scope = ownerScope(cand.anchor);
        const controls = findLikeControls(scope);
        for (const c of controls) {
            const target = clickTargetFor(c.el, scope);
            try {
                realClick(target);
                await sleep(1400);
                const chk = await getIllustInfo(cand.id);
                if (chk && !chk.bookmarkData) return true;
            } catch (e) { /* try the next control */ }
        }
        return false;
    }

    // ---- Reading pixiv's own "already actioned" state off the card ----
    // pixiv paints the card's icon in its brand pink once the work is in your
    // bookmarks, so the state is readable without asking the API. Computed style is
    // used on purpose: it resolves CSS variables to real colours, so we never have to
    // know what --charcoal-* currently points at.
    function parseRgb(str) {
        const m = String(str || '').match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
        if (!m) return null;
        return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]) };
    }
    // pixiv's accent (the "actioned" pink) vs. the greys used when it is not actioned
    function isAccentFill(fill) {
        const c = parseRgb(fill);
        if (!c) return false;
        return c.r >= 180 && (c.r - c.g) >= 60 && (c.r - c.b) >= 40 && c.g <= 140;
    }

    function controlFills(root) {
        const paths = [];
        try {
            if (root && String(root.tagName || '').toLowerCase() === 'path') paths.push(root);
            if (root && root.querySelectorAll) {
                for (const p of root.querySelectorAll('path, svg')) paths.push(p);
            }
        } catch (e) { /* ignore */ }
        const fills = [];
        for (const p of paths) {
            let fill = '';
            try { fill = getComputedStyle(p).fill || ''; } catch (e) { /* ignore */ }
            // only keep something colour-like: 'none' / '' carry no information
            if (fill && fill !== 'none') fills.push(fill);
        }
        return fills;
    }

    // { known, actioned, r18, fills } - known=false means "ask the API instead"
    function cardActionState(cand) {
        const st = { known: false, actioned: null, r18: null, fills: [], source: 'dom' };
        let scope = null;
        try { scope = ownerScope(cand.anchor); } catch (e) { return st; }
        try { st.r18 = /R-?18/i.test(String(scope.textContent || '').slice(0, 400)); } catch (e) { /* ignore */ }
        const controls = findLikeControls(scope);
        for (const c of controls.slice(0, 3)) {
            // attribute-level hints first (cheap, and they survive a palette change)
            if (c.pressed === 'true') { st.actioned = true; st.known = true; break; }
            const fills = controlFills(c.el);
            for (const f of fills) {
                if (st.fills.length < 8) st.fills.push(f);
                if (isAccentFill(f)) { st.actioned = true; st.known = true; }
            }
            if (st.known) break;
        }
        if (!st.known && st.fills.length) { st.actioned = false; st.known = true; }
        return st;
    }
    // Every string on/around an element that could name its purpose
    function elementSignals(el) {
        const parts = [];
        try {
            for (const a of Array.from(el.attributes || [])) {
                if (/^(class|style|width|height|viewbox|d|fill|stroke|x|y|points)$/i.test(a.name)) continue;
                parts.push(a.name + '=' + a.value);
            }
            if (typeof el.className === 'string' && el.className) parts.push('class=' + el.className);
            const title = el.querySelector ? el.querySelector('title') : null;
            if (title) parts.push('svgtitle=' + title.textContent);
            const txt = (el.textContent || '').trim();
            if (txt && txt.length < 30) parts.push('text=' + txt);
        } catch (e) { /* ignore */ }
        return parts.join(' ');
    }

    const LIKE_RE = /(いいね|like|点赞)/i;
    // Only real labels count as "not a like" - pixiv's analytics attribute
    // data-ga4-label="bookmark_button" sits on the LIKE button itself, so scanning
    // raw attributes for "bookmark" would throw away the very element we want.
    const NOT_LIKE_RE = /(ブックマーク|bookmark|收藏|保存|フォロー|follow|share|共有|シェア|download|ダウンロード|通報)/i;

    // pixiv's like control has no label, no title and no text - it is a bare
    // <button> holding the heart icon (viewBox 0 0 32 32). These path fragments are
    // stable across the icon's history, so they identify it when words cannot.
    const HEART_PATH_RE = /24\.8659932|15\.7559337|7\.8282366/;

    function hasHeartIcon(el) {
        try {
            const paths = el.querySelectorAll ? el.querySelectorAll('svg path') : [];
            for (const p of paths) {
                if (HEART_PATH_RE.test(p.getAttribute('d') || '')) return true;
            }
        } catch (e) { /* ignore */ }
        return false;
    }

    // Labels only (never data-* attributes) - used for the "not a like" decision
    function labelOnly(el) {
        try {
            return [(el.getAttribute('aria-label') || ''), (el.getAttribute('title') || ''),
                (el.textContent || '').trim().slice(0, 30)].join(' ');
        } catch (e) { return ''; }
    }

    // pixiv's list cards are <li> with plain <div>s for the hover actions, so a
    // "button,[role=button]" query is not enough: scan every node in the card and
    // keep the ones that either carry the heart icon or are explicitly labelled like.
    function findLikeControls(scope) {
        const hits = [];
        if (!scope || !scope.querySelectorAll) return hits;
        let all;
        try { all = scope.querySelectorAll('*'); } catch (e) { return hits; }
        for (const el of all) {
            if (NOT_LIKE_RE.test(labelOnly(el))) continue;
            const heart = hasHeartIcon(el);
            const sig = elementSignals(el);
            const wordHit = LIKE_RE.test(sig);
            if (!heart && !wordHit) continue;
            hits.push({
                el,
                tag: el.tagName.toLowerCase(),
                heart,
                sig: (heart ? 'heart-icon ' : '') + sig.slice(0, 200),
                pressed: el.getAttribute('aria-pressed') || el.getAttribute('data-liked') || '',
            });
        }
        // keep only the innermost matches: clicking a <path> still bubbles to the
        // handler, while clicking a wrapping <div> could hit the thumbnail link
        const deepest = hits.filter((h) => !hits.some((o) => o !== h && h.el.contains(o.el)));
        const out = deepest.length ? deepest : hits;
        out.sort((a, b) => (a.heart === b.heart ? 0 : (a.heart ? -1 : 1)));
        return out;
    }

    // Real pointer sequence: some handlers listen on pointerdown, not click
    function realClick(el) {
        const opts = { bubbles: true, cancelable: true, composed: true, view: window, button: 0 };
        try {
            el.dispatchEvent(new PointerEvent('pointerdown', opts));
            el.dispatchEvent(new MouseEvent('mousedown', opts));
            el.dispatchEvent(new PointerEvent('pointerup', opts));
            el.dispatchEvent(new MouseEvent('mouseup', opts));
        } catch (e) { /* PointerEvent may be missing */ }
        if (typeof el.click === 'function') el.click();
        else el.dispatchEvent(new MouseEvent('click', opts));
    }

    // Snapshot of the card so a failure can be diagnosed from the log/diagnostics
    function dumpCardDom(cand, limit) {
        try {
            const scope = ownerScope(cand.anchor);
            const html = String((scope && scope.outerHTML) || '').replace(/\s+/g, ' ');
            return {
                id: cand.id,
                scopeTag: scope ? scope.tagName.toLowerCase() : '',
                scopeClass: scope ? String(scope.className || '').slice(0, 120) : '',
                bytes: html.length,
                html: html.slice(0, limit || 2500),
            };
        } catch (e) {
            return { id: cand.id, error: String((e && e.message) || e) };
        }
    }

    // Clicking the inner <svg> works via bubbling, but pixiv wires its handlers to the
    // <button>, so resolve to that when one wraps the icon. Never walk up into an <a>:
    // that would navigate to the work instead of liking it.
    function clickTargetFor(el, scope) {
        let node = el;
        for (let i = 0; i < 4 && node && node !== scope; i++) {
            const tag = String(node.tagName || '').toLowerCase();
            if (tag === 'button' || node.getAttribute('role') === 'button' || node.hasAttribute('tabindex')) return node;
            node = node.parentElement;
        }
        return el;
    }


    // Works this script has bookmarked (bookmark mode), so a batch can be undone later
    function rememberBookmark(id) {
        const list = gmGet('pll_bookmarked_by_script', []) || [];
        if (list.indexOf(String(id)) === -1) list.push(String(id));
        while (list.length > 200) list.shift();
        gmSet('pll_bookmarked_by_script', list);
        return list;
    }
    function rememberedBookmarks() {
        const list = gmGet('pll_bookmarked_by_script', []) || [];
        return Array.isArray(list) ? list : [];
    }

    // Undo the bookmarks this script made, for the cards that are on the current page.
    // Anything not visible here is reported by id so it can be removed from the
    // bookmark list by hand.
    async function undoScriptBookmarks() {
        const ids = rememberedBookmarks();
        if (!ids.length) { log('没有本脚本收藏过的记录'); return; }
        const onPage = collectCandidates();
        const seen = new Map(onPage.map((c) => [String(c.id), c]));
        let undone = 0;
        const skipped = [];
        for (const id of ids.slice()) {
            const cand = seen.get(String(id));
            if (!cand) { skipped.push(id); continue; }
            const info = await getIllustInfo(id);
            if (info && !info.bookmarkData) { skipped.push(id); continue; }
            const ok = await undoBookmark(cand);
            if (ok) {
                undone++;
                const rest = rememberedBookmarks().filter((x) => x !== String(id));
                gmSet('pll_bookmarked_by_script', rest);
                log('已撤销收藏 ID ' + id, 'ok');
            } else {
                skipped.push(id);
                warn('撤销收藏失败 ID ' + id);
            }
            await sleep(1200);
        }
        dbg('bookmark.undo', { undone, skipped });
        log('撤销完成：成功 ' + undone + ' 件' + (skipped.length ? '，' + skipped.length + ' 件不在本页或无需处理（ID：' + skipped.slice(0, 12).join(', ') + '）' : ''), 'ok');
    }

    // A nonexistent-but-plausible id: pixiv ids are ~9 digits, so this can never
    // resolve to a real work, which keeps every probe free of side effects.
    const PROBE_ILLUST_ID = '999999999';

    // Matrix probe: separates "our CSRF token is rejected" from "our request shape is
    // wrong" by sending the same bogus id with and without the token and in a few
    // shapes, then comparing the answers.
    async function probeLikeApi() {
        const info = csrfInfo();
        const rows = [];
        const id = PROBE_ILLUST_ID;
        const post = async (label, path, body, opts) => {
            try {
                const r = await sameOrigin(path, Object.assign({ method: 'POST', body }, opts || {}));
                rows.push({ label, path, status: r.status, body: String(r.text || '').slice(0, 200) });
            } catch (e) {
                rows.push({ label, path, error: (e && e.message) || String(e) });
            }
        };
        await post('A string id + token', '/ajax/illusts/like', JSON.stringify({ illust_id: id }));
        await post('B number id + token', '/ajax/illusts/like', JSON.stringify({ illust_id: Number(id) }));
        await post('C no token (control)', '/ajax/illusts/like', JSON.stringify({ illust_id: id }), { noCsrf: true });
        await post('D path style', '/ajax/illust/' + id + '/like', '{}');
        await post('E form encoded', '/ajax/illusts/like', 'illust_id=' + id, { contentType: 'application/x-www-form-urlencoded' });
        try {
            const g = await gmRequest({
                method: 'POST',
                url: location.origin + '/ajax/illusts/like',
                headers: { 'Content-Type': 'application/json;charset=utf-8', 'x-csrf-token': csrfToken() },
                data: JSON.stringify({ illust_id: id }),
                responseType: 'text',
                timeout: 20000,
            });
            rows.push({ label: 'F via GM request', path: '/ajax/illusts/like', status: g.status, body: String(g.responseText || '').slice(0, 200) });
        } catch (e) {
            rows.push({ label: 'F via GM request', error: (e && e.message) || String(e) });
        }
        return { csrf: info, id, rows, verdict: verdictFromRows(rows) };
    }

    // Measured behaviour of /ajax/illusts/like with a nonexistent but well-formed id:
    //   404 "work not found"   -> token + request shape accepted, endpoint is right
    //   400 relogin prompt     -> CSRF token missing or rejected
    //   422 invalid-request    -> body rejected (bad id, or body is not JSON)
    function verdictFromRows(rows) {
        const rowA = rows.find((r) => r.label.indexOf('A ') === 0) || {};
        const rowC = rows.find((r) => r.label.indexOf('C ') === 0) || {};
        const bodyA = String(rowA.body || '');
        if (rowA.status === 404) return 'healthy';
        if (rowA.status >= 200 && rowA.status < 300) return 'like-ok';
        if (/重新登录|再ログイン|log ?in/i.test(bodyA)) return 'token-rejected';
        if (rowA.status === 422 || /不正确的请求|不正なリクエスト/.test(bodyA)) return 'shape-rejected';
        if (rowA.status === rowC.status && rowA.body === rowC.body) return 'token-irrelevant';
        return 'unknown';
    }

    function markVisual(cand, kind, text) {
        try {
            const anchor = cand.anchor;
            const host = ownerScope(anchor);
            anchor.style.outline = kind === 'liked' ? '3px solid #ff5a8a' : (kind === 'skip' ? '3px dashed #6b7280' : '3px solid #f59e0b');
            anchor.style.outlineOffset = '-2px';
            if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
            const badge = document.createElement('div');
            badge.textContent = text || (kind === 'liked' ? '❤️ 已赞' : '跳过');
            badge.style.cssText = [
                'position:absolute', 'top:6px', 'right:6px', 'z-index:2147482000',
                'padding:2px 7px', 'border-radius:10px', 'font:700 12px/1.5 -apple-system,sans-serif',
                'color:#fff', 'pointer-events:none', 'box-shadow:0 2px 6px rgba(0,0,0,.35)',
                'background:' + (kind === 'liked' ? '#ff5a8a' : '#6b7280'),
            ].join(';');
            host.appendChild(badge);
        } catch (e) { /* decoration only; failure is fine */ }
    }

    // ==================== Main run loop ====================
    class Aborted extends Error {}
    function checkAbort() {
        if (state.runId && abortRequested(state.runId)) throw new Aborted('用户已停止');
    }

    function persistResume(page, liked) {
        LS.set(LSK.resume, {
            runId: state.runId,
            page,
            ts: Date.now(),
            liked: liked || [],
            ids: liked || [],
            total: state.likedThisRun,
        });
    }

    async function runPages(startPage, seedIds) {
        const likedIds = (seedIds || []).slice();
        let pagesDone = 0;
        for (let p = startPage; p <= settings.maxPages; p++) {
            checkAbort();
            state.page = p;
            publishRun({ page: p, phase: '等待作品列表', liked: state.likedThisRun });
            state.phase = '第 ' + p + ' 页：等待列表渲染';
            refreshStatus();

            const n = await waitForGrid(25000);
            if (!n) {
                warn('第 ' + p + ' 页没解析到作品（可能是最后一页或页面结构变了），结束本轮');
                if (p === 1) {
                    throw new Error('没有解析到任何作品，可能未登录或页面结构变化，请检查日志');
                }
                break;
            }
            log('第 ' + p + ' 页解析到 ' + n + ' 件作品');

            // collect / filter: read the action state straight off each card first
            // (free - no request), so already-actioned works never reach the model
            let cands = collectCandidates();
            const skipped = [];
            const kept = [];
            const stateStats = { fromDom: 0, unknown: 0, fromHistory: 0, r18Badge: 0 };
            for (const c of cands) {
                const st = cardActionState(c);
                c.domState = st;
                if (st.known) stateStats.fromDom++; else stateStats.unknown++;
                if (st.r18) stateStats.r18Badge++;
                const known = wasLikedBefore(c.id);
                if (known) stateStats.fromHistory++;
                // R-18 badge is positive evidence, so it is safe to drop those early
                const r18 = settings.skipR18 && st.r18;
                const done = (st.known && st.actioned) || known || r18;
                if (done) {
                    skipped.push(c);
                    markVisual(c, 'skip', r18 ? 'R18'
                        : ((st.known && st.actioned) ? (settings.likeMode === 'bookmark' ? '已收藏' : '已赞') : '本脚本处理过'));
                } else {
                    kept.push(c);
                }
            }
            cands = kept;
            if (skipped.length) log('已排除 ' + skipped.length + ' 件已处理过的作品（其中 DOM 状态可读 ' + stateStats.fromDom + ' 件）');
            dbg('dom.state', {
                page: p,
                stats: stateStats,
                skipped: skipped.slice(0, 20).map((c) => ({ id: c.id, dom: c.domState })),
            });
            dbg('dom.grid', {
                page: p,
                gridCount: n,
                stats: collectStats,
                kept: cands.length,
                excludedLiked: skipped.length,
                sample: cands.slice(0, 8).map((c) => ({ id: c.id, alt: c.alt, src: c.src, rect: c.rect })),
                probe: cands.length ? undefined : domProbe(),
            });
            if (!cands.length) {
                log('本页剩下的都处理过了，翻下一页');
                const nav = await prepareNextPage(p, likedIds);
                if (nav) return { liked: state.likedThisRun, pages: pagesDone, nav };
                break;
            }

            // contact sheets
            state.phase = '第 ' + p + ' 页：抓缩略图并拼图';
            publishRun({ page: p, phase: '截图中', liked: state.likedThisRun });
            refreshStatus();
            const sheets = await buildSheets(cands, p, (done, total) => {
                state.phase = '第 ' + p + ' 页：抓缩略图 ' + done + '/' + total;
                refreshStatus();
            });
            checkAbort();
            const lastSheet = sheets[sheets.length - 1];
            setPreview(sheets[0].dataUrl);
            log('拼图完成：' + sheets.length + ' 张，覆盖编号 1-' + lastSheet.to);
            dbg('sheet.built', {
                page: p,
                sheets: sheets.length,
                cells: lastSheet.to,
                failedThumbs: cands.slice(0, lastSheet.to).filter((c) => !c.dataUrl).map((c) => c.id),
                sheetBytes: sheets.map((s) => Math.round(s.dataUrl.length * 0.75)),
            });
            for (let si = 0; si < sheets.length; si++) {
                dbgSheet('p' + p + '-sheet' + (si + 1) + '-of' + sheets.length, sheets[si].dataUrl);
            }

            // ask the model
            state.phase = '第 ' + p + ' 页：等待模型判断';
            publishRun({ page: p, phase: '模型判断中', liked: state.likedThisRun });
            refreshStatus();
            const meta = buildMetaText(cands.slice(0, lastSheet.to), sheets, p);
            const picks = await callLlm(sheets, meta);
            checkAbort();
            if (!picks.length) {
                log('模型这一页没挑出任何作品，跳过');
                const nav0 = await prepareNextPage(p, likedIds);
                if (nav0) return { liked: state.likedThisRun, pages: pagesDone, nav: nav0 };
                break;
            }
            log('模型挑出：' + picks.map((x) => '#' + x.i + (x.why ? '(' + x.why + ')' : '')).join('、'));

            // verify one by one, then like
            const daily = dailyInfo();
            let cap = Math.min(settings.maxPicks, Math.max(0, settings.dailyCap - daily.likes));
            if (cap <= 0) {
                warn('今日点赞已达上限（' + settings.dailyCap + '），本轮结束');
                break;
            }
            let done = 0;
            for (const pick of picks) {
                if (done >= cap) break;
                checkAbort();
                const cand = cands[pick.i - 1];
                if (!cand) continue;
                state.phase = '第 ' + p + ' 页：核对第 ' + pick.i + ' 号' + (pick.why ? '（' + pick.why + '）' : '');
                refreshStatus();

                let info = null;
                try {
                    info = await getIllustInfo(cand.id);
                } catch (e) {
                    warn('核对 #' + pick.i + ' 失败：' + e.message);
                }
                dbg('like.check', {
                    index: pick.i,
                    why: pick.why,
                    id: cand.id,
                    ok: !!info,
                    likeData: info ? info.likeData : null,
                    xRestrict: info ? info.xRestrict : null,
                    illustType: info ? info.illustType : null,
                    pageCount: info ? info.pageCount : null,
                    bookmarked: info ? !!info.bookmarkData : null,
                    title: info ? info.title : '',
                    tags: info ? info.tags.slice(0, 6) : [],
                });
                if (info) {
                    const alreadyDone = settings.likeMode === 'bookmark' ? !!info.bookmarkData : !!info.likeData;
                    if (alreadyDone) {
                        log('#' + pick.i + (settings.likeMode === 'bookmark' ? ' 已经收藏过了，跳过' : ' 已经赞过了，跳过'));
                        markVisual(cand, 'skip', settings.likeMode === 'bookmark' ? '已收藏' : '已赞');
                        continue;
                    }
                    if (settings.skipR18 && info.xRestrict > 0) {
                        log('#' + pick.i + ' 是 R18，按设置跳过');
                        markVisual(cand, 'skip', 'R18');
                        continue;
                    }
                    if (settings.skipManga && info.illustType === 1) {
                        log('#' + pick.i + ' 是漫画，按设置跳过');
                        markVisual(cand, 'skip', '漫画');
                        continue;
                    }
                }

                state.phase = '第 ' + p + ' 页：点赞 ' + (done + 1) + '/' + cap;
                refreshStatus();
                await sleep(rand(settings.likeDelayMin, settings.likeDelayMax));
                checkAbort();

                let r;
                try {
                    r = await likeOne(cand, info);
                } catch (e) {
                    r = { ok: false, message: String((e && e.message) || e) };
                }
                if (r.ok && r.already) {
                    log('#' + pick.i + ' 的控件显示已经赞过，跳过不计数');
                    markVisual(cand, 'skip', '已赞');
                    continue;
                }
                if (r.ok) {
                    done++;
                    state.likedThisRun++;
                    state.likedThisPage++;
                    likedIds.push(cand.id);
                    rememberLiked(cand.id);
                    addDaily(1);
                    state.lastError = '';
                    markVisual(cand, 'liked', settings.likeMode === 'bookmark' ? '❤️ 已收藏' : '❤️ 已赞');
                    log((settings.likeMode === 'bookmark' ? '已收藏' : '已点赞') + ' #' + pick.i
                        + '（ID ' + cand.id + '，方式 ' + r.how + '）', 'ok');
                    dbg('like.result', { index: pick.i, id: cand.id, ok: true, how: r.how, page: p, total: state.likedThisRun });
                    publishRun({ page: p, phase: '点赞中', liked: state.likedThisRun });
                } else {
                    warn('点赞 #' + pick.i + ' 失败：' + (r.message || '未知'));
                    dbg('like.result', { index: pick.i, id: cand.id, ok: false, how: r.how || '', message: r.message || '', page: p });
                }
            }
            log('第 ' + p + ' 页完成，本页赞了 ' + state.likedThisPage + ' 个');
            pagesDone++;
            state.likedThisPage = 0;
            persistResume(p + 1, likedIds);

            if (dailyInfo().likes >= settings.dailyCap) {
                warn('今日点赞已达上限，停止翻页');
                break;
            }
            if (done === 0 && settings.minPicks > 0) {
                log('本页没有成功点赞，仍然继续下一页');
            }
            const nav1 = await prepareNextPage(p, likedIds);
            if (nav1) return { liked: state.likedThisRun, pages: pagesDone, nav: nav1 };
            break;
        }
        return { liked: state.likedThisRun, pages: pagesDone, nav: null };
    }

    // Pagination: persist the resume point and return the next page URL (startRun navigates)
    async function prepareNextPage(p, likedIds) {
        if (p >= settings.maxPages) {
            log('已到设置的最多页数（' + settings.maxPages + ' 页）');
            return null;
        }
        const next = p + 1;
        persistResume(next, likedIds);
        publishRun({ page: next, phase: '翻页中', liked: state.likedThisRun });
        state.phase = '第 ' + next + ' 页：准备翻页';
        refreshStatus();
        const url = new URL(location.href);
        url.searchParams.set('p', String(next));
        await sleep(600);
        checkAbort();
        log('翻到第 ' + next + ' 页：' + url.pathname + url.search);
        dbg('nav', { from: p, to: next, url: url.toString() });
        return url.toString();
    }

    // ---- Page 1: the work grid only holds the page you are on, so a cycle has to start
    // (and finish) at the top of the list. A tab left on ?p=3 keeps seeing page 3 only,
    // because runPages walks from startPage up to maxPages - which is exactly how this
    // script used to get stuck: every hour it re-read the same page 3.
    // Pixiv's own "first page" link is this URL without ?p=, so dropping the param is the
    // cleanest way up; other query params the user may have added are kept.
    function pageOneUrl(href) {
        const url = new URL(href || location.href);
        url.searchParams.delete('p');
        return url.toString();
    }

    // A trigger that was handed over to the page-1 reload: read it once, then forget it.
    function takeWantRun() {
        const w = LS.get(LSK.wantRun);
        if (!w) return null;
        LS.del(LSK.wantRun);
        const age = Date.now() - (w.ts || 0);
        if (age > WANT_RUN_TTL) {
            warn('上一页交过来的触发已经过期（' + Math.round(age / 1000) + ' 秒前），忽略');
            return null;
        }
        return w;
    }

    // Does a run that is about to start need to be sent back to page 1 first?
    // A resumed run must not (it continues a run in flight, one page at a time), and a
    // handoff that already tried and landed elsewhere is let through to avoid ping-pong.
    function needsPageOne(pageNow, kind, allowMidPage) {
        if (allowMidPage) return false;
        if (kind === 'resume') return false;
        return Number(pageNow || 1) > 1;
    }

    // Reload this list from page 1. `wantRun` = the navigation happens *because* a cycle is
    // due, so the fresh page must pick the trigger up (LSK.wantRun) and start right away;
    // without it the tab just parks on page 1 and waits for the cooldown.
    function reloadFromPageOne(kind, why, wantRun) {
        const from = PAGE_NOW;
        const url = pageOneUrl();
        if (wantRun) LS.set(LSK.wantRun, { ts: Date.now(), kind: kind || 'auto', from, why: why || '' });
        state.phase = wantRun ? '回到第 1 页，接着开始本轮' : '本轮结束，回到第 1 页待命';
        log('重新加载第 1 页' + (from > 1 ? '（停在 ?p=' + from + '，那里只看得到第 ' + from + ' 页）' : '')
            + (why ? ' · ' + why : ''));
        dbg('nav.page1', { from, to: 1, kind: kind || '', why: why || '', want: !!wantRun, url });
        refreshStatus();
        setTimeout(() => {
            // Set only once the jump really starts: startRun's finally block still has to
            // clear the resume/run records of the cycle that just finished.
            state.navigating = true;
            refreshStatus();
            location.replace(url);
        }, PAGE1_NAV_DELAY);
        // If the jump never happens (blocked / overridden), do not freeze the scheduler.
        setTimeout(() => {
            if (state.navigating) {
                state.navigating = false;
                warn('回到第 1 页的跳转没生效，定时器已恢复');
                refreshStatus();
            }
        }, PAGE1_NAV_DELAY + 15000);
    }

    async function startRun(kind, startPage, allowMidPage) {
        const run = runStatus();
        if (run.active && !run.mine) {
            warn('另一个标签页正在活动，本次忽略');
            return false;
        }
        if (state.running) {
            warn('本页已有活动在进行');
            return false;
        }
        // A new cycle (auto or manual) must read the list from the top; only a resumed run
        // continues where it left off. Reload page 1 and let the fresh page take it over.
        if (needsPageOne(PAGE_NOW, kind, allowMidPage)) {
            reloadFromPageOne(kind, '当前在第 ' + PAGE_NOW + ' 页，先回到第 1 页再开始', true);
            return false;
        }
        reloadSettings();
        if (commitForm()) log('已把面板里刚填的设置存下来', 'ok');
        claimLock(true);
        state.running = true;
        state.navigating = false;
        DBG.runStartedAt = Date.now();
        state.runId = 'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
        state.page = startPage || PAGE_NOW;
        state.likedThisRun = 0;
        state.likedThisPage = 0;
        state.lastError = '';
        // A resumed run continues the counters from the page we came from
        let seedIds = [];
        if (kind === 'resume') {
            const rs = LS.get(LSK.resume);
            if (rs) {
                state.likedThisRun = rs.total || 0;
                seedIds = rs.ids || rs.liked || [];
                log('接手上一页进度：已赞 ' + state.likedThisRun + ' 个');
            }
        }
        publishRun({ runId: state.runId, owner: TAB_ID, page: state.page, phase: '启动', startedAt: Date.now(), liked: 0 });
        LS.set(LSK.lastRun, Date.now());
        log('==== 开始活动（' + (kind === 'manual' ? '手动' : kind === 'resume' ? '断点续跑' : '自动') + '）第 ' + state.page + ' 页 ====');
        dbgSnapshot('run-start', { kind, startPage: state.page, runId: state.runId });
        refreshStatus();

        // heartbeat
        const hb = setInterval(() => {
            if (!state.running) return;
            claimLock(true);
            publishRun({ page: state.page, phase: state.phase, liked: state.likedThisRun });
        }, 8000);

        let result = null;
        try {
            result = await runPages(state.page, seedIds);
            if (result.nav) {
                // more pages left: keep the resume record; maybeResume() on the next page takes over
                state.navigating = true;
                state.phase = '第 ' + (state.page + 1) + ' 页：翻页跳转中';
                log('跳转到下一页继续…');
                const target = result.nav;
                setTimeout(() => { location.href = target; }, 600);
            } else {
                state.phase = '完成：本轮赞了 ' + state.likedThisRun + ' 个';
                log('==== 活动结束：共点赞 ' + state.likedThisRun + ' 个，完成 ' + result.pages + ' 页 ====', 'ok');
                LS.set(LSK.lastResult, { ts: Date.now(), liked: state.likedThisRun, pages: result.pages, error: '' });
                dbg('run.finish', {
                    kind, liked: state.likedThisRun, pages: result.pages,
                    ms: Date.now() - DBG.runStartedAt, dailyLikes: dailyInfo().likes,
                });
                if (settings.notify && state.likedThisRun > 0) {
                    try {
                        GM_notification({
                            title: 'Pixiv 活人感活动完成',
                            text: '本轮点赞 ' + state.likedThisRun + ' 个，共 ' + result.pages + ' 页',
                            timeout: 6000,
                        });
                    } catch (e) { /* ignore */ }
                }
                // Park the tab back at the top of the list: the next cycle has to read pages
                // 1-3 again, and a tab left on ?p=2/?p=3 could only ever see that one page.
                if (PAGE_NOW !== 1) reloadFromPageOne(kind, '本轮结束，回到列表开头', false);
            }
        } catch (e) {
            if (e instanceof Aborted) {
                state.phase = '已停止';
                log('活动被手动停止（本轮已赞 ' + state.likedThisRun + ' 个）', 'warn');
                dbg('run.aborted', { liked: state.likedThisRun, page: state.page });
            } else {
                state.phase = '出错：' + truncate(e.message || String(e), 60);
                state.lastError = e.message || String(e);
                err('活动出错：' + (e.message || e));
                LS.set(LSK.lastResult, { ts: Date.now(), liked: state.likedThisRun, pages: 0, error: state.lastError });
                dbgErr('run.error', e, { liked: state.likedThisRun, page: state.page, phase: state.phase });
                if (settings.notify) {
                    try { GM_notification({ title: 'Pixiv 活人感活动出错', text: truncate(state.lastError, 120), timeout: 8000 }); } catch (e2) { /* ignore */ }
                }
            }
        } finally {
            clearInterval(hb);
            state.running = false;
            if (!state.navigating) {
                LS.del(LSK.resume);
                clearRun();
            }
            refreshStatus();
            dbgFlush();
        }
        return true;
    }

    async function manualTrigger() {
        const run = runStatus();
        if (run.active && !run.mine) {
            warn('另一个标签页正在活动中，请等它结束再手动触发');
            return;
        }
        if (state.running) {
            warn('本页已经在跑了');
            return;
        }
        if (state.navigating) {
            warn('正在翻页跳转，稍等一下');
            return;
        }
        // Pick up whatever is in the form / in storage before checking the key
        if (commitForm()) log('已把面板里刚填的设置存下来', 'ok');
        reloadSettings();
        if (!settings.apiKey) {
            warn('没读到 API Key：在面板「设置」最上面的输入框里填一次即可（改动会自动保存），'
                + '填完再点「立即触发」');
            if (UI.built) UI.shadow.querySelector('[data-f="settings"]').open = true;
            refreshStatus();
            return;
        }
        log('手动触发');
        await startRun('manual', PAGE_NOW);
    }

    async function debugSheetOnly() {
        if (state.running) { warn('正在活动中，无法生成调试拼图'); return; }
        try {
            const n = await waitForGrid(15000);
            log('调试：解析到 ' + n + ' 件作品');
            const cands = collectCandidates().slice(0, settings.maxCells);
            dbg('debug.sheet', { gridCount: n, stats: collectStats, kept: cands.length, probe: cands.length ? undefined : domProbe() });
            if (!cands.length) { warn('没有解析到作品'); return; }
            const sheets = await buildSheets(cands, PAGE_NOW, (d, t) => {
                state.phase = '调试拼图 ' + d + '/' + t;
                refreshStatus();
            });
            setPreview(sheets[0].dataUrl);
            state.phase = '调试拼图完成（' + sheets.length + ' 张，未调用模型）';
            log('调试拼图完成，点面板里的预览图可放大查看', 'ok');
            dbg('debug.sheet.built', { sheets: sheets.length, cells: cands.length, sample: cands.slice(0, 8).map((c) => ({ id: c.id, alt: c.alt })) });
            for (let si = 0; si < sheets.length; si++) {
                dbgSheet('debug-p' + PAGE_NOW + '-sheet' + (si + 1), sheets[si].dataUrl);
            }
        } catch (e) {
            err('调试拼图失败：' + (e.message || e));
            dbgErr('debug.sheet.error', e);
        }
        refreshStatus();
    }

    async function testApi() {
        commitForm();
        reloadSettings();
        if (!settings.apiKey) { warn('没读到 API Key：在「设置」最上面的输入框填一次即可（会自动保存）'); return; }
        const btn = UI.shadow.querySelector('[data-act="test"]');
        if (btn) btn.textContent = '⏳';
        const t0 = Date.now();
        const model = normalizeModel(settings.model);
        try {
            const base = String(settings.baseUrl || DEFAULT_SETTINGS.baseUrl).replace(/\/+$/, '');
            const r = await gmRequest({
                method: 'POST',
                url: base + '/chat/completions',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.apiKey },
                data: JSON.stringify({
                    model,
                    messages: [{ role: 'user', content: '只回复两个字：可以' }],
                    max_tokens: 32,
                    thinking: { type: 'disabled' },
                    stream: false,
                }),
                responseType: 'text',
                timeout: 60000,
            });
            if (r.status >= 200 && r.status < 300) {
                let txt = '';
                try {
                    const j = JSON.parse(r.responseText);
                    txt = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
                } catch (e) { /* ignore */ }
                log('API 正常（' + (Date.now() - t0) + ' ms · ' + model + '）：' + truncate(String(txt), 30), 'ok');
                dbg('api.test', { ok: true, ms: Date.now() - t0, model, base: settings.baseUrl, reply: truncate(String(txt), 60) });
            } else {
                warn('API 返回 HTTP ' + r.status + '：' + truncate(r.responseText || '', 140));
                dbg('api.test', { ok: false, status: r.status, ms: Date.now() - t0, model, base: settings.baseUrl, body: r.responseText });
            }
        } catch (e) {
            err('API 测试失败：' + (e.message || e));
            dbgErr('api.test', e, { ok: false, model, base: settings.baseUrl });
        } finally {
            if (btn) btn.textContent = '🧪';
        }
    }

    // One click, no side effects: proves where the CSRF token comes from, whether the
    // like endpoint accepts it, and what the like control in a card actually looks like.
    async function likeSelfCheck() {
        log('==== 点赞自检（不会真的点赞）====');
        const info = csrfInfo();
        log('CSRF token：' + (info.found
            ? ('已获取 · 来源 ' + info.source + ' · ' + info.length + ' 字符')
            : '没找到（来源探测 ' + info.source + '）'));
        let probe = null;
        try {
            probe = await probeLikeApi();
            const verdict = {
                'healthy': '接口正常：token 与请求格式都被接受（用不存在的 id 查才回 404），'
                    + '真实点赞应该能走通',
                'like-ok': '接口正常（探测请求直接 2xx）',
                'token-rejected': 'token 被拒：不带 token 或 token 无效时返回「请重新登录」。'
                    + '看看上面 C 行是否同样，若是则 token 没被正确带上',
                'shape-rejected': '请求体被拒（「不正确的请求」）：id 非法或 body 不是 JSON',
                'token-irrelevant': '带 token 与不带 token 返回一模一样 → 问题不在 token',
                'unknown': '结果不明，看下面每一行的原始响应',
            }[probe.verdict];
            log('接口探测（9 位不存在的 illust_id=' + probe.id + '，无副作用）：');
            probe.rows.forEach((r) => {
                log('  ' + r.label + ' → ' + (r.error ? ('异常 ' + r.error)
                    : ('HTTP ' + r.status + ' ' + (r.body || '（空）'))));
            });
            log('判定：' + verdict, probe.verdict === 'healthy' || probe.verdict === 'like-ok' ? 'ok' : 'warn');
        } catch (e) {
            warn('接口探测失败：' + ((e && e.message) || e));
        }
        dbg('like.selfcheck', { csrf: info, probe });

        const cands = collectCandidates();
        if (!cands.length) {
            warn('页面上没解析到作品，无法检查点赞控件');
            return;
        }
        const cand = cands[0];
        const scope = ownerScope(cand.anchor);
        const controls = findLikeControls(scope);
        log('第 1 件作品 ID ' + cand.id + ' · 容器 <' + (scope ? scope.tagName.toLowerCase() : '?') + '>'
            + ' class="' + (scope ? String(scope.className || '').slice(0, 40) : '') + '"');
        if (controls.length) {
            log('识别到 ' + controls.length + ' 个疑似点赞控件：', 'ok');
            controls.slice(0, 4).forEach((c, i) => {
                log('  [' + (i + 1) + '] <' + c.tag + '> pressed=' + (c.pressed || '-') + ' · ' + truncate(c.sig, 140));
            });
        } else {
            warn('这个卡片里没识别出点赞控件，已把 DOM 结构写进诊断（like.dom）');
        }
        const dump = dumpCardDom(cand, 3000);
        log('卡片 DOM（前 300 字）：' + truncate(dump.html || '', 300));
        dbg('like.selfcheck.dom', Object.assign({
            controls: controls.slice(0, 6).map((c) => ({ tag: c.tag, pressed: c.pressed, sig: c.sig })),
        }, dump));
        log('自检完成：可点「复制诊断」把结果发出来', 'ok');
        refreshStatus();
    }

    // ==================== Scheduler ====================
    let firstLoadAt = Date.now();
    let ticking = false;

    // pixiv's PHPSESSID is HttpOnly, so document.cookie cannot see it - the old check
    // reported "not logged in" on a perfectly logged-in page. A CSRF token only exists
    // on an authenticated page (it is embedded in the page state), so use that.
    function loggedIn() {
        if (csrfToken()) return true;
        try {
            if (document.querySelector('a[href^="/users/"], a[href*="/users/"]')) return true;
        } catch (e) { /* ignore */ }
        return false;
    }

    async function schedulerTick() {
        if (ticking) return;
        ticking = true;
        try {
            if (state.running || state.navigating) return;
            reloadSettings();   // another tab may have filled in the API key since we booted
            const lock = freshLock();
            if (!lock) {
                // No active leader -> stagger randomly, then claim, to avoid simultaneous claims
                await sleep(rand(200, 900));
                if (freshLock()) return;
                if (!claimLock(false)) return;
                log('本标签页成为主控（负责定时触发）');
            } else if (lock.id !== TAB_ID) {
                return; // another tab is the leader
            } else {
                LS.set(LSK.lock, { id: TAB_ID, hb: Date.now() });
            }

            // Tab was closed mid-pagination -> whoever takes over finishes the run
            const rs = LS.get(LSK.resume);
            if (rs && Date.now() - (rs.ts || 0) < RESUME_TTL && rs.page === PAGE_NOW && !freshRun()) {
                log('发现别处中断的活动记录（第 ' + rs.page + ' 页），本页接手继续');
                await startRun('resume', PAGE_NOW);
                return;
            }

            // A trigger (auto or manual) that first reloaded page 1 hands itself over
            // through LSK.wantRun: pick it up here, on the fresh page, and start right away
            // - the cooldown check below would be a no-op for a manual trigger.
            const want = takeWantRun();
            if (want) {
                log('接手上一页交过来的触发（' + (want.why || want.kind) + '）');
                if (PAGE_NOW !== 1) warn('回到第 1 页似乎没成功（当前第 ' + PAGE_NOW + ' 页），就在这一页开始');
                await startRun(want.kind || 'auto', PAGE_NOW, PAGE_NOW !== 1);
                return;
            }

            if (!settings.autoEnabled) return;
            if (freshRun()) return;               // a run is in progress (even on another page)
            if (!settings.apiKey) return;         // no API key -> do not auto-run, avoids error spam
            if (!loggedIn()) {
                if (!state._loginWarned) { state._loginWarned = true; warn('似乎没有登录 pixiv，暂停自动活动'); }
                return;
            }

            const last = LS.get(LSK.lastRun);
            const due = last
                ? last + settings.cooldownMin * 60000 + seededJitter(last, settings.jitterMin)
                : firstLoadAt + 60 * 1000; // 60s of grace on first load
            if (Date.now() < due) return;

            if (dailyInfo().likes >= settings.dailyCap) {
                if (!state._capWarned || Date.now() - state._capWarned > 600000) {
                    state._capWarned = Date.now();
                    warn('今日点赞已达上限，今天不再自动触发');
                }
                return;
            }
            log('冷却结束，自动触发');
            dbg('schedule.trigger', {
                kind: 'auto', last, due, now: Date.now(),
                dailyLikes: dailyInfo().likes, pageAgeMs: Date.now() - firstLoadAt,
            });
            // The grid is only a snapshot of when this page was loaded: a tab that has been
            // sitting for an hour would ask the model about an hour-old list. Reload page 1
            // first and let the fresh page take the trigger over (through LSK.wantRun).
            if (Date.now() - firstLoadAt > STALE_PAGE_MS) {
                reloadFromPageOne('auto', '刷新列表后开始本轮', true);
                return;
            }
            await startRun('auto', PAGE_NOW);
        } finally {
            ticking = false;
        }
    }

    // ==================== Resume ====================
    function maybeResume() {
        const rs = LS.get(LSK.resume);
        if (!rs) return false;
        if (Date.now() - (rs.ts || 0) > RESUME_TTL) { LS.del(LSK.resume); return false; }
        if (rs.page !== PAGE_NOW) {
            log('发现未完成的记录（第 ' + rs.page + ' 页），但当前是第 ' + PAGE_NOW + ' 页，已丢弃');
            LS.del(LSK.resume);
            return false;
        }
        const run = freshRun();
        if (run && run.owner !== TAB_ID) {
            warn('另一个标签页接手的活动，本页不再重复执行');
            LS.del(LSK.resume);
            return false;
        }
        claimLock(true);
        log('检测到未完成的活动，继续第 ' + PAGE_NOW + ' 页');
        dbg('resume', { resume: rs, run: run || null });
        setTimeout(() => {
            startRun('resume', PAGE_NOW).catch((e) => err('续跑失败：' + ((e && e.message) || e)));
        }, 800);
        return true;
    }

    // ==================== Boot ====================
    function scriptVersion() {
        try {
            if (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) return GM_info.script.version;
        } catch (e) { /* ignore */ }
        return '1.01';
    }

    function boot() {
        restorePersisted();
        buildUI();
        refreshStatus();
        log('脚本已加载（v' + scriptVersion() + '）· 第 ' + PAGE_NOW + ' 页 · ' + (isLeader() ? '主控' : '从属'));
        if (pendingMigrations.length) {
            pendingMigrations.forEach((n) => log('设置迁移：' + n, 'ok'));
            log('如果你自己改过这些项，面板里改回去即可；迁移只动「还是旧默认值」的那些', 'warn');
        }
        dbgSnapshot('boot', { state: { running: state.running, phase: state.phase } });
        if (settings.debugUpload) {
            // Probe the collector so the panel shows whether diagnostics actually work
            gmRequest({ method: 'GET', url: dbgEndpoint() + '/health', responseType: 'text', timeout: 4000 })
                .then((r) => {
                    const ok = r.status >= 200 && r.status < 300;
                    DBG.collectorUp = ok;
                    if (ok) log('诊断收集服务在线：' + dbgEndpoint(), 'ok');
                    else warn('诊断收集服务返回 HTTP ' + r.status + '（' + dbgEndpoint() + '）');
                    refreshStatus();
                })
                .catch((e) => {
                    DBG.collectorUp = false;
                    DBG.lastError = (e && e.message) || String(e);
                    log('诊断收集服务没连上（' + DBG.lastError + '）。没开服务不影响使用；'
                        + '要排查就双击 servers/启动Pixiv诊断服务.bat，再点「立即上传」。'
                        + '如果它报端口被占用，说明有旧的收集服务僵在 8799 上（任务管理器结束 python.exe 再启动），'
                        + '或者你也可以换个端口起：python servers/pixiv_debug_server.py --port 8801，'
                        + '然后把设置里的诊断服务地址改成 http://127.0.0.1:8801', 'warn');
                    refreshStatus();
                });
        }
        if (!settings.apiKey) {
            warn('还没配置 DeepSeek API Key，点击面板「设置」填入后即可自动活动');
            if (UI.built) UI.shadow.querySelector('[data-f="settings"]').open = true;
        }

        // cross-tab events
        window.addEventListener('storage', (e) => {
            if (!e.key || e.key.indexOf(PREFIX) !== 0) return;
            const k = e.key.slice(PREFIX.length);
            if (k === LSK.abort) {
                log('收到停止信号');
            }
            refreshStatus();
        });

        // Minimising the window (or switching tabs) hides the page, and browsers then
        // throttle timers - execution continues, just slower. Say so once, in the panel.
        document.addEventListener('visibilitychange', () => {
            const hidden = document.hidden;
            dbg('visibility', { hidden, running: state.running });
            if (hidden) {
                if (state.running) warn('页面切到后台/被最小化：浏览器会开始限速定时器，本轮会变慢但不会中断');
            } else if (state.running) {
                log('页面回到前台，定时器恢复正常速度');
            }
            refreshStatus();
        });

        // unattended scheduling
        setInterval(() => {
            schedulerTick().catch((e) => err('调度异常：' + ((e && e.message) || e)));
        }, 15000);
        setInterval(() => {
            try { refreshStatus(); } catch (e) { /* ignore */ }
        }, TICK_MS);

        // after 1.5s decide whether to resume a run
        setTimeout(() => {
            try {
                if (!maybeResume()) schedulerTick().catch((e) => err('调度异常：' + ((e && e.message) || e)));
            } catch (e) { err('启动异常：' + ((e && e.message) || e)); }
        }, 1500);

        // menu commands
        try {
            GM_registerMenuCommand('立即触发一次活动', () => manualTrigger());
            GM_registerMenuCommand('仅生成拼图（调试）', () => debugSheetOnly());
            GM_registerMenuCommand('点赞自检（不会真的点赞）', () => likeSelfCheck());
            GM_registerMenuCommand('抓状态样本（只读）', () => captureStateSamples(6));
            GM_registerMenuCommand('重置面板位置', () => resetPanelPos());
            GM_registerMenuCommand('撤销本脚本加过的收藏', () => undoScriptBookmarks());
            GM_registerMenuCommand('测试 API 连通性', () => testApi());
        } catch (e) { /* ignore */ }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
})();
