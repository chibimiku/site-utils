// ==UserScript==
// @name         Pixiv 自动填充投稿表单
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  从剪贴板读取JSON并自动填充Pixiv投稿页面（标题、标签、全年龄、性描写、AI生成），自动保存JSON到本地储存供chichi-pui加载，投稿时更新标签
// @author       Gemini
// @match        https://www.pixiv.net/illustration/create*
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

    function extractTagsFromPage() {
        console.log('[Pixiv填充] 🔍 extractTagsFromPage: 开始提取页面标签...');
        const tagInput = document.querySelector('input[placeholder*="标签"], input[placeholder*="タグ"]');
        if (!tagInput) {
            const inputs = Array.from(document.querySelectorAll('input[type="text"]'));
            const altInput = inputs.find(input =>
                input.className.toLowerCase().includes('tag') ||
                (input.parentElement && input.parentElement.className.toLowerCase().includes('tag'))
            );
            if (!altInput) return [];
            return extractTagsFromContainer(altInput);
        }
        return extractTagsFromContainer(tagInput);
    }

    function extractTagsFromContainer(inputEl) {
        const inputWrapper = inputEl.closest('div');
        if (!inputWrapper) {
            console.warn('[Pixiv填充] 🔍 extractTagsFromContainer: 未找到 inputWrapper');
            return [];
        }
        const tagContainer = inputWrapper.parentElement;
        if (!tagContainer) {
            console.warn('[Pixiv填充] 🔍 extractTagsFromContainer: 未找到 tagContainer');
            return [];
        }
        const tags = [];
        for (const child of tagContainer.children) {
            if (child === inputWrapper || child.querySelector('input')) continue;
            const text = child.textContent.trim();
            if (text) tags.push(text);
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

    // 主执行逻辑
    btn.addEventListener('click', async () => {
        try {
            // 1. 读取剪贴板数据
            const text = await navigator.clipboard.readText();
            if (!text) throw new Error("剪贴板为空");
            const data = JSON.parse(text);

            btn.textContent = '⏳ 正在填充...';
            btn.style.backgroundColor = '#fca311';

            // 2. 填充标题
            const titleInput = document.querySelector('input[placeholder="标题"]');
            if (titleInput && data.japanese_title) {
                setReactInputValue(titleInput, data.japanese_title);
            }

            // 3. 选择“全年龄”或“年龄限制”
            //clickOptionByTexts(['全年龄', '全年齢', '年龄限制', '年齢制限']); // 根据实际需求调整这里的文字
            clickOptionByTexts(['全年龄', '全年齢']);

            // 3.5 延时 200ms 等待界面展开，然后选择“性描写 -> 无”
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
                console.warn("未能定位到'性描写 -> 无'的单选框，DOM可能未完全加载");
            }

            // 4. 选择“AI生成作品 -> 是”
            const aiSections = Array.from(document.querySelectorAll('div')).filter(el =>
                el.textContent.includes('AI生成作品') || el.textContent.includes('AI生成')
            );
            if (aiSections.length > 0) {
                const targetArea = aiSections[aiSections.length - 1];
                const yesLabels = Array.from(targetArea.querySelectorAll('span, div, label')).filter(el =>
                    ['是', 'はい'].includes(el.textContent.trim()) && el.children.length === 0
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

            // 5. 循环输入标签
            if (data.pixiv_tags && Array.isArray(data.pixiv_tags)) {
                let tagInput = document.querySelector('input[placeholder*="标签"], input[placeholder*="タグ"]');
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
                    console.warn("未能在页面上定位到标签输入框");
                }
            }

            // 完成提示
            saveJsonToStorage(data);
            btn.textContent = '✅ 填充完成！';
            btn.style.backgroundColor = '#2a9d8f';
            setTimeout(() => {
                btn.textContent = '📥 填充 JSON 数据';
                btn.style.backgroundColor = '#0096fa';
            }, 2500);

        } catch (err) {
            console.error(err);
            alert('读取或解析失败！请确保你已经复制了包含正确 JSON 格式的数据。\n错误信息: ' + err.message);
            btn.textContent = '📥 填充 JSON 数据';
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

})();