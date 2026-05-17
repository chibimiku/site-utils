// ==UserScript==
// @name         Pixiv投稿 & chichi-pui填词 联动助手
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  统一脚本：Pixiv端从剪贴板JSON填充投稿表单并自动储存，chichi-pui端从储存读取JSON一键填充标题和提示词
// @author       Gemini
// @match        https://www.pixiv.net/illustration/create*
// @match        https://www.chichi-pui.com/posts/upload/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_listValues
// ==/UserScript==

(function() {
    'use strict';

    const STORAGE_KEY = 'pixiv_json_history';
    const MAX_STORED = 10;

    console.log('[Pixiv填充] 🔑 GM权限检测: typeof GM_getValue =', typeof GM_getValue, ', typeof GM_setValue =', typeof GM_setValue);
    if (typeof GM_setValue === 'undefined') {
        console.error('[Pixiv填充] ❌❌❌ GM_setValue 未定义！@grant 权限未生效！请在 Tampermonkey 中重新安装此脚本！');
    }

    (function dumpStorageStatus() {
        try {
            console.log('[Pixiv填充] 💾 === GM 储存全量诊断 ===');
            const allKeys = typeof GM_listValues === 'function' ? GM_listValues() : [];
            console.log(`[Pixiv填充] 💾 GM_listValues() 返回 ${allKeys.length} 个键:`, allKeys);
            const raw = GM_getValue(STORAGE_KEY, null);
            if (raw === null) {
                console.log('[Pixiv填充] 💾 pixiv_json_history 键: null (无数据)');
            } else {
                const history = JSON.parse(raw);
                console.log(`[Pixiv填充] 💾 pixiv_json_history: 共 ${history.length} 条记录`);
                history.forEach((entry, i) => {
                    console.log(`  [${i}] ID=${entry.id} 时间=${new Date(entry.timestamp).toLocaleString()} 字段=${Object.keys(entry.data).join(',')}`);
                });
            }
            console.log('[Pixiv填充] 💾 === 诊断结束 ===');
        } catch(e) {
            console.warn('[Pixiv填充] 💾 启动储存检查异常:', e);
        }
    })();

    function getStoredHistory() {
        try {
            const raw = GM_getValue(STORAGE_KEY, null);
            if (!raw) return [];
            return JSON.parse(raw);
        } catch(e) {
            return [];
        }
    }

    function saveJsonToStorage(data) {
        if (!data || typeof data !== 'object') return;
        console.log('[Pixiv填充] 📝 准备保存JSON，包含字段:', Object.keys(data).join(', '));
        if (data.japanese_title) console.log(`[Pixiv填充]    japanese_title = "${data.japanese_title}"`);
        if (data.pixiv_tags) console.log(`[Pixiv填充]    pixiv_tags = [${data.pixiv_tags.join(', ')}]`);
        const history = getStoredHistory();
        const entry = {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            timestamp: Date.now(),
            data: Object.assign({}, data)
        };
        history.unshift(entry);
        if (history.length > MAX_STORED) {
            history.length = MAX_STORED;
        }
        GM_setValue(STORAGE_KEY, JSON.stringify(history));
        console.log(`[Pixiv填充] 💾 已保存JSON到本地储存，当前共 ${history.length} 条，最新 ID=${entry.id}`);

        const verifyRead = GM_getValue(STORAGE_KEY, null);
        if (verifyRead !== null) {
            const verifyParsed = JSON.parse(verifyRead);
            console.log(`[Pixiv填充] ✅ 写入验证通过: 立即读回 ${verifyParsed.length} 条记录`);
        } else {
            console.error('[Pixiv填充] ❌ 写入验证失败: GM_setValue 后立即 GM_getValue 返回 null！');
        }

        const allKeys = typeof GM_listValues === 'function' ? GM_listValues() : [];
        console.log(`[Pixiv填充] 🔑 当前 GM 储存共 ${allKeys.length} 个键:`, allKeys);
    }

    function updateLatestJsonTags(tags) {
        if (!Array.isArray(tags) || tags.length === 0) {
            console.warn('[Pixiv填充] 🏷️ updateLatestJsonTags: 无有效标签');
            return;
        }
        const history = getStoredHistory();
        if (history.length === 0) {
            console.warn('[Pixiv填充] 🏷️ updateLatestJsonTags: 储存为空，无法更新');
            return;
        }
        console.log(`[Pixiv填充] 🏷️ 更新前标签: [${(history[0].data.pixiv_tags || []).join(', ')}]`);
        history[0].data.pixiv_tags = tags;
        history[0].timestamp = Date.now();
        GM_setValue(STORAGE_KEY, JSON.stringify(history));
        console.log(`[Pixiv填充] 🏷️ 更新后标签: [${tags.join(', ')}]`);
    }

    const IS_PIXIV = location.hostname.includes('pixiv.net');
    console.log(`[联动助手] 🌐 当前域名: ${location.hostname} → ${IS_PIXIV ? 'Pixiv 模式' : 'chichi-pui 模式'}`);

    if (IS_PIXIV) {

    function extractTagsFromPage() {
        console.log('[Pixiv填充] 🔍 extractTagsFromPage: 开始提取页面标签...');
        const tagInput = document.querySelector('input[placeholder*="标签"], input[placeholder*="タグ"]');
        if (tagInput) {
            return extractTagsFromContainer(tagInput);
        }
        const inputs = Array.from(document.querySelectorAll('input[type="text"]'));
        const altInput = inputs.find(input =>
            input.className && input.className.toLowerCase().includes('tag') ||
            (input.parentElement && input.parentElement.className && input.parentElement.className.toLowerCase().includes('tag'))
        );
        if (altInput) {
            return extractTagsFromContainer(altInput);
        }
        console.warn('[Pixiv填充] 🔍 未找到标签输入框，尝试直接扫描 tag 元素...');
        return scanAllTagElements();
    }

    function scanAllTagElements() {
        const candidates = document.querySelectorAll('[class*="tag"], [class*="Tag"]');
        const seen = new Set();
        const tags = [];
        for (const el of candidates) {
            if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') continue;
            const text = cleanTagText(el.textContent);
            if (text && !seen.has(text)) {
                seen.add(text);
                tags.push(text);
            }
        }
        console.log(`[Pixiv填充] 🔍 scanAllTagElements: 扫描到 ${tags.length} 个标签`);
        return tags;
    }

    function cleanTagText(raw) {
        return raw.replace(/[×✕✖🗙✗⨯☓🗴]/g, '').replace(/\s+/g, '').trim();
    }

    function extractTagsFromContainer(inputEl) {
        const inputWrapper = inputEl.closest('div');
        if (!inputWrapper) {
            console.warn('[Pixiv填充] 🔍 extractTagsFromContainer: 未找到 inputWrapper');
            return scanAllTagElements();
        }
        const tagContainer = inputWrapper.parentElement;
        if (!tagContainer) {
            console.warn('[Pixiv填充] 🔍 extractTagsFromContainer: 未找到 tagContainer');
            return scanAllTagElements();
        }
        const tags = [];
        for (const child of tagContainer.children) {
            if (child === inputWrapper || child.querySelector('input')) continue;
            const text = cleanTagText(child.textContent);
            if (text) tags.push(text);
        }
        if (tags.length === 0) {
            console.warn('[Pixiv填充] 🔍 extractTagsFromContainer: 容器中未提取到标签，已清理的文本可检查上方 child 内容');
        }
        console.log(`[Pixiv填充] 🔍 提取到 ${tags.length} 个标签: [${tags.join(', ')}]`);
        return tags;
    }

    // 创建右下角悬浮按钮
    const btn = document.createElement('button');
    btn.textContent = '📥 填充 JSON 数据';
    Object.assign(btn.style, {
        position: 'fixed',
        bottom: '20px',
        right: '20px',
        zIndex: '9999',
        padding: '12px 24px',
        backgroundColor: '#0096fa', // Pixiv 主题蓝
        color: '#ffffff',
        border: 'none',
        borderRadius: '24px',
        cursor: 'pointer',
        boxShadow: '0 4px 12px rgba(0, 150, 250, 0.3)',
        fontWeight: 'bold',
        fontSize: '14px',
        transition: 'all 0.3s ease'
    });

    // 悬浮特效
    btn.onmouseover = () => btn.style.transform = 'scale(1.05)';
    btn.onmouseout = () => btn.style.transform = 'scale(1)';
    btn.setAttribute('draggable', 'false');

    // 拖拽高亮样式
    let dragCounter = 0;
    btn.addEventListener('dragenter', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dragCounter++;
        btn.style.backgroundColor = '#1d7ab3';
        btn.style.transform = 'scale(1.08)';
        btn.style.boxShadow = '0 4px 20px rgba(0, 150, 250, 0.6)';
    });
    btn.addEventListener('dragleave', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dragCounter--;
        if (dragCounter <= 0) {
            dragCounter = 0;
            btn.style.backgroundColor = '#0096fa';
            btn.style.transform = 'scale(1)';
            btn.style.boxShadow = '0 4px 12px rgba(0, 150, 250, 0.3)';
        }
    });
    btn.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
    });
    btn.addEventListener('drop', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        dragCounter = 0;
        btn.style.backgroundColor = '#0096fa';
        btn.style.transform = 'scale(1)';
        btn.style.boxShadow = '0 4px 12px rgba(0, 150, 250, 0.3)';
        const file = e.dataTransfer.files[0];
        if (!file) return;
        console.log('[Pixiv填充] 📁 拖入文件:', file.name);
        const text = await file.text();
        await performFill(text);
    });

    document.body.appendChild(btn);

    // 突破 React 的 input 状态管理来设值
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    function setReactInputValue(input, value) {
        nativeInputValueSetter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    // 模拟回车键以确认标签
    function simulateEnter(input) {
        const enterEvent = new KeyboardEvent('keydown', {
            bubbles: true, cancelable: true, keyCode: 13, key: 'Enter', code: 'Enter'
        });
        input.dispatchEvent(enterEvent);
    }

    // 辅助函数：根据界面文本查找并点击对应的选项（兼容简中和日文界面）
    function clickOptionByTexts(texts) {
        const elements = Array.from(document.querySelectorAll('span, div, label'));
        const target = elements.find(el => texts.includes(el.textContent.trim()) && el.children.length === 0);
        if (target) {
            let clickable = target;
            while (clickable && clickable !== document.body) {
                if (getComputedStyle(clickable).cursor === 'pointer' || clickable.tagName === 'LABEL') {
                    clickable.click();
                    return true;
                }
                clickable = clickable.parentElement;
            }
            target.click();
            return true;
        }
        return false;
    }

    // 通用填充逻辑（剪贴板和拖拽共用）
    async function performFill(text) {
        if (!text) throw new Error("内容为空");
        const data = JSON.parse(text);

        btn.textContent = '\u23F3 正在填充...';
        btn.style.backgroundColor = '#fca311';

        const titleInput = document.querySelector('input[placeholder="\u6807\u9898"]');
        if (titleInput && data.japanese_title) {
            setReactInputValue(titleInput, data.japanese_title);
        }

        clickOptionByTexts(['\u5168\u5E74\u9F84', '\u5168\u5E74\u9F62']);

        await new Promise(resolve => setTimeout(resolve, 200));
        const sexualNoneInput = document.querySelector('input[name="sexual"][value="false"]');
        if (sexualNoneInput) {
            const label = sexualNoneInput.closest('label');
            if (label) {
                label.click();
            } else {
                sexualNoneInput.click();
            }
        } else {
            console.warn('\u6027\u63CF\u5199 -> \u65E0 not found');
        }

        const aiSections = Array.from(document.querySelectorAll('div')).filter(el =>
            el.textContent.includes('AI\u751F\u6210\u4F5C\u54C1') || el.textContent.includes('AI\u751F\u6210')
        );
        if (aiSections.length > 0) {
            const targetArea = aiSections[aiSections.length - 1];
            const yesLabels = Array.from(targetArea.querySelectorAll('span, div, label')).filter(el =>
                ['\u662F', '\u306F\u3044'].includes(el.textContent.trim()) && el.children.length === 0
            );
            if (yesLabels.length > 0) {
                let clickable = yesLabels[0];
                while (clickable && clickable !== document.body) {
                    if (getComputedStyle(clickable).cursor === 'pointer' || clickable.tagName === 'LABEL') {
                        clickable.click();
                        break;
                    }
                    clickable = clickable.parentElement;
                }
            }
        }

        if (data.pixiv_tags && Array.isArray(data.pixiv_tags)) {
            let tagInput = document.querySelector('input[placeholder*="\u6807\u7B7E"], input[placeholder*="\u30BF\u30B0"]');
            if (!tagInput) {
                const inputs = Array.from(document.querySelectorAll('input[type="text"]'));
                tagInput = inputs.find(input =>
                    input.className.toLowerCase().includes('tag') ||
                    (input.parentElement && input.parentElement.className.toLowerCase().includes('tag'))
                );
            }

            if (tagInput) {
                tagInput.focus();
                for (const tag of data.pixiv_tags) {
                    setReactInputValue(tagInput, tag);
                    simulateEnter(tagInput);
                    await new Promise(resolve => setTimeout(resolve, 200));
                }
                tagInput.blur();
            } else {
                console.warn('tag input not found');
            }
        }

        saveJsonToStorage(data);
        btn.textContent = '\u2705 填充完成！';
        btn.style.backgroundColor = '#2a9d8f';
        setTimeout(() => {
            btn.textContent = '\uD83D\uDCE5 填充 JSON 数据';
            btn.style.backgroundColor = '#0096fa';
        }, 2500);
    }

    // 点击按钮 -> 读剪贴板
    btn.addEventListener('click', async () => {
        try {
            const text = await navigator.clipboard.readText();
            if (!text) throw new Error('clipboard empty');
            await performFill(text);
        } catch (err) {
            console.error(err);
            alert('read failed: ' + err.message);
            btn.textContent = '\uD83D\uDCE5 填充 JSON 数据';
            btn.style.backgroundColor = '#0096fa';
        }
    });

    document.addEventListener('click', function(e) {
        const btn = e.target.closest('button.charcoal-button');
        if (btn && btn.textContent.trim() === '投稿') {
            console.log('[Pixiv填充] 🖱️ 检测到投稿按钮点击，开始提取标签...');
            const tags = extractTagsFromPage();
            if (tags.length > 0) {
                updateLatestJsonTags(tags);
            }
        }
    }, true);

    } // end if (IS_PIXIV) — Pixiv 模式

    // ========== chichi-pui 模式 ==========
    if (!IS_PIXIV) {

    function findPromptLabel() {
        const labels = document.querySelectorAll('label.label');
        for (let label of labels) {
            if (label.textContent.trim() === 'プロンプト') {
                return label;
            }
        }
        return null;
    }

    async function handleClipboardFill(promptKey) {
        console.log(`[联动助手] 剪贴板填充，目标字段: ${promptKey}`);
        try {
            const text = await navigator.clipboard.readText();
            console.log('[联动助手] 读取剪贴板内容，长度:', text.length);

            let data;
            try {
                data = JSON.parse(text);
            } catch (e) {
                console.error('[联动助手] JSON 解析失败:', e);
                alert('读取失败：剪贴板中的内容无法解析为 JSON。');
                return;
            }

            if (!data || typeof data !== 'object') {
                alert('读取失败：剪贴板的 JSON 数据结构有误。');
                return;
            }

            const titleInput = document.getElementById('id_title');
            const promptInput = document.getElementById('id_prompt');

            if (!titleInput || !promptInput) {
                alert('错误：未能找到标题或 Prompt 输入框。');
                return;
            }

            if (data.japanese_title) {
                titleInput.value = data.japanese_title;
                titleInput.dispatchEvent(new Event('input', { bubbles: true }));
                console.log('[联动助手] ✅ 剪贴板 → japanese_title');
            } else {
                console.warn('[联动助手] ⚠️ 剪贴板 JSON 无 japanese_title');
            }

            if (data[promptKey]) {
                promptInput.value = data[promptKey];
                promptInput.dispatchEvent(new Event('input', { bubbles: true }));
                console.log(`[联动助手] ✅ 剪贴板 → ${promptKey}`);
            } else {
                console.warn(`[联动助手] ⚠️ 剪贴板 JSON 缺少 ${promptKey}`);
                alert(`JSON 数据中缺少 [${promptKey}] 字段。`);
            }
        } catch (error) {
            console.error('[联动助手] 剪贴板异常:', error);
            alert('无法读取剪贴板。');
        }
    }

    function getStoredData() {
        try {
            const raw = GM_getValue('pixiv_json_history', null);
            console.log('[联动助手] 🔍 GM_getValue raw:', raw === null ? 'null (无数据)' : `存在，长度=${raw.length}`);
            if (!raw) return null;
            const history = JSON.parse(raw);
            if (!Array.isArray(history) || history.length === 0) {
                console.warn('[联动助手] ⚠️ 储存数据为空');
                return null;
            }
            const latest = history[0];
            console.log(`[联动助手] 📦 储存共 ${history.length} 条，最新 ID=${latest.id}, 时间=${new Date(latest.timestamp).toLocaleString()}`);
            console.log(`[联动助手] 📋 最新数据字段:`, Object.keys(latest.data).join(', '));
            if (latest.data.japanese_title) console.log(`[联动助手]    japanese_title = "${latest.data.japanese_title}"`);
            if (latest.data.pixiv_tags) console.log(`[联动助手]    pixiv_tags = [${latest.data.pixiv_tags.join(', ')}]`);
            return latest.data;
        } catch(e) {
            console.error('[联动助手] ❌ getStoredData 异常:', e);
            return null;
        }
    }

    async function fillTagsSequentially(tags) {
        if (!Array.isArray(tags) || tags.length === 0) return 0;
        const tagInput = document.querySelector('input[placeholder*="タグを入力"]');
        if (!tagInput) {
            console.warn('[联动助手] ⚠️ 未找到标签输入框 (placeholder*="タグを入力")');
            return 0;
        }
        tagInput.focus();
        for (let i = 0; i < tags.length; i++) {
            tagInput.value = tags[i];
            tagInput.dispatchEvent(new Event('input', { bubbles: true }));
            tagInput.dispatchEvent(new KeyboardEvent('keypress', {
                key: 'Enter',
                keyCode: 13,
                code: 'Enter',
                which: 13,
                charCode: 13,
                bubbles: true
            }));
            await new Promise(resolve => setTimeout(resolve, 300));
        }
        tagInput.blur();
        return tags.length;
    }

    function handleStorageFill(promptKey) {
        console.log(`[联动助手] 储存填充，目标字段: ${promptKey}`);
        try {
            const data = getStoredData();
            if (!data) {
                alert('未找到 Pixiv 储存的 JSON 数据。请先在 Pixiv 投稿页使用「填充 JSON 数据」功能。');
                return;
            }

            const titleInput = document.getElementById('id_title');
            const promptInput = document.getElementById('id_prompt');

            if (!titleInput || !promptInput) {
                alert('错误：未能找到标题或 Prompt 输入框。');
                return;
            }

            if (data.japanese_title) {
                titleInput.value = data.japanese_title;
                titleInput.dispatchEvent(new Event('input', { bubbles: true }));
                console.log('[联动助手] ✅ 储存 → japanese_title');
            } else {
                console.warn('[联动助手] ⚠️ 储存 JSON 无 japanese_title');
            }

            if (data[promptKey]) {
                promptInput.value = data[promptKey];
                promptInput.dispatchEvent(new Event('input', { bubbles: true }));
                console.log(`[联动助手] ✅ 储存 → ${promptKey}`);
            } else {
                console.warn(`[联动助手] ⚠️ 储存 JSON 缺少 ${promptKey}`);
                alert(`储存 JSON 中缺少 [${promptKey}] 字段。`);
            }

            if (data.pixiv_tags && data.pixiv_tags.length > 0) {
                fillTagsSequentially(data.pixiv_tags).then(count => {
                    console.log(`[联动助手] ✅ 储存 → ${count} 个标签`);
                });
            }

        } catch (error) {
            console.error('[联动助手] 储存填充异常:', error);
            alert('操作失败：无法读取本地储存。');
        }
    }

    function injectButtons(label) {
        console.log('[联动助手] 找到 プロンプト Label，注入按钮...');

        if (label.getAttribute('data-btn-injected')) return;
        label.setAttribute('data-btn-injected', 'true');

        const btnContainer = document.createElement('span');
        btnContainer.style.cssText = 'margin-left: 15px; display: inline-flex; gap: 8px; vertical-align: middle;';

        function makeBtn(text, title, style, onClick) {
            const btn = document.createElement('button');
            btn.textContent = text;
            btn.type = 'button';
            btn.title = title;
            btn.style.cssText = style;
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                onClick();
            });
            return btn;
        }

        btnContainer.appendChild(makeBtn('填入修饰版', '从剪贴板读取 JSON', 'padding: 2px 8px; font-size: 12px; cursor: pointer; border-radius: 4px; border: 1px solid #ccc; background-color: #f8f9fa; color: #333; line-height: 1.5;', () => handleClipboardFill('english_description')));
        btnContainer.appendChild(makeBtn('填入原始版', '从剪贴板读取 JSON', 'padding: 2px 8px; font-size: 12px; cursor: pointer; border-radius: 4px; border: 1px solid #ccc; background-color: #f8f9fa; color: #333; line-height: 1.5;', () => handleClipboardFill('original_english_description')));

        const hasStored = !!getStoredData();
        console.log(`[联动助手] 💾 储存按钮状态: hasStored=${hasStored}`);

        const sep = document.createElement('span');
        sep.textContent = '|';
        sep.style.cssText = 'color: #aaa; margin: 0 4px; line-height: 1.5;';
        btnContainer.appendChild(sep);

        const btn3Style = 'padding: 2px 8px; font-size: 12px; cursor: pointer; border-radius: 4px; border: 1px solid #4CAF50; background-color: #e8f5e9; color: #2e7d32; line-height: 1.5;';
        const btn4Style = 'padding: 2px 8px; font-size: 12px; cursor: pointer; border-radius: 4px; border: 1px solid #FF9800; background-color: #fff3e0; color: #e65100; line-height: 1.5;';
        const disabledStyle = 'opacity: 0.5; cursor: not-allowed;';

        const btn3 = makeBtn('💾 优化版', hasStored ? '从 Pixiv 储存读取优化版 prompt' : '暂无 Pixiv 储存数据', hasStored ? btn3Style : btn3Style + disabledStyle, () => handleStorageFill('english_description'));
        const btn4 = makeBtn('💾 原版', hasStored ? '从 Pixiv 储存读取原版 prompt' : '暂无 Pixiv 储存数据', hasStored ? btn4Style : btn4Style + disabledStyle, () => handleStorageFill('original_english_description'));

        if (!hasStored) {
            btn3.style.opacity = '0.5';
            btn3.style.cursor = 'not-allowed';
            btn4.style.opacity = '0.5';
            btn4.style.cursor = 'not-allowed';
        }

        btnContainer.appendChild(btn3);
        btnContainer.appendChild(btn4);
        label.appendChild(btnContainer);

        console.log('[联动助手] 🎉 按钮注入完成！');
    }

    let attempts = 0;
    console.log('[联动助手] 轮询查找 プロンプト label...');
    const checkExist = setInterval(() => {
        attempts++;
        const targetLabel = findPromptLabel();

        if (attempts % 5 === 0 || targetLabel) {
            console.log(`[联动助手] 第 ${attempts} 次检测... 结果:`, targetLabel ? '找到了' : '未找到');
        }

        if (targetLabel) {
            injectButtons(targetLabel);
            clearInterval(checkExist);
        }
    }, 500);

    setTimeout(() => {
        if (attempts >= 20) {
            console.error('[联动助手] ❌ 10秒超时，未找到プロンプト label');
            clearInterval(checkExist);
        }
    }, 10000);

    } // end if (!IS_PIXIV) — chichi-pui 模式

})();