// ==UserScript==
// @name         Gemini 快速输入助手
// @namespace    http://tampermonkey.net/
// @version      1.21
// @description  在 Gemini 首页右下方添加快速填充按钮，支持 key-value 预设管理与可视化编辑
// @author       Gemini
// @match        https://gemini.google.com/*
// @grant        none
// ==/UserScript==

(function() {
    'use strict';

    const STORAGE_KEY = 'gemini_custom_prompts';

    const DEFAULT_PROMPTS = [
        {
            key: '动漫风格生图',
            value: '--ar 2:3, You are a generative model specialized in creating images in a delicate, high-detail, modern anime style. Your creations should evoke a bright, dreamy, and elegant atmosphere.\n\
When generating characters, pay close attention to the following features to emulate the target style:\n\
Face: Render soft, youthful facial features. The face should be animated with a gentle expression and a subtle blush on the cheeks, conveying a sense of sweet innocence. If the character is female, then two strands of hair will cover each side of her face.\n\
Eyes and Eyelashes: The eyes are the central focus and must be large, expressive, and imbued with a gem-like quality. Construct the irises with intricate, multi-layered details, using a primary warm golden hue blended with lighter and darker tones to create depth and a crystalline, refractive appearance. Incorporate multiple, sharp white highlights of varying sizes to simulate a moist, lively sparkle.Include at least one highlight that is nearly pure white at bottom of pupil to simulate the brightest sparkle. Frame the eyes with long, distinct eyelashes. The upper lashes should be full and dark, with individual strands clearly defined. The lower lashes are to be rendered with finer, more delicate strokes. Place tiny, reflective highlights along the lower lash line to suggest a teary or dewy quality.\n\
Hair: Hair should be long, flowing, and voluminous. Render it with a multi-tonal, almost iridescent quality, blending a primary soft color with subtle, colorful undertones (pinks, purples, blues). Emphasize its texture by drawing fine, individual strands and applying a mix of soft glows and sharp, specular highlights. This will create a silky, shimmering appearance as if light is passing through it.\n\
Shoes: have a blend of glass and leather textures, with a mirror-like reflective surface.'
        },
        { key: '转 Python', value: '请将以下代码翻译成 Python：' },
        { key: '总结观点', value: '总结以下内容的核心观点：' }
    ];

    function loadPrompts() {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return [...DEFAULT_PROMPTS];
        const parsed = JSON.parse(raw);
        if (parsed.length > 0 && typeof parsed[0] === 'string') {
            const migrated = parsed.map((text, i) => ({ key: '预设 ' + (i + 1), value: text }));
            localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
            return migrated;
        }
        return parsed;
    }

    function savePrompts(prompts) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(prompts));
    }

    // 3. 创建 UI 样式
    const style = document.createElement('style');
    style.textContent = `
        #gemini-helper-container {
            position: fixed;
            bottom: 20px;
            right: 80px;
            z-index: 9999;
            display: flex;
            flex-direction: column-reverse;
            align-items: flex-end;
        }
        .helper-btn-main {
            width: 45px;
            height: 45px;
            border-radius: 50%;
            background: #4285f4;
            color: white;
            border: none;
            cursor: pointer;
            box-shadow: 0 4px 10px rgba(0,0,0,0.3);
            font-size: 20px;
            display: flex;
            align-items: center;
            justify-content: center;
        }
        .helper-menu {
            display: none;
            background: white;
            border: 1px solid #ccc;
            border-radius: 8px;
            margin-bottom: 10px;
            padding: 10px;
            width: 200px;
            box-shadow: 0 2px 10px rgba(0,0,0,0.1);
        }
        .helper-item {
            padding: 8px;
            cursor: pointer;
            border-bottom: 1px solid #eee;
            font-size: 14px;
            color: #333;
        }
        .helper-item:hover { background: #f0f0f0; }
        .helper-config-btn {
            font-size: 12px;
            color: #666;
            text-decoration: underline;
            margin-top: 5px;
            display: block;
            text-align: right;
            cursor: pointer;
        }

        #gemini-editor-overlay {
            position: fixed;
            inset: 0;
            z-index: 99999;
            background: rgba(0,0,0,0.5);
            display: flex;
            align-items: center;
            justify-content: center;
        }
        #gemini-editor-modal {
            background: #fff;
            border-radius: 12px;
            width: 680px;
            max-width: 95vw;
            max-height: 85vh;
            display: flex;
            flex-direction: column;
            box-shadow: 0 8px 32px rgba(0,0,0,0.25);
        }
        .editor-title-bar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 16px 20px;
            border-bottom: 1px solid #e0e0e0;
            font-size: 18px;
            font-weight: 600;
            color: #222;
        }
        .editor-close-btn {
            background: none;
            border: none;
            font-size: 20px;
            cursor: pointer;
            color: #999;
            padding: 0 4px;
            line-height: 1;
        }
        .editor-close-btn:hover { color: #333; }

        #gemini-editor-list {
            flex: 1;
            overflow-y: auto;
            padding: 12px 20px;
            display: flex;
            flex-direction: column;
            gap: 14px;
        }
        .editor-row {
            display: grid;
            grid-template-columns: 30px 1fr 3fr 60px;
            gap: 10px;
            align-items: start;
            padding: 12px;
            background: #f8f9fa;
            border-radius: 8px;
            border: 1px solid #e8e8e8;
        }
        .editor-index {
            font-size: 14px;
            font-weight: 600;
            color: #999;
            padding-top: 8px;
            text-align: center;
        }
        .editor-key {
            padding: 8px 10px;
            border: 1px solid #d0d0d0;
            border-radius: 6px;
            font-size: 13px;
            outline: none;
            box-sizing: border-box;
            width: 100%;
        }
        .editor-key:focus { border-color: #4285f4; }
        .editor-value {
            padding: 8px 10px;
            border: 1px solid #d0d0d0;
            border-radius: 6px;
            font-size: 13px;
            outline: none;
            resize: none;
            overflow: hidden;
            font-family: inherit;
            box-sizing: border-box;
            width: 100%;
            min-height: 38px;
        }
        .editor-value:focus { border-color: #4285f4; }
        .editor-del-btn {
            padding: 6px 0;
            background: none;
            border: 1px solid #e0e0e0;
            border-radius: 6px;
            color: #e53e3e;
            cursor: pointer;
            font-size: 12px;
            margin-top: 2px;
        }
        .editor-del-btn:hover { background: #fff5f5; border-color: #e53e3e; }

        .editor-footer {
            display: flex;
            align-items: center;
            gap: 10px;
            padding: 14px 20px;
            border-top: 1px solid #e0e0e0;
        }
        .editor-add-btn {
            margin-right: auto;
            padding: 8px 16px;
            background: none;
            border: 1px dashed #aaa;
            border-radius: 6px;
            cursor: pointer;
            font-size: 13px;
            color: #666;
        }
        .editor-add-btn:hover { border-color: #4285f4; color: #4285f4; background: #f0f5ff; }
        .editor-save-btn {
            padding: 8px 24px;
            background: #4285f4;
            color: #fff;
            border: none;
            border-radius: 6px;
            cursor: pointer;
            font-size: 14px;
            font-weight: 500;
        }
        .editor-save-btn:hover { background: #3367d6; }
        .editor-cancel-btn {
            padding: 8px 20px;
            background: #f1f1f1;
            color: #555;
            border: none;
            border-radius: 6px;
            cursor: pointer;
            font-size: 14px;
        }
        .editor-cancel-btn:hover { background: #e0e0e0; }
    `;
    document.head.appendChild(style);

    // 4. 创建 DOM 元素
    const container = document.createElement('div');
    container.id = 'gemini-helper-container';

    const mainBtn = document.createElement('button');
    mainBtn.className = 'helper-btn-main';
    // 【修复点 2】：将 innerHTML 替换为 textContent
    mainBtn.textContent = '⚡';
    mainBtn.title = '快速输入';

    const menu = document.createElement('div');
    menu.className = 'helper-menu';

    container.appendChild(mainBtn);
    container.appendChild(menu);
    document.body.appendChild(container);

    function refreshMenu() {
        const prompts = loadPrompts();
        menu.replaceChildren();

        prompts.forEach(item => {
            const div = document.createElement('div');
            div.className = 'helper-item';
            div.textContent = item.key;
            div.title = item.value;
            div.onclick = () => fillInput(item.value);
            menu.appendChild(div);
        });

        const config = document.createElement('span');
        config.className = 'helper-config-btn';
        config.textContent = '管理预设';
        config.onclick = openEditor;
        menu.appendChild(config);
    }

    function fillInput(text) {
        const editor = document.querySelector('div[contenteditable="true"]') || document.querySelector('textarea');
        if (editor) {
            editor.focus();
            if (editor.tagName === 'DIV') {
                document.execCommand('insertText', false, text);
            } else {
                editor.value = text;
                editor.dispatchEvent(new Event('input', { bubbles: true }));
            }
            menu.style.display = 'none';
        } else {
            alert('未找到输入框，请确保页面已加载完毕。');
        }
    }

    function openEditor() {
        menu.style.display = 'none';
        if (document.getElementById('gemini-editor-overlay')) return;

        const overlay = document.createElement('div');
        overlay.id = 'gemini-editor-overlay';

        const modal = document.createElement('div');
        modal.id = 'gemini-editor-modal';

        const titleBar = document.createElement('div');
        titleBar.className = 'editor-title-bar';
        const titleText = document.createElement('span');
        titleText.textContent = '管理预设';
        const closeBtn = document.createElement('button');
        closeBtn.className = 'editor-close-btn';
        closeBtn.textContent = '✕';
        closeBtn.onclick = closeEditor;
        titleBar.appendChild(titleText);
        titleBar.appendChild(closeBtn);

        const list = document.createElement('div');
        list.id = 'gemini-editor-list';

        const footer = document.createElement('div');
        footer.className = 'editor-footer';

        const addBtn = document.createElement('button');
        addBtn.className = 'editor-add-btn';
        addBtn.textContent = '+ 添加预设';
        addBtn.onclick = () => {
            addEditorRow(list, '', '');
            list.lastElementChild.scrollIntoView({ behavior: 'smooth' });
        };

        const saveBtn = document.createElement('button');
        saveBtn.className = 'editor-save-btn';
        saveBtn.textContent = '保存';
        saveBtn.onclick = () => {
            const rows = list.querySelectorAll('.editor-row');
            const prompts = [];
            let hasEmpty = false;
            rows.forEach(row => {
                const keyInput = row.querySelector('.editor-key');
                const valInput = row.querySelector('.editor-value');
                const key = keyInput.value.trim();
                const value = valInput.value.trim();
                if (!key || !value) {
                    hasEmpty = true;
                    return;
                }
                prompts.push({ key, value });
            });
            if (hasEmpty) {
                alert('请填写所有预设的 key 和 value（不可为空）。');
                return;
            }
            savePrompts(prompts);
            closeEditor();
            refreshMenu();
        };

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'editor-cancel-btn';
        cancelBtn.textContent = '取消';
        cancelBtn.onclick = closeEditor;

        footer.appendChild(addBtn);
        footer.appendChild(saveBtn);
        footer.appendChild(cancelBtn);

        modal.appendChild(titleBar);
        modal.appendChild(list);
        modal.appendChild(footer);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        const prompts = loadPrompts();
        prompts.forEach(p => addEditorRow(list, p.key, p.value));

        overlay.onclick = (e) => { if (e.target === overlay) closeEditor(); };
        document.addEventListener('keydown', onEditorKeydown);
    }

    function addEditorRow(list, key, value) {
        const row = document.createElement('div');
        row.className = 'editor-row';

        const index = document.createElement('span');
        index.className = 'editor-index';
        index.textContent = (list.children.length + 1) + '.';

        const keyInput = document.createElement('input');
        keyInput.className = 'editor-key';
        keyInput.type = 'text';
        keyInput.placeholder = '标签（简短名称）';
        keyInput.value = key;

        const valInput = document.createElement('textarea');
        valInput.className = 'editor-value';
        valInput.placeholder = '内容（要填充到输入框的文本）';
        valInput.value = value;
        valInput.rows = 2;
        valInput.addEventListener('input', () => {
            valInput.style.height = 'auto';
            valInput.style.height = valInput.scrollHeight + 'px';
        });
        setTimeout(() => { valInput.style.height = valInput.scrollHeight + 'px'; }, 0);

        const delBtn = document.createElement('button');
        delBtn.className = 'editor-del-btn';
        delBtn.textContent = '删除';
        delBtn.onclick = () => {
            row.remove();
            reindexRows(list);
        };

        row.appendChild(index);
        row.appendChild(keyInput);
        row.appendChild(valInput);
        row.appendChild(delBtn);
        list.appendChild(row);
    }

    function reindexRows(list) {
        const rows = list.querySelectorAll('.editor-row');
        rows.forEach((row, i) => {
            row.querySelector('.editor-index').textContent = (i + 1) + '.';
        });
    }

    function closeEditor() {
        const overlay = document.getElementById('gemini-editor-overlay');
        if (overlay) overlay.remove();
        document.removeEventListener('keydown', onEditorKeydown);
    }

    function onEditorKeydown(e) {
        if (e.key === 'Escape') closeEditor();
    }

    // 交互事件
    mainBtn.onclick = (e) => {
        e.stopPropagation();
        menu.style.display = menu.style.display === 'block' ? 'none' : 'block';
        refreshMenu();
    };

    document.onclick = () => { menu.style.display = 'none'; };
    menu.onclick = (e) => { e.stopPropagation(); };

})();