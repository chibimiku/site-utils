const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ID = 'ed02fa77-26ee-4fca-8e6f-3ded198777a8';
const OTHER = '0f305bee-b983-43bc-85af-2016382d94da';
const OUTLINE = 'p-image-cards-with-like__item-like-button--outlined';
const FILLED = 'p-image-cards-with-like__item-like-button--filled';
const BASE = 'p-image-cards-with-like__item-like-button';
const source = fs.readFileSync(path.join(__dirname, '../scripts/chichi-pui-auto-like.user.js'), 'utf8');

function storage(shared = new Map()) {
    return {
        getItem: key => shared.has(key) ? shared.get(key) : null,
        setItem: (key, value) => shared.set(key, String(value)),
        removeItem: key => shared.delete(key),
    };
}

// A small DOM fixture for the native control supplied by the user. The SVG path
// is deliberately gray: an outlined heart has a solid gray path, NOT fill:none.
function button({ id = ID, classes = BASE + ' ' + OUTLINE, attrs = {}, icons = [], fill = 'rgb(44, 45, 37)', onClick } = {}) {
    const attributes = { ...(id === null ? {} : { 'data-like-image-post-id': id }), class: classes, ...attrs };
    const el = {
        tagName: 'BUTTON', textContent: '', disabled: false, isConnected: true,
        get className() { return attributes.class || ''; },
        classList: { contains: c => (attributes.class || '').split(/\s+/).includes(c) },
        getAttribute: key => attributes[key] ?? null,
        hasAttribute: key => key in attributes,
        setAttribute: (key, value) => { attributes[key] = value; },
        getClientRects: () => [{}],
        closest: selector => selector === '.is-hidden, [hidden]' ? ((attributes.class || '').split(/\s+/).includes('is-hidden') || 'hidden' in attributes ? el : null)
            : selector === 'button, [role="button"], a' ? el : null,
        querySelectorAll: selector => selector === 'svg path' ? [{ fill }] : selector === 'i, span, svg, use, img' ? icons : [],
        ownerDocument: { defaultView: { getComputedStyle: p => ({ fill: p.fill }) } },
        clicks: 0,
        click() { this.clicks++; onClick?.(this); },
    };
    return el;
}
function scope(...buttons) {
    const root = {
        tagName: 'DIV', parentElement: null,
        contains: node => buttons.includes(node),
        querySelectorAll(selector) {
            if (selector === 'a[href*="/posts/"]') return [];
            if (selector === 'button[data-like-image-post-id], button[data-unlike-image-post-id]') return buttons.filter(b => b.hasAttribute('data-like-image-post-id') || b.hasAttribute('data-unlike-image-post-id'));
            return buttons;
        },
    };
    buttons.forEach(b => { b.parentElement = root; });
    return root;
}
function harness({ gm = new Map(), shared = new Map(), sessionStore = new Map(), configured = {}, http } = {}) {
    let clock = Date.UTC(2026, 9, 29, 16, 30);
    class Clock extends Date { constructor(...args) { super(...(args.length ? args : [clock])); } static now() { return clock; } }
    const fields = new Map();
    const root = { querySelector: key => {
        if (!fields.has(key)) fields.set(key, { textContent: '', checked: false });
        return fields.get(key);
    } };
    const state = { reloads: 0, navigations: [], calls: [] };
    gm.set('cpl_settings', { apiKey: 'sk-private-fixture', ...configured });
    const context = {
        Date: Clock, URL, Blob, AbortController, console,
        localStorage: storage(shared), sessionStorage: storage(sessionStore), navigator: {},
        document: { hidden: false, querySelectorAll: () => [] },
        location: {
            href: 'https://www.chichi-pui.com/posts/following/?page=3&taste=illustration',
            pathname: '/posts/following/',
            reload() { state.reloads++; }, assign(url) { state.navigations.push(url); },
        },
        GM_getValue: (key, fallback) => gm.has(key) ? gm.get(key) : fallback,
        GM_setValue: (key, value) => gm.set(key, value),
        GM_xmlhttpRequest(options) {
            state.calls.push(options);
            const handle = { abort() { options.onabort(); } };
            setImmediate(() => options.onload(http ? http(options) : { status: 200, responseText: JSON.stringify({
                choices: [{ finish_reason: 'stop', message: { content: '{"picks":[{"i":1,"why":"构图"}]}' } }], usage: { total_tokens: 10 },
            }) }));
            return handle;
        },
        setTimeout(fn, ms) { return setImmediate(() => { clock += ms; fn(); }); },
        clearTimeout: clearImmediate,
        setInterval() { return 1; }, clearInterval() {},
        testRoot: root,
    };
    // Expose the actual closure only in the test VM; production has no test hook.
    const testSource = source.replace(/    boot\(\);\s*\}\)\(\);\s*$/, `
        config = settings(); root = testRoot;
        globalThis.app = { postId, normalizeSettings, imageSource, isImageUrl, likeState, collect, buildSheets,
            likeControls, target, parsePicks, daily, history, clickLike, exclusive,
            freshRun, takePending, stop, askModel, read, write, scheduler,
            log, reportError, restoreLogs, clearLogs, diagnosticBundle, summarizeControls,
            wellFormedText, limitText, stringifyModelPayload,
            arm() { session = settings(); controller = new AbortController(); currentStop = Number(read('stop', 0)); write('lease', {owner: tabId, at: Date.now()}); },
            check, logs, events
        };
    })();`);
    assert.notEqual(testSource, source);
    vm.runInNewContext(testSource, context);
    return { app: context.app, context, state, gm, shared, sessionStore, advance(ms) { clock += ms; } };
}

test('native outlined heart is unliked even though SVG path has a solid gray fill', () => {
    const { app } = harness();
    assert.equal(app.likeState(button()), false);
    assert.equal(app.likeState(button({ classes: BASE + ' ' + FILLED })), true);
    assert.equal(app.likeState(button({ classes: BASE })), null);
    assert.equal(app.likeState(button({ classes: BASE, fill: 'rgb(255, 64, 96)' })), true);
});

test('explicit liked state overrides stale outlined class', () => {
    const { app } = harness();
    assert.equal(app.likeState(button({ attrs: { 'aria-pressed': 'true' } })), true);
});

test('native controls bind by post ID and never select adjacent work', () => {
    const { app } = harness();
    const own = button(), other = button({ id: OTHER });
    const card = scope(other, own);
    assert.equal(app.target(card, ID).button, own);
    assert.equal(app.target(card, OTHER).button, other);
});

test('visible duplicate native controls represent the same work; any liked instance prevents toggling', () => {
    const { app } = harness();
    const a = button(), b = button();
    const card = scope(a, b);
    assert.equal(app.target(card, ID).state, false);
    b.setAttribute('class', BASE + ' ' + FILLED);
    assert.equal(app.target(card, ID).state, true);
});

test('user-supplied liked HTML is recognized by visible unlike attribute, never by hidden outline', async () => {
    const { app } = harness();
    app.arm();
    const like = button({ classes: BASE + ' ' + OUTLINE + ' is-hidden' });
    const unlike = button({ id: null, classes: BASE, attrs: { 'data-unlike-image-post-id': ID } });
    const card = scope(like, unlike);
    assert.equal(app.target(card, ID).state, true);
    assert.equal(app.target(card, ID).button, null, 'unlike must never be returned as a click target');
    await app.clickLike(card, { id: ID, title: '已喜欢' });
    assert.equal(like.clicks, 0);
    assert.equal(unlike.clicks, 0);
    const snapshot = app.summarizeControls(card, ID);
    assert.equal(snapshot.length, 2, 'diagnostics include hidden and visible buttons');
    assert.equal(snapshot[0].visible, false);
    assert.equal(snapshot[1].unlikePostId, ID);
    assert.equal(snapshot[1].visible, true);
});

test('paired buttons switch visibility on success and the hidden unlike does not block a new like', async () => {
    const { app } = harness();
    app.arm();
    const unlike = button({ id: null, classes: BASE + ' is-hidden', attrs: { 'data-unlike-image-post-id': ID } });
    const like = button({ onClick: b => {
        b.setAttribute('class', BASE + ' ' + OUTLINE + ' is-hidden');
        unlike.setAttribute('class', BASE);
    } });
    const card = scope(like, unlike);
    assert.equal(app.target(card, ID).state, false);
    assert.equal(app.target(card, ID).button, like);
    await app.clickLike(card, { id: ID, title: '真实双按钮切换' });
    assert.equal(like.clicks, 1);
    assert.equal(unlike.clicks, 0);
    assert.equal(app.daily().confirmed, 1);
    assert.equal(app.target(card, ID).state, true);
});

test('an unlike button for a different post cannot confirm this work or become its target', () => {
    const { app } = harness();
    const like = button();
    const unlike = button({ id: null, classes: BASE, attrs: { 'data-unlike-image-post-id': OTHER } });
    const card = scope(like, unlike);
    assert.equal(app.target(card, ID).state, false);
    assert.equal(app.target(card, ID).button, like);
    assert.equal(app.target(card, OTHER).state, true);
});

test('candidate URLs reject other origins and site navigation pages', () => {
    const { app } = harness();
    assert.equal(app.postId('https://www.chichi-pui.com/posts/' + ID + '/?a=1'), ID);
    for (const href of ['/posts/following/', '/posts/generators/foo/', '/posts/' + ID + '/edit/', 'https://evil.test/posts/' + ID + '/']) {
        assert.equal(app.postId(href), null, href);
    }
    assert.equal(app.isImageUrl('https://files.chichi-pui.com/pic.webp'), true);
    assert.equal(app.isImageUrl('https://chichi-pui.akamaized.net/pic.webp'), true);
    assert.match(source, /@connect\s+chichi-pui\.akamaized\.net/);
    assert.equal(app.isImageUrl('https://chichi-pui.com.evil.test/pic.jpg'), false);
    assert.equal(app.isImageUrl('http://files.chichi-pui.com/pic.webp'), false);
});

test('real-card fixture keeps post ID, thumbnail, title and corresponding native button together', () => {
    const { app } = harness();
    const own = button(), other = button({ id: OTHER });
    const makeAnchor = (id, el, top, left) => {
        const card = scope(el);
        card.textContent = '作品';
        const image = { alt: '作品 ' + id.slice(0, 5), src: 'https://chichi-pui.akamaized.net/' + id + '.jpg', getAttribute: () => null };
        return {
            href: 'https://www.chichi-pui.com/posts/' + id + '/', title: '',
            closest: () => card,
            getClientRects: () => [{}], getBoundingClientRect: () => ({ top, left }),
            querySelector: selector => selector === 'img' ? image : null,
        };
    };
    const a = makeAnchor(ID, own, 100, 300), b = makeAnchor(OTHER, other, 100, 10);
    const works = app.collect({ querySelectorAll: () => [a, b, a] });
    assert.equal(works.length, 2);
    assert.equal(works[0].id, OTHER, 'visual order is left to right on the same row');
    assert.equal(works[1].id, ID);
    assert.equal(app.target(works[1].scope, ID).button, own);
    assert.match(works[1].src, new RegExp(ID));
});

test('collection diagnostics explain rejected CDN images instead of only reporting an empty feed', () => {
    const { app } = harness();
    const image = { src: 'https://new-cdn.example.test/image.jpg', getAttribute: () => null };
    const anchor = { href: 'https://www.chichi-pui.com/posts/' + ID + '/', getClientRects: () => [{}], querySelector: () => image };
    const stats = {};
    assert.equal(app.collect({ querySelectorAll: () => [anchor] }, stats).length, 0);
    assert.equal(stats.anchors, 1);
    assert.equal(stats.rejectedImages, 1);
    assert.equal(stats.rejectedImageHosts[0], 'new-cdn.example.test');
    assert.equal(stats.accepted, 0);
});

test('model requests preserve complete emoji and repair lone surrogates before JSON transport', async () => {
    const { app, state } = harness();
    app.arm();
    const title = '画'.repeat(159) + '🧡' + '尾';
    assert.equal(app.limitText(title, 160), '画'.repeat(159) + '🧡');
    await app.askModel({ works: [{ i: 1, id: ID, title: '坏字符\ud83e 与完整 🧡' }], sheets: ['data:image/jpeg;base64,ZmFrZQ=='] });
    const body = JSON.parse(state.calls[0].data);
    const text = body.messages[1].content[0].text;
    assert.ok(text.includes('坏字符� 与完整 🧡'));
    assert.equal(Array.from(text).some(c => c.length === 1 && c.charCodeAt(0) >= 0xD800 && c.charCodeAt(0) <= 0xDFFF), false);
});

test('failed thumbnails are excluded before assigning model indices', async () => {
    const h = harness({ http: options => ({ status: options.url.includes('/fail') ? 404 : 200, response: new Blob(['fixture'], { type: 'image/jpeg' }) }) });
    h.app.arm();
    const drawn = [];
    h.context.Image = class {
        naturalWidth = 100;
        naturalHeight = 200;
        set src(value) { this.onload(); }
    };
    h.context.document.createElement = () => ({
        getContext: () => ({ fillRect() {}, drawImage() {}, fillText(text) { drawn.push(text); } }),
        toDataURL: () => 'data:image/jpeg;base64,fixture',
    });
    const bundle = await h.app.buildSheets([
        { id: 'failed', title: '失败', src: 'https://files.chichi-pui.com/fail.jpg' },
        { id: ID, title: '成功', src: 'https://files.chichi-pui.com/good.jpg' },
    ]);
    assert.equal(bundle.works.length, 1);
    assert.equal(bundle.works[0].id, ID);
    assert.equal(bundle.works[0].i, 1);
    assert.equal(bundle.sheets.length, 1);
    assert.ok(drawn.includes('1'));
});

test('strict model parser removes duplicates and invalid indices and enforces cap', () => {
    const { app } = harness();
    const works = [{ i: 1, id: ID }, { i: 2, id: OTHER }];
    const picks = app.parsePicks('```json\n{"picks":[{"i":999},{"i":"1"},{"i":1},{"i":1},{"i":2}]}\n```', works, 1);
    assert.equal(picks.length, 1);
    assert.equal(picks[0].work.id, ID);
    assert.throws(() => app.parsePicks('{"picks":[{"i":1}', works, 5), /完整 JSON/);
    assert.throws(() => app.parsePicks('{"indices":[1]}', works, 5), /picks/);
    assert.equal(app.parsePicks('{"picks":[]}', works, 5).length, 0);
});

test('successful click waits for confirmed native state and persists duplicate guard', async () => {
    const { app } = harness();
    app.arm();
    const el = button({ onClick: b => b.setAttribute('class', BASE + ' ' + FILLED) });
    const card = scope(el);
    await app.clickLike(card, { id: ID, title: '测试' });
    assert.equal(el.clicks, 1);
    assert.equal(app.daily().attempts, 1);
    assert.equal(app.daily().confirmed, 1);
    assert.equal(app.history()[ID].state, 'confirmed');
    el.setAttribute('class', BASE + ' ' + OUTLINE);
    await app.clickLike(card, { id: ID, title: '测试' });
    assert.equal(el.clicks, 1, 'history survives a stale DOM or page reload');
});

test('already-liked and ambiguous controls never click', async () => {
    for (const classes of [BASE + ' ' + FILLED, BASE]) {
        const { app } = harness();
        app.arm();
        const el = button({ classes });
        await app.clickLike(scope(el), { id: ID, title: '测试' }).catch(e => assert.match(e.message, /不明确/));
        assert.equal(el.clicks, 0);
        assert.equal(app.daily().attempts, 0);
    }
});

test('lost confirmation is quarantined before click and is never blindly retried', async () => {
    const { app } = harness();
    app.arm();
    const el = button(), card = scope(el);
    await assert.rejects(app.clickLike(card, { id: ID, title: '测试' }), /未确认/);
    assert.equal(el.clicks, 1);
    assert.equal(app.history()[ID].state, 'attempted');
    assert.equal(app.daily().attempts, 1);
    assert.equal(app.daily().confirmed, 0);
    await app.clickLike(card, { id: ID, title: '测试' });
    assert.equal(el.clicks, 1);
});

test('daily attempt cap is enforced before state mutation', async () => {
    const { app } = harness({ configured: { dailyCap: 1 } });
    app.arm();
    app.write('daily', { ...app.daily(), attempts: 1 });
    const el = button();
    await assert.rejects(app.clickLike(scope(el), { id: ID }), /今日点击上限/);
    assert.equal(el.clicks, 0);
    assert.equal(app.history()[ID], undefined);
});

test('refresh always returns to first page while preserving taste; handoff is consumed once', async () => {
    const { app, state, context } = harness();
    await app.freshRun(true);
    assert.equal(state.navigations.length, 1);
    assert.equal(state.navigations[0], 'https://www.chichi-pui.com/posts/following/?taste=illustration');
    const pending = app.takePending();
    assert.equal(pending.manual, true);
    assert.equal(app.takePending(), null);
    assert.ok(app.read('next', 0) > context.Date.now());
    assert.equal(app.read('lease', null), null);
});

test('old handoff expires; pause invalidates a fresh manual handoff', async () => {
    const a = harness();
    await a.app.freshRun(true);
    a.advance(121000);
    assert.equal(a.app.takePending(), null);
    const b = harness();
    await b.app.freshRun(true);
    b.app.stop();
    assert.equal(b.app.takePending(), null);
    assert.equal(b.gm.get('cpl_settings').auto, false);
});

test('duplicate fallback triggers in same tab only schedule one refresh', async () => {
    const { app, state } = harness();
    await Promise.all([app.freshRun(true), app.freshRun(true)]);
    assert.equal(state.navigations.length, 1);
});

test('cross-tab lease prevents another tab from running and stolen lease prevents click', async () => {
    const shared = new Map();
    const a = harness({ shared }), b = harness({ shared });
    a.app.arm();
    await b.app.freshRun(true);
    assert.equal(b.state.navigations.length, 0);
    b.app.arm();
    const el = button();
    await assert.rejects(a.app.clickLike(scope(el), { id: ID }), /执行锁/);
    assert.equal(el.clicks, 0);
});

test('future automatic deadline prevents refresh; manual trigger still works', async () => {
    const { app, state, context } = harness();
    app.write('next', context.Date.now() + 600000);
    await app.scheduler();
    assert.equal(state.navigations.length, 0);
    await app.freshRun(true);
    assert.equal(state.navigations.length, 1);
});

test('DeepSeek receives images on the fixed official endpoint and no cookie header', async () => {
    const { app, state } = harness();
    app.arm();
    const bundle = { works: [{ i: 1, id: ID, title: '测试' }], sheets: ['data:image/jpeg;base64,ZmFrZQ=='] };
    const picks = await app.askModel(bundle);
    assert.equal(picks.length, 1);
    const request = state.calls[0];
    assert.equal(request.url, 'https://api.deepseek.com/chat/completions');
    assert.equal(request.anonymous, true);
    assert.equal(request.headers.Cookie, undefined);
    const body = JSON.parse(request.data);
    assert.equal(body.model, 'deepseek-flash');
    assert.equal(body.thinking.type, 'disabled');
    assert.equal(body.messages[1].content[1].type, 'image_url');
    assert.equal(JSON.stringify(app.events).includes('sk-private-fixture'), false);
});

test('truncated model output causes zero actions; HTTP errors never echo credentials', async () => {
    const truncated = harness({ http: () => ({ status: 200, responseText: JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{"picks":[{"i":1}]}' } }] }) }) });
    truncated.app.arm();
    await assert.rejects(truncated.app.askModel({ works: [{ i: 1 }], sheets: [] }), /输出不完整/);
    const invalid = harness({ http: () => ({ status: 401, responseText: 'sk-private-fixture' }) });
    invalid.app.arm();
    await assert.rejects(invalid.app.askModel({ works: [], sheets: [] }), e => /401/.test(e.message) && !e.message.includes('sk-private-fixture'));
});

test('debug console and structured events persist across reload with secret redaction', () => {
    const sessionStore = new Map();
    const before = harness({ sessionStore });
    before.app.log('模型调试 sk-private-fixture', { event: 'test', apiKey: 'sk-private-fixture', Cookie: 'session-secret', model: 'deepseek-flash' }, 'debug');
    before.app.reportError(new Error('按钮状态异常'));
    const saved = JSON.stringify([...sessionStore]);
    assert.equal(saved.includes('sk-private-fixture'), false);
    assert.equal(saved.includes('session-secret'), false);
    const after = harness({ sessionStore });
    after.app.restoreLogs();
    assert.equal(after.app.logs.length, 2);
    assert.match(after.app.logs[0], /\[DEBUG\]/);
    assert.equal(after.app.events[0].data.model, 'deepseek-flash');
    assert.equal(after.app.events[1].level, 'error');
    assert.match(after.app.events[1].data.stack, /按钮状态异常/);
    const bundle = after.app.diagnosticBundle();
    assert.equal(bundle.keyConfigured, true);
    assert.equal(bundle.settings.apiKey, undefined);
    assert.equal(JSON.stringify(bundle).includes('sk-private-fixture'), false);
    assert.equal(bundle.events.length, 2);
});

test('debug console bounds history and clear removes persisted records', () => {
    const { app, sessionStore } = harness();
    for (let i = 0; i < 310; i++) app.log('调试 ' + i, { i }, 'debug');
    assert.equal(app.logs.length, 200);
    assert.equal(app.events.length, 300);
    assert.match(app.logs[0], /调试 110$/);
    app.clearLogs();
    assert.equal(app.logs.length, 0);
    assert.equal(app.events.length, 0);
    assert.equal(sessionStore.get('cpl:logs'), '[]');
    assert.equal(sessionStore.get('cpl:events'), '[]');
});
