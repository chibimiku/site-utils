const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { File } = require('node:buffer');

const source = fs.readFileSync(path.join(__dirname, '../scripts/Pixiv-chichi-pui 联动助手.user.js'), 'utf8');
function section(start, end) {
    const a = source.indexOf(start);
    const b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return source.slice(a, b);
}

function mockPage(platform, { failImage = false, single = false, disabled = false } = {}) {
    const pages = [
        { uuid: 'b', image_path: 'first.png' },
        { uuid: 'a', image_path: 'second.png', metadata: { japanese_title: 'ignored' } }
    ];
    const data = { ...pages[0], metadata: { japanese_title: 'leader' } };
    if (!single) Object.assign(data, { group_id: 'group #1', group_items: pages, group_size: 2 });
    const storage = new Map();
    const title = { dispatchEvent() {} };
    const result = { requests: [], updates: [], changes: 0, clicks: 0, title, pages, storage };
    const input = { multiple: !single, dispatchEvent() { result.changes++; result.names = this.files.map(f => f.name); } };
    const button = { textContent: '投稿', disabled, click() { result.clicks++; } };
    result.manualPost = () => {
        button.disabled = false;
        result.listener({ target: { closest: () => button } });
    };
    button.contains = () => true;
    const ctx = vm.createContext({
        console: { log() {}, warn() {}, error() {} }, alert() {},
        location: { href: '/posts/upload/' }, setTimeout: fn => fn(),
        File, Event, DataTransfer: class {
            files = [];
            items = { add: file => this.files.push(file) };
        },
        document: {
            addEventListener(type, listener) { result.listener = listener; },
            removeEventListener() { result.listener = null; },
            getElementById: id => id === 'id_title' ? title : id === '__pixiv_captcha_status' ? { getAttribute: () => 'false' } : null,
            querySelector: () => input, querySelectorAll: () => [button]
        },
        findSubmitButton: () => button, hasCaptcha: () => false,
        applyAgeLimit() {},
        applyAiSource(metadata, sourceName) { result.aiSource = { metadata, source: sourceName }; },
        performFill: json => { title.value = JSON.parse(json).japanese_title; },
        uploadBtn: { style: {} }, chichiAutoBtn: { style: {} },
        pixivUploadBusy: false, chichiPuiUploadBusy: false,
        KEY_PENDING_POST_REDIRECT: 'redirect', FEATURE_PIXIV_AUTO_LOOP: false,
        GM_getValue: (key, fallback) => storage.get(key) ?? fallback,
        GM_setValue: (key, value) => storage.set(key, structuredClone(value)),
        GM_deleteValue: key => storage.delete(key),
        checkServerHealth: async () => true, retryPendingConfirms() {},
        getPendingConfirmCount: () => 0, updateStatusIndicator() {},
        addToPendingConfirm(id) { (result.retryIds ??= []).push(id); },
        async fetch(url, options) {
            const request = new URL(url);
            result.requests.push(request);
            if (options?.method === 'PUT') {
                const body = JSON.parse(options.body);
                result.updates.push(body);
                if (result.partial) return { ok: true, json: () => ({ code: 0, uuids: ['b'] }) };
                return { ok: true, json: () => ({ code: 0, uuids: body.uuids }) };
            }
            if (request.pathname.endsWith('/image')) {
                return { ok: !(failImage && url.includes('/a/')), blob: () => new Blob(['image']) };
            }
            return { ok: true, json: () => ({ code: 0, data }) };
        }
    });
    vm.runInContext([
        section('const SERVER_BASE', '/** 检查后台服务'),
        section('async function loadLatestPending()', 'uploadBtn.addEventListener'),
        section('async function chichiPuiServerUpload()', 'chichiAutoBtn.addEventListener'),
        section('async function confirmChichiPuiUpload()', '// 初次加载时检查')
    ].join('\n'), ctx);
    result.poll = () => ctx.fetchPending(platform);
    result.upload = platform === 'pixiv' ? ctx.loadLatestPending : ctx.chichiPuiServerUpload;
    result.confirm = platform === 'pixiv'
        ? () => vm.runInContext(section('(async function confirmOnUserPage()', '} // end if (IS_USER_PAGE)'), ctx)
        : ctx.confirmChichiPuiUpload;
    return result;
}

for (const platform of ['pixiv', 'chichipui']) {
    test(platform + ' posts in server order and confirms only the submitted UUIDs', async () => {
        const page = mockPage(platform);
        await page.poll();
        await page.upload();
        assert.equal(page.requests[0].searchParams.get('claim'), 'never');
        assert.equal(page.requests[1].searchParams.get('claim'), 'always');
        assert.deepEqual(page.requests.slice(2).map(r => r.pathname + r.search),
            ['b', 'a'].map(id => '/api/queue/' + id + '/image?platform=' + platform));
        assert.deepEqual(page.names, ['first.png', 'second.png']);
        assert.equal(page.changes, 1);
        assert.equal(page.clicks, 1);
        assert.equal(page.title.value, 'leader');
        if (platform === 'chichipui') assert.equal(page.aiSource.source, 'Server 队列');
        assert.equal(page.updates.length, 0);
        page.pages.push({ uuid: 'late' });
        await page.confirm();
        assert.equal(page.requests.at(-1).pathname, '/api/queue/group/group%20%231/status');
        assert.deepEqual(page.updates, [{ platform, status: 'uploaded', uuids: ['b', 'a'] }]);
        assert.equal(page.storage.size, 0);
    });

    test(platform + ' releases the claim without injecting partial files', async () => {
        const page = mockPage(platform, { failImage: true });
        await page.upload();
        assert.equal(page.changes, 0);
        assert.equal(page.clicks, 0);
        assert.deepEqual(page.updates, [{ platform, status: 'pending', uuids: ['b', 'a'] }]);
    });

    test(platform + ' keeps single-file confirmation', async () => {
        const page = mockPage(platform, { single: true });
        await page.upload();
        await page.confirm();
        assert.equal(page.clicks, 1);
        assert.equal(page.requests.at(-1).pathname, '/api/queue/b/status');
        assert.deepEqual(page.updates, [{ platform, status: 'uploaded' }]);
    });

    test(platform + ' waits for manual submission when disabled', async () => {
        const page = mockPage(platform, { disabled: true });
        await page.upload();
        assert.equal(page.storage.size, 0);
        assert.equal(page.clicks, 0);
        page.manualPost();
        await page.confirm();
        assert.deepEqual(page.updates, [{ platform, status: 'uploaded', uuids: ['b', 'a'] }]);
    });

    test(platform + ' retains all IDs for retry on partial confirmation', async () => {
        const page = mockPage(platform);
        await page.upload();
        page.partial = true;
        await page.confirm();
        if (platform === 'pixiv') assert.deepEqual(page.retryIds, ['b', 'a']);
        else assert.deepEqual(JSON.parse(page.storage.get('redirect')).uuids, ['b', 'a']);
        assert.equal(page.clicks, 1);
    });
}
