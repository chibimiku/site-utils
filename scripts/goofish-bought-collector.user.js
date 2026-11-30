// ==UserScript==
// @name         Goofish Bought Full Collector
// @namespace    https://www.goofish.com/
// @version      1.3.0
// @description  Auto-scrolls https://www.goofish.com/bought, captures mtop.idle.web.trade.bought.list API responses, saves full bought-order data as JSON, optional page limit, live page-progress badge, diagnostics export for page-structure analysis
// @author       You
// @match        https://www.goofish.com/bought*
// @match        https://www.goofish.com/*
// @match        https://*.goofish.com/*
// @icon         https://www.goofish.com/favicon.ico
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      h5api.m.goofish.com
// @connect      api.m.goofish.com
// @connect      mtop.m.goofish.com
// @connect      *.goofish.com
// @connect      img.alicdn.com
// @connect      gw.alicdn.com
// @connect      *.alicdn.com
// @updateURL    http://127.0.0.1:3080/userscripts/goofish-bought-collector.user.js
// @downloadURL  http://127.0.0.1:3080/userscripts/goofish-bought-collector.user.js
// @run-at       document-start
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    // ===================== Constants =====================
    const SCRIPT_NAME = 'Goofish Bought Full Collector';
    const SCRIPT_VERSION = '1.3.0';

    // APIs to fully capture (matched by URL substring)
    const TARGET_APIS = [
        'mtop.idle.web.trade.bought.list',
    ];

    // Pagination field names seen in the bought-list request payloads
    const PAGE_KEYS = ['pageNumber', 'page', 'pageNum', 'pageNo'];       // page counters
    const CURSOR_KEYS = ['offsetRow', 'lastEndRow', 'endRow', 'startRow']; // cursor fields

    const CONFIG = {
        STORAGE_ORDERS_KEY: 'gf_bought_v1_orders',
        STORAGE_RAW_KEY: 'gf_bought_v1_raw',
        MAX_RAW_KEEP: 200,          // max raw responses kept in memory
        MAX_STORED_ORDERS: 2000,    // max orders persisted to GM storage
        MAX_STORED_RAW: 30,         // max raw responses persisted to GM storage
        STALE_LIMIT: 3,             // consecutive rounds without ANY request => bottom
        STUCK_LIMIT: 4,             // rounds with identical pagination payload & no new orders => stuck
        AUTO_RETRY_LIMIT: 3,        // max auto-restarts (page reload) on false bottom/stuck
        AUTO_RETRY_WAIT_MS: 3000,   // pause before an auto-restart
        FORGE_DELAY_MS: 1200,       // delay between forged (direct API) page requests
        FORGE_TIMEOUT_MS: 20000,    // timeout for a forged request
        FAST_FIRST_WAIT_MS: 8000,   // max wait for the page's first API response before fast paging
        SCROLL_STEP_MS: 120,        // interval between scroll steps
        SETTLE_MS: 800,             // extra wait after reaching the bottom
        SAVE_DEBOUNCE_MS: 1500,     // auto-save debounce
    };

    // ===================== State =====================
    const state = {
        running: false,
        maxPages: 0,            // 0 = all pages
        waitMs: 5000,           // timeout for waiting on new data each round
        pagesLoaded: 0,         // pages loaded (rounds whose response added new orders)
        maxHint: 0,             // highest page number parsed from URLs/responses
        staleRounds: 0,
        ordersMap: new Map(),   // key: 'o:' + orderId -> {id, pageHint, seq, data}
        rawResponses: [],       // {seq, capturedAt, method, url, size, pageHint, payloadPage, payloadSig, ret, newOrders, hasNext, totalCount, itemCount, parsed}
        otherApiLog: [],        // summary log of non-target mtop APIs (debug mode)
        debug: true,            // debug mode (on by default for initial analysis)
        totalCount: 0,          // total orders reported by the API (data.totalCount)
        hasNext: null,          // last response's nextPage signal: true/false/null (unknown)
        lastNextPage: null,     // raw nextPage value of the last response
        lastPayloadSig: '',     // pagination signature of the last response's request payload
        stuckRounds: 0,         // consecutive rounds with identical payload & no new orders
        autoRetry: true,        // restart (page reload) on false bottom/stuck (persisted)
        retriesUsed: 0,         // auto-restarts already performed this run
        fastMode: true,         // forge next-page API requests directly (persisted)
        lastRequest: null,      // last captured request template {url, method, body} for forging
        forgeAttempts: 0,       // forged requests sent this session
        forgeErrors: [],        // forge failure reasons (cap 10)
        signVerified: null,     // {token, appKey, variant} once the sign algorithm matches
        forgeCursor: false,     // offsetRow cursor mode (past the pageNumber window)
        cursorOffset: 0,        // next offsetRow to request in cursor mode
        paginationProbeDone: false, // one-shot probe for the offsetRow cursor mode
    };

    let eventSeq = 0;           // incremented per recorded response, used to wait for new events
    let saveTimer = null;

    // ===================== Helpers =====================
    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

    function log(...args) { console.log('[' + SCRIPT_NAME + ']', ...args); }

    function nowISO() { return new Date().toISOString(); }

    function ts() {
        const d = new Date();
        const p = n => String(n).padStart(2, '0');
        return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
    }

    function isTargetApi(url) {
        if (!url || typeof url !== 'string') return false;
        return TARGET_APIS.some(api => url.indexOf(api) !== -1);
    }

    function isAnyMtop(url) {
        return /mtop\.[a-zA-Z0-9_.]+/.test(url || '');
    }

    // ===================== Network interception (installed at document-start) =====================
    function initHooks() {
        const w = unsafeWindow;
        if (!w) return;

        // ---- 1. fetch ----
        if (typeof w.fetch === 'function' && !w.fetch.__gfWrapped) {
            const origFetch = w.fetch;
            const wrapped = function (input, init) {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                // our own forged requests carry this marker — never intercept them
                try {
                    const hdrs = normalizeHeaders((init && init.headers) || (input && input.headers) || null);
                    if (hdrs && hdrs['x-gf-forge']) return origFetch.apply(this, arguments);
                } catch (e) { }
                if (isTargetApi(url) || (state.debug && isAnyMtop(url))) {
                    try {
                        const body = (init && init.body) || (input && input.body) || null;
                        const headers = normalizeHeaders((init && init.headers) || (input && input.headers) || null);
                        return origFetch.apply(this, arguments).then(resp => {
                            try {
                                const clone = resp.clone();
                                const method = (init && init.method) || (input && input.method) || 'GET';
                                clone.text().then(text => handleApiText(url, text, method, body, headers));
                            } catch (e) { }
                            return resp;
                        });
                    } catch (e) { }
                }
                return origFetch.apply(this, arguments);
            };
            wrapped.__gfWrapped = true;
            wrapped.__gfOriginal = origFetch;
            w.fetch = wrapped;
            log('hooked window.fetch');
        }

        // ---- 2. XMLHttpRequest ----
        try {
            const proto = XMLHttpRequest.prototype;
            if (proto.open && !proto.open.__gfWrapped) {
                const origOpen = proto.open;
                const origSend = proto.send;
                const origSetHeader = proto.setRequestHeader;
                const wrappedOpen = function (method, url) {
                    this.__gfUrl = url;
                    this.__gfMethod = String(method || 'GET').toUpperCase();
                    this.__gfHeaders = null;
                    return origOpen.apply(this, arguments);
                };
                wrappedOpen.__gfWrapped = true;
                proto.open = wrappedOpen;
                // capture the request headers the page sets (anti-bot headers like
                // x-mini-wua are required for forged requests too)
                proto.setRequestHeader = function (name, value) {
                    try {
                        if (!this.__gfHeaders) this.__gfHeaders = {};
                        this.__gfHeaders[String(name).toLowerCase()] = String(value);
                    } catch (e) { }
                    return origSetHeader.apply(this, arguments);
                };
                proto.send = function () {
                    const url = this.__gfUrl || '';
                    const body = arguments.length > 0 ? arguments[0] : null;
                    const realMethod = this.__gfMethod || 'GET';
                    if (isTargetApi(url) || (state.debug && isAnyMtop(url))) {
                        this.addEventListener('load', () => {
                            try {
                                let text = '';
                                if (this.responseType === 'json' && this.response) {
                                    text = JSON.stringify(this.response);
                                } else {
                                    text = this.responseText || '';
                                }
                                handleApiText(url, text, realMethod, body, this.__gfHeaders || null);
                            } catch (e) { }
                        });
                    }
                    return origSend.apply(this, arguments);
                };
                log('hooked XMLHttpRequest (headers too)');
            }
        } catch (e) {
            log('failed to hook XHR:', e);
        }

        // ---- 3. JSONP (script injection) refetch ----
        try {
            const observer = new MutationObserver(muts => {
                for (const m of muts) {
                    for (const node of m.addedNodes) {
                        if (node.nodeType !== 1) continue;
                        const src = node.src || (node.querySelector && node.querySelector('script[src]') && node.querySelector('script[src]').src) || '';
                        if (!src || !isTargetApi(src)) continue;
                        // skip if this exact URL was already captured
                        if (state.rawResponses.some(r => r.url === src)) continue;
                        // The page calls the API via JSONP, whose response body is not exposed
                        // to the page; refetch the same URL with GM_xmlhttpRequest (cookies are
                        // sent automatically, the sign stays valid for a short window).
                        try {
                            GM_xmlhttpRequest({
                                method: 'GET',
                                url: src,
                                timeout: 20000,
                                onload: res => {
                                    if (res.status >= 200 && res.status < 300 && res.responseText) {
                                        handleApiText(src, res.responseText, 'JSONP-refetch');
                                    }
                                },
                                onerror: err => log('JSONP refetch failed:', (err && err.error) || '', src.slice(0, 140)),
                                ontimeout: () => log('JSONP refetch timeout:', src.slice(0, 140)),
                            });
                        } catch (e) {
                            log('JSONP refetch error:', e);
                        }
                    }
                }
            });
            observer.observe(document, { childList: true, subtree: true });
            log('hooked JSONP script observer');
        } catch (e) {
            log('JSONP observer init failed:', e);
        }
    }

    // ===================== Response handling =====================
    function normalizeHeaders(h) {
        if (!h) return null;
        const out = {};
        try {
            if (typeof h.forEach === 'function') {
                h.forEach((v, k) => { out[String(k).toLowerCase()] = String(v); });
            } else if (Array.isArray(h)) {
                for (const pair of h) if (pair && pair.length === 2) out[String(pair[0]).toLowerCase()] = String(pair[1]);
            } else if (typeof h === 'object') {
                for (const k of Object.keys(h)) out[k.toLowerCase()] = String(h[k]);
            }
        } catch (e) { }
        return Object.keys(out).length ? out : null;
    }

    function handleApiText(url, text, method, body, headers) {
        if (!text || typeof text !== 'string') return;
        const trimmed = text.trim();
        if (!trimmed) return;

        // Non-target API: in debug mode, record a summary only
        if (!isTargetApi(url)) {
            if (state.debug && state.otherApiLog.length < 100) {
                const ret = (trimmed.match(/"ret"\s*:\s*\["([^"]*)"/) || [])[1] || '';
                state.otherApiLog.push({ capturedAt: nowISO(), url: url.slice(0, 200), size: text.length, ret });
            }
            return;
        }

        let parsed = null;
        try {
            if (trimmed[0] === '{' || trimmed[0] === '[') {
                parsed = JSON.parse(trimmed);
            } else {
                // JSONP: xxx({...});
                const m = trimmed.match(/^[^(]*\(([\s\S]*)\)\s*;?\s*$/);
                if (m) parsed = JSON.parse(m[1]);
            }
        } catch (e) {
            // with valueType=string, data may be a double-encoded JSON string; try once more
            try {
                const t2 = JSON.parse(trimmed);
                if (typeof t2 === 'string') parsed = JSON.parse(t2);
            } catch (e2) { }
        }
        if (!parsed) {
            log('⚠ response parse failed, url:', url.slice(0, 160), 'head:', trimmed.slice(0, 80));
            return;
        }

        // unwrap stringified data field
        if (parsed && parsed.data && typeof parsed.data === 'string') {
            try {
                const d = JSON.parse(parsed.data);
                if (d && typeof d === 'object') parsed = Object.assign({}, parsed, { data: d });
            } catch (e) { }
        }

        recordResponse(url, parsed, text.length, method || 'GET', body, headers);
    }

    // Extract pagination info from a request payload (mtop sends it in the POST body,
    // often as a JSON string inside a "data" field)
    function parsePayload(body) {
        if (!body) return null;
        try {
            let obj = (typeof body === 'string') ? null : body;
            if (typeof body === 'string') {
                const t = body.trim();
                if (!t) return null;
                if (t[0] === '{' || t[0] === '[') {
                    obj = JSON.parse(t);
                } else {
                    const sp = new URLSearchParams(t);
                    const d = sp.get('data');
                    if (d) obj = JSON.parse(d);
                }
            }
            if (!obj || typeof obj !== 'object') return null;
            const out = { page: null, lastEndRow: null };
            let dataObj = obj;
            if (typeof obj.data === 'string') {
                try { dataObj = JSON.parse(obj.data); } catch (e) { dataObj = obj; }
            }
            for (const k of PAGE_KEYS) {
                if (dataObj[k] !== undefined && dataObj[k] !== null && String(dataObj[k]).trim() !== '' && !isNaN(Number(dataObj[k]))) {
                    out.page = Number(dataObj[k]);
                    break;
                }
            }
            for (const k of CURSOR_KEYS) {
                if (dataObj[k] !== undefined && dataObj[k] !== null) { out.lastEndRow = String(dataObj[k]); break; }
            }
            return out;
        } catch (e) { }
        return null;
    }

    // Normalize the response's nextPage field into true/false/null (unknown)
    function parseNextPage(np) {
        if (np === undefined || np === null) return null;
        if (typeof np === 'boolean') return np;
        if (np === '') return false;
        if (typeof np === 'number') return np > 0;
        const n = Number(np);
        if (!isNaN(n)) return n > 0;
        if (typeof np === 'string') return np.toLowerCase() === 'true';
        return null;
    }

    function recordResponse(url, parsed, size, method, body, headers) {
        // dedupe: the same request can reach us twice when an older fetch wrapper
        // (from a previous script instance) still intercepts our forged requests
        if (state.rawResponses.length > 0) {
            const last = state.rawResponses[state.rawResponses.length - 1];
            if (last && last.url === url && String(last.bodyRaw || '') === String(body || '') && Date.now() - (last.recAt || 0) < 8000) {
                log('skipping duplicate record of the same request (dedupe)');
                return;
            }
        }
        const seq = ++eventSeq;
        const ret = Array.isArray(parsed.ret) ? String(parsed.ret[0] || '') : String(parsed.ret || '');
        const payload = parsePayload(body);
        const payloadPage = payload && typeof payload.page === 'number' ? payload.page : null;
        const payloadSig = payload ? ((payload.page !== null ? 'p' + payload.page : 'x') + ':' + (payload.lastEndRow !== null ? payload.lastEndRow : 'x')) : '';
        if (typeof payloadPage === 'number' && payloadPage > state.maxHint) state.maxHint = payloadPage;

        // request metadata needed for forging: t/sign from the URL, the exact
        // signed data string from the body, and the request headers
        let reqT = null, reqSign = null, reqAppKey = null;
        try {
            const u = new URL(url, location.href);
            reqT = u.searchParams.get('t');
            reqSign = u.searchParams.get('sign');
            reqAppKey = u.searchParams.get('appKey');
        } catch (e) { }
        const dataStr = extractDataString(body);

        // response-side pagination signals
        const d = parsed && parsed.data;
        let hasNext = null, nextPageVal = null, totalCount = 0, itemCount = 0;
        if (d && typeof d === 'object') {
            nextPageVal = d.nextPage;
            hasNext = parseNextPage(nextPageVal);
            if (d.totalCount !== undefined && d.totalCount !== null && !isNaN(Number(d.totalCount))) totalCount = Number(d.totalCount);
            if (Array.isArray(d.items)) itemCount = d.items.length;
            // cursor-based end check: lastEndRow >= totalCount means no more
            if (d.lastEndRow !== undefined && d.lastEndRow !== null && totalCount > 0 && Number(d.lastEndRow) >= totalCount) {
                hasNext = false;
            }
        }
        if (totalCount > state.totalCount) state.totalCount = totalCount;
        if (hasNext !== null) state.hasNext = hasNext;
        if (nextPageVal !== undefined) state.lastNextPage = nextPageVal;

        const orders = extractOrders(parsed);
        const rec = {
            seq, capturedAt: nowISO(), recAt: Date.now(), bodyRaw: body, method: method || 'GET', url, size, pageHint: null, payloadPage, payloadSig,
            payload, ret, newOrders: 0, hasNext, totalCount, itemCount, parsed,
        };
        rec.pageHint = (typeof payloadPage === 'number' && payloadPage > 0) ? payloadPage : extractPageHint(url, parsed);
        rec.t = reqT;
        rec.sign = reqSign;
        rec.dataStr = dataStr;
        rec.headers = headers || null;

        // keep the request template for forging next pages. Only real page
        // requests replace the template; FORGE responses advance the template
        // body (so the cursor keeps moving); PROBE responses never touch it.
        if (method === 'FORGE') {
            state.lastRequest.body = body;
            const ds = extractDataString(body);
            if (ds) state.lastRequest.dataStr = ds;
        } else if (method !== 'PROBE' && method !== 'JSONP-refetch') {
            state.lastRequest = { url, method: method || 'GET', body, headers: headers || null, dataStr, t: reqT, sign: reqSign };
        }

        // verify the mtop sign algorithm against this real request (once verified,
        // we can compute fresh signs for arbitrary pages ourselves)
        if (method !== 'FORGE' && method !== 'PROBE') verifySignOnce(rec);

        const added = mergeOrders(orders, rec.pageHint, seq);
        rec.newOrders = added;

        state.rawResponses.push(rec);
        if (state.rawResponses.length > CONFIG.MAX_RAW_KEEP) {
            state.rawResponses.splice(0, state.rawResponses.length - CONFIG.MAX_RAW_KEEP);
        }

        recomputePages();
        updateUI();
        scheduleSave();

        if (state.debug) {
            let ext = '';
            try {
                if (d && d.resultExt) ext = JSON.stringify(d.resultExt).slice(0, 160);
            } catch (e) { }
            log(`captured #${seq} [${method}] page=${rec.pageHint ?? '-'} payload=${payloadSig || '-'} next=${nextPageVal ?? '-'} total=${totalCount} items=${itemCount} new=${added} all=${state.ordersMap.size}${ext ? ' ext=' + ext : ''}`);
        } else {
            log(`captured response #${seq} newOrders=${added} totalOrders=${state.ordersMap.size}`);
        }
    }

    // Try to parse the page number from the URL's data param, plain query params, or response data
    function extractPageHint(url, parsed) {
        let hint = null;
        try {
            const u = new URL(url);
            const dataRaw = u.searchParams.get('data');
            if (dataRaw) {
                try {
                    const dataObj = JSON.parse(dataRaw);
                    for (const k of PAGE_KEYS.concat(['offset', 'startIndex'])) {
                        const v = dataObj[k];
                        if (v !== undefined && v !== null && String(v).trim() !== '' && !isNaN(Number(v))) {
                            hint = Number(v);
                            break;
                        }
                    }
                } catch (e) { }
            }
            if (hint === null) {
                for (const k of PAGE_KEYS) {
                    const v = u.searchParams.get(k);
                    if (v !== null && v !== '' && !isNaN(Number(v))) { hint = Number(v); break; }
                }
            }
        } catch (e) { }
        // response side
        if (parsed && parsed.data && typeof parsed.data === 'object') {
            for (const k of PAGE_KEYS.concat(['currentPage'])) {
                const v = parsed.data[k];
                if (v !== undefined && v !== null && !isNaN(Number(v)) && Number(v) > 0) { hint = Number(v); break; }
            }
        }
        return hint;
    }

    // Extract order-like objects from a parsed response (generic traversal, no fixed schema)
    function extractOrders(parsed) {
        // per-id richest-wins: the same order can match at several nesting
        // levels (the full item AND its bare commonData metadata wrapper) —
        // always keep the richest object (the one with content/head detail)
        const byId = new Map();
        const visit = (node, depth) => {
            if (depth > 10 || node === null || typeof node !== 'object') return;
            if (Array.isArray(node)) {
                for (const item of node) visit(item, depth + 1);
                return;
            }
            let id = orderIdOf(node);
            let match = null;
            if (id !== null && looksLikeOrder(node)) {
                match = node;
            } else if (depth < 6 && looksLikeContainer(node)) {
                // no direct id, but this object wraps order parts (commonData/
                // content/head/tail...): find the id in a shallow descendant and
                // treat the CONTAINER as the order (keeps the full detail)
                const sub = findOrderIdShallow(node, 3);
                if (sub !== null) {
                    id = sub.id;
                    match = node;
                }
            }
            if (match !== null) {
                const score = orderScore(match);
                const cur = byId.get(id);
                if (!cur || score > cur.score) byId.set(id, { node: match, score });
                return; // don't descend into matched orders to avoid nested duplicates
            }
            if (depth < 8) {
                for (const k of Object.keys(node)) visit(node[k], depth + 1);
            }
        };
        visit(parsed && parsed.data !== undefined ? parsed.data : parsed, 0);
        return [...byId.values()].map(v => v.node);
    }

    // Does this object look like a wrapper around order parts?
    function looksLikeContainer(o) {
        const keys = Object.keys(o);
        if (keys.length === 0) return false;
        return keys.some(k => /^(commonData|content|head|tail|data|info|detail)$/i.test(k) && o[k] && typeof o[k] === 'object');
    }

    // Shallow search for an order id inside a container (depth-limited)
    function findOrderIdShallow(node, maxDepth) {
        const walk = (n, d) => {
            if (d > maxDepth || n === null || typeof n !== 'object') return null;
            if (Array.isArray(n)) {
                for (const it of n) {
                    const r = walk(it, d + 1);
                    if (r) return r;
                }
                return null;
            }
            const id = orderIdOf(n);
            if (id !== null) return { id, node: n };
            for (const k of Object.keys(n)) {
                const r = walk(n[k], d + 1);
                if (r) return r;
            }
            return null;
        };
        return walk(node, 0);
    }

    // Richer objects win: containers with content/head detail beat bare metadata wrappers
    function orderScore(o) {
        if (!o || typeof o !== 'object') return -1;
        let s = 0;
        const keys = Object.keys(o);
        if (keys.some(k => /^(content|head|tail)$/i.test(k))) s += 100;
        if (keys.some(k => /(title|price|image|pic|time|status|nick)/i.test(k))) s += 50;
        s += Math.min(keys.length, 20);
        return s;
    }

    function orderIdOf(o) {
        if (!o || typeof o !== 'object') return null;
        for (const k of ['bizOrderId', 'orderId', 'tradeId', 'id', 'itemId', 'auctionId', 'orderNo', 'dealId']) {
            const v = o[k];
            if (v !== null && v !== undefined && typeof v !== 'object') {
                const s = String(v);
                if (s.length >= 6 && s.length <= 40) return s;
            }
        }
        return null;
    }

    // Order id for ANY shape: direct keys, or a shallow search inside the
    // object (full items wrap their id in commonData)
    function extractOrderId(o) {
        const direct = orderIdOf(o);
        if (direct !== null) return direct;
        const sub = findOrderIdShallow(o, 3);
        return sub ? sub.id : null;
    }

    function looksLikeOrder(o) {
        const keys = Object.keys(o);
        if (keys.length < 3) return false;
        return /(title|price|amount|status|seller|buyer|order|item|goods|created|time|pay)/i.test(keys.join(','));
    }

    function mergeOrders(orders, pageHint, seq) {
        let added = 0;
        let upgraded = 0;
        for (const o of orders) {
            const id = extractOrderId(o);
            if (!id) continue;
            const key = 'o:' + id;
            const existing = state.ordersMap.get(key);
            if (!existing) {
                state.ordersMap.set(key, { id, pageHint, seq, data: o });
                added++;
            } else if (orderScore(o) > orderScore(existing.data || {})) {
                // upgrade to a richer object (e.g. re-collected full item replaces
                // an old bare commonData wrapper from a previous buggy run)
                existing.data = o;
                existing.pageHint = pageHint;
                upgraded++;
            }
        }
        if (upgraded > 0) log('upgraded ' + upgraded + ' stored orders to full detail');
        return added;
    }

    function recomputePages() {
        let n = 0;
        for (const r of state.rawResponses) if (r.newOrders > 0) n++;
        let maxPage = state.maxHint;
        for (const r of state.rawResponses) {
            if (typeof r.payloadPage === 'number' && r.payloadPage > maxPage) maxPage = r.payloadPage;
        }
        if (maxPage > 0) n = Math.max(n, maxPage);
        state.pagesLoaded = n;
    }

    // ===================== Persistence =====================
    function scheduleSave() {
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(autoSave, CONFIG.SAVE_DEBOUNCE_MS);
    }

    function autoSave() {
        try {
            // orders (size-limited to protect storage)
            const orderObj = {};
            let i = 0;
            for (const [k, v] of state.ordersMap) {
                orderObj[k] = v;
                if (++i >= CONFIG.MAX_STORED_ORDERS) break;
            }
            GM_setValue(CONFIG.STORAGE_ORDERS_KEY, JSON.stringify(orderObj));
            // raw responses (size-limited)
            const raw = state.rawResponses.slice(-CONFIG.MAX_STORED_RAW).map(r => ({
                seq: r.seq, capturedAt: r.capturedAt, method: r.method, url: r.url, pageHint: r.pageHint, ret: r.ret, newOrders: r.newOrders, data: r.parsed,
            }));
            GM_setValue(CONFIG.STORAGE_RAW_KEY, JSON.stringify(raw));
        } catch (e) {
            log('auto-save failed:', e);
        }
    }

    function restoreState() {
        try {
            const orderObj = JSON.parse(GM_getValue(CONFIG.STORAGE_ORDERS_KEY, '{}'));
            for (const [k, v] of Object.entries(orderObj)) {
                if (k && v && v.data) state.ordersMap.set(k, v);
            }
            const raw = JSON.parse(GM_getValue(CONFIG.STORAGE_RAW_KEY, '[]'));
            for (const r of raw) {
                if (!r || !r.url) continue;
                state.rawResponses.push({ seq: r.seq, capturedAt: r.capturedAt, method: r.method, url: r.url, size: 0, pageHint: r.pageHint, ret: r.ret, newOrders: r.newOrders || 0, parsed: r.data || null });
                if (r.seq && r.seq > eventSeq) eventSeq = r.seq;
                if (typeof r.pageHint === 'number' && r.pageHint > state.maxHint) state.maxHint = r.pageHint;
            }
            recomputePages();
            state.pagesLoaded = 0; // progress is session-local: reset after refresh
            log(`restored previous data: orders=${state.ordersMap.size}, responses=${state.rawResponses.length} (progress counters reset for this session)`);
        } catch (e) {
            log('restore failed:', e);
        }
    }

    function clearAllData() {
        state.ordersMap.clear();
        state.rawResponses = [];
        state.otherApiLog = [];
        state.pagesLoaded = 0;
        state.maxHint = 0;
        state.staleRounds = 0;
        state.stuckRounds = 0;
        state.totalCount = 0;
        state.hasNext = null;
        state.lastNextPage = null;
        state.lastPayloadSig = '';
        state.lastRequest = null;
        state.forgeAttempts = 0;
        state.forgeErrors = [];
        state.signVerified = null;
        state.forgeCursor = false;
        state.cursorOffset = 0;
        state.paginationProbeDone = false;
        GM_setValue(CONFIG.STORAGE_ORDERS_KEY, '{}');
        GM_setValue(CONFIG.STORAGE_RAW_KEY, '[]');
        GM_setValue('gf_bought_restart_pending', 'null');
        updateUI();
        addLog('all data cleared', 'warn');
    }

    // ===================== Export =====================
    function buildExport(includeRaw) {
        const orders = [...state.ordersMap.values()].map(e => Object.assign({ _collector: { id: e.id, firstPage: e.pageHint, firstSeq: e.seq } }, e.data));
        return {
            meta: {
                script: SCRIPT_NAME,
                version: SCRIPT_VERSION,
                exportedAt: nowISO(),
                url: location.href,
                title: document.title,
                userAgent: navigator.userAgent,
            },
            stats: {
                pagesLoaded: state.pagesLoaded,
                maxHint: state.maxHint,
                requestCount: state.rawResponses.length,
                orderCount: state.ordersMap.size,
            },
            orders,
            ...(includeRaw ? {
                rawResponses: state.rawResponses.map(r => ({
                    seq: r.seq, capturedAt: r.capturedAt, method: r.method, url: r.url, pageHint: r.pageHint, ret: r.ret, data: r.parsed,
                })),
            } : {}),
        };
    }

    function downloadJSON(obj, baseName) {
        return downloadData(JSON.stringify(obj, null, 2), baseName, 'json', 'application/json');
    }

    function downloadData(content, baseName, ext, mime) {
        const blob = new Blob([content], { type: mime });
        const url = URL.createObjectURL(blob);
        const name = baseName + '_' + ts() + '.' + ext;
        let used = '';

        // Primary: in-page anchor click. The blob URL lives in the page's own
        // context, so the browser downloads it directly (works in Chrome/Edge/
        // Firefox; GM_download with blob: URLs can fail silently in some setups).
        try {
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            a.rel = 'noopener';
            document.body.appendChild(a);
            a.click();
            a.remove();
            used = 'anchor';
        } catch (e) {
            used = 'anchor-failed';
        }

        // Fallback: GM_download (with error callbacks so failures surface in the console)
        if (used === 'anchor-failed' && typeof GM_download === 'function') {
            try {
                GM_download({
                    url, name, saveAs: true,
                    onerror: err => log('GM_download error:', err && err.error),
                    ontimeout: () => log('GM_download timeout'),
                });
                used = 'GM_download';
            } catch (e2) {
                used = 'gm-failed';
            }
        }

        setTimeout(() => URL.revokeObjectURL(url), 60000);
        addLog('exported: ' + name + ' [' + used + ']', 'success');
        if (used !== 'anchor') {
            addLog('no download? use the "📋 Copy JSON" button and paste into a file', 'info');
        }
        return name;
    }

    function copyJSON(obj) {
        const json = JSON.stringify(obj);
        const sizeKB = (json.length / 1024).toFixed(1);
        const done = ok => addLog(ok ? 'copied to clipboard (' + sizeKB + ' KB) — paste into a file to save' : 'clipboard copy failed — use the download buttons instead', ok ? 'success' : 'error');
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(json).then(() => done(true), () => fallbackCopy(json, done));
            } else {
                fallbackCopy(json, done);
            }
        } catch (e) {
            fallbackCopy(json, done);
        }
    }

    function fallbackCopy(text, done) {
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            done(ok);
        } catch (e) {
            done(false);
        }
    }

    // ===================== HTML table export =====================
    function escapeHtml(s) {
        if (s === null || s === undefined) return '';
        return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // Installment-related keywords, for flagging rows that may need follow-up payment
    const INSTALLMENT_RE = /分期|补款|尾款|定金|预售|阶段|全款|余款|续款|remain|installment|stage|deposit|down.?payment/i;

    // Deep-scan an order object for installment-ish strings (schema-agnostic)
    function detectInstallment(o) {
        const hits = [];
        const seen = new Set();
        const visit = (node, depth) => {
            if (depth > 6 || node === null || typeof node !== 'object' || hits.length >= 8) return;
            if (Array.isArray(node)) {
                for (const it of node) visit(it, depth + 1);
                return;
            }
            for (const k of Object.keys(node)) {
                const v = node[k];
                if (typeof v === 'string') {
                    if (INSTALLMENT_RE.test(v) && v.length < 60) {
                        const s = v.trim();
                        if (s && !seen.has(s)) {
                            seen.add(s);
                            hits.push(k + '=' + s);
                        }
                    }
                } else if (v && typeof v === 'object') {
                    visit(v, depth + 1);
                }
            }
        };
        visit(o, 0);
        return hits;
    }

    // Schema-agnostic field finder: first non-empty value for any of the alias
    // names, searched at any depth of the order object.
    function deepFindValue(node, aliases, depth) {
        if (depth > 7 || node === null || typeof node !== 'object') return undefined;
        if (Array.isArray(node)) {
            for (const it of node) {
                const v = deepFindValue(it, aliases, depth + 1);
                if (v !== undefined && v !== null && String(v).trim() !== '') return v;
            }
            return undefined;
        }
        for (const k of Object.keys(node)) {
            if (aliases.indexOf(k.toLowerCase()) !== -1) {
                const v = node[k];
                if (v !== undefined && v !== null && String(v).trim() !== '') return v;
            }
        }
        for (const k of Object.keys(node)) {
            const v = deepFindValue(node[k], aliases, depth + 1);
            if (v !== undefined && v !== null && String(v).trim() !== '') return v;
        }
        return undefined;
    }

    // Extract the display fields from one raw order object (tolerant of schema
    // drift: known paths first, then a deep alias search as fallback).
    function flattenOrderForHtml(o) {
        if (!o || typeof o !== 'object') o = {};
        const cd = o.commonData || {};
        const cdata = ((o.content || {}).data || {});
        const detail = cdata.detailInfo || {};
        const price = cdata.priceInfo || {};
        const hd = ((o.head || {}).data || {});
        const ui = hd.userInfo || {};
        const pick = (...paths) => {
            for (const p of paths) {
                if (p !== undefined && p !== null && String(p).trim() !== '') return p;
            }
            return '';
        };
        const fallback = (known, aliases) => {
            if (known !== '') return known;
            const v = deepFindValue(o, aliases, 0);
            return v !== undefined ? String(v) : '';
        };
        return {
            orderId: fallback(pick(cd.orderIdStr, cd.orderId, cd.tradeId, o.id), ['orderidstr', 'orderid', 'tradeid', 'bizorderid']),
            itemId: fallback(pick(cd.itemId), ['itemid', 'auctionid', 'goodsitemid']),
            detailUrl: fallback(pick(cd.orderDetailUrl, cd.detailUrl, cd.orderUrl), ['orderdetailurl', 'detailurl', 'orderurl']),
            title: fallback(pick(detail.auctionTitle, detail.title, detail.subject), ['auctiontitle', 'title', 'subject', 'itemtitle', 'itemname', 'goodsname']),
            image: fallback(pick(detail.auctionPic, detail.picUrl, detail.image, detail.imageUrl), ['auctionpic', 'picurl', 'image', 'imageurl', 'mainpicurl', 'picture', 'imgurl']),
            price: fallback(pick(price.price, price.auctionPrice, price.payPrice), ['price', 'auctionprice', 'payprice', 'actualprice', 'amount']),
            priceDesc: fallback(pick(price.auctionPriceDesc, price.priceDesc), ['auctionpricedesc', 'pricedesc']),
            amount: fallback(pick(price.buyAmount, price.quantity, price.num), ['buyamount', 'quantity', 'num', 'count']),
            time: fallback(pick(hd.createTime, hd.orderCreateTime, hd.createDate), ['createtime', 'ordercreatetime', 'createdate', 'gmtcreate', 'gmtmodified']),
            status: fallback(pick(hd.statusViewMsg, cd.statusViewMsg), ['statusviewmsg', 'statusview', 'statustext', 'statusmsg']),
            tradeStatus: fallback(pick(cd.tradeStatusEnum, cd.tradeStatus), ['tradestatusenum', 'tradestatus']),
            seller: fallback(pick(ui.nick, ui.displayNick, ui.sellerNick, ui.nickname, hd.sellerNick, hd.sellerName), ['nick', 'displaynick', 'sellernick', 'nickname', 'shopnick', 'sellername', 'seller', 'username']),
            sellerId: fallback(pick(cd.peerUserId, cd.sellerId, cd.buyerId), ['peeruserid', 'sellerid', 'buyerid', 'userid']),
        };
    }

    // ===================== HTML + images (ZIP) export =====================
    const IMG_CONCURRENCY = 6;          // parallel image downloads
    const ZIP_MAX_BYTES = 80 * 1024 * 1024; // flush a ZIP part once it exceeds this

    const imgBlobCache = new Map(); // url -> {blob, ext} | null

    // Download one image as a blob (https retry; NO size limit — the ZIP is
    // split into parts by total size instead)
    function fetchImageBlob(url, isHttpsRetry) {
        if (imgBlobCache.has(url)) return Promise.resolve(imgBlobCache.get(url));
        return new Promise(resolve => {
            const fail = () => { imgBlobCache.set(url, null); resolve(null); };
            const retryHttps = () => {
                if (!isHttpsRetry && url.indexOf('http://') === 0) {
                    fetchImageBlob('https://' + url.slice(7), true).then(b => { imgBlobCache.set(url, b); resolve(b); });
                } else {
                    fail();
                }
            };
            try {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    timeout: 15000,
                    responseType: 'blob',
                    onload: res => {
                        try {
                            if (res.status >= 200 && res.status < 300 && res.response) {
                                const entry = { blob: res.response, ext: guessImageExt(url) };
                                imgBlobCache.set(url, entry);
                                resolve(entry);
                                return;
                            }
                        } catch (e) { }
                        retryHttps();
                    },
                    onerror: retryHttps,
                    ontimeout: fail,
                });
            } catch (e) {
                fail();
            }
        });
    }

    // Guess the image extension from the URL (used to pre-assign file names
    // before the download finishes)
    function guessImageExt(url) {
        const m = url.match(/\.([a-zA-Z0-9]{3,4})(?:[_.]|$)/g);
        let ext = m && m.length ? m[m.length - 1].slice(1).toLowerCase() : 'jpg';
        if (['jpg', 'jpeg', 'png', 'webp', 'gif'].indexOf(ext) === -1) ext = 'jpg';
        return ext;
    }

    function blobToU8(blob) {
        return new Promise((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(new Uint8Array(fr.result));
            fr.onerror = () => reject(new Error('blob read failed'));
            fr.readAsArrayBuffer(blob);
        });
    }

    // ---- minimal ZIP writer (STORE method, no compression) ----
    function crc32(buf) {
        let table = crc32._t;
        if (!table) {
            table = crc32._t = new Int32Array(256);
            for (let n = 0; n < 256; n++) {
                let c = n;
                for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
                table[n] = c;
            }
        }
        let crc = -1;
        for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xFF];
        return (crc ^ -1) >>> 0;
    }

    function makeZip(entries) {
        const enc = new TextEncoder();
        const parts = [];
        const centralParts = [];
        let offset = 0;
        let centralSize = 0;
        for (const e of entries) {
            const nameBytes = enc.encode(e.name);
            const data = e.data;
            const crc = crc32(data);
            const size = data.length;

            const lfh = new DataView(new ArrayBuffer(30));
            lfh.setUint32(0, 0x04034b50, true);
            lfh.setUint16(4, 20, true);
            lfh.setUint16(6, 0x0800, true);   // UTF-8 name flag
            lfh.setUint16(8, 0, true);        // STORE
            lfh.setUint16(10, 0, true);
            lfh.setUint16(12, 0x21, true);
            lfh.setUint32(14, crc, true);
            lfh.setUint32(18, size, true);
            lfh.setUint32(22, size, true);
            lfh.setUint16(26, nameBytes.length, true);
            lfh.setUint16(28, 0, true);
            parts.push(new Uint8Array(lfh.buffer), nameBytes, data);

            const cfh = new DataView(new ArrayBuffer(46));
            cfh.setUint32(0, 0x02014b50, true);
            cfh.setUint16(4, 20, true);
            cfh.setUint16(6, 20, true);
            cfh.setUint16(8, 0x0800, true);
            cfh.setUint16(10, 0, true);
            cfh.setUint16(12, 0, true);
            cfh.setUint16(14, 0x21, true);
            cfh.setUint32(16, crc, true);
            cfh.setUint32(20, size, true);
            cfh.setUint32(24, size, true);
            cfh.setUint16(28, nameBytes.length, true);
            cfh.setUint16(30, 0, true);
            cfh.setUint16(32, 0, true);
            cfh.setUint16(34, 0, true);
            cfh.setUint16(36, 0, true);
            cfh.setUint32(38, 0, true);
            cfh.setUint32(42, offset, true);
            centralParts.push(new Uint8Array(cfh.buffer), nameBytes);
            centralSize += 46 + nameBytes.length;
            offset += 30 + nameBytes.length + size;
        }
        const centralStart = offset;
        for (const p of centralParts) parts.push(p);
        const eocd = new DataView(new ArrayBuffer(22));
        eocd.setUint32(0, 0x06054b50, true);
        eocd.setUint16(4, 0, true);
        eocd.setUint16(6, 0, true);
        eocd.setUint16(8, entries.length, true);
        eocd.setUint16(10, entries.length, true);
        eocd.setUint32(12, centralSize, true);
        eocd.setUint32(16, centralStart, true);
        eocd.setUint16(20, 0, true);
        parts.push(new Uint8Array(eocd.buffer));

        let total = 0;
        for (const p of parts) total += p.length;
        const out = new Uint8Array(total);
        let pos = 0;
        for (const p of parts) { out.set(p, pos); pos += p.length; }
        return out;
    }

    // Build one or more ZIPs containing the HTML table + an images/ folder.
    // Image file names are pre-assigned globally (img_0001, img_0002, ...) so
    // that extracting ALL parts into one directory merges cleanly. Parts are
    // flushed once they exceed ZIP_MAX_BYTES — no image size cap. The HTML
    // references images by relative path, fully offline, no hotlinking.
    async function buildHtmlZipExport() {
        const orders = [...state.ordersMap.values()].map(e => (e && e.data) ? e.data : e);
        if (orders.length > 0) {
            log('HTML export: ' + orders.length + ' orders, first order keys: ' + Object.keys(orders[0] || {}).join(','));
        }

        // collect distinct image URLs and pre-assign global unique file names
        const urlToName = new Map(); // url -> 'images/img_XXXX.ext'
        const urlList = [];
        for (const o of orders) {
            const u = flattenOrderForHtml(o).image;
            if (u && !urlToName.has(u)) {
                urlToName.set(u, 'images/img_' + String(urlList.length + 1).padStart(4, '0') + '.' + guessImageExt(u));
                urlList.push(u);
            }
        }

        // build the table rows first (image paths are already known)
        const rows = [];
        for (let i = 0; i < orders.length; i++) {
            const o = orders[i];
            const f = flattenOrderForHtml(o);
            const hits = detectInstallment(o);
            const itemLink = f.itemId ? 'https://www.goofish.com/item?itemId=' + encodeURIComponent(f.itemId) : '#';
            const searchText = [f.title, f.status, f.seller, f.orderId, f.price].join(' ').toLowerCase();
            const tags = hits.map(h => '<span class="tag">' + escapeHtml(h) + '</span>').join(' ');
            const imgName = f.image ? (urlToName.get(f.image) || '') : '';
            const imgCell = imgName
                ? '<a href="' + escapeHtml(itemLink) + '" target="_blank"><img class="thumb" src="' + escapeHtml(imgName) + '" loading="lazy" onerror="this.style.display=\'none\'"></a>'
                : '<span class="muted">—</span>';
            rows.push('<tr class="' + (hits.length > 0 ? 'installment' : '') + '" data-inst="' + (hits.length > 0 ? '1' : '0') + '" data-text="' + escapeHtml(searchText) + '">' +
                '<td>' + (i + 1) + '</td>' +
                '<td>' + imgCell + '</td>' +
                '<td><a href="' + escapeHtml(itemLink) + '" target="_blank">' + escapeHtml(f.title || '(无标题)') + '</a><br><span class="muted">' + escapeHtml(f.orderId) + '</span></td>' +
                '<td>' + escapeHtml(f.price) + (f.priceDesc ? '<br><span class="muted">' + escapeHtml(f.priceDesc) + '</span>' : '') + '</td>' +
                '<td>' + escapeHtml(f.amount) + '</td>' +
                '<td class="status">' + escapeHtml(f.status) + '</td>' +
                '<td>' + escapeHtml(f.time) + '</td>' +
                '<td>' + escapeHtml(f.seller) + '</td>' +
                '<td>' + (tags || '<span class="muted">—</span>') + '</td>' +
                '<td><a href="' + escapeHtml(itemLink) + '" target="_blank">商品</a>' +
                (f.detailUrl ? ' · <a href="' + escapeHtml(f.detailUrl) + '" title="' + escapeHtml(f.detailUrl) + '">订单详情</a>' : '') + '</td>' +
                '<td><details><summary>JSON</summary><pre>' + escapeHtml(JSON.stringify(o, null, 1)) + '</pre></details></td>' +
                '</tr>');
        }
        const instCount = rows.filter((r, i) => detectInstallment(orders[i]).length > 0).length;
        const time = new Date().toLocaleString('zh-CN');
        const sampleKeys = orders.length ? escapeHtml(Object.keys(orders[0] || {}).join(',')) : '';

        const html = '<!DOCTYPE html>\n' +
            '<html lang="zh-CN"><head><meta charset="utf-8"><title>闲鱼「我买到的」订单表</title><style>\n' +
            'body{font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;margin:16px;color:#222;font-size:13px}\n' +
            'h1{font-size:18px;margin:0 0 10px}\n' +
            '.stats{background:#f6f6f6;border-radius:8px;padding:8px 12px;margin-bottom:12px}\n' +
            '.stats b{color:#d4380d}\n' +
            '.controls{margin-bottom:10px}\n' +
            '.controls input[type=text]{width:280px;padding:5px 8px;border:1px solid #ccc;border-radius:6px}\n' +
            'table{border-collapse:collapse;width:100%;font-size:12px}\n' +
            'th,td{border:1px solid #e2e2e2;padding:6px 8px;text-align:left;vertical-align:top}\n' +
            'th{background:#fafafa;position:sticky;top:0;z-index:1}\n' +
            'tr.installment{background:#fff7e6}\n' +
            'tr.installment td.status{color:#d46b08;font-weight:600}\n' +
            'img.thumb{width:56px;height:56px;object-fit:cover;border-radius:6px}\n' +
            '.tag{display:inline-block;background:#ffe58f;color:#874d00;border-radius:4px;padding:1px 5px;margin:1px 2px;font-size:11px}\n' +
            '.badge{display:inline-block;background:#ff4d4f;color:#fff;border-radius:999px;padding:1px 8px;font-size:11px;margin-left:6px}\n' +
            'details pre{background:#1e1e1e;color:#d4d4d4;padding:8px;border-radius:6px;font-size:10px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all}\n' +
            'a{color:#096dd9;text-decoration:none}\n' +
            '.muted{color:#999}\n' +
            '</style></head><body>\n' +
            '<!-- order-keys:' + sampleKeys + ' -->\n' +
            '<h1>闲鱼「我买到的」订单表 <span class="muted" style="font-size:13px;font-weight:normal">' + orders.length + ' 条 · 导出于 ' + escapeHtml(time) + ' · 图片在 images/ 目录</span></h1>\n' +
            '<div class="stats">分期/补款相关行: <b>' + instCount + '</b> / ' + orders.length + '<span class="badge">重点核对补款</span><span class="muted" style="margin-left:10px">点击行内 JSON 可展开原始数据</span></div>\n' +
            '<div class="controls">搜索: <input type="text" id="q" placeholder="标题 / 状态 / 卖家 / 订单ID / 价格"> <label><input type="checkbox" id="only-inst"> 只看分期/补款相关</label></div>\n' +
            '<table id="tbl"><thead><tr><th>#</th><th>图片</th><th>商品</th><th>价格</th><th>数量</th><th>状态</th><th>下单时间</th><th>卖家</th><th>分期/补款标记</th><th>链接</th><th>原始数据</th></tr></thead><tbody>\n' +
            rows.join('\n') +
            '</tbody></table>\n' +
            '<script>\n' +
            '(function(){var q=document.getElementById("q"),only=document.getElementById("only-inst");var rows=Array.prototype.slice.call(document.querySelectorAll("#tbl tbody tr"));function apply(){var kw=q.value.trim().toLowerCase();rows.forEach(function(tr){var t=tr.getAttribute("data-text")||"";var inst=tr.getAttribute("data-inst")==="1";var show=(!kw||t.indexOf(kw)!==-1)&&(!only.checked||inst);tr.style.display=show?"":"none";});}q.addEventListener("input",apply);only.addEventListener("change",apply);})();\n' +
            '<\/script></body></html>';

        const htmlU8 = new TextEncoder().encode(html);
        const readmeU8 = new TextEncoder().encode(
            '闲鱼「我买到的」导出包\n' +
            '=====================\n' +
            '本包可能包含多个 ZIP 分卷（_part01、_part02 ...）。\n' +
            '请把【全部】分卷下载并解压到【同一个文件夹】内，\n' +
            '然后打开 goofish-bought_table.html 即可看到完整表格和图片。\n' +
            '（图片文件都在 images/ 目录，文件名全局唯一，合并解压不会冲突）\n'
        );

        // download all images with a concurrency pool, flushing ZIP parts by size
        let zipPart = 0;
        let current = { entries: [], bytes: 0 };
        const flush = async () => {
            if (current.entries.length === 0) return;
            zipPart++;
            const parts = zipPart === 1
                ? [{ name: 'goofish-bought_table.html', data: htmlU8 }, { name: 'README.txt', data: readmeU8 }].concat(current.entries)
                : [{ name: 'README.txt', data: readmeU8 }].concat(current.entries);
            const zip = makeZip(parts);
            const mb = (zip.length / (1024 * 1024)).toFixed(1);
            downloadData(zip, 'goofish-bought_table_part' + String(zipPart).padStart(2, '0'), 'zip', 'application/zip');
            addLog('ZIP part ' + zipPart + ' downloaded (' + mb + ' MB) — collect ALL parts, extract into one folder', 'success');
            current = { entries: [], bytes: 0 };
            await sleep(1500); // let the browser digest one download before the next
        };

        if (urlList.length > 0) {
            addLog('downloading ' + urlList.length + ' images (' + IMG_CONCURRENCY + ' parallel; ZIP splits at ' + Math.round(ZIP_MAX_BYTES / 1024 / 1024) + ' MB)…', 'info');
            let idx = 0, done = 0, okCount = 0;
            const worker = async () => {
                while (idx < urlList.length) {
                    const u = urlList[idx++];
                    const img = await fetchImageBlob(u);
                    if (img) {
                        try {
                            const data = await blobToU8(img.blob);
                            const name = urlToName.get(u) || ('images/img_' + String(urlList.length + okCount + 1).padStart(4, '0') + '.jpg');
                            current.entries.push({ name, data });
                            current.bytes += data.length;
                            okCount++;
                            if (current.bytes >= ZIP_MAX_BYTES) await flush();
                        } catch (e) { }
                    }
                    done++;
                    if (done % 100 === 0 || done === urlList.length) addLog('images: ' + done + '/' + urlList.length, 'info');
                }
            };
            await Promise.all(Array.from({ length: Math.min(IMG_CONCURRENCY, urlList.length) }, worker));
            addLog('images downloaded: ' + okCount + ' ok, ' + (urlList.length - okCount) + ' failed', 'info');
        }
        await flush();

        if (zipPart === 0) {
            // no images at all: single zip with just the HTML
            const zip = makeZip([{ name: 'goofish-bought_table.html', data: htmlU8 }, { name: 'README.txt', data: readmeU8 }]);
            downloadData(zip, 'goofish-bought_table', 'zip', 'application/zip');
            addLog('HTML zip exported (no images found) — open goofish-bought_table.html', 'success');
        } else {
            addLog('export finished: ' + zipPart + ' ZIP part(s) — extract ALL into one folder, then open goofish-bought_table.html', 'success');
        }
    }

    // ===================== Diagnostics (page-structure analysis) =====================
    function summarizeEl(el) {
        return {
            tag: el.tagName,
            id: el.id || null,
            cls: String(el.className || '').slice(0, 120),
            childCount: el.children ? el.children.length : 0,
            text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60),
        };
    }

    function buildDomDiag() {
        const info = {
            url: location.href,
            title: document.title,
            readyState: document.readyState,
            counts: {},
            bodyTree: [],
            keywordMatches: [],
            scrollables: [],
        };

        info.counts.linksToItem = document.querySelectorAll('a[href*="/item/"]').length;
        info.counts.linksAll = document.querySelectorAll('a[href]').length;
        info.counts.images = document.images.length;
        info.counts.buttons = document.querySelectorAll('button').length;
        info.counts.divs = document.querySelectorAll('div').length;
        info.counts.scripts = document.scripts.length;

        // top-level tree (depth 3)
        const walk = (el, depth) => {
            if (depth > 3 || info.bodyTree.length > 200) return;
            const kids = el.children ? Array.from(el.children) : [];
            const s = summarizeEl(el);
            s.depth = depth;
            s.kids = kids.length;
            info.bodyTree.push(s);
            for (const k of kids.slice(0, 14)) walk(k, depth + 1);
        };
        if (document.body) walk(document.body, 1);

        // elements whose class/id matches keywords (order/bought/trade/list/card/item/goods...)
        const kw = /(order|bought|trade|list|card|item|goods|record|history|deal)/i;
        const seen = new Set();
        try {
            for (const el of document.querySelectorAll('div,li,ul,section,main')) {
                if (info.keywordMatches.length >= 12) break;
                const cls = String(el.className || '');
                const id = el.id || '';
                if (!kw.test(cls + ' ' + id)) continue;
                const sig = el.tagName + '.' + cls + '#' + id;
                if (seen.has(sig)) continue;
                seen.add(sig);
                info.keywordMatches.push({
                    tag: el.tagName,
                    id: id || null,
                    className: cls.slice(0, 120),
                    childCount: el.children.length,
                    text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80),
                    html: el.outerHTML.slice(0, 700),
                });
            }
        } catch (e) { }

        // scrollable container candidates
        try {
            for (const el of document.querySelectorAll('div,main,section,ul')) {
                if (info.scrollables.length >= 8) break;
                if (el.scrollHeight > el.clientHeight + 40) {
                    info.scrollables.push({
                        tag: el.tagName,
                        cls: String(el.className || '').slice(0, 80),
                        scrollHeight: el.scrollHeight,
                        clientHeight: el.clientHeight,
                    });
                }
            }
        } catch (e) { }

        return info;
    }

    function buildDiagPackage() {
        // sample of the most recent response that actually contained items
        let responseSamples = null;
        for (let i = state.rawResponses.length - 1; i >= 0; i--) {
            const r = state.rawResponses[i];
            const items = r.parsed && r.parsed.data && Array.isArray(r.parsed.data.items) ? r.parsed.data.items : null;
            if (items && items.length > 0) {
                responseSamples = {
                    capturedAt: r.capturedAt,
                    pageHint: r.pageHint,
                    payload: r.payload || null,
                    nextPage: r.parsed.data.nextPage,
                    totalCount: r.parsed.data.totalCount,
                    lastEndRow: r.parsed.data.lastEndRow,
                    resultExt: r.parsed.data.resultExt !== undefined ? JSON.stringify(r.parsed.data.resultExt).slice(0, 400) : null,
                    itemCount: items.length,
                    firstItemKeys: Object.keys(items[0] || {}),
                    firstItemSample: JSON.stringify(items[0]).slice(0, 800),
                };
                break;
            }
        }

        // end markers / load-more candidates in the DOM
        const endMarkers = [];
        const loadMoreCandidates = [];
        try {
            const endRe = /(没有更多|已经到底|到底了|暂无更多|没有啦|没有订单|暂无订单)/;
            const loadRe = /^(加载更多|查看更多|点击加载更多|点击加载|继续加载|加载中|load more|Load More)$/;
            for (const el of document.querySelectorAll('div,span,p,button,a,li')) {
                const t = (el.textContent || '').trim().replace(/\s+/g, ' ');
                if (!t || t.length > 30) continue;
                if (endRe.test(t) && endMarkers.length < 5) {
                    endMarkers.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 80), text: t });
                } else if (loadRe.test(t) && loadMoreCandidates.length < 5) {
                    loadMoreCandidates.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 80), text: t });
                }
            }
        } catch (e) { }

        return {
            meta: {
                script: SCRIPT_NAME,
                version: SCRIPT_VERSION,
                exportedAt: nowISO(),
                url: location.href,
                title: document.title,
                userAgent: navigator.userAgent,
            },
            settings: { maxPages: state.maxPages, waitMs: state.waitMs, debug: state.debug, autoRetry: state.autoRetry, fastMode: state.fastMode },
            state: {
                running: state.running,
                pagesLoaded: state.pagesLoaded,
                maxHint: state.maxHint,
                staleRounds: state.staleRounds,
                stuckRounds: state.stuckRounds,
                retriesUsed: state.retriesUsed,
                forgeAttempts: state.forgeAttempts,
                forgeErrors: state.forgeErrors,
                signVerified: state.signVerified ? { appKey: state.signVerified.appKey, variant: state.signVerified.variant } : null,
                forgeCursor: state.forgeCursor,
                cursorOffset: state.cursorOffset,
                paginationProbeDone: state.paginationProbeDone,
                sdkAvailable: getMtopSdk() !== null,
                lastRequestTemplate: state.lastRequest ? {
                    method: state.lastRequest.method,
                    body: String(state.lastRequest.body || '').slice(0, 300),
                    headers: state.lastRequest.headers || null,
                } : null,
                requestCount: state.rawResponses.length,
                orderCount: state.ordersMap.size,
                totalCount: state.totalCount,
                hasNext: state.hasNext,
                lastNextPage: state.lastNextPage,
                restoredOrders: state.ordersMap.size,
            },
            network: state.rawResponses.map(r => ({
                seq: r.seq, capturedAt: r.capturedAt, method: r.method, url: r.url,
                pageHint: r.pageHint, payloadPage: r.payloadPage, payload: r.payload,
                ret: r.ret, newOrders: r.newOrders, size: r.size,
                hasNext: r.hasNext, totalCount: r.totalCount, itemCount: r.itemCount,
                dataKeys: r.parsed && r.parsed.data && typeof r.parsed.data === 'object' ? Object.keys(r.parsed.data) : null,
            })),
            responseSamples,
            otherApiLog: state.otherApiLog,
            dom: Object.assign(buildDomDiag(), { endMarkers, loadMoreCandidates }),
        };
    }

    // ===================== Auto scroll =====================
    function pickScrollTarget() {
        const de = document.documentElement;
        const docMax = Math.max(de.scrollHeight, document.body ? document.body.scrollHeight : 0) - window.innerHeight;
        if (docMax > 50) {
            return {
                name: 'window',
                getY: () => window.scrollY || de.scrollTop || 0,
                setY: y => window.scrollTo(0, y),
                getMax: () => docMax,
            };
        }
        // page itself not scrollable: find the inner scroll container with the most content
        let best = null, bestScore = 0;
        try {
            for (const el of document.querySelectorAll('div,main,section,ul')) {
                if (el.scrollHeight <= el.clientHeight + 40) continue;
                const cs = getComputedStyle(el);
                if (!/(auto|scroll|overlay)/.test(cs.overflowY)) continue;
                if (el.scrollHeight > bestScore) { bestScore = el.scrollHeight; best = el; }
            }
        } catch (e) { }
        if (best) {
            return {
                name: best.tagName + '.' + String(best.className || '').split(' ')[0],
                getY: () => best.scrollTop,
                setY: y => { best.scrollTop = y; },
                getMax: () => best.scrollHeight - best.clientHeight,
            };
        }
        return null;
    }

    async function scrollToBottomGradually() {
        const target = pickScrollTarget();
        if (!target) return false;
        const startY = target.getY();
        const maxY = target.getMax();
        const step = Math.max(300, Math.round(window.innerHeight * 0.7));
        let y = startY;
        let guard = 0;
        while (y < maxY && guard++ < 300) {
            y = Math.min(y + step, maxY);
            target.setY(y);
            await sleep(CONFIG.SCROLL_STEP_MS);
            if (!state.running) break;
        }
        target.setY(target.getMax());
        await sleep(150);
        return target.getY() > startY;
    }

    function clickLoadMoreIfAny() {
        // matches the load-more button text on the (Chinese) Goofish page
        const pattern = /^(load more|Load More|加载更多|查看更多|点击加载更多|点击加载|继续加载|加载中)$/;
        try {
            for (const el of document.querySelectorAll('button,a,div,span,[role="button"]')) {
                const t = (el.textContent || '').trim();
                if (t.length > 2 && t.length <= 10 && pattern.test(t)) {
                    const r = el.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) {
                        el.click();
                        log('auto-clicked load-more button: "' + t + '"');
                        return true;
                    }
                }
            }
        } catch (e) { }
        return false;
    }

    function waitForNewEvent(prevSeq, timeoutMs) {
        return new Promise(resolve => {
            const start = Date.now();
            const check = () => {
                if (eventSeq > prevSeq) return resolve(true);
                if (Date.now() - start > timeoutMs) return resolve(false);
                setTimeout(check, 250);
            };
            check();
        });
    }

    // ===================== Fast mode: forged direct API paging =====================
    // Reuse the captured request (URL + sign stay valid for a while) and only
    // advance the pagination cursor in the request body, so pages load without
    // scrolling. If the server rejects the forged body (sign mismatch etc.), the
    // caller falls back to the scroll loop.

    // The exact JSON string the page signed, extracted from the request body
    function extractDataString(body) {
        if (!body) return null;
        try {
            if (typeof body === 'string') {
                const t = body.trim();
                if (!t) return null;
                if (t[0] === '{') {
                    const obj = JSON.parse(t);
                    if (typeof obj.data === 'string') return obj.data;
                    return t;
                }
                const sp = new URLSearchParams(t);
                if (sp.has('data')) return sp.get('data');
            } else if (body && typeof body === 'object' && typeof body.data === 'string') {
                return body.data;
            }
        } catch (e) { }
        return null;
    }

    // mtop token from the _m_h5_tk cookie ("TOKEN_timestamp" -> TOKEN)
    function getToken() {
        try {
            const m = document.cookie.match(/(?:^|;\s*)_m_h5_tk=([^;]+)/);
            if (!m) return null;
            const v = decodeURIComponent(m[1]);
            const p = v.indexOf('_');
            return p > 0 ? v.slice(0, p) : v;
        } catch (e) { return null; }
    }

    // Public-domain MD5 (RFC 1321), classic compact implementation
    function md5Hex(s) {
        const hex_chr = '0123456789abcdef'.split('');
        function add32(a, b) { return (a + b) & 0xFFFFFFFF; }
        function cmn(q, a, b, x, s, t) {
            a = add32(add32(a, q), add32(x, t));
            return add32((a << s) | (a >>> (32 - s)), b);
        }
        function ff(a, b, c, d, x, s, t) { return cmn((b & c) | ((~b) & d), a, b, x, s, t); }
        function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & (~d)), a, b, x, s, t); }
        function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
        function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | (~d)), a, b, x, s, t); }
        function md5cycle(x, k) {
            let a = x[0], b = x[1], c = x[2], d = x[3];
            a = ff(a, b, c, d, k[0], 7, -680876936); d = ff(d, a, b, c, k[1], 12, -389564586);
            c = ff(c, d, a, b, k[2], 17, 606105819); b = ff(b, c, d, a, k[3], 22, -1044525330);
            a = ff(a, b, c, d, k[4], 7, -176418897); d = ff(d, a, b, c, k[5], 12, 1200080426);
            c = ff(c, d, a, b, k[6], 17, -1473231341); b = ff(b, c, d, a, k[7], 22, -45705983);
            a = ff(a, b, c, d, k[8], 7, 1770035416); d = ff(d, a, b, c, k[9], 12, -1958414417);
            c = ff(c, d, a, b, k[10], 17, -42063); b = ff(b, c, d, a, k[11], 22, -1990404162);
            a = ff(a, b, c, d, k[12], 7, 1804603682); d = ff(d, a, b, c, k[13], 12, -40341101);
            c = ff(c, d, a, b, k[14], 17, -1502002290); b = ff(b, c, d, a, k[15], 22, 1236535329);
            a = gg(a, b, c, d, k[1], 5, -165796510); d = gg(d, a, b, c, k[6], 9, -1069501632);
            c = gg(c, d, a, b, k[11], 14, 643717713); b = gg(b, c, d, a, k[0], 20, -373897302);
            a = gg(a, b, c, d, k[5], 5, -701558691); d = gg(d, a, b, c, k[10], 9, 38016083);
            c = gg(c, d, a, b, k[15], 14, -660478335); b = gg(b, c, d, a, k[4], 20, -405537848);
            a = gg(a, b, c, d, k[9], 5, 568446438); d = gg(d, a, b, c, k[14], 9, -1019803690);
            c = gg(c, d, a, b, k[3], 14, -187363961); b = gg(b, c, d, a, k[8], 20, 1163531501);
            a = gg(a, b, c, d, k[13], 5, -1444681467); d = gg(d, a, b, c, k[2], 9, -51403784);
            c = gg(c, d, a, b, k[7], 14, 1735328473); b = gg(b, c, d, a, k[12], 20, -1926607734);
            a = hh(a, b, c, d, k[5], 4, -378558); d = hh(d, a, b, c, k[8], 11, -2022574463);
            c = hh(c, d, a, b, k[11], 16, 1839030562); b = hh(b, c, d, a, k[14], 23, -35309556);
            a = hh(a, b, c, d, k[1], 4, -1530992060); d = hh(d, a, b, c, k[4], 11, 1272893353);
            c = hh(c, d, a, b, k[7], 16, -155497632); b = hh(b, c, d, a, k[10], 23, -1094730640);
            a = hh(a, b, c, d, k[13], 4, 681279174); d = hh(d, a, b, c, k[0], 11, -358537222);
            c = hh(c, d, a, b, k[3], 16, -722521979); b = hh(b, c, d, a, k[6], 23, 76029189);
            a = hh(a, b, c, d, k[9], 4, -640364487); d = hh(d, a, b, c, k[12], 11, -421815835);
            c = hh(c, d, a, b, k[15], 16, 530742520); b = hh(b, c, d, a, k[2], 23, -995338651);
            a = ii(a, b, c, d, k[0], 6, -198630844); d = ii(d, a, b, c, k[7], 10, 1126891415);
            c = ii(c, d, a, b, k[14], 15, -1416354905); b = ii(b, c, d, a, k[5], 21, -57434055);
            a = ii(a, b, c, d, k[12], 6, 1700485571); d = ii(d, a, b, c, k[3], 10, -1894986606);
            c = ii(c, d, a, b, k[10], 15, -1051523); b = ii(b, c, d, a, k[1], 21, -2054922799);
            a = ii(a, b, c, d, k[8], 6, 1873313359); d = ii(d, a, b, c, k[15], 10, -30611744);
            c = ii(c, d, a, b, k[6], 15, -1560198380); b = ii(b, c, d, a, k[13], 21, 1309151649);
            a = ii(a, b, c, d, k[4], 6, -145523070); d = ii(d, a, b, c, k[11], 10, -1120210379);
            c = ii(c, d, a, b, k[2], 15, 718787259); b = ii(b, c, d, a, k[9], 21, -343485551);
            x[0] = add32(a, x[0]); x[1] = add32(b, x[1]); x[2] = add32(c, x[2]); x[3] = add32(d, x[3]);
        }
        function md5blk(s) {
            const md5blks = [];
            for (let i = 0; i < 64; i += 4) {
                md5blks[i >> 2] = s.charCodeAt(i) + (s.charCodeAt(i + 1) << 8) + (s.charCodeAt(i + 2) << 16) + (s.charCodeAt(i + 3) << 24);
            }
            return md5blks;
        }
        function md51(s) {
            const n = s.length;
            const state = [1732584193, -271733879, -1732584194, 271733878];
            let i;
            for (i = 64; i <= s.length; i += 64) md5cycle(state, md5blk(s.substring(i - 64, i)));
            s = s.substring(i - 64);
            let tail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            for (i = 0; i < s.length; i++) tail[i >> 2] |= s.charCodeAt(i) << ((i % 4) << 3);
            tail[i >> 2] |= 0x80 << ((i % 4) << 3);
            if (i > 55) { md5cycle(state, tail); tail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; }
            tail[14] = n * 8;
            md5cycle(state, tail);
            return state;
        }
        function rhex(n) {
            let s = '';
            for (let j = 0; j < 4; j++) s += hex_chr[(n >> (j * 8 + 4)) & 0x0F] + hex_chr[(n >> (j * 8)) & 0x0F];
            return s;
        }
        return md51(s).map(rhex).join('');
    }

    // Try candidate mtop sign algorithms against a captured request; when one
    // matches, we can compute fresh signs for arbitrary page numbers.
    function verifySignOnce(rec) {
        if (state.signVerified || !rec || !rec.t || !rec.sign || !rec.dataStr) return;
        const token = getToken();
        if (!token) return;
        const t = String(rec.t);
        const appKey = rec.appKey || String(new URL(rec.url, location.href).searchParams.get('appKey') || '34839810');
        const data = rec.dataStr;
        const candidates = [
            token + '&' + t + '&' + appKey + '&' + data,
            token + '&' + t + '&' + appKey + '&json&' + data,
            t + '&' + token + '&' + appKey + '&' + data,
            appKey + '&' + t + '&' + token + '&' + data,
        ];
        for (let i = 0; i < candidates.length; i++) {
            if (md5Hex(candidates[i]) === rec.sign) {
                state.signVerified = { token, appKey, variant: i };
                log('✔ mtop sign algorithm verified (variant ' + i + ') — computed-sign forging available');
                addLog('✔ sign algorithm verified — fast paging can compute its own signatures', 'success');
                return;
            }
        }
    }

    // Current page number inside the request template's data string
    function currentForgePage() {
        const lr = state.lastRequest;
        if (!lr || !lr.dataStr) return null;
        for (const k of PAGE_KEYS) {
            const m = lr.dataStr.match(new RegExp('"' + k + '"\\s*:\\s*(\\d+)'));
            if (m) return parseInt(m[1], 10);
        }
        return null;
    }

    // JSON field surgery on the signed data string: set a field's value (or add
    // it before the closing brace). The rest of the string stays byte-identical.
    function injectDataField(dataStr, key, valueJson) {
        try {
            const re = new RegExp('"' + key + '"\\s*:\\s*[^,}]+');
            if (re.test(dataStr)) return dataStr.replace(re, '"' + key + '":' + valueJson);
            return dataStr.replace(/(\s*)\}$/, ',"' + key + '":' + valueJson + '}');
        } catch (e) { return null; }
    }

    function setPageInData(dataStr, pageNumber) {
        for (const k of PAGE_KEYS) {
            const re = new RegExp('"' + k + '"\\s*:\\s*\\d+');
            if (re.test(dataStr)) return dataStr.replace(re, '"' + k + '":' + pageNumber);
        }
        return null;
    }

    // Build a signed request for an explicit data string (fresh t + computed sign)
    function buildSignedUrl(dataStr) {
        const lr = state.lastRequest;
        if (!state.signVerified || !lr || !lr.url || !dataStr) return null;
        const t = Date.now();
        const sv = state.signVerified;
        const token = getToken() || sv.token;
        const sign = md5Hex(token + '&' + t + '&' + sv.appKey + '&' + dataStr);
        let absUrl = lr.url;
        if (absUrl.startsWith('//')) absUrl = location.protocol + absUrl;
        else if (absUrl.startsWith('/')) absUrl = location.origin + absUrl;
        try {
            const u = new URL(absUrl);
            u.searchParams.set('t', String(t));
            u.searchParams.set('sign', sign);
            absUrl = u.toString();
        } catch (e) { return null; }
        return { method: lr.method || 'POST', url: absUrl, body: 'data=' + encodeURIComponent(dataStr), headers: lr.headers || null };
    }

    // Build a request with a freshly computed sign for the given page number.
    // The data string is reused byte-for-byte from the captured request (only
    // the page number changes), so serialization differences can't break the sign.
    // The token is re-read from the cookie jar on every call (it can rotate).
    function buildSignedRequest(pageNumber) {
        const lr = state.lastRequest;
        if (!state.signVerified || !lr || !lr.dataStr) return null;
        const newData = setPageInData(lr.dataStr, pageNumber);
        if (newData === null) return null;
        const req = buildSignedUrl(newData);
        if (!req) return null;
        return Object.assign(req, { signed: true });
    }

    // Replay the page's last request EXACTLY as captured (unchanged body/sign/
    // headers). Used as a probe to distinguish "sign mismatch" from "missing
    // anti-bot headers / transport problem".
    async function probeExactReplay() {
        const lr = state.lastRequest;
        if (!lr || !lr.url) return 'no-template';
        let absUrl = lr.url;
        if (absUrl.startsWith('//')) absUrl = location.protocol + absUrl;
        else if (absUrl.startsWith('/')) absUrl = location.origin + absUrl;
        if (!absUrl.startsWith('http')) return 'bad-url';
        const seqBefore = eventSeq;
        let res = await pageFetchRequest(lr.method || 'POST', absUrl, lr.body, lr.headers);
        if (!res.responseText) {
            const res2 = await gmRequest(lr.method || 'POST', absUrl, lr.body, lr.headers);
            if (res2.responseText) res = res2;
        }
        if (!res.responseText) return 'http-' + res.status;
        let lastResp = null;
        if (eventSeq > seqBefore) {
            lastResp = state.rawResponses[state.rawResponses.length - 1];
        } else {
            handleApiText(absUrl, res.responseText, 'PROBE', lr.body, lr.headers);
            if (eventSeq === seqBefore) return 'no-recorded-response';
            lastResp = state.rawResponses[state.rawResponses.length - 1];
        }
        const ret = Array.isArray(lastResp.parsed.ret) ? String(lastResp.parsed.ret[0] || '') : String(lastResp.parsed.ret || '');
        return ret.indexOf('SUCCESS') !== -1 ? 'ok' : ret.slice(0, 60);
    }

    function gmRequest(method, url, body, headers) {
        return new Promise(resolve => {
            const hdrs = Object.assign({ Referer: location.href, 'x-gf-forge': '1' }, headers || {});
            // mtop validates the token from the _m_h5_tk cookie; the extension's
            // request may not carry the page's cookie jar, so pass it explicitly
            // (the cookie is NOT HttpOnly — mtop.js itself reads it from JS)
            try {
                if (document.cookie && !hdrs['cookie']) hdrs['Cookie'] = document.cookie;
            } catch (e) { }
            if (body) {
                const t = String(body).trim();
                if (!hdrs['content-type']) {
                    hdrs['Content-Type'] = t[0] === '{' ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded; charset=UTF-8';
                }
            }
            GM_xmlhttpRequest({
                method,
                url,
                body: body || null,
                headers: hdrs,
                timeout: CONFIG.FORGE_TIMEOUT_MS,
                onload: res => resolve({ ok: res.status >= 200 && res.status < 300, status: res.status, responseText: res.responseText || '' }),
                onerror: () => resolve({ ok: false, status: 0 }),
                ontimeout: () => resolve({ ok: false, status: -1 }),
            });
        });
    }

    // Forge through the PAGE's own fetch (original, un-hooked): with
    // credentials:'include' the browser sends the page's cookie jar (incl. the
    // mtop token) exactly like the page's own requests, and CORS is already
    // proven to work for this origin. Headers the page itself can't set
    // (Cookie/Referer/etc.) are skipped — the browser fills them in.
    // The wrapper chain is walked all the way down so script re-injections
    // (Tampermonkey updates) can't leave us calling an older wrapper.
    async function pageFetchRequest(method, url, body, headers) {
        try {
            let f = unsafeWindow.fetch;
            let guard = 0;
            while (f && f.__gfWrapped && f.__gfOriginal && guard++ < 8) f = f.__gfOriginal;
            if (typeof f !== 'function') return { ok: false, status: -2, responseText: '' };
            const init = { method, credentials: 'include', cache: 'no-store' };
            if (body) init.body = body;
            const hdrs = { 'x-gf-forge': '1' };
            if (headers) {
                for (const k of Object.keys(headers)) {
                    const lk = k.toLowerCase();
                    if (lk === 'cookie' || lk === 'referer' || lk === 'origin' || lk === 'content-length' || lk === 'host' || lk === 'x-gf-forge') continue;
                    hdrs[k] = headers[k];
                }
            }
            if (body && !hdrs['content-type']) {
                const t = String(body).trim();
                hdrs['Content-Type'] = t[0] === '{' ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded; charset=UTF-8';
            }
            if (Object.keys(hdrs).length) init.headers = hdrs;
            const resp = await f(url, init);
            const text = await resp.text();
            return { ok: resp.ok, status: resp.status, responseText: text };
        } catch (e) {
            log('page fetch failed:', e && e.message);
            return { ok: false, status: -2, responseText: '' };
        }
    }

    // Advance the pagination cursor on a request data object. Supports both
    // page-number style (pageNumber/page/pageNum/pageNo: bumped from a numeric
    // response nextPage, else incremented) and cursor style (offsetRow/
    // lastEndRow/endRow/startRow: mirrored from the response when present).
    // Returns true if anything changed.
    function advanceDataObject(dataObj, respData) {
        if (!dataObj || typeof dataObj !== 'object' || !respData || typeof respData !== 'object') return false;
        let changed = false;
        const np = respData.nextPage;
        for (const k of PAGE_KEYS) {
            if (dataObj[k] === undefined) continue;
            const cur = Number(dataObj[k]);
            if (isNaN(cur)) continue;
            let next = null;
            if (typeof np === 'number' && np > 0) next = np;
            else next = cur + 1;
            if (next !== cur) { dataObj[k] = next; changed = true; }
            break; // only the first present page key
        }
        for (const k of CURSOR_KEYS) {
            if (dataObj[k] !== undefined && respData[k] !== undefined && String(dataObj[k]) !== String(respData[k])) {
                dataObj[k] = respData[k];
                changed = true;
            }
        }
        return changed;
    }

    // Mutate the pagination cursor inside a request body/URL. Returns the new
    // body string (or {url} object for URL-encoded data), or null if it cannot
    // advance. `nextData` is the latest response's data object.
    function advanceCursor(bodyOrUrl, nextData) {
        if (!bodyOrUrl || !nextData || typeof nextData !== 'object') return null;
        const apply = dd => advanceDataObject(dd, nextData);
        try {
            if (typeof bodyOrUrl === 'string') {
                const t = bodyOrUrl.trim();
                if (t[0] === '{' || t[0] === '[') {
                    const obj = JSON.parse(t);
                    if (typeof obj.data === 'string') {
                        const dd = JSON.parse(obj.data);
                        if (apply(dd)) { obj.data = JSON.stringify(dd); return JSON.stringify(obj); }
                    } else if (apply(obj)) {
                        return JSON.stringify(obj);
                    }
                    return null;
                }
                // form-encoded
                const sp = new URLSearchParams(t);
                if (sp.has('data')) {
                    const dd = JSON.parse(sp.get('data'));
                    if (apply(dd)) { sp.set('data', JSON.stringify(dd)); return sp.toString(); }
                }
                return null;
            }
        } catch (e) { }
        return null;
    }

    // Extract the raw data object from a captured request body (mtop sends it
    // as a JSON string inside a "data" field)
    function extractDataObject(body) {
        if (!body) return null;
        try {
            if (typeof body === 'string') {
                const t = body.trim();
                if (!t) return null;
                if (t[0] === '{' || t[0] === '[') {
                    const obj = JSON.parse(t);
                    if (typeof obj.data === 'string') return JSON.parse(obj.data);
                    if (obj.data && typeof obj.data === 'object') return obj.data;
                    return obj;
                }
                const sp = new URLSearchParams(t);
                if (sp.has('data')) return JSON.parse(sp.get('data'));
            } else if (body && typeof body === 'object') {
                if (typeof body.data === 'string') return JSON.parse(body.data);
                if (body.data && typeof body.data === 'object') return body.data;
                return body;
            }
        } catch (e) { }
        return null;
    }

    // The page's own mtop SDK (if exposed) can sign requests for us, so we can
    // pass arbitrary pagination params without touching the captured sign.
    function getMtopSdk() {
        try {
            const m = unsafeWindow.mtop;
            if (m && typeof m.request === 'function') return m;
        } catch (e) { }
        return null;
    }

    // Fire one next-page request through the page's mtop SDK. The SDK builds a
    // fresh URL+sign; our XHR/fetch/JSONP hooks capture the response as usual.
    function forgeViaSdk() {
        return new Promise(resolve => {
            try {
                const lr = state.lastRequest;
                const lastResp = state.rawResponses[state.rawResponses.length - 1];
                const d = lastResp && lastResp.parsed && lastResp.parsed.data;
                const dataObj = extractDataObject(lr && lr.body);
                if (!dataObj || !d || typeof d !== 'object') return resolve({ ok: false, reason: 'sdk-no-data-template' });

                if (!advanceDataObject(dataObj, d)) return resolve({ ok: false, reason: 'sdk-cannot-advance' });

                state.forgeAttempts++;
                const sdk = getMtopSdk();
                if (!sdk) return resolve({ ok: false, reason: 'sdk-gone' });
                let settled = false;
                const done = (ok, reason) => {
                    if (!settled) { settled = true; resolve({ ok, reason }); }
                };
                const timeoutId = setTimeout(() => done(false, 'sdk-timeout'), CONFIG.FORGE_TIMEOUT_MS);
                try {
                    sdk.request({
                        api: 'mtop.idle.web.trade.bought.list',
                        v: '1.0',
                        type: 'GET',
                        data: dataObj,
                        success: () => { clearTimeout(timeoutId); done(true, ''); },
                        failure: err => {
                            clearTimeout(timeoutId);
                            const msg = (err && err.ret) ? String(err.ret) : String((err && err.message) || err || '');
                            done(false, 'sdk-failure:' + msg.slice(0, 60));
                        },
                    });
                } catch (e) {
                    clearTimeout(timeoutId);
                    done(false, 'sdk-throw:' + String((e && e.message) || e).slice(0, 60));
                }
            } catch (e) {
                resolve({ ok: false, reason: 'sdk-error:' + String((e && e.message) || e).slice(0, 60) });
            }
        });
    }

    function buildForgeRequest() {
        const lr = state.lastRequest;
        if (!lr || !lr.url) return null;
        const lastResp = state.rawResponses[state.rawResponses.length - 1];
        const d = lastResp && lastResp.parsed && lastResp.parsed.data;
        if (!d || typeof d !== 'object') return null;
        let absUrl = lr.url;
        if (absUrl.startsWith('//')) absUrl = location.protocol + absUrl;
        else if (absUrl.startsWith('/')) absUrl = location.origin + absUrl;

        if (lr.body) {
            const newBody = advanceCursor(lr.body, d);
            if (newBody === null) return null;
            return { method: lr.method || 'POST', url: absUrl, body: newBody };
        }
        // no body captured: try advancing the URL's data param (GET style)
        try {
            const u = new URL(absUrl);
            const dataRaw = u.searchParams.get('data');
            if (dataRaw) {
                const dd = JSON.parse(dataRaw);
                const next = {};
                for (const k of ['lastEndRow', 'endRow', 'startRow']) if (d[k] !== undefined) next[k] = d[k];
                if (typeof d.nextPage === 'number') next.nextPage = d.nextPage;
                const newData = advanceCursor(JSON.stringify(dd), Object.assign({}, d, next));
                if (newData === null) return null;
                u.searchParams.set('data', newData);
                return { method: lr.method || 'GET', url: u.toString(), body: null };
            }
        } catch (e) { }
        return null;
    }

    async function forgeNext() {
        // strategy A: computed sign (verified algorithm) — freshest, most reliable
        const pageNum = currentForgePage();
        let req = (typeof pageNum === 'number') ? buildSignedRequest(pageNum + 1) : null;
        // strategy B: replay captured URL+sign with a mutated body cursor
        if (!req) req = buildForgeRequest();
        if (!req) return 'unsupported';

        let attempt = 0;
        while (attempt < 2) {
            attempt++;
            state.forgeAttempts++;

            const seqBefore = eventSeq;
            // transport 1: page-context fetch (browser sends cookies incl. the
            // mtop token, same as the page's own requests)
            let res = await pageFetchRequest(req.method, req.url, req.body, req.headers);
            // transport 2: GM_xmlhttpRequest with the cookie passed manually
            if (!res.responseText) {
                const res2 = await gmRequest(req.method, req.url, req.body, req.headers);
                if (res2.responseText) res = res2;
            }
            if (!res.responseText) {
                const why = res.status === 0 || res.status === -2 ? 'network' : res.status === -1 ? 'timeout' : 'http-' + res.status;
                recordForgeError(why);
                return why;
            }

            let lastResp = null;
            if (eventSeq > seqBefore) {
                // a hook already recorded this response — reuse that record
                lastResp = state.rawResponses[state.rawResponses.length - 1];
            } else {
                handleApiText(req.url, res.responseText, 'FORGE', req.body, req.headers || null);
                if (eventSeq === seqBefore) {
                    recordForgeError('no-recorded-response');
                    return 'no-recorded-response';
                }
                lastResp = state.rawResponses[state.rawResponses.length - 1];
            }
            const ret = Array.isArray(lastResp.parsed.ret) ? String(lastResp.parsed.ret[0] || '') : String(lastResp.parsed.ret || '');
            if (/FAIL|SIGN|ILLEGAL|EXCEED/i.test(ret)) {
                // token rotated mid-run: rebuild with a fresh token and retry once
                if (/TOKEN/i.test(ret) && attempt < 2) {
                    req = (typeof pageNum === 'number') ? buildSignedRequest(pageNum + 1) : buildForgeRequest();
                    if (!req) {
                        recordForgeError(ret.slice(0, 60));
                        return 'rejected:' + ret.slice(0, 60);
                    }
                    addLog('token error (' + ret.slice(0, 40) + ') — retrying with fresh token', 'warn');
                    continue;
                }
                recordForgeError(ret.slice(0, 60));
                return 'rejected:' + ret.slice(0, 60);
            }
            return 'ok';
        }
        return 'fail';
    }

    function recordForgeError(msg) {
        state.forgeErrors.push({ at: nowISO(), msg });
        if (state.forgeErrors.length > 10) state.forgeErrors.shift();
        log('forge request issue:', msg);
    }

    // Rewind the captured request template to page 1 so a fast run always
    // collects from the beginning (orders dedupe makes re-collection safe).
    function resetTemplateToFirstPage() {
        const lr = state.lastRequest;
        if (!lr || !lr.body) return;
        try {
            const t = lr.body.trim();
            const setPageOne = dd => {
                if (!dd || typeof dd !== 'object') return false;
                for (const k of PAGE_KEYS) {
                    if (dd[k] !== undefined) { dd[k] = 1; return true; }
                }
                return false;
            };
            if (t[0] === '{') {
                const obj = JSON.parse(t);
                if (typeof obj.data === 'string') {
                    const dd = JSON.parse(obj.data);
                    if (setPageOne(dd)) { obj.data = JSON.stringify(dd); lr.body = JSON.stringify(obj); }
                } else if (setPageOne(obj)) {
                    lr.body = JSON.stringify(obj);
                }
            } else {
                const sp = new URLSearchParams(t);
                if (sp.has('data')) {
                    const dd = JSON.parse(sp.get('data'));
                    if (setPageOne(dd)) { sp.set('data', JSON.stringify(dd)); lr.body = sp.toString(); }
                }
            }
            const ds = extractDataString(lr.body);
            if (ds) lr.dataStr = ds;
            log('fast paging template rewound to page 1');
        } catch (e) { }
    }

    // Fire one signed request with an explicit data string. method 'PROBE'
    // keeps the forge template untouched; 'FORGE' advances it.
    // Guarded against double recording: if our own fetch hook already captured
    // this response (e.g. the "original" fetch was an older wrapper), we reuse
    // that record instead of processing the response a second time.
    async function forgeWithData(dataStr, method) {
        const req = buildSignedUrl(dataStr);
        if (!req) return { error: 'no-template' };
        state.forgeAttempts++;
        const seqBefore = eventSeq;
        const ordersBefore = state.ordersMap.size;
        let res = await pageFetchRequest(req.method, req.url, req.body, req.headers);
        if (!res.responseText) {
            const res2 = await gmRequest(req.method, req.url, req.body, req.headers);
            if (res2.responseText) res = res2;
        }
        if (!res.responseText) return { error: 'http-' + res.status };
        let lastResp = null;
        if (eventSeq > seqBefore) {
            // already recorded by a hook (older wrapper) — reuse that record
            lastResp = state.rawResponses[state.rawResponses.length - 1];
        } else {
            const seq2 = eventSeq;
            handleApiText(req.url, res.responseText, method || 'FORGE', req.body, req.headers);
            if (eventSeq === seq2) return { error: 'no-recorded-response' };
            lastResp = state.rawResponses[state.rawResponses.length - 1];
        }
        const ret = Array.isArray(lastResp.parsed.ret) ? String(lastResp.parsed.ret[0] || '') : String(lastResp.parsed.ret || '');
        return { lastResp, ret, ordersBefore, ordersAfter: state.ordersMap.size };
    }

    // When the API starts returning the SAME page content over and over (its
    // pageNumber window is capped at ~21 pages), probe the offsetRow cursor
    // mode. offsetRow is a pure row offset (page 24 + offsetRow 240 returned
    // rows 241-250), so we probe right BEYOND everything we already have:
    // offsetRow = current order count. If nothing new exists out there, the
    // collection is actually complete. Returns true (adopted), 'complete'
    // (nothing more exists), or null (probe failed).
    async function probeCursor() {
        const lr = state.lastRequest;
        if (!lr || !lr.dataStr) return null;

        const probeAt = off => {
            const dataStr = injectDataField(setPageInData(lr.dataStr, 1), 'offsetRow', '"' + off + '"');
            return dataStr ? forgeWithData(dataStr, 'PROBE') : Promise.resolve({ error: 'build-fail' });
        };

        // probe 1: right after everything we have
        const off1 = state.ordersMap.size;
        addLog('probing offsetRow cursor at ' + off1 + ' (just past collected rows) …', 'info');
        const r1 = await probeAt(off1);
        if (r1.error) { addLog('probe failed: ' + r1.error, 'warn'); return null; }
        if (/FAIL/i.test(r1.ret)) { addLog('probe rejected: ' + r1.ret.slice(0, 40), 'warn'); return null; }
        if (r1.ordersAfter > r1.ordersBefore) {
            state.forgeCursor = true;
            state.cursorOffset = state.ordersMap.size;
            addLog('✔ offsetRow cursor confirmed (' + (r1.ordersAfter - r1.ordersBefore) + ' new orders) — continuing from offsetRow=' + state.cursorOffset, 'success');
            return true;
        }

        // probe 2: a bit further, to distinguish "cursor needs more offset"
        // from "no more rows at all"
        const off2 = off1 + 30;
        addLog('probing offsetRow cursor at ' + off2 + ' …', 'info');
        const r2 = await probeAt(off2);
        if (r2.error) { addLog('second probe failed: ' + r2.error, 'warn'); return null; }
        if (!/FAIL/i.test(r2.ret) && r2.ordersAfter > r2.ordersBefore) {
            state.forgeCursor = true;
            state.cursorOffset = state.ordersMap.size;
            addLog('✔ offsetRow cursor confirmed at ' + off2 + ' — continuing from offsetRow=' + state.cursorOffset, 'success');
            return true;
        }
        addLog('no new rows beyond ' + off1 + ' — the API has nothing more; collection is complete', 'success');
        return 'complete';
    }

    // Fast paging: use the already-captured page-1 request as a template and
    // forge the rest directly (no scrolling). Two strategies, in order:
    //   1. page's own mtop SDK (fresh sign, arbitrary params) if exposed
    //   2. replay the captured URL+sign with a mutated body cursor
    // Returns 'done' on success; anything else falls back to the scroll loop.
    async function runFastMode() {
        // The page fires the first list request on load, so a template usually
        // already exists; only wait when nothing was captured yet (e.g. Start
        // clicked before the page finished loading).
        if (!state.lastRequest || !state.lastRequest.url) {
            const startSeq = eventSeq;
            let waited = 0;
            while (eventSeq === startSeq && waited < CONFIG.FAST_FIRST_WAIT_MS) {
                await sleep(500);
                waited += 500;
            }
            if (eventSeq === startSeq) return 'no-template';
        }

        // The captured template may be mid-list (the page's last scroll position);
        // a full collection always starts from page 1 (dedupe makes it safe).
        resetTemplateToFirstPage();

        const sdkAvailable = getMtopSdk() !== null;
        let useSdk = sdkAvailable;
        if (useSdk) {
            addLog('fast paging: page mtop SDK found — using SDK-signed requests', 'info');
        } else {
            addLog('fast paging: no mtop SDK exposed — using replay+mutate strategy', 'info');
        }

        let lastIdSig = null;       // item-id signature of the last forge response
        let sameIdCount = 0;        // consecutive responses with identical content
        let lastNewAt = state.ordersMap.size;
        while (state.running) {
            if (state.maxPages > 0 && state.pagesLoaded >= state.maxPages) {
                addLog('✓ fast paging reached target of ' + state.maxPages + ' pages', 'success');
                return 'done';
            }
            if (isCollectionComplete()) {
                addLog('✓ fast paging complete: ' + state.ordersMap.size + (state.totalCount ? '/' + state.totalCount : '') + ' orders', 'success');
                return 'done';
            }
            const before = state.ordersMap.size;

            let fail = null;
            let forgeResult = null;
            if (useSdk) {
                const r = await forgeViaSdk();
                if (!r.ok) {
                    fail = r.reason;
                    useSdk = false;
                    addLog('SDK forge failed (' + fail + ') — trying replay+mutate', 'warn');
                }
            }
            if (!useSdk && fail === null) {
                if (state.forgeCursor) {
                    // cursor mode: pageNumber stays 1, offsetRow steps through rows
                    const dataStr = injectDataField(setPageInData(state.lastRequest.dataStr, 1), 'offsetRow', '"' + state.cursorOffset + '"');
                    if (!dataStr) fail = 'cursor-build-fail';
                    else {
                        const r = await forgeWithData(dataStr, 'FORGE');
                        if (r.error) fail = r.error;
                        else {
                            forgeResult = r.lastResp;
                            // advance the cursor from the response's end-row when available
                            const d = r.lastResp.parsed && r.lastResp.parsed.data;
                            const er = d && d.lastEndRow;
                            const erNum = er !== undefined && er !== null ? Number(er) : NaN;
                            state.cursorOffset = !isNaN(erNum) && erNum > state.cursorOffset ? erNum : state.cursorOffset + 10;
                        }
                    }
                } else {
                    const res = await forgeNext();
                    if (res !== 'ok') fail = res;
                    else forgeResult = state.rawResponses[state.rawResponses.length - 1];
                }
            }
            if (fail !== null) {
                recordForgeError(fail);
                // decisive probe: replay the page's own request EXACTLY as captured
                // (same body/sign/headers). ok => sign covers the body (mutated
                // pages rejected); rejected => anti-bot headers/session missing.
                if (fail.indexOf('rejected:') === 0) {
                    const probe = await probeExactReplay();
                    addLog('probe: exact replay of the page\'s own request → ' + probe, 'warn');
                    recordForgeError('probe=' + probe);
                }
                return fail;
            }

            const after = state.ordersMap.size;
            const lastResp = forgeResult || state.rawResponses[state.rawResponses.length - 1];

            if (after > before) {
                sameIdCount = 0;
                lastNewAt = after;
                addLog('fast page ' + state.pagesLoaded + ' captured (orders ' + state.ordersMap.size + (state.totalCount ? '/' + state.totalCount : '') + ')', 'success');
                updateUI();
            } else {
                // no new orders: is the server returning the SAME page content
                // (pagination capped) or just already-collected pages?
                const items = lastResp && lastResp.parsed && lastResp.parsed.data && Array.isArray(lastResp.parsed.data.items) ? lastResp.parsed.data.items : [];
                const idSig = items.slice(0, 5).map(extractOrderId).join(',');
                if (idSig && idSig === lastIdSig) sameIdCount++;
                else sameIdCount = 0;
                lastIdSig = idSig;

                if (state.hasNext === false || isCollectionComplete()) {
                    addLog('✓ fast paging complete: ' + state.ordersMap.size + (state.totalCount ? '/' + state.totalCount : '') + ' orders', 'success');
                    return 'done';
                }
                if (sameIdCount >= 3 && !state.paginationProbeDone) {
                    state.paginationProbeDone = true;
                    addLog('API keeps returning identical page content (pageNumber window capped?) — probing offsetRow cursor mode…', 'warn');
                    const probeRes = await probeCursor();
                    if (probeRes === true) {
                        sameIdCount = 0;
                        lastIdSig = null;
                        continue;
                    }
                    if (probeRes === 'complete') {
                        addLog('✓ collection complete: ' + state.ordersMap.size + ' orders — nothing more on the server', 'success');
                        return 'done';
                    }
                    addLog('⚠ cursor probe failed — the API may hard-cap this list; stopping rather than looping forever', 'warn');
                }
                if (sameIdCount >= 15) {
                    recordForgeError('capped: identical page content returned ' + sameIdCount + ' times; probes failed');
                    return 'capped';
                }
                if (sameIdCount % 5 === 1) {
                    addLog('page ' + state.pagesLoaded + ' returned already-collected items (' + sameIdCount + ' identical pages) — continuing', 'info');
                }
                updateUI();
            }
            await sleep(CONFIG.FORGE_DELAY_MS);
        }
        return 'stopped';
    }

    // ===================== Main loop =====================
    async function doOneRound() {
        updateStatus('scrolling to load page ' + (state.pagesLoaded + 1) + '…');
        clickLoadMoreIfAny();
        await scrollToBottomGradually();
        clickLoadMoreIfAny();
        await waitForNewEvent(eventSeq, state.waitMs);
        await sleep(CONFIG.SETTLE_MS);
    }

    // Re-trigger scroll events when a round made no progress: scroll up a bit,
    // pause, then back to the bottom; also try a load-more click.
    async function wiggleScroll() {
        const target = pickScrollTarget();
        if (target) {
            const up = Math.max(200, Math.round(window.innerHeight * 0.4));
            target.setY(Math.max(0, target.getY() - up));
            await sleep(500);
            target.setY(target.getMax());
            await sleep(500);
        }
        clickLoadMoreIfAny();
        await waitForNewEvent(eventSeq, Math.min(state.waitMs, 3000));
    }

    // Has everything the API claims to have?
    function isCollectionComplete() {
        if (state.totalCount > 0 && state.ordersMap.size >= state.totalCount) return true;
        if (state.hasNext === false && state.totalCount === 0) return true; // API says no more, total unknown
        return false;
    }

    // Auto-restart decision: bottom/stuck fired, but data looks incomplete
    // and the user enabled the retry checkbox. Reload the page to reset the
    // SPA's internal pagination state (scrolling back to top does NOT reset
    // it), then resume automatically after boot (orders survive via storage).
    async function maybeAutoRestart() {
        if (!state.autoRetry) return false;
        if (state.retriesUsed >= CONFIG.AUTO_RETRY_LIMIT) return false;
        if (!state.running) return false;
        if (isCollectionComplete()) return false;
        if (state.maxPages > 0 && state.pagesLoaded >= state.maxPages) return false;

        state.retriesUsed++;
        addLog('auto-restart #' + state.retriesUsed + '/' + CONFIG.AUTO_RETRY_LIMIT + ': bottom/stuck while data looks incomplete (' + state.ordersMap.size + '/' + (state.totalCount || '?') + ') — reloading the page', 'info');
        GM_setValue('gf_bought_restart_pending', JSON.stringify({ retries: state.retriesUsed, at: Date.now() }));
        await sleep(CONFIG.AUTO_RETRY_WAIT_MS);
        location.reload();
        return true;
    }

    async function runLoop() {
        state.running = true;
        updateButtons();
        let finishReason = '';
        addLog('auto-scroll started (target pages: ' + (state.maxPages > 0 ? state.maxPages : 'all') + ', fast paging: ' + (state.fastMode ? 'on' : 'off') + ', auto-retry: ' + (state.autoRetry ? 'on' : 'off') + ')', 'info');
        try {
            // ---- fast path: forge next-page API requests directly (no scrolling) ----
            let fastDone = false;
            if (state.fastMode) {
                const fastRes = await runFastMode();
                if (state.running && fastRes === 'done') {
                    finishReason = 'done';
                    fastDone = true;
                } else if (state.running && fastRes === 'capped') {
                    finishReason = 'capped';
                    fastDone = true;
                    addLog('fast paging stopped: API appears capped (' + state.ordersMap.size + ' orders collected; ' + (state.totalCount || 'total unknown') + ')', 'warn');
                } else if (state.running) {
                    addLog('fast paging unavailable (' + fastRes + ') — falling back to scroll mode', 'warn');
                    state.fastMode = false;
                }
            }

            // ---- scroll path ----
            while (state.running && !fastDone) {
                if (state.maxPages > 0 && state.pagesLoaded >= state.maxPages) {
                    finishReason = 'maxPages';
                    addLog('✓ reached target of ' + state.maxPages + ' pages', 'success');
                    break;
                }
                const seqBefore = eventSeq;
                const ordersBefore = state.ordersMap.size;
                const respBefore = state.rawResponses.length;

                await doOneRound();

                const gotResponse = state.rawResponses.length > respBefore;
                const gotNewOrders = state.ordersMap.size > ordersBefore;

                if (gotNewOrders) {
                    state.staleRounds = 0;
                    state.stuckRounds = 0;
                    addLog('page ' + state.pagesLoaded + ' captured (orders ' + state.ordersMap.size + (state.totalCount ? '/' + state.totalCount : '') + ')', 'success');
                    updateUI();
                    continue;
                }

                if (!gotResponse) {
                    // no request at all this round: could be bottom, or the trigger was missed
                    state.staleRounds++;
                    state.stuckRounds = 0;
                    addLog('no request this round (' + state.staleRounds + ' consecutive)', 'warn');
                    if (state.staleRounds >= CONFIG.STALE_LIMIT) {
                        if (state.hasNext === false) {
                            finishReason = 'bottom';
                            addLog('✓ API confirms end (nextPage=' + state.lastNextPage + ', collected ' + state.ordersMap.size + '/' + state.totalCount + ' orders)', 'success');
                        } else {
                            finishReason = 'bottom';
                            addLog('⚠ no more requests — treating as bottom (collected ' + state.ordersMap.size + '/' + (state.totalCount || '?') + ')', 'warn');
                        }
                        if (await maybeAutoRestart()) continue;
                        if (state.retriesUsed > 0 && finishReason === 'bottom') {
                            addLog('auto-retries exhausted (' + state.retriesUsed + '×) — stopped. Data may be incomplete; try again later or raise Wait/page', 'warn');
                        }
                        break;
                    }
                    await wiggleScroll();
                    continue;
                }

                // got a response but no new orders
                const lastResp = state.rawResponses[state.rawResponses.length - 1];
                if (state.hasNext === false || (state.totalCount > 0 && state.ordersMap.size >= state.totalCount)) {
                    finishReason = 'bottom';
                    addLog('✓ API confirms end (nextPage=' + state.lastNextPage + ', collected ' + state.ordersMap.size + '/' + state.totalCount + ')', 'success');
                    if (await maybeAutoRestart()) continue;
                    break;
                }

                // pagination advancing but items already collected (e.g. restored session):
                // keep scrolling — new orders will appear once past the collected pages
                const sig = lastResp.payloadSig || '';
                const samePayload = sig !== '' && sig === state.lastPayloadSig;
                state.lastPayloadSig = sig;
                if (sig !== '' && !samePayload) {
                    addLog('pagination advancing (' + sig + ') but items already collected — continuing', 'info');
                    updateUI();
                    continue;
                }

                // identical payload repeated without progress: probably stuck
                state.stuckRounds++;
                state.staleRounds = 0;
                addLog('API keeps returning the same page (payload=' + (sig || 'unknown') + ') — stuck ' + state.stuckRounds + '/' + CONFIG.STUCK_LIMIT + ', wiggling', 'warn');
                if (state.stuckRounds >= CONFIG.STUCK_LIMIT) {
                    finishReason = 'stuck';
                    addLog('⚠ pagination appears stuck (API keeps returning the same data). Possibly anti-bot — raise Wait/page and restart, or run later', 'warn');
                    if (await maybeAutoRestart()) continue;
                    break;
                }
                await wiggleScroll();
                updateUI();
            }
        } catch (e) {
            log('collection loop error:', e);
            addLog('collection error: ' + (e && e.message), 'error');
        } finally {
            state.running = false;
            updateButtons();
            updateStatus(finishReason === 'maxPages' ? 'done (target pages reached)' : finishReason === 'stuck' ? 'stopped (pagination stuck)' : finishReason === 'capped' ? 'stopped (API capped)' : 'done (bottom / no more data)');
            addLog('collection finished, ' + state.ordersMap.size + (state.totalCount ? '/' + state.totalCount : '') + ' orders' + (state.retriesUsed > 0 ? ' (' + state.retriesUsed + ' auto-restart' + (state.retriesUsed > 1 ? 's' : '') + ')' : '') + (state.forgeAttempts > 0 ? ' [' + state.forgeAttempts + ' forged requests]' : '') + '; use the download buttons to save', 'info');
            scheduleSave();
        }
    }

    function start() {
        if (state.running) return;
        state.staleRounds = 0;
        state.stuckRounds = 0;
        state.lastPayloadSig = '';
        state.retriesUsed = 0;
        state.autoRetry = document.getElementById('gf-bought-autoretry').checked;
        state.fastMode = document.getElementById('gf-bought-fastmode').checked;
        const mp = parseInt(document.getElementById('gf-bought-maxpages').value, 10);
        state.maxPages = isNaN(mp) || mp < 0 ? 0 : Math.floor(mp);
        const w = parseInt(document.getElementById('gf-bought-wait').value, 10);
        state.waitMs = isNaN(w) || w < 1000 ? 5000 : w;
        state.debug = document.getElementById('gf-bought-debug').checked;
        runLoop();
    }

    function stop() {
        state.running = false;
        updateStatus('stopping…');
    }

    // ===================== UI =====================
    let els = {};

    function createUI() {
        GM_addStyle(`
        #gf-bought-badge {
          position: fixed; top: 72px; left: 50%; transform: translateX(-50%);
          z-index: 2147483647; background: rgba(17,17,17,.88); color: #ffd300;
          font: 600 13px/1.6 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
          padding: 4px 14px; border-radius: 999px; box-shadow: 0 2px 10px rgba(0,0,0,.25);
          white-space: nowrap; pointer-events: none; letter-spacing: .3px;
        }
        #gf-bought-badge b { color: #fff; font-weight: 700; }

        #gf-bought-panel {
          position: fixed; right: 16px; bottom: 16px; width: 320px; z-index: 2147483646;
          background: #fff; border: 1px solid #eee; border-radius: 12px;
          box-shadow: 0 8px 30px rgba(0,0,0,.16); font: 13px/1.5 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
          color: #333; display: flex; flex-direction: column; overflow: hidden;
        }
        #gf-bought-panel.gf-collapsed { width: 46px; height: 46px; border-radius: 50%; }
        #gf-bought-panel.gf-collapsed > * { display: none; }
        #gf-bought-panel.gf-collapsed .gf-collapse-btn { display: block; }

        #gf-bought-header {
          display: flex; align-items: center; justify-content: space-between;
          padding: 9px 12px; background: #111; color: #ffd300; font-weight: 600; font-size: 13px;
          user-select: none; cursor: default;
        }
        #gf-bought-header .gf-collapse-btn {
          background: none; border: none; color: #ffd300; cursor: pointer; font-size: 12px; padding: 2px 6px;
        }
        #gf-bought-body { padding: 10px; display: flex; flex-direction: column; gap: 8px; max-height: 68vh; overflow-y: auto; }

        #gf-bought-status { font-weight: 600; color: #111; }
        #gf-bought-progress { font-size: 12px; color: #666; }
        #gf-bought-progress b { color: #111; }

        .gf-section { border: 1px solid #f0f0f0; border-radius: 8px; padding: 7px 9px; background: #fafafa; }
        .gf-section-title { font-size: 11px; font-weight: 600; color: #888; margin-bottom: 5px; letter-spacing: .5px; }
        .gf-row { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
        .gf-row label { font-size: 12px; color: #666; min-width: 64px; }
        .gf-row input[type="number"] {
          border: 1px solid #d9d9d9; border-radius: 5px; padding: 3px 6px; font-size: 13px; width: 72px; outline: none;
        }
        .gf-row input[type="number"]:focus { border-color: #111; }
        .gf-row .gf-hint { font-size: 11px; color: #aaa; }

        .gf-btns { display: flex; gap: 6px; flex-wrap: wrap; }
        .gf-btn {
          flex: 1; min-width: 88px; border: none; border-radius: 7px; padding: 7px 0; font-size: 12px; font-weight: 600;
          cursor: pointer; color: #fff; background: #111; transition: opacity .15s;
        }
        .gf-btn:hover { opacity: .85; }
        .gf-btn:disabled { opacity: .4; cursor: not-allowed; }
        .gf-btn-danger { background: #e34d3f; }
        .gf-btn-green { background: #2e9e5b; }
        .gf-btn-blue { background: #3b6fe0; }
        .gf-btn-gray { background: #8a8a8a; }

        .gf-debug-row { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #666; }

        #gf-bought-log {
          max-height: 110px; overflow-y: auto; font: 11px/1.55 Menlo, Consolas, monospace;
          background: #1e1e1e; color: #d4d4d4; border-radius: 6px; padding: 6px 8px;
          white-space: pre-wrap; word-break: break-all;
        }
        #gf-bought-log .li { color: #569cd6; }
        #gf-bought-log .ls { color: #4ec9b0; }
        #gf-bought-log .lw { color: #ce9178; }
        #gf-bought-log .le { color: #f44747; }
        `);

        // top page-progress badge
        const badge = document.createElement('div');
        badge.id = 'gf-bought-badge';
        badge.innerHTML = 'Pages <b id="gf-badge-pages">0</b> · Orders <b id="gf-badge-orders">0</b>';
        (document.body || document.documentElement).appendChild(badge);

        // bottom-right panel
        const panel = document.createElement('div');
        panel.id = 'gf-bought-panel';
        panel.innerHTML = `
        <div id="gf-bought-header">
          <span>Goofish · Bought Collector <em id="gf-version" style="font-style:normal;font-size:10px;opacity:.7"></em></span>
          <button class="gf-collapse-btn" id="gf-panel-toggle" title="collapse">—</button>
        </div>
        <div id="gf-bought-body">
          <div><div id="gf-bought-status">Idle</div>
          <div id="gf-bought-progress">Pages <b id="gf-progress-pages">0</b> · Requests <b id="gf-progress-reqs">0</b> · Orders <b id="gf-progress-orders">0</b></div></div>

          <div class="gf-section">
            <div class="gf-section-title">SETTINGS</div>
            <div class="gf-row">
              <label>Target pages</label>
              <input type="number" id="gf-bought-maxpages" value="0" min="0" max="999">
              <span class="gf-hint">0 = all</span>
            </div>
            <div class="gf-row">
              <label>Wait/page</label>
              <input type="number" id="gf-bought-wait" value="5000" min="1000" max="60000" step="500">
              <span class="gf-hint">ms</span>
            </div>
          </div>

          <div class="gf-btns">
            <button class="gf-btn" id="gf-start-btn">▶ Start scroll</button>
            <button class="gf-btn gf-btn-danger" id="gf-stop-btn" disabled>■ Stop</button>
          </div>
          <div class="gf-btns">
            <button class="gf-btn gf-btn-green" id="gf-download-btn" title="all orders + raw responses">📥 Full JSON</button>
            <button class="gf-btn gf-btn-green" id="gf-html-btn" title="ZIP: HTML table + local images folder (offline)">📄 HTML+IMG</button>
            <button class="gf-btn gf-btn-blue" id="gf-raw-btn" title="raw API responses only">📥 Raw</button>
          </div>
          <div class="gf-btns">
            <button class="gf-btn gf-btn-gray" id="gf-diag-btn" title="page structure + request log, for developer analysis">🐛 Diagnostics</button>
            <button class="gf-btn gf-btn-gray" id="gf-copy-btn" title="copy full export to clipboard as fallback">📋 Copy JSON</button>
            <button class="gf-btn gf-btn-gray" id="gf-clear-btn" title="clear collected data">Clear</button>
          </div>

          <div class="gf-debug-row">
            <input type="checkbox" id="gf-bought-fastmode" checked>
            <label for="gf-bought-fastmode">Fast direct API paging (forge next-page requests, no scrolling)</label>
          </div>

          <div class="gf-debug-row">
            <input type="checkbox" id="gf-bought-autoretry" checked>
            <label for="gf-bought-autoretry">Auto-restart (reload page) on false bottom/stuck (up to 3×)</label>
          </div>

          <div class="gf-debug-row">
            <input type="checkbox" id="gf-bought-restore" checked>
            <label for="gf-bought-restore">Restore saved data on load (off = start fresh, saved data is cleared)</label>
          </div>

          <div class="gf-debug-row">
            <input type="checkbox" id="gf-bought-debug" checked>
            <label for="gf-bought-debug">Debug mode (verbose logs / record other mtop APIs)</label>
          </div>

          <div class="gf-section">
            <div class="gf-section-title">LOG</div>
            <div id="gf-bought-log"></div>
          </div>
        </div>
        `;
        document.body.appendChild(panel);
        const verEl = document.getElementById('gf-version');
        if (verEl) verEl.textContent = 'v' + SCRIPT_VERSION;

        els = {
            badgePages: document.getElementById('gf-badge-pages'),
            badgeOrders: document.getElementById('gf-badge-orders'),
            status: document.getElementById('gf-bought-status'),
            progressPages: document.getElementById('gf-progress-pages'),
            progressReqs: document.getElementById('gf-progress-reqs'),
            progressOrders: document.getElementById('gf-progress-orders'),
            log: document.getElementById('gf-bought-log'),
            startBtn: document.getElementById('gf-start-btn'),
            stopBtn: document.getElementById('gf-stop-btn'),
            panel: panel,
        };

        // events
        document.getElementById('gf-panel-toggle').addEventListener('click', () => {
            els.panel.classList.toggle('gf-collapsed');
        });
        els.startBtn.addEventListener('click', start);
        els.stopBtn.addEventListener('click', stop);
        document.getElementById('gf-download-btn').addEventListener('click', () => {
            if (state.ordersMap.size === 0) { addLog('no data to download', 'warn'); return; }
            downloadJSON(buildExport(true), 'goofish-bought_full');
        });
        document.getElementById('gf-html-btn').addEventListener('click', async () => {
            if (state.ordersMap.size === 0) { addLog('no data to export', 'warn'); return; }
            try {
                await buildHtmlZipExport();
            } catch (e) {
                log('HTML export failed:', e);
                addLog('HTML export failed: ' + (e && e.message), 'error');
            }
        });
        document.getElementById('gf-raw-btn').addEventListener('click', () => {
            if (state.rawResponses.length === 0) { addLog('no raw responses yet', 'warn'); return; }
            downloadJSON({ meta: { script: SCRIPT_NAME, version: SCRIPT_VERSION, exportedAt: nowISO(), url: location.href }, rawResponses: state.rawResponses.map(r => ({ seq: r.seq, capturedAt: r.capturedAt, method: r.method, url: r.url, pageHint: r.pageHint, ret: r.ret, data: r.parsed })) }, 'goofish-bought_raw');
        });
        document.getElementById('gf-diag-btn').addEventListener('click', () => {
            downloadJSON(buildDiagPackage(), 'goofish-bought_diag');
            addLog('diagnostics exported — send the file to the developer (or drop it into debug/goofish-bought/)', 'info');
        });
        document.getElementById('gf-copy-btn').addEventListener('click', () => {
            if (state.ordersMap.size === 0) { addLog('no data to copy', 'warn'); return; }
            copyJSON(buildExport(true));
        });
        document.getElementById('gf-clear-btn').addEventListener('click', () => {
            if (confirm('Clear all collected data?')) clearAllData();
        });
        document.getElementById('gf-bought-restore').addEventListener('change', function () {
            GM_setValue('gf_bought_restore_on_load', this.checked);
            addLog(this.checked ? 'will restore saved data on next load' : 'will start fresh on next load (saved data cleared)', 'info');
        });
        document.getElementById('gf-bought-autoretry').addEventListener('change', function () {
            GM_setValue('gf_bought_autoretry', this.checked);
            addLog(this.checked ? 'auto-restart on false bottom/stuck: ON' : 'auto-restart on false bottom/stuck: OFF', 'info');
        });
        document.getElementById('gf-bought-fastmode').addEventListener('change', function () {
            GM_setValue('gf_bought_fastmode', this.checked);
            addLog(this.checked ? 'fast direct API paging: ON (falls back to scrolling automatically)' : 'fast direct API paging: OFF (scroll mode only)', 'info');
        });
    }

    function updateUI() {
        if (!els.badgePages) return;
        els.badgePages.textContent = state.pagesLoaded;
        els.badgeOrders.textContent = state.ordersMap.size + (state.totalCount ? '/' + state.totalCount : '');
        els.progressPages.textContent = state.pagesLoaded;
        els.progressReqs.textContent = state.rawResponses.length;
        els.progressOrders.textContent = state.ordersMap.size + (state.totalCount ? '/' + state.totalCount : '');
    }

    function updateStatus(text) {
        if (els.status) els.status.textContent = text;
    }

    function updateButtons() {
        if (!els.startBtn) return;
        els.startBtn.disabled = state.running;
        els.stopBtn.disabled = !state.running;
    }

    function addLog(msg, type) {
        if (!els.log) return;
        const line = document.createElement('div');
        line.className = type === 'success' ? 'ls' : type === 'warn' ? 'lw' : type === 'error' ? 'le' : 'li';
        line.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
        els.log.appendChild(line);
        while (els.log.children.length > 80) els.log.removeChild(els.log.firstChild);
        els.log.scrollTop = els.log.scrollHeight;
    }

    // ===================== Init =====================
    function init() {
        initHooks();

        const boot = () => {
            if (!document.body) { setTimeout(boot, 200); return; }
            if (document.getElementById('gf-bought-panel')) return;
            createUI();
            const restoreOnLoad = GM_getValue('gf_bought_restore_on_load', true);
            document.getElementById('gf-bought-restore').checked = restoreOnLoad;
            document.getElementById('gf-bought-autoretry').checked = GM_getValue('gf_bought_autoretry', true);
            document.getElementById('gf-bought-fastmode').checked = GM_getValue('gf_bought_fastmode', true);
            if (restoreOnLoad) {
                restoreState();
                // session-local progress: reset the restored page counters too,
                // so the badge starts from 0 on every load
                state.maxHint = 0;
                state.pagesLoaded = 0;
                recomputePages();
                if (state.ordersMap.size > 0) {
                    addLog('restored previous session data: ' + state.ordersMap.size + ' orders (progress counters start from 0)', 'info');
                }
            } else {
                // fresh start: drop saved data from storage so "from 0" is unambiguous
                GM_setValue(CONFIG.STORAGE_ORDERS_KEY, '{}');
                GM_setValue(CONFIG.STORAGE_RAW_KEY, '[]');
                log('fresh start: saved data cleared, nothing restored');
                addLog('fresh start — saved data cleared (check "Restore saved data on load" to keep data across refreshes)', 'warn');
            }
            updateUI();
            updateStatus('Idle (manual scrolling is also captured)');
            addLog(SCRIPT_NAME + ' v' + SCRIPT_VERSION + ' loaded. Click "Start scroll" to auto-paginate; "Diagnostics" exports page structure for developer analysis', 'info');

            // auto-resume after an auto-restart page reload (only if recent,
            // so an old stale flag can't trigger an unexpected auto-start)
            try {
                const pending = JSON.parse(GM_getValue('gf_bought_restart_pending', 'null'));
                if (pending && pending.retries && Date.now() - (pending.at || 0) < 10 * 60 * 1000) {
                    GM_setValue('gf_bought_restart_pending', 'null');
                    addLog('auto-restart #' + pending.retries + '/' + CONFIG.AUTO_RETRY_LIMIT + ' after page reload — resuming collection automatically', 'info');
                    setTimeout(() => {
                        if (!state.running) {
                            start();
                            // keep the accumulated restart count across the reload
                            state.retriesUsed = pending.retries;
                        }
                    }, 2000);
                } else if (pending) {
                    GM_setValue('gf_bought_restart_pending', 'null');
                }
            } catch (e) { }
        };

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', boot);
        } else {
            boot();
        }

        // console debugging API
        try {
            if (!unsafeWindow.__GF_BOUGHT__) {
                unsafeWindow.__GF_BOUGHT__ = {
                    state,
                    start,
                    stop,
                    clear: clearAllData,
                    exportFull: () => buildExport(true),
                    exportRaw: () => buildExport(false),
                    diag: () => buildDiagPackage(),
                    dump: () => console.log('[GF_BOUGHT diag]\n' + JSON.stringify(buildDiagPackage(), null, 2)),
                    downloadDiag: () => downloadJSON(buildDiagPackage(), 'goofish-bought_diag'),
                };
            }
        } catch (e) { }
    }

    init();
})();
