// ==UserScript==
// @name         chichi-pui JSON 填词助手 (节点修复版)
// @namespace    http://tampermonkey.net/
// @version      1.01
// @description  在chichi-pui上传页面通过读取剪贴板或Pixiv储存的JSON快速填充标题和提示词 - 通过文本内容定位Label
// @author       Gemini
// @match        https://www.chichi-pui.com/posts/upload/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_listValues
// ==/UserScript==

(function() {
    'use strict';

    console.log('[chichi-pui 填词助手] 🚀 脚本已启动，当前页面 URL:', location.href);
    console.log('[chichi-pui 填词助手] 🔑 GM权限检测: typeof GM_getValue =', typeof GM_getValue, ', typeof GM_setValue =', typeof GM_setValue);
    if (typeof GM_getValue === 'undefined') {
        console.error('[chichi-pui 填词助手] ❌❌❌ GM_getValue 未定义！@grant 权限未生效！请在 Tampermonkey 中重新安装此脚本！');
    }

    (function dumpStorageStatus() {
        try {
            console.log('[chichi-pui 填词助手] 💾 === GM 储存全量诊断 ===');
            const allKeys = typeof GM_listValues === 'function' ? GM_listValues() : [];
            console.log(`[chichi-pui 填词助手] 💾 GM_listValues() 返回 ${allKeys.length} 个键:`, allKeys);
            if (allKeys.length === 0) {
                console.log('[chichi-pui 填词助手] 💾 ⚠️ GM 储存完全为空！这意味着 Pixiv 脚本的 GM_setValue 写入未生效或储存被隔离。');
            }
            const raw = GM_getValue('pixiv_json_history', null);
            if (raw === null) {
                console.log('[chichi-pui 填词助手] 💾 pixiv_json_history 键: null (无数据)');
            } else {
                const history = JSON.parse(raw);
                console.log(`[chichi-pui 填词助手] 💾 pixiv_json_history: 共 ${history.length} 条记录`);
                history.forEach((entry, i) => {
                    console.log(`  [${i}] ID=${entry.id} 时间=${new Date(entry.timestamp).toLocaleString()} 字段=${Object.keys(entry.data).join(',')}`);
                });
            }
            console.log('[chichi-pui 填词助手] 💾 === 诊断结束 ===');
        } catch(e) {
            console.warn('[chichi-pui 填词助手] 💾 启动储存检查异常:', e);
        }
    })();

    // 辅助函数：通过文本内容查找特定的 label
    function findPromptLabel() {
        // 找到所有 class 为 label 的元素
        const labels = document.querySelectorAll('label.label');
        for (let label of labels) {
            // 去除首尾空格后比对文本
            if (label.textContent.trim() === 'プロンプト') {
                return label;
            }
        }
        return null; // 没找到
    }

    // 核心填充逻辑
    async function handleFill(promptKey) {
        console.log(`[chichi-pui 填词助手] 点击了填充按钮，目标字段: ${promptKey}`);
        try {
            const text = await navigator.clipboard.readText();
            console.log('[chichi-pui 填词助手] 成功读取剪贴板内容，长度:', text.length);

            let data;
            try {
                data = JSON.parse(text);
            } catch (e) {
                console.error('[chichi-pui 填词助手] JSON 解析失败:', e);
                alert('读取失败：剪贴板中的内容无法解析为 JSON。请检查是否复制了正确的文本。');
                return;
            }

            if (!data || typeof data !== 'object') {
                alert('读取失败：剪贴板的 JSON 数据结构有误，需要包含对应字段的字典/对象格式。');
                return;
            }

            const titleInput = document.getElementById('id_title');
            const promptInput = document.getElementById('id_prompt');

            if (!titleInput || !promptInput) {
                alert('错误：未能找到页面上的标题 (id_title) 或 Prompt (id_prompt) 输入框。请确认页面代码中这两个 ID 是否还存在。');
                return;
            }

            if (data.japanese_title) {
                titleInput.value = data.japanese_title;
                titleInput.dispatchEvent(new Event('input', { bubbles: true }));
                console.log('[chichi-pui 填词助手] ✅ 成功填充 japanese_title');
            } else {
                console.warn('[chichi-pui 填词助手] ⚠️ JSON 中未找到 japanese_title 字段');
            }

            if (data[promptKey]) {
                promptInput.value = data[promptKey];
                promptInput.dispatchEvent(new Event('input', { bubbles: true }));
                console.log(`[chichi-pui 填词助手] ✅ 成功填充 ${promptKey}`);
            } else {
                console.warn(`[chichi-pui 填词助手] ⚠️ JSON 中缺少 ${promptKey} 字段`);
                alert(`填充提示：JSON 数据中缺少 [${promptKey}] 字段。`);
            }

        } catch (error) {
            console.error('[chichi-pui 填词助手] 剪贴板读取异常:', error);
            alert('操作失败：无法读取剪贴板。请确保浏览器允许该网页访问剪贴板权限。');
        }
    }

    function getStoredData() {
        try {
            const raw = GM_getValue('pixiv_json_history', null);
            console.log('[chichi-pui 填词助手] 🔍 GM_getValue raw:', raw === null ? 'null (无数据)' : `存在，长度=${raw.length}`);
            if (!raw) return null;
            const history = JSON.parse(raw);
            if (!Array.isArray(history) || history.length === 0) {
                console.warn('[chichi-pui 填词助手] ⚠️ 储存数据为空数组或非数组');
                return null;
            }
            const latest = history[0];
            console.log(`[chichi-pui 填词助手] 📦 储存共 ${history.length} 条，最新 ID=${latest.id}, 时间=${new Date(latest.timestamp).toLocaleString()}`);
            console.log(`[chichi-pui 填词助手] 📋 最新数据字段:`, Object.keys(latest.data).join(', '));
            if (latest.data.japanese_title) console.log(`[chichi-pui 填词助手]    japanese_title = "${latest.data.japanese_title}"`);
            if (latest.data.pixiv_tags) console.log(`[chichi-pui 填词助手]    pixiv_tags = [${latest.data.pixiv_tags.join(', ')}]`);
            return latest.data;
        } catch(e) {
            console.error('[chichi-pui 填词助手] ❌ getStoredData 异常:', e);
            return null;
        }
    }

    function handleStorageFill(promptKey) {
        console.log(`[chichi-pui 填词助手] 点击了储存填充按钮，目标字段: ${promptKey}`);
        try {
            const data = getStoredData();
            if (!data) {
                alert('未找到 Pixiv 储存的 JSON 数据。请先在 Pixiv 投稿页使用「填充 JSON 数据」功能。');
                return;
            }

            const titleInput = document.getElementById('id_title');
            const promptInput = document.getElementById('id_prompt');

            if (!titleInput || !promptInput) {
                alert('错误：未能找到页面上的标题 (id_title) 或 Prompt (id_prompt) 输入框。');
                return;
            }

            if (data.japanese_title) {
                titleInput.value = data.japanese_title;
                titleInput.dispatchEvent(new Event('input', { bubbles: true }));
                console.log('[chichi-pui 填词助手] ✅ 成功从储存填充 japanese_title');
            } else {
                console.warn('[chichi-pui 填词助手] ⚠️ 储存 JSON 中未找到 japanese_title 字段');
            }

            if (data[promptKey]) {
                promptInput.value = data[promptKey];
                promptInput.dispatchEvent(new Event('input', { bubbles: true }));
                console.log(`[chichi-pui 填词助手] ✅ 成功从储存填充 ${promptKey}`);
            } else {
                console.warn(`[chichi-pui 填词助手] ⚠️ 储存 JSON 中缺少 ${promptKey} 字段`);
                alert(`填充提示：储存的 JSON 数据中缺少 [${promptKey}] 字段。`);
            }

        } catch (error) {
            console.error('[chichi-pui 填词助手] 储存填充异常:', error);
            alert('操作失败：无法读取本地储存的 JSON 数据。');
        }
    }

    // 注入按钮 UI
    function injectButtons(label) {
        console.log('[chichi-pui 填词助手] 找到目标 Label，开始执行按钮注入逻辑...');

        // 避免重复注入
        if (label.getAttribute('data-btn-injected')) {
            return;
        }
        label.setAttribute('data-btn-injected', 'true');

        // 为了不破坏原有的文本，我们将文字包裹一下（如果需要），或者直接追加 span
        const btnContainer = document.createElement('span');
        btnContainer.style.cssText = 'margin-left: 15px; display: inline-flex; gap: 8px; vertical-align: middle;';

        const btn1 = document.createElement('button');
        btn1.textContent = '填入修饰版';
        btn1.type = 'button';
        btn1.style.cssText = 'padding: 2px 8px; font-size: 12px; cursor: pointer; border-radius: 4px; border: 1px solid #ccc; background-color: #f8f9fa; color: #333; line-height: 1.5;';
        btn1.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation(); // 阻止事件冒泡，防止触发 label 的默认点击事件
            handleFill('english_description');
        });

        const btn2 = document.createElement('button');
        btn2.textContent = '填入原始版';
        btn2.type = 'button';
        btn2.style.cssText = 'padding: 2px 8px; font-size: 12px; cursor: pointer; border-radius: 4px; border: 1px solid #ccc; background-color: #f8f9fa; color: #333; line-height: 1.5;';
        btn2.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            handleFill('original_english_description');
        });

        btnContainer.appendChild(btn1);
        btnContainer.appendChild(btn2);

        // 储存填充按钮 - 始终显示
        const hasStored = !!getStoredData();
        console.log(`[chichi-pui 填词助手] 💾 储存按钮状态: hasStored=${hasStored}`);

        const separator = document.createElement('span');
        separator.textContent = '|';
        separator.style.cssText = 'color: #aaa; margin: 0 4px; line-height: 1.5;';
        btnContainer.appendChild(separator);

        const btn3 = document.createElement('button');
        btn3.textContent = '💾 优化版';
        btn3.type = 'button';
        btn3.title = hasStored ? '从 Pixiv 储存的 JSON 填充优化版 prompt' : '暂无 Pixiv 储存的 JSON 数据';
        btn3.style.cssText = 'padding: 2px 8px; font-size: 12px; cursor: pointer; border-radius: 4px; border: 1px solid #4CAF50; background-color: #e8f5e9; color: #2e7d32; line-height: 1.5;';
        if (!hasStored) {
            btn3.style.opacity = '0.5';
            btn3.style.cursor = 'not-allowed';
        }
        btn3.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            handleStorageFill('english_description');
        });

        const btn4 = document.createElement('button');
        btn4.textContent = '💾 原版';
        btn4.type = 'button';
        btn4.title = hasStored ? '从 Pixiv 储存的 JSON 填充原版 prompt' : '暂无 Pixiv 储存的 JSON 数据';
        btn4.style.cssText = 'padding: 2px 8px; font-size: 12px; cursor: pointer; border-radius: 4px; border: 1px solid #FF9800; background-color: #fff3e0; color: #e65100; line-height: 1.5;';
        if (!hasStored) {
            btn4.style.opacity = '0.5';
            btn4.style.cursor = 'not-allowed';
        }
        btn4.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            handleStorageFill('original_english_description');
        });

        btnContainer.appendChild(btn3);
        btnContainer.appendChild(btn4);

        // 将按钮容器追加到 label 内部
        label.appendChild(btnContainer);

        console.log('[chichi-pui 填词助手] 🎉 按钮注入完成！');
    }

    // 轮询查找节点
    let attempts = 0;
    console.log('[chichi-pui 填词助手] 开始轮询查找包含 "プロンプト" 文本的 label...');
    const checkExist = setInterval(() => {
        attempts++;
        const targetLabel = findPromptLabel();

        if (attempts % 5 === 0 || targetLabel) {
            console.log(`[chichi-pui 填词助手] 第 ${attempts} 次检测节点... 结果:`, targetLabel ? '找到了' : '未找到');
        }

        if (targetLabel) {
            injectButtons(targetLabel);
            clearInterval(checkExist);
        }
    }, 500);

    // 10 秒超时控制
    setTimeout(() => {
        if (attempts >= 20) {
            console.error('[chichi-pui 填词助手] ❌ 10秒超时。未能找到文本为 "プロンプト" 的 <label class="label">。');
            clearInterval(checkExist);
        }
    }, 10000);

})();