const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readScript = name => fs.readFileSync(path.join(__dirname, '../scripts', name), 'utf8');
const quietConsole = { log() {}, warn() {}, error() {} };

// Run the actual userscript with a small DOM and virtual clock; no live submissions.
async function detector({ form = false, captcha = false, notifications = true } = {}) {
    let now = 0;
    let nextId = 0;
    const timers = new Map();
    const elements = new Map();
    const storage = new Map([
        ['pixiv_captcha_notify_enabled', true],
        ['pixiv_captcha_was_detected', true],
        ['pixiv_captcha_perm_alerted', true]
    ]);
    const state = { form, captcha, title: '', files: [], reloads: 0, notifications: 0 };
    const fileInput = { get files() { return state.files; } };
    const createElement = () => ({
        style: {}, attributes: {},
        setAttribute(key, value) { this.attributes[key] = value; },
        getAttribute(key) { return this.attributes[key]; },
        remove() { elements.delete(this.id); }
    });
    const document = {
        readyState: 'complete',
        body: { appendChild(el) { elements.set(el.id, el); } },
        createElement,
        getElementById: id => elements.get(id) || null,
        querySelector(selector) {
            if (selector === 'input[type="file"]') return state.form ? fileInput : null;
            if (selector.startsWith('input[placeholder=')) return { value: state.title };
            return null;
        },
        querySelectorAll(selector) {
            if (selector === 'input[type="file"]') return state.form ? [fileInput] : [];
            if (selector.includes('.cf-turnstile')) {
                const marker = elements.get('__pixiv_captcha_status');
                return [marker, state.captcha ? { id: 'real-captcha', tagName: 'DIV', className: 'captcha' } : null].filter(Boolean);
            }
            return [];
        }
    };
    const schedule = (fn, ms, repeat) => {
        const id = ++nextId;
        timers.set(id, { fn, at: now + ms, repeat });
        return id;
    };
    class FakeDate extends Date { static now() { return now; } }
    class Notification { static permission = 'granted'; constructor() { state.notifications++; } }
    const context = {
        document, Date: FakeDate, console: quietConsole,
        window: notifications ? { Notification } : {},
        ...(notifications ? { Notification } : {}),
        navigator: { userAgent: 'test' },
        location: { href: 'https://www.pixiv.net/illustration/create', pathname: '/illustration/create', reload() { state.reloads++; } },
        MutationObserver: class { observe() {} disconnect() {} },
        GM_getValue: (key, fallback) => storage.has(key) ? storage.get(key) : fallback,
        GM_setValue: (key, value) => storage.set(key, value),
        GM_deleteValue: key => storage.delete(key),
        GM_notification() { state.notifications++; },
        alert() { throw new Error('Unexpected blocking alert'); },
        setTimeout: (fn, ms) => schedule(fn, ms, 0),
        setInterval: (fn, ms) => schedule(fn, ms, ms),
        clearTimeout: id => timers.delete(id),
        clearInterval: id => timers.delete(id)
    };
    vm.runInNewContext(readScript('Pixiv 投稿验证码检测器.user.js'), context);
    const flush = () => new Promise(resolve => setImmediate(resolve));
    await flush();
    return {
        state, storage, elements,
        status: () => elements.get('__pixiv_captcha_status').getAttribute('data-captcha'),
        async advance(ms) {
            const end = now + ms;
            while (true) {
                const entry = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
                if (!entry || entry[1].at > end) break;
                const [id, timer] = entry;
                now = timer.at;
                if (timer.repeat) timer.at += timer.repeat;
                else timers.delete(id);
                timer.fn();
                await flush();
            }
            now = end;
            await flush();
        }
    };
}

test('healthy form becomes ready after captcha scan and notifies once', async () => {
    const app = await detector({ form: true });
    await app.advance(10000);
    assert.equal(app.status(), 'false');
    assert.equal(app.state.notifications, 1);
    await app.advance(90000);
    assert.equal(app.state.reloads, 0);
});

test('error page stays unknown, preserves captcha history and refreshes after 30s + 60s', async () => {
    const app = await detector();
    await app.advance(30000);
    assert.equal(app.status(), 'unknown');
    assert.equal(app.state.notifications, 0);
    assert.equal(app.storage.get('pixiv_captcha_was_detected'), true);
    assert.ok(app.elements.has('__pixiv_page_recovery'));
    await app.advance(59000);
    assert.equal(app.state.reloads, 0);
    await app.advance(1000);
    assert.equal(app.state.reloads, 1);
});

test('slow form recovers during countdown without reloading', async () => {
    const app = await detector();
    await app.advance(35000);
    app.state.form = true;
    await app.advance(12000);
    assert.equal(app.status(), 'false');
    assert.equal(app.elements.has('__pixiv_page_recovery'), false);
    await app.advance(90000);
    assert.equal(app.state.reloads, 0);
});

test('real captcha after our marker is still detected and uses existing refresh flow', async () => {
    const app = await detector({ captcha: true });
    assert.equal(app.status(), 'true');
    await app.advance(60000);
    assert.equal(app.state.reloads, 1);
});

test('draft appearing during recovery cancels automatic reload', async () => {
    const app = await detector();
    await app.advance(30000);
    app.state.title = 'unsaved draft';
    await app.advance(90000);
    assert.equal(app.state.reloads, 0);
    assert.equal(app.elements.has('__pixiv_page_recovery'), false);
});

test('missing Notification API does not stop page recovery', async () => {
    const app = await detector({ notifications: false });
    await app.advance(90000);
    assert.equal(app.state.reloads, 1);
});

async function runUploadGuard(status, form) {
    const source = readScript('Pixiv-chichi-pui 联动助手.user.js');
    const start = source.indexOf('    async function loadLatestPending()');
    const end = source.indexOf("    uploadBtn.addEventListener('click', loadLatestPending);", start);
    assert.ok(start >= 0 && end > start);
    let healthChecks = 0;
    const marker = status === null ? null : { getAttribute: () => status };
    const context = {
        console: quietConsole, pixivUploadBusy: false,
        uploadBtn: { style: {}, textContent: '' },
        document: { getElementById: () => marker, querySelector: () => form ? {} : null },
        setTimeout: fn => { fn(); return 0; },
        checkServerHealth: async () => { healthChecks++; return false; },
        updateStatusIndicator() {}, getPendingConfirmCount: () => 0,
        fetch() { throw new Error('Must not fetch or change tasks before form readiness'); }
    };
    vm.createContext(context);
    vm.runInContext(source.slice(start, end), context);
    await context.loadLatestPending();
    return { context, healthChecks };
}

for (const status of ['unknown', 'invalid', 'false', null]) {
    test(`upload guard releases BUSY without touching tasks on missing form (marker=${status})`, async () => {
        const result = await runUploadGuard(status, false);
        assert.equal(result.healthChecks, 0);
        assert.equal(result.context.pixivUploadBusy, false);
        assert.match(result.context.uploadBtn.textContent, /等待/);
    });
}

test('unknown detector blocks upload even if a file input exists', async () => {
    const result = await runUploadGuard('unknown', true);
    assert.equal(result.healthChecks, 0);
});

test('ready form proceeds to server health check', async () => {
    const result = await runUploadGuard('false', true);
    assert.equal(result.healthChecks, 1);
});
