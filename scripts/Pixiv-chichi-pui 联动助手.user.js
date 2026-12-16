// ==UserScript==
// @name         Pixiv投稿 & chichi-pui填词 联动助手
// @namespace    http://tampermonkey.net/
// @version      1.44
// @description  统一脚本：Pixiv端从剪贴板JSON填充投稿表单并自动储存，chichi-pui端自动投稿并按 ai_source 选择使ったAI（含按 age_limit 主动选择年齢制限）
// @author       Gemini
// @match        https://www.pixiv.net/illustration/create*
// @match        https://www.pixiv.net/users/*
// @match        https://www.chichi-pui.com/posts/upload/*
// @match        https://www.chichi-pui.com/posts/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// ==/UserScript==

(function() {
    'use strict';

    const STORAGE_KEY = 'pixiv_json_history';
    const MAX_STORED = 10;

    // ==================== 实验性功能标志位 ====================
    // 修改以下值为 true 启用对应功能
    const FEATURE_PIXIV_AUTO_LOOP = true;      // 投稿完成后自动跳回投稿页实现循环
    const FEATURE_CHICHIPUI_AUTO_POST = true;   // chichi-pui 自动投稿（从Server拉取图片+元数据）
    // ==================== 标志位结束 ====================

    const KEY_PENDING_POST_REDIRECT = 'pending_post_redirect_target'; // 投稿后跳回目标页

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
    const IS_CREATE_PAGE = IS_PIXIV && location.pathname.startsWith('/illustration/create');
    const IS_USER_PAGE = IS_PIXIV && /^\/users\/\d+/.test(location.pathname);
    console.log(`[联动助手] \uD83C\uDF10 当前域名: ${location.hostname} → ${IS_PIXIV ? (IS_CREATE_PAGE ? 'Pixiv 投稿页' : IS_USER_PAGE ? 'Pixiv 用户页' : 'Pixiv 其他') : 'chichi-pui 模式'}`);

    // ==================== Server 通信与状态追踪（Pixiv 页面间共享） ====================
    const SERVER_BASE = 'http://127.0.0.1:18765';
    const KEY_PENDING_UPLOAD = 'pixiv_pending_upload_uuid';
    const KEY_PENDING_CONFIRM = 'pixiv_pending_confirm_uuids';

    // 轮询只探测；真正执行时才占位。自动 chichi-pui 投稿在提交前等待分组稳定。
    function fetchPending(platform, claim = 'never', waitGroupStable = false) {
        const wait = waitGroupStable ? '&wait_group_stable=1&group_check_seconds=3&group_stable_checks=3' : '&wait_group_stable=0';
        return fetch(`${SERVER_BASE}/api/queue/latest-pending?platform=${platform}&claim=${claim}&with_base64=0${wait}`, {
            cache: 'no-store'
        });
    }

    async function setSubmissionStatus(platform, submission, status) {
        // 兼容旧版 Pixiv 储存的单个 UUID。
        const { uuid, group_id, uuids } = typeof submission === 'string' ? { uuid: submission } : submission;
        const body = { platform, status };
        if (group_id) {
            if (!uuids?.length) throw new Error('缺少本次投稿的 UUID 列表');
            body.uuids = uuids;
        }
        const target = group_id ? 'group/' + encodeURIComponent(group_id) : encodeURIComponent(uuid);
        const response = await fetch(SERVER_BASE + '/api/queue/' + target + '/status', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        if (!response.ok) throw new Error('状态更新失败 HTTP ' + response.status);
        const result = await response.json();
        if (result.code !== 0 || (group_id && !uuids.every(id => result.uuids?.includes(id)))) {
            throw new Error('服务端未确认全部记录更新成功');
        }
    }

    async function releaseSubmission(platform, submission) {
        try {
            await setSubmissionStatus(platform, submission, 'pending');
        } catch (err) {
            console.error('退回待投稿失败，请在 Publish Server 检查', submission, err);
        }
    }

    async function injectSubmission(platform, data, button) {
        // 以本次响应为准，保持服务端页序，不再按 group_id 二次查询。
        const pages = data.group_id ? data.group_items : [data];
        if (!pages?.length || (data.group_size && data.group_size !== pages.length)) {
            throw new Error('服务端返回的分组图片不完整');
        }
        const submission = { uuid: data.uuid, group_id: data.group_id, uuids: pages.map(page => page.uuid) };
        try {
            const dt = new DataTransfer();
            for (const page of pages) {
                button.textContent = `⏳ 加载图片 ${dt.files.length + 1}/${pages.length}`;
                const response = await fetch(SERVER_BASE + '/api/queue/' + encodeURIComponent(page.uuid) + '/image?platform=' + platform);
                if (!response.ok) throw new Error('获取图片失败 ' + page.uuid + ' HTTP ' + response.status);
                const blob = await response.blob();
                if (!blob.size) throw new Error('图片为空 ' + page.uuid);
                const name = (page.publish_image_path || page.image_path)?.split(/[/\\]/).pop() || page.uuid + '.jpg';
                dt.items.add(new File([blob], name, { type: blob.type || 'image/jpeg' }));
            }

            const input = document.querySelector('input[type="file"][multiple]') ||
                document.querySelector('input[type="file"]');
            if (!input || input.disabled) throw new Error('未找到可用的图片上传框');
            if (pages.length > 1 && !input.multiple) throw new Error('当前上传框不支持多图，已停止投稿');
            input.files = dt.files;
            if (input.files.length !== pages.length) throw new Error('上传框中的图片数量不完整');
            input.dispatchEvent(new Event('change', { bubbles: true }));
            console.log('已注入本次投稿图片', submission);
            return submission;
        } catch (err) {
            await releaseSubmission(platform, submission);
            throw err;
        }
    }


    /** 检查后台服务是否在线 (GET /api/queue?per_page=1, 3s 超时) */
    async function checkServerHealth() {
        try {
            const ctrl = new AbortController();
            setTimeout(() => ctrl.abort(), 3000);
            const resp = await fetch(`${SERVER_BASE}/api/queue?per_page=1`, { signal: ctrl.signal });
            const ok = resp.ok;
            console.log(`[Pixiv填充] \uD83C\uDFE5 服务健康检查: ${ok ? '\u5728\u7EBF' : '\u5F02\u5E38'} (${resp.status})`);
            return ok;
        } catch (e) {
            console.warn(`[Pixiv填充] \uD83C\uDFE5 服务健康检查: \u79BB\u7EBF (${e.message})`);
            return false;
        }
    }

    /** 将 uuid 加入待确认队列（服务离线时暂存），去重 */
    function addToPendingConfirm(uuid) {
        let queue = [];
        try {
            const raw = GM_getValue(KEY_PENDING_CONFIRM, null);
            if (raw) queue = JSON.parse(raw);
        } catch(e) {}
        if (!Array.isArray(queue)) queue = [];
        if (!queue.includes(uuid)) {
            queue.push(uuid);
        }
        GM_setValue(KEY_PENDING_CONFIRM, JSON.stringify(queue));
        console.log(`[Pixiv填充] \uD83D\uDCCB uuid=${uuid} \u52A0\u5165\u5F85\u786E\u8BA4\u961F\u5217 (\u5171 ${queue.length} \u6761)`);
        return queue.length;
    }

    /** 读取待确认队列长度 */
    function getPendingConfirmCount() {
        try {
            const raw = GM_getValue(KEY_PENDING_CONFIRM, null);
            if (!raw) return 0;
            const queue = JSON.parse(raw);
            return Array.isArray(queue) ? queue.length : 0;
        } catch(e) { return 0; }
    }

    /** 创建/获取右上角服务状态常驻指示器 */
    function ensureStatusIndicator() {
        let el = document.getElementById('__pixiv_server_status');
        if (!el) {
            el = document.createElement('div');
            el.id = '__pixiv_server_status';
            Object.assign(el.style, {
                position: 'fixed', top: '10px', right: '10px', zIndex: '99999',
                padding: '6px 14px', borderRadius: '20px', fontSize: '12px',
                fontWeight: 'bold', display: 'none', transition: 'all 0.3s ease',
                pointerEvents: 'none', userSelect: 'none'
            });
            document.body.appendChild(el);
        }
        return el;
    }

    /** 更新右上角状态指示器显示 */
    function updateStatusIndicator(offline, pendingCount) {
        const el = ensureStatusIndicator();
        if (offline && pendingCount > 0) {
            el.style.display = 'block';
            el.style.backgroundColor = '#e63946';
            el.style.color = '#fff';
            el.textContent = `\u26A0\uFE0F \u670D\u52A1\u79BB\u7EBF \u00B7 ${pendingCount} \u6761\u5F85\u786E\u8BA4`;
        } else if (offline) {
            el.style.display = 'block';
            el.style.backgroundColor = '#e63946';
            el.style.color = '#fff';
            el.textContent = '\u26A0\uFE0F \u670D\u52A1\u79BB\u7EBF';
        } else if (pendingCount > 0) {
            el.style.display = 'block';
            el.style.backgroundColor = '#fca311';
            el.style.color = '#fff';
            el.textContent = `\u23F3 ${pendingCount} \u6761\u5F85\u786E\u8BA4`;
        } else {
            el.style.display = 'none';
        }
        console.log(`[Pixiv填充] \uD83D\uDCA1 [StatusIndicator] offline=${offline} pendingCount=${pendingCount} display=${el.style.display}`);
    }

    /** 重试所有待确认的 uuid（在页面加载时调用） */
    async function retryPendingConfirms() {
        const raw = GM_getValue(KEY_PENDING_CONFIRM, null);
        if (!raw) {
            console.log('[Pixiv填充] \uD83D\uDD04 retryPendingConfirms: \u65E0\u5F85\u786E\u8BA4\u6570\u636E');
            return;
        }
        let queue;
        try { queue = JSON.parse(raw); } catch(e) { queue = []; }
        if (!Array.isArray(queue) || queue.length === 0) {
            GM_deleteValue(KEY_PENDING_CONFIRM);
            return;
        }

        console.log(`[Pixiv填充] \uD83D\uDD04 retryPendingConfirms: \u5F00\u59CB\u91CD\u8BD5 ${queue.length} \u6761\u5F85\u786E\u8BA4...`);
        const online = await checkServerHealth();
        if (!online) {
            console.log(`[Pixiv填充] \uD83D\uDD04 \u670D\u52A1\u79BB\u7EBF\uFF0C${queue.length} \u6761\u5F85\u786E\u8BA4\u6682\u4E0D\u91CD\u8BD5`);
            updateStatusIndicator(true, queue.length);
            return;
        }

        const remaining = [];
        for (const uuid of queue) {
            try {
                const resp = await fetch(`${SERVER_BASE}/api/queue/${uuid}/status`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ platform: 'pixiv', status: 'uploaded' })
                });
                if (resp.ok) {
                    console.log(`[Pixiv填充] \u2705 \u91CD\u8BD5\u6210\u529F: ${uuid} \u2192 uploaded`);
                } else {
                    console.warn(`[Pixiv填充] \u26A0\uFE0F \u91CD\u8BD5\u5931\u8D25: ${uuid} (${resp.status})`);
                    remaining.push(uuid);
                }
            } catch (e) {
                console.warn(`[Pixiv填充] \u26A0\uFE0F \u91CD\u8BD5\u5F02\u5E38: ${uuid} (${e.message})`);
                remaining.push(uuid);
            }
        }

        if (remaining.length > 0) {
            GM_setValue(KEY_PENDING_CONFIRM, JSON.stringify(remaining));
            console.log(`[Pixiv填充] \uD83D\uDD04 \u4ECD\u6709 ${remaining.length} \u6761\u5F85\u786E\u8BA4`);
            updateStatusIndicator(false, remaining.length);
        } else {
            GM_deleteValue(KEY_PENDING_CONFIRM);
            console.log('[Pixiv填充] \u2705 \u6240\u6709\u5F85\u786E\u8BA4\u5DF2\u5168\u90E8\u5B8C\u6210');
            updateStatusIndicator(false, 0);
        }
    }

    if (IS_CREATE_PAGE) {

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

    // ========== 从 Server 加载待上传数据（实验性入口） ==========

    const uploadBtn = document.createElement('button');
    uploadBtn.textContent = '\uD83D\uDCE4 加载待上传数据';
    Object.assign(uploadBtn.style, {
        position: 'fixed',
        bottom: '80px',
        right: '20px',
        zIndex: '9999',
        padding: '10px 20px',
        backgroundColor: '#e76f51',
        color: '#ffffff',
        border: 'none',
        borderRadius: '24px',
        cursor: 'pointer',
        boxShadow: '0 4px 12px rgba(231, 111, 81, 0.35)',
        fontWeight: 'bold',
        fontSize: '13px',
        transition: 'all 0.3s ease'
    });

    uploadBtn.onmouseover = () => uploadBtn.style.transform = 'scale(1.05)';
    uploadBtn.onmouseout = () => uploadBtn.style.transform = 'scale(1)';

    /** 读取验证码检测器脚本注入的隐形标记，判断当前是否有验证码 */
    function hasCaptcha(silent = false) {
        const marker = document.getElementById('__pixiv_captcha_status');
        if (!marker) {
            if (!silent) console.log('[Pixiv填充] 🔍 [验证码检查] 标记元素 #__pixiv_captcha_status 未找到（验证码检测器脚本可能未安装），假定无验证码');
            return false;
        }
        const status = marker.getAttribute('data-captcha');
        if (!silent) console.log(`[Pixiv填充] 🔍 [验证码检查] 标记状态: data-captcha="${status}"`);
        if (status === 'true') {
            if (!silent) console.log('[Pixiv填充] ⚠️ [验证码检查] 检测到验证码！');
            return true;
        }
        if (status === 'unknown') {
            console.log('[Pixiv填充] \uD83D\uDD0D [验证码检查] 验证码状态未知（检测器尚未完成检测），谨慎放行');
            return false;
        }
        console.log('[Pixiv填充] \u2705 [验证码检查] 无验证码，可安全操作');
        return false;
    }

    /** 从 Server 加载最新一条待上传数据，完成图片注入 + 元数据填充 + 状态更新 */
    let pixivUploadBusy = false;

    async function loadLatestPending() {
        if (pixivUploadBusy) {
            console.log('[Pixiv填充] 🔒 状态机 BUSY，跳过重复触发');
            return;
        }
        pixivUploadBusy = true;
        console.log('[Pixiv填充] 🟢 状态机 → BUSY');
        uploadBtn.textContent = '⏳ 加载中...';
        uploadBtn.style.backgroundColor = '#fca311';
        let submission;
        try {
            // Step 0: 等待验证码检测器完成初始化并获取稳定状态
            // 注意：检测器需要最多 10 秒 (CAPTCHA_WAIT_TIMEOUT_S) 扫描验证码，
            // 所以我们必须等够 10 秒 + 缓冲。同时两个脚本并行加载，标记元素可能稍晚才创建。
            const ts = () => { const d = new Date(); return d.getHours().toString().padStart(2,'0') + ':' + d.getMinutes().toString().padStart(2,'0') + ':' + d.getSeconds().toString().padStart(2,'0') + '.' + String(d.getMilliseconds()).padStart(3,'0'); };
            console.log(`[Pixiv填充 ${ts()}] ===== 等待验证码检测器就绪 =====`);

            // 阶段 A: 等待标记元素 #__pixiv_captcha_status 被创建（最长等 5s）
            const ELEM_WAIT_MAX = 10; // 10 × 500ms = 5s
            let elemFound = false;
            const t0 = Date.now();
            for (let i = 1; i <= ELEM_WAIT_MAX; i++) {
                await new Promise(r => setTimeout(r, 500));
                if (document.getElementById('__pixiv_captcha_status')) {
                    elemFound = true;
                    console.log(`[Pixiv填充 ${ts()}] 阶段A: 标记元素已创建 (第${i}次, ${Date.now()-t0}ms)`);
                    break;
                }
                console.log(`[Pixiv填充 ${ts()}] 阶段A [${i}/${ELEM_WAIT_MAX}] 标记元素尚不存在，等待检测器注入...`);
            }
            if (!elemFound) {
                console.warn(`[Pixiv填充 ${ts()}] 阶段A 超时(${Date.now()-t0}ms)，标记元素始终未创建。检测器脚本可能未安装或未运行。假定无验证码。`);
                // 检测器未安装时，后续仍必须检查真实上传框。
                await new Promise(r => setTimeout(r, 3000));
            }

            // 阶段 B: 等待标记值从 'unknown' 变为 'true' 或 'false'
            // 检测器的 waitForCaptchaRender() 最多耗时 10s，我们等 13s 确保超过它
            let captchaDetected = false;
            let valueReady = false;
            const VALUE_WAIT_MAX = 26; // 26 × 500ms = 13s
            const t1 = Date.now();
            for (let i = 1; i <= VALUE_WAIT_MAX; i++) {
                await new Promise(r => setTimeout(r, 500));
                const m = document.getElementById('__pixiv_captcha_status');
                const v = m ? m.getAttribute('data-captcha') : null;

                if (!m) {
                    console.log(`[Pixiv填充 ${ts()}] 阶段B [${i}/${VALUE_WAIT_MAX}] 标记元素突然消失！等待恢复...`);
                    continue;
                }

                console.log(`[Pixiv填充 ${ts()}] 阶段B [${i}/${VALUE_WAIT_MAX}] data-captcha="${v}"`);

                if (v !== 'true' && v !== 'false') {
                    if (i % 4 === 0) console.log(`[Pixiv填充 ${ts()}] 阶段B [${i}/${VALUE_WAIT_MAX}] 检测器仍在扫描中(unknown)，已等${(i*0.5).toFixed(1)}s...`);
                    continue;
                }

                valueReady = true;
                captchaDetected = (v === 'true');
                console.log(`[Pixiv填充 ${ts()}] 阶段B [${i}/${VALUE_WAIT_MAX}] 值就绪! 总耗时${Date.now()-t0}ms | 结果: ${captchaDetected ? '有验证码' : '无验证码'}`);
                break;
            }

            if (!valueReady) {
                const m = document.getElementById('__pixiv_captcha_status');
                const v = m ? m.getAttribute('data-captcha') : null;
                console.warn(`[Pixiv填充 ${ts()}] 阶段B 超时(${Date.now()-t1}ms)，最终: ${m ? 'data-captcha=' + v : '元素不存在'}`);
                if (m) {
                    uploadBtn.textContent = '⏳ 页面检测未就绪，等待重试';
                    uploadBtn.style.backgroundColor = '#fca311';
                    pixivUploadBusy = false;
                    return;
                }
            }

            console.log(`[Pixiv填充 ${ts()}] ===== 验证码判定: ${captchaDetected ? '有' : '无'} =====`);
            if (captchaDetected) {
                console.warn(`[Pixiv填充 ${ts()}] 发现验证码, 暂停, 等待检测器刷新...`);
                uploadBtn.textContent = '⚠️ 有验证码，等待刷新';
                uploadBtn.style.backgroundColor = '#e63946';
                pixivUploadBusy = false;
                console.log('[Pixiv填充] 状态机 -> IDLE (验证码)');
                setTimeout(() => {
                    uploadBtn.textContent = '📤 加载待上传数据';
                    uploadBtn.style.backgroundColor = '#e76f51';
                }, 5000);
                return;
            }
            console.log('[Pixiv填充] 无验证码, 继续流程');

            // 没有验证码不代表页面正常：Pixiv 错误页也可能没有任何表单。
            // 在取任务、注入图片、修改 uploading 状态之前退出，交给检测器恢复页面。
            if (!document.querySelector('input[type="file"]')) {
                console.warn('[Pixiv填充] 投稿页上传框未加载，等待验证码检测器恢复页面');
                uploadBtn.textContent = '⚠️ 投稿页异常，等待恢复';
                uploadBtn.style.backgroundColor = '#e63946';
                pixivUploadBusy = false;
                return;
            }

            // Step 2: 检查后台服务健康状态
            console.log('[Pixiv填充] 🏥 检查后台服务状态...');
            const serverOnline = await checkServerHealth();
            if (!serverOnline) {
                console.log('[Pixiv填充] ❌ 后台服务离线，放弃启动新上传任务');
                updateStatusIndicator(true, getPendingConfirmCount());
                uploadBtn.textContent = '📤 加载待上传数据';
                uploadBtn.style.backgroundColor = '#e76f51';
                pixivUploadBusy = false;
                console.log('[Pixiv填充] ⚪ 状态机 → IDLE（服务离线）');
                return;
            }

            // Step 3: 拉取最新待上传数据
            const resp = await fetchPending('pixiv', 'always');
            console.log(`[Pixiv填充] 🌐 响应: ${resp.status} ${resp.statusText}`);

            if (!resp.ok) {
                throw new Error(`Server 返回错误: ${resp.status} ${resp.statusText}`);
            }

            const respJson = await resp.json();
            if (respJson.code !== 0) {
                console.log(`[Pixiv填充] ℹ️ 无待上传数据 (code=${respJson.code}, message=${respJson.message})`);
                uploadBtn.textContent = '📤 加载待上传数据';
                uploadBtn.style.backgroundColor = '#e76f51';
                pixivUploadBusy = false;
                console.log('[Pixiv填充] ⚪ 状态机 → IDLE（无数据）');
                return;
            }

            const data = respJson.data;
            console.log(`[Pixiv填充] 📦 获取到待上传数据:`);
            console.log(`  uuid      = ${data.uuid}`);
            console.log(`  image_path = ${data.image_path}`);
            console.log(`  pixiv_status  = ${data.pixiv_status}`);
            console.log(`  metadata  = ${data.metadata ? Object.keys(data.metadata).join(', ') : 'null'}`);

            submission = await injectSubmission('pixiv', data, uploadBtn);

            // 填表前二次检查验证码（可能在拉数据期间弹出）
            if (hasCaptcha()) {
                console.warn('[Pixiv填充] ⚠️ 填表前检测到验证码，放弃填充，等待验证码检测器刷新页面');
                uploadBtn.textContent = '⚠️ 有验证码，等待刷新';
                uploadBtn.style.backgroundColor = '#e63946';
                await releaseSubmission('pixiv', submission);
                pixivUploadBusy = false;
                console.log('[Pixiv填充] ⚪ 状态机 → IDLE（验证码中断）');
                return;
            }

            // Step 8: 填充元数据（复用 performFill，它会自动填写标题/标签并存入本地储存）
            if (data.metadata && typeof data.metadata === 'object') {
                const metaStr = JSON.stringify(data.metadata);
                console.log('[Pixiv填充] 📝 开始填充元数据（复用 performFill）...');
                await performFill(metaStr);
            } else {
                console.log('[Pixiv填充] ℹ️ 无元数据，跳过表单填充');
            }

            // Step 9: 查找并自动点击投稿按钮（等待 React 启用按钮）
            console.log('[Pixiv填充] ⏳ 等待 Pixiv 投稿按钮就绪...');
            let submitBtn = null;
            const maxChecks = Math.max(30, submission.uuids.length * 10);
            for (let i = 0; i < maxChecks; i++) {
                await new Promise(resolve => setTimeout(resolve, 500));
                // 每次检查也顺带检查验证码（静默，loop 内避免重复详细日志）
                if (hasCaptcha(true)) {
                    console.warn('[Pixiv填充] ⚠️ 按钮等待期间检测到验证码，放弃等待，等待验证码检测器刷新页面');
                    uploadBtn.textContent = '⚠️ 有验证码，等待刷新';
                    uploadBtn.style.backgroundColor = '#e63946';
                    await releaseSubmission('pixiv', submission);
                    pixivUploadBusy = false;
                    console.log('[Pixiv填充] ⚪ 状态机 → IDLE（验证码中断）');
                    return;
                }
                // Pixiv 投稿按钮特征: data-variant="Primary" + data-full-width="true"
                const candidates = document.querySelectorAll('button[data-variant="Primary"][data-full-width="true"]');
                submitBtn = Array.from(candidates).find(b =>
                    b.textContent.trim() === '投稿' && !b.disabled
                );
                if (submitBtn) {
                    console.log(`[Pixiv填充] ✅ 投稿按钮已就绪（第 ${i + 1} 次检查，${(i + 1) * 0.5}s）`);
                    break;
                }
            }

            if (submitBtn) {
                GM_setValue(KEY_PENDING_UPLOAD, submission);
                console.log(`[Pixiv填充] 🖱️ 自动点击投稿按钮: ${submitBtn.textContent.trim()} disabled=${submitBtn.disabled}`);
                uploadBtn.textContent = '✅ 已提交，等待跳转...';
                uploadBtn.style.backgroundColor = '#2a9d8f';
                submitBtn.click();
                // 保持 BUSY 状态，等页面跳转后自然清除
            } else {
                console.warn('[Pixiv填充] 投稿按钮尚未就绪，等待人工介入');
                document.addEventListener('click', function onManualPost(event) {
                    const button = event.target.closest('button[data-variant="Primary"][data-full-width="true"]');
                    if (!button || button.disabled || button.textContent.trim() !== '投稿') return;
                    document.removeEventListener('click', onManualPost, true);
                    GM_setValue(KEY_PENDING_UPLOAD, submission);
                }, true);
                uploadBtn.textContent = '⚠️ 投稿按钮未就绪';
                uploadBtn.style.backgroundColor = '#e63946';
                // 关键：不重置 BUSY，防止轮询覆盖当前表单
                // pixivUploadBusy 保持 true，只有手动刷新页面才会解除
            }

        } catch (err) {
            console.error('[Pixiv填充] ❌ 加载失败:', err);
            if (submission) {
                uploadBtn.textContent = '⚠️ 已载入图片，请检查表单';
                return;
            }
            uploadBtn.textContent = '📤 加载待上传数据';
            uploadBtn.style.backgroundColor = '#e76f51';
            pixivUploadBusy = false;
            console.log('[Pixiv填充] ⚪ 状态机 → IDLE（异常恢复）');
        }
    }

    uploadBtn.addEventListener('click', loadLatestPending);
    document.body.appendChild(uploadBtn);

    // 自动循环投稿勾选框（实验性，修改 FEATURE_PIXIV_AUTO_LOOP 为 true 启用）
    if (FEATURE_PIXIV_AUTO_LOOP) {
        const pixivLoopBtn = document.createElement('button');
        const updatePixivLoopUI = () => {
            const on = GM_getValue('flag_pixiv_auto_loop', false);
            pixivLoopBtn.textContent = on ? '⏸️ 停止循环投稿' : '▶️ 开始循环投稿';
            pixivLoopBtn.style.backgroundColor = on ? '#2a9d8f' : '#9e9e9e';
            pixivLoopBtn.style.boxShadow = on
                ? '0 4px 12px rgba(42, 157, 143, 0.35)'
                : '0 4px 12px rgba(0,0,0,0.15)';
        };
        Object.assign(pixivLoopBtn.style, {
            position: 'fixed', bottom: '130px', right: '20px', zIndex: '9999',
            padding: '10px 20px', border: 'none', borderRadius: '24px',
            cursor: 'pointer', fontWeight: 'bold', fontSize: '13px',
            color: '#ffffff', transition: 'all 0.3s ease'
        });
        updatePixivLoopUI();
        pixivLoopBtn.onmouseover = () => pixivLoopBtn.style.transform = 'scale(1.05)';
        pixivLoopBtn.onmouseout = () => pixivLoopBtn.style.transform = 'scale(1)';
        pixivLoopBtn.addEventListener('click', () => {
            const current = GM_getValue('flag_pixiv_auto_loop', false);
            GM_setValue('flag_pixiv_auto_loop', !current);
            updatePixivLoopUI();
            console.log(`[Pixiv填充] 🔄 循环投稿: ${!current ? '开启' : '关闭'}`);
        });
        document.body.appendChild(pixivLoopBtn);
        console.log(`[Pixiv填充] 🔄 循环投稿初始状态: ${GM_getValue('flag_pixiv_auto_loop', false) ? '开启' : '关闭'}`);

        // ==================== 循环模式下自动轮询新数据 ====================
        let pixivPollTick = 0;
        const PIXIV_POLL_INTERVAL = 10000; // 10 秒
        console.log(`[Pixiv填充] 🔄 启动循环轮询（间隔 ${PIXIV_POLL_INTERVAL / 1000}s）`);

        // 页面加载后首次检查（延迟 3 秒让页面就绪）
        setTimeout(async () => {
            const loopOn = GM_getValue('flag_pixiv_auto_loop', false);
            console.log(`[Pixiv填充] 🚀 首次轮询检查 | 循环: ${loopOn ? '🟢ON' : '🔴OFF'} | BUSY: ${pixivUploadBusy}`);
            if (!loopOn || pixivUploadBusy) return;
            try {
                const resp = await fetchPending('pixiv');
                if (!resp.ok) { console.warn(`[Pixiv填充] ⚠️ 首次检查异常: ${resp.status}`); return; }
                const json = await resp.json();
                if (json.code !== 0) {
                    console.log('[Pixiv填充] ℹ️ 首次检查：暂无待上传数据');
                    return;
                }
                console.log(`[Pixiv填充] 🎯 首次检查发现数据: uuid=${json.data.uuid}，触发自动投稿...`);
                loadLatestPending();
            } catch (e) { /* 静默 */ }
        }, 3000);

        setInterval(async () => {
            pixivPollTick++;
            const loopOn = GM_getValue('flag_pixiv_auto_loop', false);

            if (pixivPollTick % 6 === 0) {
                const captchaNow = hasCaptcha(true); // 静默查询，避免心跳中重复打详细日志
                console.log(`[Pixiv填充] 💓 轮询心跳 #${pixivPollTick} | 循环: ${loopOn ? '🟢ON' : '🔴OFF'} | BUSY: ${pixivUploadBusy} | 验证码: ${captchaNow ? '⛔有' : '✅无'}`);
            }

            if (!loopOn) return;
            if (pixivUploadBusy) {
                if (pixivPollTick % 6 === 0) console.log('[Pixiv填充] 🔒 轮询跳过：状态机 BUSY');
                return;
            }

            try {
                const resp = await fetchPending('pixiv');
                if (!resp.ok) {
                    console.warn(`[Pixiv填充] ⚠️ 轮询请求异常: ${resp.status}`);
                    return;
                }
                const json = await resp.json();
                if (json.code !== 0) return;
                console.log(`[Pixiv填充] 🎯 轮询发现新数据: uuid=${json.data.uuid}，触发自动投稿...`);
                loadLatestPending();
            } catch (e) { /* 静默 */ }
        }, PIXIV_POLL_INTERVAL);
    }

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

        // 自动勾选「原创作品」
        const originalClicked = clickOptionByTexts(['原创作品', 'オリジナル作品']);
        console.log(`[Pixiv填充] 🎨 原创作品: ${originalClicked ? '已勾选' : '未找到选项'}`);

        if (data.pixiv_tags && Array.isArray(data.pixiv_tags)) {
            let tags = data.pixiv_tags;
            if (tags.length > 10) {
                console.log(`[Pixiv填充] ⚠️ pixiv_tags 超过10个 (${tags.length})，自动截断到前10个`);
                tags = tags.slice(0, 10);
                data.pixiv_tags = tags; // 同步回 data 以便 saveJsonToStorage 保存截断后的标签
            }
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
                for (const tag of tags) {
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

    // 创建页加载完成后：重试待确认 & 初始化状态指示器
    (async function createPageInit() {
        await retryPendingConfirms();
        // 额外做一次健康检查以更新指示器
        const online = await checkServerHealth();
        const pendingCount = getPendingConfirmCount();
        updateStatusIndicator(!online, pendingCount);
    })();

    } // end if (IS_CREATE_PAGE) — Pixiv 投稿页

    // ========== Pixiv 用户首页：确认上传完成 ==========
    if (IS_USER_PAGE) {
    console.log('[联动助手] 👤 检测到 Pixiv 用户首页，检查待确认上传...');

    (async function confirmOnUserPage() {
        // 先重试之前积压的待确认
        await retryPendingConfirms();

        const pending = GM_getValue(KEY_PENDING_UPLOAD, null);
        if (!pending) return;
        const online = await checkServerHealth();
        try {
            if (!online) throw new Error('服务离线');
            await setSubmissionStatus('pixiv', pending, 'uploaded');
        } catch (err) {
            console.warn('[Pixiv填充] 上传确认失败，加入待确认队列', err);
            for (const uuid of pending.uuids || [pending]) addToPendingConfirm(uuid);
            GM_deleteValue(KEY_PENDING_UPLOAD);
            updateStatusIndicator(!online, getPendingConfirmCount());
            return;
        }
        GM_deleteValue(KEY_PENDING_UPLOAD);
        updateStatusIndicator(false, getPendingConfirmCount());
        if (FEATURE_PIXIV_AUTO_LOOP && GM_getValue('flag_pixiv_auto_loop', false)) {
            await new Promise(resolve => setTimeout(resolve, 3000));
            window.location.href = 'https://www.pixiv.net/illustration/create';
        }
    })();

    } // end if (IS_USER_PAGE) — Pixiv 用户首页

    // ========== chichi-pui 模式 ==========
    if (!IS_PIXIV) {
    const IS_CHICHIPUI_UPLOAD = location.pathname.startsWith('/posts/upload');
    const IS_CHICHIPUI_POST = /^\/posts\/[a-f0-9-]+\/?$/.test(location.pathname);
    console.log(`[联动助手] chichi-pui 当前页面: ${IS_CHICHIPUI_UPLOAD ? '投稿页' : IS_CHICHIPUI_POST ? '帖子页' : '其他'}`);

    if (IS_CHICHIPUI_UPLOAD) {

    // ==================== chichi-pui 自动投稿（实验性） ====================
    if (FEATURE_CHICHIPUI_AUTO_POST) {
    console.log('[联动助手] 🧪 chichi-pui 自动投稿功能已启用');

    // chichi-pui 循环开关按钮
    const chichiLoopBtn = document.createElement('button');
    const updateChichiLoopUI = () => {
        const on = GM_getValue('flag_chichi_pui_auto_loop', false);
        chichiLoopBtn.textContent = on ? '⏸️ 停止循环投稿' : '▶️ 开始循环投稿';
        chichiLoopBtn.style.backgroundColor = on ? '#2a9d8f' : '#9e9e9e';
        chichiLoopBtn.style.boxShadow = on
            ? '0 4px 12px rgba(42, 157, 143, 0.35)'
            : '0 4px 12px rgba(0,0,0,0.15)';
    };
    Object.assign(chichiLoopBtn.style, {
        position: 'fixed', bottom: '130px', right: '20px', zIndex: '9999',
        padding: '10px 20px', border: 'none', borderRadius: '24px',
        cursor: 'pointer', fontWeight: 'bold', fontSize: '13px',
        color: '#ffffff', transition: 'all 0.3s ease'
    });
    updateChichiLoopUI();
    chichiLoopBtn.onmouseover = () => chichiLoopBtn.style.transform = 'scale(1.05)';
    chichiLoopBtn.onmouseout = () => chichiLoopBtn.style.transform = 'scale(1)';
    chichiLoopBtn.addEventListener('click', () => {
        const current = GM_getValue('flag_chichi_pui_auto_loop', false);
        GM_setValue('flag_chichi_pui_auto_loop', !current);
        updateChichiLoopUI();
        console.log(`[chichi-pui] 🔄 循环投稿: ${!current ? '开启' : '关闭'}`);
    });
    document.body.appendChild(chichiLoopBtn);
    console.log(`[chichi-pui] 🔄 循环投稿初始状态: ${GM_getValue('flag_chichi_pui_auto_loop', false) ? '开启' : '关闭'}`);

    const chichiAutoBtn = document.createElement('button');
    chichiAutoBtn.textContent = '📤 自动投稿（Server）';
    Object.assign(chichiAutoBtn.style, {
        position: 'fixed',
        bottom: '80px',
        right: '20px',
        zIndex: '9999',
        padding: '12px 24px',
        backgroundColor: '#7c3aed',
        color: '#ffffff',
        border: 'none',
        borderRadius: '24px',
        cursor: 'pointer',
        boxShadow: '0 4px 12px rgba(124, 58, 237, 0.35)',
        fontWeight: 'bold',
        fontSize: '14px',
        transition: 'all 0.3s ease'
    });
    chichiAutoBtn.onmouseover = () => chichiAutoBtn.style.transform = 'scale(1.05)';
    chichiAutoBtn.onmouseout = () => chichiAutoBtn.style.transform = 'scale(1)';

    /** 查找 chichi-pui 投稿按钮 */
    function findSubmitButton() {
        // 优先匹配 type="submit"
        const submitBtn = document.querySelector('button[type="submit"]');
        if (submitBtn) return submitBtn;
        // 回退：匹配文本包含「投稿」
        const allBtns = Array.from(document.querySelectorAll('button'));
        const postBtn = allBtns.find(b => b.textContent.trim().includes('投稿する'));
        if (postBtn) return postBtn;
        // 最后回退：input[type="submit"]
        return document.querySelector('input[type="submit"]');
    }

    let chichiPuiUploadBusy = false;

    async function chichiPuiServerUpload() {
        if (!navigator.locks?.request) {
            console.error('[chichi-pui] 当前浏览器不支持跨标签页互斥锁，已停止自动投稿以避免重复提交');
            chichiAutoBtn.textContent = '⚠️ 浏览器不支持多页互斥';
            return;
        }
        try {
            await navigator.locks.request('chichi-pui-auto-post', { mode: 'exclusive', ifAvailable: true }, async lock => {
                if (!lock) {
                    console.log('[chichi-pui] 🔒 其他标签页正在自动投稿，本页跳过');
                    return;
                }
                await chichiPuiServerUploadLocked();
            });
        } catch (err) {
            console.error('[chichi-pui] 获取跨标签页互斥锁失败:', err);
        }
    }

    async function chichiPuiServerUploadLocked() {
        if (chichiPuiUploadBusy) {
            console.log('[chichi-pui] 🔒 状态机 BUSY，跳过重复触发');
            return;
        }
        chichiPuiUploadBusy = true;
        console.log('[chichi-pui] 🟢 状态机 → BUSY');
        chichiAutoBtn.textContent = '⏳ 加载中...';
        chichiAutoBtn.style.backgroundColor = '#fca311';
        const uploadPageUrl = location.href;
        let submission;
        try {
            // Step 1: 检查服务状态
            console.log('[chichi-pui] 🏥 检查后台服务状态...');
            const serverOnline = await checkServerHealth();
            if (!serverOnline) {
                alert('后台服务离线，无法加载待上传数据。');
                chichiAutoBtn.textContent = '📤 自动投稿（Server）';
                chichiAutoBtn.style.backgroundColor = '#7c3aed';
                chichiPuiUploadBusy = false;
                console.log('[chichi-pui] ⚪ 状态机 → IDLE（服务离线）');
                return;
            }

            // Step 2: 拉取最新待上传数据
            const resp = await fetchPending('chichipui', 'always', true);
            if (!resp.ok) throw new Error(`Server 返回错误: ${resp.status}`);
            const respJson = await resp.json();
            if (respJson.code !== 0) {
                console.log(`[chichi-pui] ℹ️ 无待上传数据 (code=${respJson.code}, message=${respJson.message})`);
                chichiAutoBtn.textContent = '📤 自动投稿（Server）';
                chichiAutoBtn.style.backgroundColor = '#7c3aed';
                chichiPuiUploadBusy = false;
                console.log('[chichi-pui] ⚪ 状态机 → IDLE（无数据，等待轮询）');
                return;
            }
            const data = respJson.data;
            console.log(`[chichi-pui] 📦 获取到: uuid=${data.uuid} metadata=${data.metadata ? '存在' : 'null'}`);

            submission = await injectSubmission('chichipui', data, chichiAutoBtn);

            // Step 6: 填充元数据
            if (data.metadata && typeof data.metadata === 'object') {
                const titleInput = document.getElementById('id_title');
                const promptInput = document.getElementById('id_prompt');

                if (titleInput && data.metadata.japanese_title) {
                    titleInput.value = data.metadata.japanese_title;
                    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
                    console.log(`[chichi-pui] ✅ 标题已填入: ${data.metadata.japanese_title}`);
                }
                if (promptInput) {
                    const ed = data.metadata.english_description || '';
                    const oed = data.metadata.original_english_description || '';
                    const promptText = [ed, oed].filter(Boolean).join('\n\n');
                    promptInput.value = promptText;
                    promptInput.dispatchEvent(new Event('input', { bubbles: true }));
                    console.log(`[chichi-pui] ✅ プロンプト已填入 (english_description + original_english_description)`);
                }

                // 标签
                if (data.metadata.pixiv_tags && Array.isArray(data.metadata.pixiv_tags)) {
                    let tags = data.metadata.pixiv_tags.slice(0, 10);
                    const tagInput = document.querySelector('input[placeholder*="タグを入力"]');
                    if (tagInput) {
                        tagInput.focus();
                        for (const tag of tags) {
                            tagInput.value = tag;
                            tagInput.dispatchEvent(new Event('input', { bubbles: true }));
                            tagInput.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', keyCode: 13, code: 'Enter', which: 13, charCode: 13, bubbles: true }));
                            await new Promise(resolve => setTimeout(resolve, 300));
                        }
                        tagInput.blur();
                        console.log(`[chichi-pui] ✅ ${tags.length} 个标签已填入`);
                    }
                }
                // 年齢制限：按 metadata.age_limit 主动选一次（缺字段即全年齢）
                applyAgeLimit(data.metadata, 'Server 队列');
                // 使ったAI：按 metadata.ai_source 选择，缺字段或无对应项时选「その他」
                applyAiSource(data.metadata, 'Server 队列');
            } else {
                console.log('[chichi-pui] ℹ️ 无元数据，跳过表单填充');
                // 即使没有元数据也主动选一次，避免沿用上一次投稿的年齢制限
                applyAgeLimit(null, 'Server 队列（无元数据）');
                applyAiSource(null, 'Server 队列（无元数据）');
            }

            // 等页面处理完图片，再保存本次投稿记录。
            let submitBtn;
            const maxChecks = Math.max(15, submission.uuids.length * 5);
            for (let i = 0; i < maxChecks; i++) {
                await new Promise(resolve => setTimeout(resolve, 1000));
                submitBtn = findSubmitButton();
                if (submitBtn && !submitBtn.disabled) break;
            }
            const saveSubmission = () => GM_setValue(KEY_PENDING_POST_REDIRECT, JSON.stringify({
                ...submission,
                redirect_target: uploadPageUrl,
                submit_ts: Date.now()
            }));
            if (!submitBtn || submitBtn.disabled) {
                document.addEventListener('click', function onManualPost(event) {
                    const button = findSubmitButton();
                    if (!button || button.disabled || !button.contains(event.target)) return;
                    document.removeEventListener('click', onManualPost, true);
                    saveSubmission();
                }, true);
                chichiAutoBtn.textContent = '⚠️ 投稿按钮未就绪，请手动投稿';
                return;
            }
            // 分组稳定等待已由 latest-pending 完成：每 3 秒检查，连续 3 次无新增页才到这里。
            saveSubmission();
            submitBtn.click();

            // 等待页面跳转，不在此处标记 uploaded（由帖子页完成）
            // 注意：保持 BUSY 状态，直到完成循环后新页面清除
            chichiAutoBtn.textContent = '✅ 已提交，等待跳转...';
            chichiAutoBtn.style.backgroundColor = '#2a9d8f';

        } catch (err) {
            console.error('[chichi-pui] ❌ 自动投稿失败:', err);
            alert('自动投稿失败: ' + err.message);
            if (submission) {
                chichiAutoBtn.textContent = '⚠️ 已载入图片，请检查表单';
                return;
            }
            chichiAutoBtn.textContent = '📤 自动投稿（Server）';
            chichiAutoBtn.style.backgroundColor = '#7c3aed';
            chichiPuiUploadBusy = false;
            console.log('[chichi-pui] ⚪ 状态机 → IDLE（异常恢复）');
        }
    }

    chichiAutoBtn.addEventListener('click', chichiPuiServerUpload);
    document.body.appendChild(chichiAutoBtn);

    // ==================== 循环模式下自动轮询新数据 ====================
    let chichiPollTick = 0;
    const CHICHI_POLL_INTERVAL = 10000; // 10 秒
    console.log(`[chichi-pui] 🔄 启动循环轮询（间隔 ${CHICHI_POLL_INTERVAL / 1000}s）`);

    // 页面加载后首次检查（延迟 3 秒让页面就绪）
    setTimeout(async () => {
        const loopOn = GM_getValue('flag_chichi_pui_auto_loop', false);
        console.log(`[chichi-pui] 🚀 首次轮询检查 | 循环: ${loopOn ? '🟢ON' : '🔴OFF'} | BUSY: ${chichiPuiUploadBusy}`);
        if (!loopOn || chichiPuiUploadBusy) return;
        try {
            const resp = await fetchPending('chichipui', 'never', false);
            if (!resp.ok) {
                console.warn(`[chichi-pui] ⚠️ 首次检查异常: ${resp.status}`);
                return;
            }
            const json = await resp.json();
            if (json.code !== 0) {
                console.log('[chichi-pui] ℹ️ 首次检查：暂无待上传数据');
                return;
            }
            console.log(`[chichi-pui] 🎯 首次检查发现数据: uuid=${json.data.uuid}，触发自动投稿...`);
            chichiPuiServerUpload();
        } catch (e) { /* 静默 */ }
    }, 3000);

    setInterval(async () => {
        chichiPollTick++;
        const loopOn = GM_getValue('flag_chichi_pui_auto_loop', false);

        if (chichiPollTick % 6 === 0) { // 每分钟一次心跳
            console.log(`[chichi-pui] 💓 轮询心跳 #${chichiPollTick} | 循环: ${loopOn ? '🟢ON' : '🔴OFF'} | BUSY: ${chichiPuiUploadBusy}`);
        }

        if (!loopOn) return;
        if (chichiPuiUploadBusy) {
            if (chichiPollTick % 6 === 0) console.log('[chichi-pui] 🔒 轮询跳过：状态机 BUSY');
            return;
        }

        try {
            const resp = await fetchPending('chichipui', 'never', false);
            if (!resp.ok) {
                console.warn(`[chichi-pui] ⚠️ 轮询请求异常: ${resp.status}`);
                return;
            }
            const json = await resp.json();
            if (json.code !== 0) return; // 无数据
            console.log(`[chichi-pui] 🎯 轮询发现新数据: uuid=${json.data.uuid}，触发自动投稿...`);
            chichiPuiServerUpload();
        } catch (e) {
            // 静默，下次轮询重试
        }
    }, CHICHI_POLL_INTERVAL);

    } // end if FEATURE_CHICHIPUI_AUTO_POST

    // ==================== 原有 chichi-pui 手动填充功能 ====================

    function findPromptLabel() {
        const labels = document.querySelectorAll('label.label');
        for (let label of labels) {
            if (label.textContent.trim() === 'プロンプト') {
                return label;
            }
        }
        return null;
    }

    // ===== 年齢制限（age_limit）=====
    // 页面单选框：1=全年齢 / 4=R-15 / 2=R-18 / 3=R-18G
    const AGE_LIMIT_LABELS = { '1': '全年齢', '4': 'R-15', '2': 'R-18', '3': 'R-18G' };

    // 把 JSON 里的 age_limit 归一化成单选框的 value；缺失/无法识别 → 全年齢(1)
    function resolveAgeLimitValue(raw) {
        if (raw === null || raw === undefined) return '1';
        if (typeof raw === 'number') {
            const n = String(raw);
            if (AGE_LIMIT_LABELS[n]) return n;
        }
        const s = String(raw).trim().toLowerCase().replace(/[\s_\-]+/g, '');
        if (!s) return '1';
        if (['1', '2', '3', '4'].includes(s)) return s;
        if (/r18g|18g/.test(s)) return '3';                 // R-18G 必须先判，否则会被 R-18 抢走
        if (/r18|18\+|adult|nsfw|r18a/.test(s)) return '2';
        if (/r15|15\+|mild|slight/.test(s)) return '4';
        if (/全年|全年齢|general|all|safe|none|noage|g$/.test(s)) return '1';
        console.warn(`[联动助手] ⚠️ 无法识别 age_limit 值 "${raw}"，回落全年齢`);
        return '1';
    }

    // 一定要主动点选一次：页面默认勾选的是上一次投稿的结果，不能靠默认值
    function applyAgeLimit(data, source) {
        const pick = (obj) => (obj && typeof obj === 'object')
            ? (obj.age_limit !== undefined ? obj.age_limit : obj.ageLimit)
            : undefined;
        let raw = pick(data);
        // 兼容 { metadata: { age_limit: ... } } 这种封装
        if (raw === undefined && data && typeof data === 'object' && data.metadata) raw = pick(data.metadata);
        const value = resolveAgeLimitValue(raw);

        const radios = Array.from(document.querySelectorAll('input[type="radio"][name="age_limit"]'));
        if (radios.length === 0) {
            console.warn('[联动助手] ⚠️ 页面未找到 name="age_limit" 单选框，跳过年齢制限设置');
            return null;
        }

        const target = radios.find(r => r.value === value)
            || radios.find(r => r.value === '1')
            || radios[0];

        // 先摘掉所有选中态，再点目标项，避免沿用上一次投稿的结果
        radios.forEach(r => { if (r.checked) r.checked = false; });
        target.click();
        if (!target.checked) {
            target.checked = true;
            target.dispatchEvent(new Event('change', { bubbles: true }));
        }
        target.dispatchEvent(new Event('input', { bubbles: true }));

        const label = AGE_LIMIT_LABELS[target.value] || target.value;
        console.log(`[chichi-pui] 🎯 年齢制限已主动选择: ${label} (value=${target.value}, 来源=${source}, age_limit=${raw === undefined ? '缺失' : JSON.stringify(raw)})`);

        const badge = document.getElementById('cp-age-limit-status');
        if (badge) {
            badge.textContent = `🎯 ${label}`;
            badge.style.color = target.value === '1' ? '#2e7d32' : '#c62828';
        }
        return label;
    }

    // ===== 使用したAI（ai_source）=====
    // 页面必填下拉：GPT 系 → ChatGPT，Gemini 系 → Gemini；缺失、无对应项、Seedream → その他。
    const AI_SOURCE_OTHER = 'その他';

    function normalizeAiSource(raw) {
        if (raw === null || raw === undefined) return '';
        return String(raw).trim().toLowerCase().replace(/[\s_\-]+/g, '');
    }

    function resolveAiSourceOption(raw) {
        const value = normalizeAiSource(raw);
        if (!value) return AI_SOURCE_OTHER;
        if (value.includes('seedream')) return AI_SOURCE_OTHER;
        if (value.startsWith('gpt') || value.includes('chatgpt') || value.includes('dall') || value.includes('openai')) return 'ChatGPT';
        if (value.includes('gemini') || value.includes('nanobanana')) return 'Gemini';
        return AI_SOURCE_OTHER;
    }

    function findAiSourceSelect() {
        const selects = Array.from(document.querySelectorAll('select'));
        const labels = Array.from(document.querySelectorAll('label'));
        for (const label of labels) {
            const text = String(label.textContent || '').replace(/\s+/g, '');
            if (!text.includes('使ったAI') && !text.includes('使用したAI')) continue;

            const forId = label.htmlFor || label.getAttribute?.('for');
            const field = forId ? document.getElementById(forId) : null;
            if (field?.tagName === 'SELECT') return field;
            if (field?.querySelector) {
                const nested = field.querySelector('select');
                if (nested) return nested;
            }
            const inLabel = label.querySelector?.('select');
            if (inLabel) return inLabel;
            const nearLabel = label.parentElement?.querySelector?.('select');
            if (nearLabel) return nearLabel;
        }

        // 标签结构变化时的兜底：找同时包含 ChatGPT / Gemini 选项的下拉框。
        const chatGpt = normalizeAiSource('ChatGPT');
        const gemini = normalizeAiSource('Gemini');
        return selects.find(select => {
            const optionLabels = Array.from(select.options || []).map(option => normalizeAiSource(option.textContent));
            return optionLabels.includes(chatGpt) && optionLabels.includes(gemini);
        }) || null;
    }

    function applyAiSource(data, source) {
        const pick = (obj) => (obj && typeof obj === 'object')
            ? (obj.ai_source !== undefined ? obj.ai_source : obj.aiSource)
            : undefined;
        let raw = pick(data);
        if (raw === undefined && data && typeof data === 'object' && data.metadata) raw = pick(data.metadata);
        const desired = resolveAiSourceOption(raw);

        const select = findAiSourceSelect();
        if (!select) {
            console.warn('[chichi-pui] ⚠️ 页面未找到「使ったAI」下拉框，跳过设置');
            return null;
        }

        const wanted = normalizeAiSource(desired);
        const options = Array.from(select.options || []);
        let target = options.find(option => normalizeAiSource(option.textContent) === wanted);
        if (!target && desired !== AI_SOURCE_OTHER) {
            target = options.find(option => normalizeAiSource(option.textContent).includes(wanted));
        }
        if (!target && desired === AI_SOURCE_OTHER) {
            target = options.find(option => {
                const text = normalizeAiSource(option.textContent);
                return text.includes('その他') || text.includes('其他') || text === 'other';
            });
        }
        if (!target) {
            console.warn(`[chichi-pui] ⚠️「使ったAI」中未找到选项「${desired}」，保持页面当前选择`);
            return null;
        }

        select.value = target.value !== undefined ? target.value : target.textContent;
        target.selected = true;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));

        const label = String(target.textContent || '').trim();
        console.log(`[chichi-pui] 🎨 使ったAI 已主动选择: ${label} (ai_source=${raw === undefined ? '缺失' : JSON.stringify(raw)}, 来源=${source})`);
        return label;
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

            // 年齢制限：按 age_limit 主动选一次（缺字段即全年齢）
            applyAgeLimit(data, '剪贴板');
            applyAiSource(data, '剪贴板');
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

            // 年齢制限：按 age_limit 主动选一次（缺字段即全年齢）
            applyAgeLimit(data, 'GM 储存');
            applyAiSource(data, 'GM 储存');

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

        // 年齢制限状态徽标（填充后显示实际选中的档位）
        const ageBadge = document.createElement('span');
        ageBadge.id = 'cp-age-limit-status';
        ageBadge.textContent = '🎯 年齢制限: —';
        ageBadge.title = '填充时依据 JSON 的 age_limit 主动选择：1=全年齢 4=R-15 2=R-18 3=R-18G';
        ageBadge.style.cssText = 'font-size: 12px; color: #999; line-height: 1.5; margin-left: 6px;';
        btnContainer.appendChild(ageBadge);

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

    } // end if (IS_CHICHIPUI_UPLOAD) — chichi-pui 投稿页

    // ========== chichi-pui 帖子页：确认上传 + 自动循环跳回投稿页 ==========
    async function confirmChichiPuiUpload() {
        console.log('[chichi-pui] 🏁 confirmChichiPuiUpload 开始执行');
        const rawRedirect = GM_getValue(KEY_PENDING_POST_REDIRECT, null);
        console.log(`[chichi-pui] 🔑 rawRedirect 值: ${rawRedirect === null ? 'null（无待确认数据）' : rawRedirect.substring(0, 120) + '...'}`);
        if (!rawRedirect) {
            console.log('[联动助手] ℹ️ GM 储存中无回跳数据，跳过确认');
            return;
        }

        let payload;
        try { payload = JSON.parse(rawRedirect); } catch(e) { payload = null; }
        if (!payload || !payload.uuid) {
            console.log('[联动助手] ℹ️ 回跳数据无效，跳过');
            return;
        }

        console.log(`[chichi-pui] 🔍 帖子页确认上传: uuid=${payload.uuid}`);

        // 已到帖子页。回写失败时保留快照，仅重试确认，不再重新投稿。
        try {
            await setSubmissionStatus('chichipui', payload, 'uploaded');
        } catch (err) {
            console.warn('[chichi-pui] 确认失败，30 秒后重试', err);
            if (GM_getValue(KEY_PENDING_POST_REDIRECT, null) === rawRedirect) {
                const retry = JSON.stringify({ ...payload, submit_ts: null });
                GM_setValue(KEY_PENDING_POST_REDIRECT, retry);
                setTimeout(() => {
                    if (GM_getValue(KEY_PENDING_POST_REDIRECT, null) !== retry) return;
                    if (/^\/posts\/[a-f0-9-]+\/?$/.test(location.pathname)) confirmChichiPuiUpload();
                }, 30000);
            }
            return;
        }
        if (GM_getValue(KEY_PENDING_POST_REDIRECT, null) !== rawRedirect) return;
        GM_deleteValue(KEY_PENDING_POST_REDIRECT);

        // 检查循环开关
        const autoLoop = GM_getValue('flag_chichi_pui_auto_loop', false);
        console.log(`[chichi-pui] 🔄 循环投稿开关: ${autoLoop ? '开启' : '关闭'}`);
        if (autoLoop && payload.redirect_target) {
            console.log(`[chichi-pui] 🔄 2秒后跳回投稿页: ${payload.redirect_target}`);
            setTimeout(() => {
                window.location.href = payload.redirect_target;
            }, 2000);
        } else {
            console.log('[chichi-pui] ⏹️ 循环投稿已关闭，停止');
        }
    }

    // 初次加载时检查
    if (IS_CHICHIPUI_POST && FEATURE_CHICHIPUI_AUTO_POST) {
        console.log('[联动助手] 📄 检测到 chichi-pui 帖子页（初次加载），检查是否需要确认上传...');
        confirmChichiPuiUpload();
    }

    // 轮询检测 SPA 导航：chichi-pui 使用客户端路由，提交后 URL 变化但页面不刷新，Tampermonkey 不会重新注入脚本
    let chichiPuiLastPath = location.pathname;
    let pollTickCount = 0;
    console.log(`[联动助手] 🔍 启动 chichi-pui SPA 导航轮询，起始路径: ${chichiPuiLastPath}`);
    setInterval(() => {
        pollTickCount++;
        // 每 10 秒输出一次心跳，证明轮询仍然存活
        if (pollTickCount % 10 === 0) {
            console.log(`[联动助手] 💓 轮询心跳 #${pollTickCount}，当前路径: ${location.pathname}，是否在帖子页: ${/^\/posts\/[a-f0-9-]+\/?$/.test(location.pathname)}`);
        }
        if (location.pathname !== chichiPuiLastPath) {
            const prev = chichiPuiLastPath;
            chichiPuiLastPath = location.pathname;
            console.log(`[联动助手] 🔍 URL 变更: ${prev} → ${location.pathname}`);
            const isPost = /^\/posts\/[a-f0-9-]+\/?$/.test(location.pathname);
            console.log(`[联动助手] 🔍 帖子页匹配: ${isPost}, FEATURE开关: ${FEATURE_CHICHIPUI_AUTO_POST}`);
            if (isPost && FEATURE_CHICHIPUI_AUTO_POST) {
                console.log('[联动助手] 📄 检测到 chichi-pui 帖子页（SPA 导航），检查是否需要确认上传...');
                confirmChichiPuiUpload();
            }
        }
    }, 1000);

    // 超时保护：提交后 15 分钟内未确认则刷新页面重试
    const SUBMIT_TIMEOUT_MS = 15 * 60 * 1000;
    setInterval(() => {
        const raw = GM_getValue(KEY_PENDING_POST_REDIRECT, null);
        if (!raw) return; // 已确认或无关，跳过
        let payload;
        try { payload = JSON.parse(raw); } catch(e) { return; }
        if (!payload.submit_ts) return;
        const elapsed = Date.now() - payload.submit_ts;
        if (elapsed >= SUBMIT_TIMEOUT_MS) {
            console.warn(`[chichi-pui] ⏰ 超时！已提交 ${Math.round(elapsed / 60000)} 分钟仍未确认，刷新页面重试...`);
            GM_deleteValue(KEY_PENDING_POST_REDIRECT);
            window.location.reload();
        }
    }, 30000);

    } // end if (!IS_PIXIV) — chichi-pui 模式

})();
