// ==UserScript==
// @name         X 时间线归档
// @namespace    https://github.com/chibimiku/site-utils
// @version      2.1.0
// @description  自动浏览首页时间线，保存媒体和科技帖到本地归档。
// @author       chibimiku
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_openInTab
// @noframes
// @grant        unsafeWindow
// @connect      127.0.0.1
// @run-at       document-start
// ==/UserScript==

(() => {
    'use strict';
    const base = 'http://127.0.0.1:8765';
    const defaults = '科技,人工智能,机器学习,大模型,开源,芯片,机器人,AI,LLM,OpenAI,GitHub,Rust,Python,robotics';
    const tabId = crypto.randomUUID().replaceAll('-', '');
    const workerHash = '#site-utils-x-archive';
    const workerUrl = 'https://x.com/home' + workerHash;
    let dedicated = location.pathname === '/home' && location.hash === workerHash;
    const loadedVideos = new Map();

    function bestMp4(media) {
        return (media || []).map(m => (m.video_info?.variants || [])
            .filter(v => v.content_type === 'video/mp4')
            .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0]?.url).filter(Boolean);
    }

    // Index only media variants from homepage responses already loaded by X.
    // A matching visible status must still be observed before anything is saved.
    function indexVideos(root) {
        const stack = [root];
        while (stack.length) {
            const item = stack.pop();
            if (!item || typeof item !== 'object') continue;
            const id = item.rest_id || item.id_str;
            const media = (item.legacy || item).extended_entities?.media;
            if (id && Array.isArray(media)) {
                const urls = bestMp4(media);
                if (urls.length) loadedVideos.set(String(id), urls);
            }
            for (const child of Object.values(item)) {
                if (child && typeof child === 'object') stack.push(child);
            }
        }
        while (loadedVideos.size > 600) loadedVideos.delete(loadedVideos.keys().next().value);
    }
    function isHomeResponse(raw) {
        try {
            const url = new URL(raw, location.href);
            return ['x.com', 'api.x.com', 'twitter.com', 'api.twitter.com'].includes(url.hostname)
                && /\/graphql\/[^/]+\/Home(?:Latest)?Timeline$/.test(url.pathname);
        } catch { return false; }
    }
    function observeTimeline() {
        const proto = unsafeWindow.XMLHttpRequest.prototype;
        const open = proto.open;
        proto.open = function (...args) {
            const result = open.apply(this, args);
            if (isHomeResponse(args[1])) this.addEventListener('load', function () {
                if (!isHomeResponse(this.responseURL)) return;
                try { indexVideos(this.responseType === 'json' ? this.response : JSON.parse(this.responseText)); }
                catch { /* The visible player can still provide media. */ }
            }, {once: true});
            return result;
        };
        const fetch = unsafeWindow.fetch;
        unsafeWindow.fetch = function (...args) {
            const pending = fetch.apply(this, args);
            if (isHomeResponse(args[0]?.url || args[0])) {
                pending.then(r => r.clone().json()).then(indexVideos).catch(() => {});
            }
            return pending;
        };
    }
    if (dedicated) {
        try { observeTimeline(); } catch { /* The visible player remains available. */ }
    }

    function api(path, data) {
        return new Promise((resolve, reject) => GM_xmlhttpRequest({
            method: 'POST', url: base + path, timeout: 7000, anonymous: true,
            headers: {'Content-Type': 'application/json', 'X-Archive-Client': 'userscript'},
            data: JSON.stringify(data),
            onload(response) {
                try {
                    const body = JSON.parse(response.responseText);
                    if (response.status !== 200) {
                        const error = Error(body.error || 'HTTP ' + response.status);
                        error.status = response.status;
                        throw error;
                    }
                    resolve(body);
                } catch (error) { reject(error); }
            },
            onerror: () => reject(Error('连接失败，请启动本地归档服务并允许脚本访问 127.0.0.1')),
            onabort: () => reject(Error('本地请求中断')),
            ontimeout: () => reject(Error('本地服务超时'))
        }));
    }

    function feedKey() {
        const account = document.querySelector('[data-testid="AppTabBar_Profile_Link"]')?.pathname;
        const tab = document.querySelector('main [role="tab"][aria-selected="true"]')?.textContent.trim();
        return location.pathname === '/home' && account && tab ? account + ' · ' + tab : '';
    }

    function visibleTweets() {
        const tweets = [];
        for (const article of document.querySelectorAll('main article[data-testid="tweet"]')) {
            const rect = article.getBoundingClientRect();
            if (rect.bottom <= 0 || rect.top >= innerHeight) continue;
            const time = article.querySelector('time');
            const path = time?.closest('a')?.pathname || '';
            const match = path.match(/^\/(\w+)\/status\/(\d+)\/?$/);
            if (match) tweets.push({article, id: match[2], author: match[1], posted: time.dateTime});
        }
        return tweets;
    }

    // Some players expose only a blob URL in the DOM. Check the rendered
    // tweet's own data for its MP4 variants, matching the status ID first.
    function videoVariants(article, id) {
        if (loadedVideos.has(id)) return loadedVideos.get(id);
        const key = Object.keys(article).find(k => k.startsWith('__reactFiber$'));
        let fiber = article[key];
        for (let depth = 0; fiber && depth < 70; depth++, fiber = fiber.return) {
            const props = fiber.memoizedProps;
            for (const item of [props?.tweet, props?.content?.tweet, props?.item?.content?.tweet]) {
                if (String(item?.rest_id || item?.id_str) !== id) continue;
                const media = (item.legacy || item).extended_entities?.media || [];
                const variants = bestMp4(media);
                if (variants.length) return variants;
            }
        }
        return [];
    }

    function capture({article, id, author, posted}, matchesTech) {
        const text = article.querySelector('[data-testid="tweetText"]')?.innerText || '';
        const tech = matchesTech(text);
        const urls = new Map();
        function add(raw, kind) {
            if (!raw) return;
            let url;
            try { url = new URL(raw); } catch { return; }
            const host = kind === 'video' ? 'video.twimg.com' : 'pbs.twimg.com';
            if (url.origin !== 'https://' + host) return;
            if (kind === 'image') url.searchParams.set('name', 'orig');
            urls.set(url.href, {url: url.href, kind});
        }
        for (const img of article.querySelectorAll('img[src*="pbs.twimg.com/media/"]')) {
            add(img.currentSrc || img.src, 'image');
        }
        const video = loadedVideos.has(id) || Boolean(article.querySelector('video,[data-testid="videoPlayer"],[data-testid="videoComponent"]'));
        if (video) {
            const variants = videoVariants(article, id);
            for (const url of variants) add(url, 'video');
            for (const player of article.querySelectorAll('video')) {
                add(player.poster, 'poster');
                for (const url of [player.currentSrc, player.src, ...Array.from(player.querySelectorAll('source'), s => s.src)]) {
                    if (!variants.length && /\.mp4(?:$|\?)/i.test(url)) add(url, 'video');
                }
            }
            for (const img of article.querySelectorAll('img[src*="video_thumb"],img[src*="amplify_video"]')) {
                add(img.src, 'poster');
            }
        }
        return tech || video || urls.size ? {id, author, posted, text, tech, video, assets: [...urls.values()]} : null;
    }

    function keywordMatcher(value) {
        const words = value.toLowerCase().split(/[,，\n]/).map(w => w.trim()).filter(Boolean);
        return text => {
            const lower = text.toLowerCase();
            return words.some(word => /^[a-z0-9_]+$/.test(word)
                ? new RegExp('\\b' + word + '\\b', 'i').test(lower) : lower.includes(word));
        };
    }

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:2147483646';
    const panel = host.attachShadow({mode: 'closed'});
    panel.innerHTML = `
        <style>
            :host{font:14px/1.5 system-ui;color:#182333;color-scheme:light}
            details{background:white;border:1px solid #aab6bf;border-radius:12px;padding:9px 12px;
                box-shadow:0 3px 14px #0002;max-width:min(325px,85vw)}
            summary,button{cursor:pointer}summary{font-weight:600}
            button,input{font:inherit;box-sizing:border-box;padding:5px 8px;border-radius:6px;border:1px solid #aab6bf}
            button{margin:4px 4px 4px 0;background:#eff5fb}button:disabled{cursor:default;opacity:.6}
            input{width:100%}output,small{display:block;margin:6px 0;overflow-wrap:anywhere}
            a{color:#07559d}details.offline{border-color:#c74819}details.offline summary{color:#ac340d}
        </style>
        <details>
            <summary>时间线归档 · 连接中</summary>
            <output aria-live="polite"></output><small id="stats"></small>
            <button id="toggle" disabled>全局暂停</button><button id="auto-open" disabled>关闭自动重开</button>
            <button id="here" hidden>从此处开始</button>
            <button id="refresh">查看状态</button>
            <label>科技关键词（逗号分隔）<input id="words"></label>
            <button id="retry">重试失败下载</button>
            <a target="_blank" rel="noopener noreferrer" href="${base}/">本地汇总 ↗</a>
        </details>`;
    if (document.body) document.body.append(host);
    else document.addEventListener('DOMContentLoaded', () => document.body.append(host), {once: true});
    const el = id => panel.getElementById(id);
    const details = panel.querySelector('details');
    const summary = panel.querySelector('summary');
    const message = value => { panel.querySelector('output').textContent = value; };
    el('words').value = GM_getValue('tech-words', defaults);
    el('words').onchange = () => GM_setValue('tech-words', el('words').value);

    let lastPulse = null;
    let session = null;
    let phase = '等待时间线加载';
    let timer, running = false, requested = false, leaving = false;
    let generation = 0;
    let fromHere = false;
    let nextRefresh = 0;
    let waitingSince = 0;
    let reloading = false;

    function render(status) {
        lastPulse = status;
        details.classList.remove('offline');
        el('toggle').disabled = false;
        el('toggle').textContent = status.paused ? '恢复自动采集' : '全局暂停';
        el('auto-open').disabled = false;
        el('auto-open').textContent = status.autoOpen ? '关闭自动重开' : '开启自动重开';
        el('here').hidden = !status.mine || status.paused;
        const name = status.worker ? '挂机页 ' + status.worker : '';
        let label;
        if (status.paused) label = '已暂停';
        else if (status.mine) label = '本页挂机 · ' + status.worker;
        else if (status.worker) label = name + ' 在线';
        else if (!status.autoOpen) label = '自动重开已关闭';
        else if (status.opening) label = '正在打开挂机页';
        else label = document.querySelector('[data-testid="AppTabBar_Profile_Link"]') ? '等待挂机页接入' : '等待登录';
        summary.textContent = '归档 · ' + label;
        const info = [status.mine ? '本页负责采集' : '本页自由浏览', name, status.feed,
            status.paused ? '全局暂停' : status.mine ? phase : status.phase,
            status.autoOpen ? '' : '关闭挂机页后不会自动重开'];
        message(info.filter(Boolean).join(' · '));
    }

    function showError(error) {
        session = null;
        nextRefresh = 0;
        if (error.status) {
            summary.textContent = '归档 · 正在重试';
            message(error.message);
            return;
        }
        lastPulse = null;
        details.classList.add('offline');
        summary.textContent = '⚠ 归档服务离线 · 自动重连中';
        el('toggle').disabled = true;
        el('auto-open').disabled = true;
        el('here').hidden = true;
        el('stats').textContent = '';
        message(error.message + '。请启动 x_archive_tray.pyw，检查本机端口 8765。');
    }

    async function readState(feed) {
        const state = await api('/state', {feed});
        const a = state.assets;
        el('stats').textContent = '断点 ' + (state.anchor || '无') + ' · ' + state.posts +
            ' 帖 · 文件 ' + (a.saved || 0) + ' 已存 / ' + (a.queued || 0) +
            ' 排队 / ' + (a.failed || 0) + ' 失败';
        nextRefresh = Date.now() + 15000;
        return state;
    }

    function schedule(delay = 0) {
        if (leaving) return;
        if (running) {
            requested = true;
            return;
        }
        clearTimeout(timer);
        timer = setTimeout(tick, delay);
    }

    function newSession(feed, state) {
        const seeking = fromHere ? '' : state.anchor;
        fromHere = false;
        return {feed, seeking, revision: state.revision, anchor: state.anchor,
            screens: 0, stalled: 0, lastView: '', snapshots: new Map(), reloadAt: 0};
    }

    async function reloadWorker(valid) {
        if (reloading || !valid()) return;
        reloading = true;
        try {
            // Release before navigation. A normal unload request may be cancelled by Edge.
            await api('/pulse', {tab: tabId, worker: false});
            if (!valid()) return;
            GM_setValue('last-worker-seen', Date.now());
            if (location.hash !== workerHash) history.replaceState(history.state, '', workerHash);
            location.reload();
        } finally {
            reloading = false;
        }
    }

    async function collect(feed, valid) {
        if (session?.feed !== feed) {
            const state = await readState(feed);
            if (!valid()) return;
            session = newSession(feed, state);
        }
        const run = session;
        if (run.reloadAt) {
            if (Date.now() >= run.reloadAt) await reloadWorker(valid);
            return;
        }
        const tweets = visibleTweets();
        const view = tweets.map(t => t.id).join(',');
        const last = tweets.at(-1);
        run.stalled = !last || view === run.lastView ? run.stalled + 1 : 0;
        run.lastView = view;
        if (run.stalled >= 12 || run.screens >= 120) {
            run.reloadAt = Date.now() + 60000;
            phase = '本轮完成，1 分钟后刷新挂机页';
            return;
        }
        if (!last) {
            phase = '等待帖子加载';
            return;
        }
        // Archive new content while looking for the previous checkpoint.
        // A reordered feed starts a new checkpoint after 20 screens.
        if (run.seeking && (tweets.some(t => t.id === run.seeking) || run.screens >= 20)) {
            run.seeking = '';
        }
        const matcher = keywordMatcher(GM_getValue('tech-words', defaults));
        const posts = tweets.map(t => capture(t, matcher)).filter(Boolean);
        const changed = posts.filter(p => run.snapshots.get(p.id) !== JSON.stringify(p));
        if ((!run.seeking && last.id !== run.anchor) || changed.length) {
            const ack = await api('/batch', {tab: tabId, feed, anchor: last.id,
                revision: run.revision, posts: changed, keepAnchor: Boolean(run.seeking)});
            if (!valid()) return;
            run.revision = ack.revision;
            if (!run.seeking) run.anchor = last.id;
            for (const p of changed) run.snapshots.set(p.id, JSON.stringify(p));
            if (run.snapshots.size > 200) run.snapshots.clear();
        }
        phase = run.seeking ? '采集新帖并定位断点 ' + run.seeking : '采集中 · ' + run.anchor;
        if (valid()) {
            window.scrollBy(0, Math.max(120, Math.round(innerHeight * 0.65)));
            run.screens++;
        }
    }

    async function tick() {
        if (running || leaving) return;
        running = true;
        requested = false;
        let delay = 8000;
        const start = Date.now();
        const current = generation;
        try {
            if (location.pathname !== '/home' && dedicated) {
                dedicated = false;
                if (lastPulse?.mine) GM_setValue('last-worker-seen', 0);
            }
            const feed = dedicated ? feedKey() : '';
            const account = document.querySelector('[data-testid="AppTabBar_Profile_Link"]');
            const lastSeen = GM_getValue('last-worker-seen', 0);
            const canOpen = !dedicated && Boolean(account) && (start < lastSeen || start - lastSeen > 90000);
            const status = await api('/pulse', {tab: tabId, worker: dedicated, feed, phase, canOpen});
            if (leaving || generation !== current || Date.now() - start > 12000) return;
            render(status);
            if (status.launch && canOpen) {
                GM_openInTab(workerUrl, {active: false, insert: true, setParent: false});
            }
            const titlePrefix = '[挂机 ' + tabId.slice(0, 8) + '] ';
            if (status.mine) {
                if (start - lastSeen >= 15000 || start < lastSeen) GM_setValue('last-worker-seen', start);
                if (!document.title.startsWith(titlePrefix)) document.title = titlePrefix + document.title;
            } else if (document.title.startsWith(titlePrefix)) {
                document.title = document.title.slice(titlePrefix.length);
            }
            const valid = () => !leaving && generation === current && dedicated &&
                location.pathname === '/home' && feed === feedKey() && Date.now() - start < 12000;
            if (!status.mine || status.paused || feed) waitingSince = 0;
            if (!status.mine || status.paused || !feed) {
                session = null;
                if (details.open && start >= nextRefresh) await readState(status.feed);
                if (status.mine && !status.paused && !feed) {
                    waitingSince ||= start;
                    phase = '等待首页栏目或登录';
                    if (account && start - waitingSince >= 90000) await reloadWorker(valid);
                }
                return;
            }
            if (!valid()) return;
            delay = 2200;
            await collect(feed, valid);
            if (!valid()) return;
            render(status);
            if (details.open && Date.now() >= nextRefresh) await readState(feed);
        } catch (error) {
            if (!leaving && generation === current) showError(error);
            delay = 10000;
        } finally {
            running = false;
            schedule(requested ? 0 : delay);
        }
    }

    el('toggle').onclick = async () => {
        if (!lastPulse) return;
        generation++;
        session = null;
        el('toggle').disabled = true;
        try {
            const status = await api('/control', {paused: !lastPulse.paused});
            render({...status, mine: status.worker === tabId.slice(0, 8)});
        } catch (error) { showError(error); }
        schedule();
    };
    el('auto-open').onclick = async () => {
        if (!lastPulse) return;
        el('auto-open').disabled = true;
        try {
            const status = await api('/control', {autoOpen: !lastPulse.autoOpen});
            render({...status, mine: status.worker === tabId.slice(0, 8)});
        } catch (error) { showError(error); }
    };
    el('here').onclick = () => {
        generation++;
        session = null;
        fromHere = true;
        schedule();
    };
    el('refresh').onclick = () => { nextRefresh = 0; schedule(); };
    el('retry').onclick = async () => {
        try {
            const {count} = await api('/retry', {});
            message('已重新排队 ' + count + ' 个文件');
            nextRefresh = 0;
            schedule();
        } catch (error) { showError(error); }
    };
    details.ontoggle = () => {
        if (details.open) {
            el('words').value = GM_getValue('tech-words', defaults);
            nextRefresh = 0;
            schedule();
        }
    };
    window.addEventListener('pagehide', () => {
        leaving = true;
        generation++;
        clearTimeout(timer);
        if (lastPulse?.mine && !session?.reloadAt && !waitingSince) {
            GM_setValue('last-worker-seen', 0);
            api('/pulse', {tab: tabId, worker: false}).catch(() => {});
        }
    });
    window.addEventListener('pageshow', () => {
        if (leaving) {
            leaving = false;
            session = null;
            schedule();
        }
    });
    window.addEventListener('online', () => schedule());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(); });
    schedule();
})();
