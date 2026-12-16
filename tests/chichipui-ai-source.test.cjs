const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../scripts/Pixiv-chichi-pui 联动助手.user.js'), 'utf8');
const start = source.indexOf('    // ===== 使用したAI（ai_source）=====');
const end = source.indexOf('    async function handleClipboardFill', start);
assert.ok(start >= 0 && end > start, 'ai_source helpers must exist');
const helpers = source.slice(start, end);

function loadHelpers({ labelText = '必須 使ったAI', withSelect = true } = {}) {
    const events = [];
    const options = [
        ['未選択', ''],
        ['ChatGPT', 'chatgpt'],
        ['Gemini', 'gemini'],
        ['その他', 'other']
    ].map(([textContent, value], index) => ({ textContent, value, index, selected: false }));
    const select = {
        tagName: 'SELECT', value: '', selectedIndex: 0, options,
        dispatchEvent(event) { events.push(event.type); }
    };
    const label = {
        textContent: labelText,
        htmlFor: 'id_ai_source',
        getAttribute(name) { return name === 'for' ? this.htmlFor : null; },
        querySelector() { return null; },
        parentElement: null
    };
    const document = {
        getElementById(id) { return withSelect && id === 'id_ai_source' ? select : null; },
        querySelectorAll(selector) {
            if (!withSelect) return [];
            if (selector === 'label') return [label];
            if (selector === 'select') return [select];
            return [];
        }
    };
    const context = vm.createContext({
        document,
        console: { log() {}, warn() {}, error() {} },
        Event: class { constructor(type, init) { this.type = type; this.bubbles = init?.bubbles; } }
    });
    vm.runInContext(helpers, context);
    return { context, select, options, events };
}

test('ai_source maps GPT to ChatGPT, Gemini to Gemini, and everything else to その他', () => {
    const { context } = loadHelpers();
    const cases = [
        ['gpt', 'ChatGPT'],
        ['GPT-Image-2', 'ChatGPT'],
        ['gpt-image', 'ChatGPT'],
        ['ChatGPT', 'ChatGPT'],
        ['dall-e', 'ChatGPT'],
        ['DALL·E', 'ChatGPT'],
        ['gemini', 'Gemini'],
        ['Gemini 3 Pro', 'Gemini'],
        ['nano-banana', 'Gemini'],
        ['seedream', 'その他'],
        ['seedream-gemini', 'その他'],
        ['Seedream 5.5', 'その他'],
        ['MiniMax', 'その他'],
        ['MOSS', 'その他'],
        ['', 'その他'],
        [null, 'その他'],
        [undefined, 'その他']
    ];
    for (const [raw, expected] of cases) {
        assert.equal(context.resolveAiSourceOption(raw), expected, String(raw));
    }
});

test('applyAiSource updates the select and dispatches input/change events', () => {
    const { context, select, options, events } = loadHelpers();
    assert.equal(context.applyAiSource({ ai_source: 'gpt-image-2' }, '测试'), 'ChatGPT');
    assert.equal(select.value, 'chatgpt');
    assert.equal(options[1].selected, true);
    assert.deepEqual(events, ['input', 'change']);
});

test('missing ai_source selects その他 instead of reusing the previous submission', () => {
    const { context, select, options, events } = loadHelpers();
    context.applyAiSource({ ai_source: 'Gemini' }, '测试');
    events.length = 0;
    select.value = 'gemini';
    assert.equal(context.applyAiSource({ japanese_title: 'no source' }, '测试'), 'その他');
    assert.equal(select.value, 'other');
    assert.equal(options[3].selected, true);
    assert.deepEqual(events, ['input', 'change']);
});

test('Seedream is submitted as その他 even when the source is nested in metadata', () => {
    const { context, select } = loadHelpers();
    assert.equal(context.applyAiSource({ metadata: { ai_source: 'Seedream' } }, '测试'), 'その他');
    assert.equal(select.value, 'other');
});

test('falls back to the select containing ChatGPT and Gemini when label markup changes', () => {
    const { context, select } = loadHelpers({ labelText: '別の項目' });
    assert.equal(context.applyAiSource({ ai_source: 'Gemini' }, '测试'), 'Gemini');
    assert.equal(select.value, 'gemini');
});

test('missing select is reported without throwing', () => {
    const { context } = loadHelpers({ withSelect: false });
    assert.equal(context.applyAiSource({ ai_source: 'gemini' }, '测试'), null);
});
