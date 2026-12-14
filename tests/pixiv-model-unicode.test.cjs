const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../scripts/Pixiv-auto-like.user.js'), 'utf8');
function region(start, end) {
    const a = source.indexOf(start), b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a);
    return source.slice(a, b);
}
const helpers = region('    function wellFormedText(', '    function todayStr(');
const meta = region('    function buildMetaText(', '    // Output budget.');
const call = region('    async function callLlm(', '    // ==================== Liking');
function hasLoneSurrogate(text) {
    return Array.from(text).some(c => c.length === 1 && c.charCodeAt(0) >= 0xD800 && c.charCodeAt(0) <= 0xDFFF);
}
function harness({ legacy = false, config = {} } = {}) {
    const requests = [];
    const context = {
        Date, settings: { apiKey: 'fixture-key', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', systemPrompt: '只输出 JSON', minPicks: 3, maxPicks: 7, likeMode: 'bookmark', ...config },
        DEFAULT_SETTINGS: { baseUrl: 'https://api.deepseek.com' }, MAX_TOKENS_CEILING: 32768,
        normalizeModel: value => value, llmMaxTokens: () => 2048,
        log() {}, warn() {}, dbg() {}, addUsage() {},
        extractJson: text => JSON.parse(text), extractIndicesFallback: () => [],
        async gmRequest(options) {
            requests.push(options);
            const body = JSON.parse(options.data);
            // Reproduce the strict server's rejection of lone-surrogate escapes.
            const userText = body.messages[1].content[0].text;
            assert.equal(hasLoneSurrogate(userText), false, 'the actual request must be valid Unicode');
            assert.equal(hasLoneSurrogate(body.messages[0].content), false);
            return { status: 200, responseText: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"picks":[{"i":1,"why":"构图"}]}' } }], usage: {} }) };
        },
    };
    vm.createContext(context);
    if (legacy) vm.runInContext('String.prototype.toWellFormed = undefined;', context);
    vm.runInContext(helpers + meta + call + '\nglobalThis.app = {wellFormedText, truncate, stringifyModelPayload, buildMetaText, callLlm};', context);
    return { app: context.app, requests };
}

test('Pixiv title truncation keeps a complete emoji at the diagnosed 48-character boundary', () => {
    const { app } = harness();
    const original = '画'.repeat(46) + '🧡' + '作者';
    const broken = original.slice(0, 47) + '…';
    assert.equal(hasLoneSurrogate(broken), true, 'reproduce the old failure from the exported diagnostic');
    const fixed = app.truncate(original, 48);
    assert.equal(fixed, '画'.repeat(46) + '🧡…');
    assert.equal(hasLoneSurrogate(fixed), false);
    const metadata = app.buildMetaText([{ alt: original }], [{ to: 1 }], 1);
    assert.equal(hasLoneSurrogate(metadata), false);
    assert.ok(metadata.includes('🧡…'));
});

test('Unicode fallback preserves paired emoji and replaces only broken surrogate units', () => {
    const { app } = harness({ legacy: true });
    assert.equal(app.wellFormedText('a\ud83e🧡\udc00z'), 'a�🧡�z');
    assert.equal(app.wellFormedText('中文 🧡 😀'), '中文 🧡 😀');
});

test('actual Pixiv model request repairs old malformed metadata and custom prompt text', async () => {
    const { app, requests } = harness({ config: { systemPrompt: '只输出 JSON\ud83e' } });
    const picks = await app.callLlm([{ dataUrl: 'data:image/jpeg;base64,ZmFrZQ==', to: 1 }], '标题\ud83e… 与完整 🧡');
    assert.equal(picks.length, 1);
    const body = JSON.parse(requests[0].data);
    assert.equal(body.messages[1].content[0].text, '标题�… 与完整 🧡');
    assert.equal(body.messages[1].content[1].image_url.url, 'data:image/jpeg;base64,ZmFrZQ==');
    assert.equal(body.messages[0].content, '只输出 JSON�');
    assert.equal(requests[0].url, 'https://api.deepseek.com/chat/completions');
});
