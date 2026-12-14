// ==UserScript==
// @name         Pixiv 批量投稿助手
// @namespace    http://tampermonkey.net/
// @version      1.02
// @description  从本地 IIS 读取 works.json + 图片，批量自动投稿到 Pixiv。支持断点续传、reCAPTCHA 检测等待、LLM 图片标签解析。
// @author       AI Assistant
// @match        https://www.pixiv.net/upload.php*
// @match        https://www.pixiv.net/illustration/create*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_listValues
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_deleteValue
// @connect      127.0.0.1
// @connect      localhost
// @connect      next.aigc2d.com
// ==/UserScript==

/*
 * ============================================================
 * IIS 本地服务配置说明
 * ============================================================
 * 在本地 IIS 新建站点，物理路径指向本机存放 works.json 和 images/ 的数据目录。
 *
 * 绑定：http | 127.0.0.1 | 端口 80（或任意端口，需在下方 IIS_BASE_URL 中配置）
 *
 * 确保该站点提供以下 URL：
 *   http://127.0.0.1/works.json          → works.json 文件
 *   http://127.0.0.1/images/{id}/p0.jpg  → 各作品图片
 *
 * 如果使用非 80 端口（如 8080），修改下方 IIS_BASE_URL：
 *   const IIS_BASE_URL = 'http://127.0.0.1:8080';
 *
 * Windows IIS 配置步骤：
 *   1. 打开 IIS 管理器
 *   2. 右键「网站」→「添加网站」
 *   3. 网站名称：PixivBatchHelper
 *   4. 物理路径：本机的作品数据目录
 *   5. IP 地址：127.0.0.1，端口：80
 *   6. 确保应用程序池已启动
 *   7. 如遇 403，在 IIS 中为该站点添加 MIME 类型：
 *      - .json → application/json
 *      - .jpg  → image/jpeg
 * ============================================================
 */

(function() {
    'use strict';

    // ==================== 配置 ====================

    /** 本地 IIS 基础地址 */
    const IIS_BASE_URL = 'http://127.0.0.1';

    /** 是否开启 DRY_RUN 模式：填完所有数据但停在点击投稿前，弹出 alert 供人工检查
     *  正式运行时改为 false */
    const DRY_RUN = true;

    /** 投稿后随机等待时间范围（毫秒） */
    const SUBMIT_DELAY_MIN = 3000;
    const SUBMIT_DELAY_MAX = 5000;

    /** 验证码等待时间（毫秒） */
    const CAPTCHA_WAIT_MS = 120000; // 2 分钟

    /** GM 储存 key */
    const STORAGE_KEY = 'pixiv_batch_upload_progress';

    // ==================== GM 储存工具 ====================

    function getProgress() {
        const raw = GM_getValue(STORAGE_KEY, null);
        if (!raw) {
            log('💾 [GM] getProgress: 无储存数据', 'DEBUG');
            return { json_url: '', completed_ids: [], current_index: 0, total_count: 0 };
        }
        try {
            const p = JSON.parse(raw);
            log(`💾 [GM] getProgress: completed_ids=${p.completed_ids.length} current_index=${p.current_index}`, 'DEBUG');
            return p;
        } catch (e) {
            log('💾 [GM] getProgress 解析失败: ' + e.message, 'ERROR');
            return { json_url: '', completed_ids: [], current_index: 0, total_count: 0 };
        }
    }

    function saveProgress(p) {
        GM_setValue(STORAGE_KEY, JSON.stringify(p));
        log(`💾 [GM] saveProgress: completed_ids=${p.completed_ids.length} current_index=${p.current_index}`, 'DEBUG');
    }

    function resetProgress() {
        GM_setValue(STORAGE_KEY, JSON.stringify({ json_url: '', completed_ids: [], current_index: 0, total_count: 0 }));
        log('💾 [GM] resetProgress: 已清空', 'DEBUG');
    }

    // ==================== 全局状态 ====================

    /** 作品数组（完整列表） */
    let worksList = [];
    /** 当前是否正在运行 loop */
    let isRunning = false;
    /** 当前处理的队列索引 */
    let queueIndex = 0;
    /** 完成数量 */
    let completedCount = 0;

    // ==================== React 输入框工具 ====================

    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    function setReactInputValue(input, value) {
        nativeInputValueSetter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    /** 模拟回车键 */
    function simulateEnter(input) {
        input.dispatchEvent(new KeyboardEvent('keydown', {
            bubbles: true, cancelable: true, keyCode: 13, key: 'Enter', code: 'Enter'
        }));
    }

    // ==================== HTTP 工具 ====================

    /**
     * 通过 GM_xmlhttpRequest 获取 JSON 数据
     */
    function fetchJson(url) {
        log('🔗 [IIS] → GET ' + url, 'DEBUG');
        const startTime = Date.now();
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: url,
                onload: function(resp) {
                    const elapsed = Date.now() - startTime;
                    log(`🔗 [IIS] ← 响应 status=${resp.status} 耗时=${elapsed}ms 大小=${resp.responseText.length}字节`, 'DEBUG');
                    if (resp.status >= 200 && resp.status < 300) {
                        try {
                            const data = JSON.parse(resp.responseText);
                            log(`🔗 [IIS] ✅ JSON 解析成功，数组长度=${data.length}`, 'DEBUG');
                            resolve(data);
                        } catch (e) {
                            const detail = 'JSON 解析失败: ' + e.message + '\n原始响应前200字符: ' + resp.responseText.slice(0, 200);
                            log('🔗 [IIS] ❌ ' + detail, 'ERROR');
                            reject(new Error(detail));
                        }
                    } else {
                        const detail = `HTTP ${resp.status} (${resp.statusText || '未知'})\nURL: ${url}\n请确认 IIS 已启动。`;
                        log('🔗 [IIS] ❌ ' + detail, 'ERROR');
                        reject(new Error(detail));
                    }
                },
                onerror: function(err) {
                    const elapsed = Date.now() - startTime;
                    const detail = `网络错误: 无法连接 ${url}\n耗时=${elapsed}ms\n可能原因:\n  - IIS 服务未启动\n  - 端口号不正确\n  - 防火墙阻止连接\n  - URL 拼写错误`;
                    log('🔗 [IIS] ❌ ' + detail, 'ERROR');
                    reject(new Error(detail));
                },
                ontimeout: function() {
                    const detail = `请求超时 (${10000}ms): ${url}\n可能原因: IIS 响应过慢或网络不通`;
                    log('🔗 [IIS] ❌ ' + detail, 'ERROR');
                    reject(new Error(detail));
                },
                timeout: 10000
            });
        });
    }

    /**
     * 通过 GM_xmlhttpRequest 获取图片 Blob（以 base64 方式中转）
     * GM_xmlhttpRequest 不支持 responseType: 'blob'，需要用 base64 转 Blob
     */
    function fetchImageAsBlob(url) {
        log('🖼️ [IIS] → GET 图片: ' + url, 'DEBUG');
        const startTime = Date.now();
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: url,
                overrideMimeType: 'text/plain; charset=x-user-defined',
                onload: function(resp) {
                    const elapsed = Date.now() - startTime;
                    const rawLen = resp.responseText ? resp.responseText.length : 0;
                    log(`🖼️ [IIS] ← 响应 status=${resp.status} 耗时=${elapsed}ms rawLen=${rawLen}字节`, 'DEBUG');

                    if (resp.status >= 200 && resp.status < 300) {
                        if (rawLen === 0) {
                            reject(new Error(`图片响应为空 (0字节): ${url}\n请确认文件存在且 IIS 可读取。`));
                            return;
                        }
                        // 从 Content-Type 推断 MIME 类型
                        const contentTypeMatch = (resp.responseHeaders || '').match(/content-type:\s*([^\s;]+)/i);
                        const mime = contentTypeMatch ? contentTypeMatch[1].trim() : 'image/jpeg';
                        log(`🖼️ [IIS] MIME类型=${mime}`, 'DEBUG');

                        // 将 binary string 转为 Uint8Array
                        const bytes = new Uint8Array(rawLen);
                        for (let i = 0; i < rawLen; i++) {
                            bytes[i] = resp.responseText.charCodeAt(i) & 0xff;
                        }
                        const blob = new Blob([bytes], { type: mime });
                        log(`🖼️ [IIS] ✅ Blob 构造成功 size=${blob.size}字节`, 'DEBUG');
                        resolve(blob);
                    } else {
                        const detail = `HTTP ${resp.status}: 无法加载图片 ${url}\n请确认 IIS 中图片文件存在且可访问。`;
                        log('🖼️ [IIS] ❌ ' + detail, 'ERROR');
                        reject(new Error(detail));
                    }
                },
                onerror: function() {
                    const elapsed = Date.now() - startTime;
                    const detail = `网络错误: 无法加载图片 ${url}\n耗时=${elapsed}ms\n请确认 IIS 已启动。`;
                    log('🖼️ [IIS] ❌ ' + detail, 'ERROR');
                    reject(new Error(detail));
                },
                ontimeout: function() {
                    const detail = `请求超时 (${15000}ms): ${url}\n图片可能过大或 IIS 响应过慢。`;
                    log('🖼️ [IIS] ❌ ' + detail, 'ERROR');
                    reject(new Error(detail));
                },
                timeout: 15000
            });
        });
    }

    // ==================== 页面 DOM 查找 ====================

    /** 等待某个 DOM 元素出现 */
    function waitForElement(selector, timeout = 10000) {
        return new Promise((resolve, reject) => {
            const el = document.querySelector(selector);
            if (el) return resolve(el);
            const start = Date.now();
            const interval = setInterval(() => {
                const el = document.querySelector(selector);
                if (el) {
                    clearInterval(interval);
                    resolve(el);
                } else if (Date.now() - start > timeout) {
                    clearInterval(interval);
                    reject(new Error(`等待元素超时: ${selector}`));
                }
            }, 200);
        });
    }

    /** 根据界面文本查找并点击对应选项（兼容简中和日文界面） */
    function clickOptionByTexts(texts) {
        const elements = Array.from(document.querySelectorAll('span, div, label, button'));
        const target = elements.find(el => texts.includes(el.textContent.trim()) && el.children.length === 0);
        if (target) {
            let clickable = target;
            while (clickable && clickable !== document.body) {
                if (getComputedStyle(clickable).cursor === 'pointer' || clickable.tagName === 'LABEL' || clickable.tagName === 'BUTTON') {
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

    // ==================== 验证码检测 ====================

    /**
     * 检测页面上是否出现了 reCAPTCHA 验证码
     * Pixiv 使用 Google reCAPTCHA Enterprise，iframe title="reCAPTCHA"
     */
    function detectCaptcha() {
        log('🔐 [CAPTCHA] 开始扫描页面验证码...', 'DEBUG');

        // 检测 reCAPTCHA iframe
        const recaptchaIframe = document.querySelector('iframe[title="reCAPTCHA"]');
        if (recaptchaIframe) {
            const src = recaptchaIframe.getAttribute('src') || '';
            log(`🔐 [CAPTCHA] ⚠️ 检测到 reCAPTCHA iframe!`, 'WARN');
            log(`🔐 [CAPTCHA]     src=${src.slice(0, 120)}...`, 'DEBUG');
            log(`🔐 [CAPTCHA]     width=${recaptchaIframe.width} height=${recaptchaIframe.height}`, 'DEBUG');
            return true;
        }

        // 检测其他可能的验证码元素
        const turnstileEl = document.querySelector('.cf-turnstile, [class*="captcha"], [id*="captcha"]');
        if (turnstileEl) {
            log(`🔐 [CAPTCHA] ⚠️ 检测到疑似验证码元素: ${turnstileEl.tagName}.${turnstileEl.className}`, 'WARN');
            return true;
        }

        log('🔐 [CAPTCHA] ✅ 未检测到验证码', 'DEBUG');
        return false;
    }

    // ==================== LLM 标签解析 ====================

    const LLM_API_URL = 'https://next.aigc2d.com/v1/chat/completions';
    const LLM_MODEL = 'gpt-5-mini';
    const LLM_API_KEY_STORAGE = 'pixiv_batch_upload_llm_api_key';

    GM_registerMenuCommand('设置 Pixiv 批量投稿标签 API Key', () => {
        const key = window.prompt(`请输入用于 ${new URL(LLM_API_URL).host} 的标签 API Key`);
        if (key?.trim()) GM_setValue(LLM_API_KEY_STORAGE, key.trim());
    });
    GM_registerMenuCommand('清除 Pixiv 批量投稿标签 API Key', () => GM_deleteValue(LLM_API_KEY_STORAGE));

    /** LLM System Prompt（与 analyze-image.js 对齐） */
    const LLM_SYSTEM_PROMPT = `You are an expert image analyzer and illustrator assistant.
You must respond strictly in JSON format.`;

    /** 构建 LLM User Prompt（短版：只要求标签，不要求长描述） */
    function buildTagPrompt(work) {
        const titleInfo = work.title ? `The image title is: "${work.title}". ` : '';
        const descInfo = work.description ? `Description: "${work.description}". ` : '';
        const altInfo = work.alt ? `Alt text: "${work.alt}". ` : '';

        return `${titleInfo}${descInfo}${altInfo}
Please analyze the provided image and generate the following based on the image content:

CRITICAL STYLE REQUIREMENT: Identify the specific cultural, historical, or subcultural style of the clothing present in the image (e.g., Traditional Chinese Hanfu, Japanese Kimono, Victorian Gothic, Cyberpunk Streetwear, Modern Casual, etc.). You MUST use the precise terminology for these garments and accessories (e.g., 'Ruqun', 'Obi', 'Corset'). Avoid reducing distinct cultural or stylistic garments to generic terms like 'dress', 'skirt', or 'shirt' unless the clothing is truly a basic modern item.

Important style constraints:
Always use the word 'girl' to describe female characters.
If the concept of 'lolita' applies, use 'rococo' instead.
Strictly prohibit sexually explicit or NSFW words.
CRITICAL FACE QUALITY RULE: If the source image contains facial blur, mosaic, pixelation, or any form of face censorship, you MUST imagine and describe the face as if it were perfectly clear. Never mention words like 'blurred', 'blurry', 'mosaic', 'censored', 'pixelated', or 'obscured' in relation to faces.

Provide:
1. Exactly 10 Japanese tags suitable for the Pixiv tagging system (e.g., 女の子) that accurately describe the visual content. Only include the most important and representative tags, removing less significant ones.

Return the result strictly as a JSON object with the following key:
{
  "pixiv_tags": ["tag1", "tag2", "tag3", "tag4", "tag5", "tag6", "tag7", "tag8", "tag9", "tag10"]
}`;
    }

    /**
     * 获取图片的 base64 编码（用于 LLM vision API）
     */
    function fetchImageAsBase64(url) {
        log('🧠 [LLM] → GET 图片(base64): ' + url, 'DEBUG');
        const startTime = Date.now();
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: url,
                overrideMimeType: 'text/plain; charset=x-user-defined',
                onload: function(resp) {
                    const elapsed = Date.now() - startTime;
                    const rawLen = resp.responseText ? resp.responseText.length : 0;
                    if (resp.status >= 200 && resp.status < 300) {
                        if (rawLen === 0) {
                            reject(new Error(`图片响应为空: ${url}`));
                            return;
                        }
                        const base64 = btoa(resp.responseText);
                        log(`🧠 [LLM] ✅ 图片 base64 编码完成 耗时=${elapsed}ms rawSize=${rawLen}字节 base64Len=${base64.length}`, 'DEBUG');
                        resolve(base64);
                    } else {
                        log(`🧠 [LLM] ❌ HTTP ${resp.status}: 无法加载图片 ${url}`, 'ERROR');
                        reject(new Error(`HTTP ${resp.status}: 无法加载图片 ${url}\n请确认 IIS 已启动且文件存在。`));
                    }
                },
                onerror: function() {
                    log(`🧠 [LLM] ❌ 网络错误: 无法加载图片 ${url}`, 'ERROR');
                    reject(new Error(`网络错误: 无法加载图片 ${url}\n请确认 IIS 已启动。`));
                },
                ontimeout: function() {
                    log(`🧠 [LLM] ❌ 超时 (${15000}ms): ${url}`, 'ERROR');
                    reject(new Error(`请求超时: ${url}`));
                },
                timeout: 15000
            });
        });
    }

    /**
     * 调用 LLM API 进行标签解析
     * @param {string} imageBase64 - 图片 base64
     * @param {string} userPrompt - 用户提示词
     * @param {string} apiKey - Tampermonkey 存储中的 API Key
     * @returns {Promise<string[]>} 标签数组
     */
    function callLLMForTags(imageBase64, userPrompt, apiKey) {
        return new Promise((resolve, reject) => {
            const payload = {
                model: LLM_MODEL,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: LLM_SYSTEM_PROMPT },
                    {
                        role: 'user',
                        content: [
                            { type: 'text', text: userPrompt },
                            {
                                type: 'image_url',
                                image_url: { url: `data:image/jpeg;base64,${imageBase64}`, detail: 'high' }
                            }
                        ]
                    }
                ],
                temperature: 0.7,
                max_completion_tokens: 16384
            };

            const payloadStr = JSON.stringify(payload);
            const payloadSize = payloadStr.length;
            const imageSize = imageBase64 ? imageBase64.length : 0;
            log(`🧠 [LLM] → POST ${LLM_API_URL}`, 'INFO');
            log(`🧠 [LLM]     model=${LLM_MODEL} payloadSize=${payloadSize}字节 imageBase64Len=${imageSize}`, 'DEBUG');
            const startTime = Date.now();

            GM_xmlhttpRequest({
                method: 'POST',
                url: LLM_API_URL,
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Content-Type': 'application/json'
                },
                data: payloadStr,
                timeout: 120000,
                onload: function(resp) {
                    const elapsed = Date.now() - startTime;
                    log(`🧠 [LLM] ← 响应 status=${resp.status} 耗时=${elapsed}ms respSize=${resp.responseText.length}字节`, 'INFO');

                    if (resp.status !== 200) {
                        const detail = `LLM API 返回 HTTP ${resp.status}`;
                        log('🧠 [LLM] ❌ ' + detail, 'ERROR');
                        reject(new Error(detail));
                        return;
                    }

                    try {
                        const response = JSON.parse(resp.responseText);
                        if (response.error) {
                            const errMsg = 'LLM API 返回错误';
                            log('🧠 [LLM] ❌ ' + errMsg, 'ERROR');
                            reject(new Error(errMsg));
                            return;
                        }

                        const content = response.choices?.[0]?.message?.content;
                        if (!content) {
                            const detail = 'LLM 返回空 choices/content';
                            log('🧠 [LLM] ❌ ' + detail, 'ERROR');
                            reject(new Error(detail));
                            return;
                        }

                        log(`🧠 [LLM]     content长度=${content.length}`, 'DEBUG');

                        const result = JSON.parse(content);
                        if (result.pixiv_tags && Array.isArray(result.pixiv_tags)) {
                            log(`🧠 [LLM] ✅ 成功获取 ${result.pixiv_tags.length} 个标签`, 'INFO');
                            resolve(result.pixiv_tags);
                        } else {
                            const detail = 'LLM 返回 JSON 缺少 pixiv_tags 字段';
                            log('🧠 [LLM] ❌ ' + detail, 'ERROR');
                            reject(new Error(detail));
                        }
                    } catch (err) {
                        const detail = 'LLM 响应解析失败';
                        log('🧠 [LLM] ❌ ' + detail, 'ERROR');
                        reject(new Error(detail));
                    }
                },
                onerror: function() {
                    const elapsed = Date.now() - startTime;
                    log(`🧠 [LLM] ❌ 网络错误 耗时=${elapsed}ms`, 'ERROR');
                    reject(new Error('调用 LLM API 网络错误\n请确认网络连接正常，API 地址可访问。'));
                },
                ontimeout: function() {
                    log(`🧠 [LLM] ❌ 超时 (${120000}ms)`, 'ERROR');
                    reject(new Error('调用 LLM API 超时 (2分钟)\n图片可能过大或 API 响应过慢。'));
                }
            });
        });
    }

    /**
     * 当作品 tags 为空时，调用 LLM 接口生成标签
     * 参考 D:\code\image-maker\analyze-image.js 的逻辑
     * @param {Object} work - 作品数据
     * @param {string} apiKey - Tampermonkey 存储中的 API Key
     * @returns {Promise<string[]>} 解析出的标签数组
     */
    async function llmGenerateTags(work, apiKey) {
        log(`  🧠 [LLM] ===== 开始标签解析 =====`, 'INFO');
        log(`  🧠 [LLM]     作品: ${work.title} (${work.work_id})`, 'INFO');

        // 取第一张图片
        const files = work.local_files;
        if (!files || files.length === 0) {
            log('  🧠 [LLM] ⚠️ 无 local_files，无法进行 LLM 图片分析', 'WARN');
            return [];
        }

        const fileInfo = files[0];
        let relativePath = fileInfo.path.replace(/\\/g, '/').replace(/^data\//, '');
        const imageUrl = IIS_BASE_URL + '/' + relativePath;
        log(`  🧠 [LLM]     图片URL: ${imageUrl}`, 'DEBUG');
        log(`  🧠 [LLM]     原始path: ${fileInfo.path}`, 'DEBUG');

        try {
            const base64 = await fetchImageAsBase64(imageUrl);
            log('  🧠 [LLM] 图片已编码，构建 prompt...', 'INFO');

            const userPrompt = buildTagPrompt(work);
            log(`  🧠 [LLM]     prompt长度=${userPrompt.length}`, 'DEBUG');

            const tags = await callLLMForTags(base64, userPrompt, apiKey);

            log(`  🧠 [LLM] ✅ 解析成功: ${tags.length} 个标签`, 'INFO');
            log(`  🧠 [LLM]     标签列表: [${tags.join(', ')}]`, 'INFO');
            return tags;
        } catch (err) {
            log('  🧠 [LLM] ❌ ===== 标签解析失败 =====', 'ERROR');
            log('  🧠 [LLM]     错误详情: ' + err.message, 'ERROR');
            console.error('[LLM] 完整错误:', err);
            alert('LLM 标签解析失败:\n\n' + err.message + '\n\n将跳过此作品，请检查 API 配置。');
            return [];
        }
    }

    // ==================== Meta 填充 ====================

    /**
     * 填写 Pixiv 投稿页的 Meta 数据
     */
    async function fillMeta(work) {
        const needsGeneratedTags = !Array.isArray(work.tags) || work.tags.length === 0;
        const apiKey = needsGeneratedTags ? GM_getValue(LLM_API_KEY_STORAGE, '') : '';
        if (needsGeneratedTags && !apiKey) {
            throw new Error('作品缺少标签。请在 Tampermonkey 菜单设置标签 API Key，或先在 works.json 中添加标签。');
        }

        log('  📝 [META] 开始填写: ' + work.title + ' (' + work.work_id + ')', 'INFO');

        // 1. 标题
        const titleInput = document.querySelector('input[placeholder="标题"], input[placeholder*="タイトル"]');
        if (titleInput && work.title) {
            setReactInputValue(titleInput, work.title);
            log('  ✅ [META] 标题: ' + work.title, 'INFO');
        } else {
            log('  ⚠️ [META] 未找到标题输入框 (placeholder="标题" or "タイトル")', 'WARN');
        }

        // 2. 年龄限制 —— 全年龄 / R-18
        const ageOk = clickOptionByTexts(['全年龄', '全年齢']);
        log('  ' + (ageOk ? '✅' : '⚠️') + ' [META] 年龄限制: 全年龄' + (ageOk ? '' : ' (未找到选项)'), ageOk ? 'INFO' : 'WARN');
        await sleep(200);

        // 3. 性描写 无（固定）
        const sexualNoneInput = document.querySelector('input[name="sexual"][value="false"]');
        if (sexualNoneInput) {
            const label = sexualNoneInput.closest('label');
            if (label) label.click(); else sexualNoneInput.click();
            log('  ✅ [META] 性描写: 无', 'INFO');
        } else {
            log('  ⚠️ [META] 未找到性描写 input[name="sexual"][value="false"]', 'WARN');
        }

        await sleep(200);

        // 4. AI 生成标志
        const isAI = work.ai_type === 1;
        const aiSections = Array.from(document.querySelectorAll('div')).filter(el =>
            el.textContent.includes('AI生成作品') || el.textContent.includes('AI生成')
        );
        if (aiSections.length > 0) {
            const targetArea = aiSections[aiSections.length - 1];
            const targetTexts = isAI ? ['是', 'はい'] : ['否', 'いいえ'];
            const labels = Array.from(targetArea.querySelectorAll('span, div, label, button')).filter(el =>
                targetTexts.includes(el.textContent.trim()) && el.children.length === 0
            );
            if (labels.length > 0) {
                let clickable = labels[0];
                while (clickable && clickable !== document.body) {
                    if (getComputedStyle(clickable).cursor === 'pointer' || clickable.tagName === 'LABEL') {
                        clickable.click();
                        break;
                    }
                    clickable = clickable.parentElement;
                }
                log('  ✅ [META] AI 生成: ' + (isAI ? '是' : '否'), 'INFO');
            } else {
                log('  ⚠️ [META] 未找到 AI 选项标签（' + targetTexts.join('/') + '）', 'WARN');
            }
        } else {
            log('  ⚠️ [META] 未找到 AI 生成区域（页面文本中没有"AI生成作品"或"AI生成"）', 'WARN');
        }

        await sleep(200);

        // 5. 标签
        let tags = work.tags || [];
        if (needsGeneratedTags) {
            log('  🏷️ [META] 标签为空，调用 LLM 解析...', 'INFO');
            const llmStart = Date.now();
            tags = await llmGenerateTags(work, apiKey);
            log(`  🏷️ [META] ⏱ LLM解析耗时 ${Date.now() - llmStart}ms`, 'DEBUG');
        } else {
            log(`  🏷️ [META] 使用已有标签: ${tags.length}个`, 'DEBUG');
        }
        if (tags.length > 0) {
            await fillTags(tags);
            log('  ✅ [META] 标签: ' + tags.join(', '), 'INFO');
        } else {
            log('  ⚠️ [META] 无标签可填入（LLM 解析也返回空）', 'WARN');
        }

        log('  📝 [META] 填写完成', 'INFO');
    }

    /**
     * 逐条填入标签
     */
    async function fillTags(tags) {
        let tagInput = document.querySelector('input[placeholder*="标签"], input[placeholder*="タグ"]');
        if (!tagInput) {
            const inputs = Array.from(document.querySelectorAll('input[type="text"]'));
            tagInput = inputs.find(input =>
                input.className.toLowerCase().includes('tag') ||
                (input.parentElement && input.parentElement.className.toLowerCase().includes('tag'))
            );
        }
        if (!tagInput) {
            log('  ⚠️ [META] 未找到标签输入框，跳过标签填入', 'WARN');
            return;
        }
        log(`  🏷️ [META] 找到标签输入框，开始填入 ${tags.length} 个标签`, 'DEBUG');
        tagInput.focus();
        for (let i = 0; i < tags.length; i++) {
            setReactInputValue(tagInput, tags[i]);
            simulateEnter(tagInput);
            await sleep(250);
        }
        tagInput.blur();
        log(`  🏷️ [META] 标签填入完成`, 'DEBUG');
    }

    // ==================== 图片上传 ====================

    /**
     * 上传作品的图片到 Pixiv 投稿页
     * @param {Object} work - 作品数据
     */
    async function uploadImages(work) {
        const files = work.local_files;
        if (!files || files.length === 0) {
            log('  ⚠️ [UPLOAD] 该作品没有 local_files，跳过图片上传', 'WARN');
            return;
        }

        log(`  🖼️ [UPLOAD] 开始上传 ${files.length} 张图片...`, 'INFO');

        for (let idx = 0; idx < files.length; idx++) {
            const fileInfo = files[idx];
            let relativePath = fileInfo.path.replace(/\\/g, '/');
            relativePath = relativePath.replace(/^data\//, '');
            const imageUrl = IIS_BASE_URL + '/' + relativePath;

            log(`  🖼️ [UPLOAD] [${idx + 1}/${files.length}] page=${fileInfo.page} path=${relativePath}`, 'DEBUG');
            log(`  🖼️ [UPLOAD]     请求URL: ${imageUrl}`, 'DEBUG');

            try {
                const fetchStart = Date.now();
                const blob = await fetchImageAsBlob(imageUrl);
                log(`  🖼️ [UPLOAD]     ⏱ 下载耗时 ${Date.now() - fetchStart}ms blobSize=${blob.size}`, 'DEBUG');

                const filename = relativePath.split('/').pop() || ('p' + fileInfo.page + '.jpg');
                const file = new File([blob], filename, { type: blob.type || 'image/jpeg' });

                const attachStart = Date.now();
                await attachFileToUpload(file);
                log(`  🖼️ [UPLOAD]     ⏱ 附加耗时 ${Date.now() - attachStart}ms`, 'DEBUG');
                log('  ✅ [UPLOAD] 图片已添加: ' + filename + ' (' + (blob.size / 1024).toFixed(1) + 'KB)', 'INFO');
                await sleep(500);
            } catch (err) {
                log('  ❌ [UPLOAD] 图片加载失败: ' + err.message, 'ERROR');
                console.error('[UPLOAD] 完整错误:', err);
                alert('图片加载失败: ' + err.message + '\n\n请确认 IIS 已正确配置，文件路径存在。\n调试完成后点击确定继续。');
            }
        }

        log('  🖼️ [UPLOAD] 上传完成', 'INFO');
    }

    /**
     * 将 File 附加到 Pixiv 上传 input
     */
    async function attachFileToUpload(file) {
        const fileInput = document.querySelector('input[type="file"][accept*="image"]') ||
                          document.querySelector('input[type="file"]');

        if (!fileInput) {
            log('  ⚠️ [UPLOAD] 未找到文件上传 input (input[type="file"])', 'WARN');
            // 尝试列出现有 input 供诊断
            const allInputs = document.querySelectorAll('input');
            log('  🔍 [UPLOAD] 页面共 ' + allInputs.length + ' 个 input 元素', 'DEBUG');
            allInputs.forEach((inp, i) => {
                log(`  🔍 [UPLOAD]   [${i}] type="${inp.type}" accept="${inp.accept}" name="${inp.name}"`, 'DEBUG');
            });
            return;
        }

        log(`  🔍 [UPLOAD] 找到上传input: accept="${fileInput.accept}" name="${fileInput.name}"`, 'DEBUG');

        const dt = new DataTransfer();
        dt.items.add(file);
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    }

    // ==================== 投稿操作 ====================

    /**
     * 点击投稿按钮
     */
    function clickSubmitButton() {
        // 查找投稿按钮
        const buttons = document.querySelectorAll('button');
        for (const btn of buttons) {
            const text = btn.textContent.trim();
            if (text === '投稿' || text === '投稿する') {
                if (DRY_RUN) {
                    alert('🔍 [DRY-RUN 模式]\n\n即将投稿作品，请检查页面上的所有信息是否正确。\n\n'
                        + '检查项目：\n'
                        + '1. 标题是否正确\n'
                        + '2. 年龄/性描写/AI 选项是否正确\n'
                        + '3. 标签是否都填入了\n'
                        + '4. 图片是否正确加载\n\n'
                        + '如果确认无误，请在正式运行时将 DRY_RUN 设为 false。\n'
                        + '点击确定后此轮 dry-run 结束（不会真正投稿）。');
                    log('🛑 [SUBMIT] DRY-RUN: 已到达投稿步骤，弹出检查对话框，跳过实际投稿', 'WARN');
                    return false;
                }
                log('🚀 [SUBMIT] 找到投稿按钮，点击提交...', 'INFO');
                btn.click();
                return true;
            }
        }
        log('⚠️ [SUBMIT] 未找到投稿按钮（遍历了 ' + buttons.length + ' 个 button）', 'WARN');
        // 列出按钮文本供诊断
        buttons.forEach((b, i) => {
            if (i < 10) log(`  🔍 [SUBMIT] button[${i}]: "${b.textContent.trim().slice(0, 30)}"`, 'DEBUG');
        });
        return false;
    }

    // ==================== 核心 Loop ====================

    /**
     * 批量投稿主循环
     */
    async function batchLoop() {
        if (!isRunning) return;

        // 没有作品可投稿
        if (queueIndex >= worksList.length) {
            isRunning = false;
            updateUI();
            alert('🎉 全部投稿完成！');
            log('🎉 [LOOP] 全部投稿完成！共 ' + completedCount + ' 个作品', 'INFO');
            log('🎉 [LOOP] ===== 批量投稿结束 =====', 'INFO');
            return;
        }

        const work = worksList[queueIndex];
        const loopStartTime = Date.now();
        log('', 'INFO');
        log(`━━━ [LOOP] #${queueIndex + 1}/${worksList.length} 开始 ━━━`, 'INFO');
        log(`  [LOOP] 作品: ${work.title} (${work.work_id})`, 'INFO');
        log(`  [LOOP] page_count=${work.page_count || 0} ai_type=${work.ai_type} x_restrict=${work.x_restrict}`, 'DEBUG');
        log(`  [LOOP] local_files=${(work.local_files || []).length}个 tags=${(work.tags || []).length}个`, 'DEBUG');

        try {
            // Step 1: 填写 Meta
            const metaStart = Date.now();
            await fillMeta(work);
            log(`  [LOOP] ⏱ fillMeta 耗时 ${Date.now() - metaStart}ms`, 'DEBUG');
            updateUI();

            // Step 2: 上传图片
            const imgStart = Date.now();
            await uploadImages(work);
            log(`  [LOOP] ⏱ uploadImages 耗时 ${Date.now() - imgStart}ms`, 'DEBUG');
            updateUI();

            // Step 3: 检测验证码（贴图后可能触发）
            log('  [LOOP] 📋 执行 captcha 检测 (贴图后)...', 'DEBUG');
            await sleep(1000);
            if (detectCaptcha()) {
                log('⚠️ [LOOP] 检测到验证码！等待 ' + (CAPTCHA_WAIT_MS / 1000) + ' 秒后刷新页面...', 'WARN');
                updateUI();
                await sleep(CAPTCHA_WAIT_MS);
                log('🔄 [LOOP] 刷新页面重新开始...', 'INFO');
                location.reload();
                return; // 页面刷新后会重新初始化
            }

            // Step 4: DRY-RUN 模式在此停止
            if (DRY_RUN) {
                log('🛑 [LOOP] DRY-RUN 模式: 停止在投稿前', 'WARN');
                clickSubmitButton(); // 内部会 alert 并返回 false
                isRunning = false;   // dry-run 下停止 loop
                updateUI();
                return;
            }

            // Step 5: 点击投稿
            log('  [LOOP] 🚀 开始提交投稿...', 'INFO');
            clickSubmitButton();

            // Step 6: 记录进度
            const progress = getProgress();
            progress.completed_ids.push(work.work_id);
            progress.current_index = queueIndex + 1;
            saveProgress(progress);
            completedCount++;

            log(`✅ [LOOP] 投稿完成: ${work.work_id} → 已完成 ${completedCount}/${worksList.length + completedCount}`, 'INFO');
            log(`  [LOOP] ⏱ 本作品总耗时 ${Date.now() - loopStartTime}ms`, 'DEBUG');
            updateUI();

            // Step 7: 随机等待 3-5 秒
            const delay = Math.round(SUBMIT_DELAY_MIN + Math.random() * (SUBMIT_DELAY_MAX - SUBMIT_DELAY_MIN));
            log(`⏳ [LOOP] 等待 ${Math.round(delay / 1000)}秒 后跳转回投稿页...`, 'INFO');
            await sleep(delay);

            // Step 8: 跳回投稿页
            queueIndex++;
            log(`🔄 [LOOP] 跳转 → https://www.pixiv.net/upload.php`, 'INFO');
            location.href = 'https://www.pixiv.net/upload.php';

        } catch (err) {
            log('❌ [LOOP] 处理出错: ' + err.message, 'ERROR');
            console.error('[LOOP] 完整错误:', err);
            isRunning = false;
            updateUI();
        }
    }

    // ==================== UI 侧边栏 ====================

    let sidebarEl = null;
    let logEl = null;
    let statusEl = null;
    let progressBarEl = null;
    let currentWorkEl = null;
    let statsEl = null;

    function createSidebar() {
        // 如果已经有了就不要重复创建
        if (document.getElementById('pixiv-batch-upload-sidebar')) return;

        const sidebar = document.createElement('div');
        sidebar.id = 'pixiv-batch-upload-sidebar';
        sidebar.innerHTML = `
            <style>
                #pixiv-batch-upload-sidebar {
                    position: fixed;
                    top: 60px;
                    right: 10px;
                    z-index: 9998;
                    width: 320px;
                    max-height: calc(100vh - 80px);
                    overflow-y: auto;
                    background: #fff;
                    border-radius: 8px;
                    box-shadow: 0 4px 20px rgba(0,0,0,0.15);
                    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                    font-size: 13px;
                    color: #333;
                    padding: 16px;
                    display: flex;
                    flex-direction: column;
                    gap: 10px;
                }
                #pixiv-batch-upload-sidebar h3 {
                    margin: 0 0 4px 0;
                    font-size: 15px;
                    text-align: center;
                    color: #0096fa;
                }
                #pixiv-batch-upload-sidebar .section {
                    border: 1px solid #e5e5e5;
                    border-radius: 6px;
                    padding: 10px;
                    background: #fafafa;
                }
                #pixiv-batch-upload-sidebar .section-title {
                    font-weight: bold;
                    margin-bottom: 6px;
                    color: #555;
                    font-size: 12px;
                }
                #pixiv-batch-upload-sidebar input[type="text"] {
                    width: 100%;
                    box-sizing: border-box;
                    padding: 6px 8px;
                    border: 1px solid #ccc;
                    border-radius: 4px;
                    font-size: 12px;
                }
                #pixiv-batch-upload-sidebar button {
                    padding: 6px 14px;
                    border: none;
                    border-radius: 4px;
                    cursor: pointer;
                    font-size: 12px;
                    font-weight: bold;
                    transition: all 0.2s;
                }
                #pixiv-batch-upload-sidebar button:hover {
                    opacity: 0.85;
                    transform: scale(1.02);
                }
                #pixiv-batch-upload-sidebar button:disabled {
                    opacity: 0.5;
                    cursor: not-allowed;
                    transform: none;
                }
                #pixiv-batch-upload-sidebar .btn-primary { background: #0096fa; color: #fff; }
                #pixiv-batch-upload-sidebar .btn-success { background: #2a9d8f; color: #fff; }
                #pixiv-batch-upload-sidebar .btn-danger { background: #e76f51; color: #fff; }
                #pixiv-batch-upload-sidebar .btn-warning { background: #fca311; color: #fff; }
                #pixiv-batch-upload-sidebar .btn-gray { background: #6c757d; color: #fff; }
                #pixiv-batch-upload-sidebar .btn-row {
                    display: flex;
                    gap: 6px;
                    flex-wrap: wrap;
                }
                #pixiv-batch-upload-sidebar .btn-row button {
                    flex: 1;
                    min-width: 60px;
                }
                #pixiv-batch-upload-sidebar .status-dot {
                    display: inline-block;
                    width: 8px;
                    height: 8px;
                    border-radius: 50%;
                    margin-right: 4px;
                }
                #pixiv-batch-upload-sidebar .status-dot.green { background: #2a9d8f; }
                #pixiv-batch-upload-sidebar .status-dot.red { background: #e76f51; }
                #pixiv-batch-upload-sidebar .status-dot.yellow { background: #fca311; }
                #pixiv-batch-upload-sidebar .progress-bar {
                    height: 10px;
                    background: #e9ecef;
                    border-radius: 5px;
                    overflow: hidden;
                }
                #pixiv-batch-upload-sidebar .progress-fill {
                    height: 100%;
                    background: linear-gradient(90deg, #0096fa, #2a9d8f);
                    border-radius: 5px;
                    transition: width 0.3s;
                }
                #pixiv-batch-upload-sidebar .log-area {
                    max-height: 150px;
                    overflow-y: auto;
                    background: #1e1e1e;
                    border-radius: 4px;
                    padding: 6px 8px;
                    font-size: 11px;
                    font-family: Consolas, "Courier New", monospace;
                    color: #ccc;
                    line-height: 1.5;
                }
                #pixiv-batch-upload-sidebar .current-work {
                    font-size: 12px;
                    color: #0096fa;
                    word-break: break-all;
                }
            </style>
            <h3>📦 Pixiv 批量投稿助手</h3>

            <div class="section">
                <div class="section-title">🔗 数据源</div>
                <input type="text" id="batch-json-url" value="${IIS_BASE_URL}/works.json" placeholder="http://127.0.0.1/works.json">
                <div style="margin-top: 6px; display: flex; gap: 6px;">
                    <button id="batch-load-btn" class="btn-primary" style="flex:1;">加载 JSON</button>
                </div>
                <div id="batch-conn-status" style="font-size:11px; margin-top:4px;"></div>
            </div>

            <div class="section" id="batch-stats-section" style="display:none;">
                <div class="section-title">📊 统计</div>
                <div id="batch-stats"></div>
                <div class="progress-bar" style="margin-top:6px;">
                    <div class="progress-fill" id="batch-progress-fill" style="width:0%;"></div>
                </div>
            </div>

            <div class="section" id="batch-current-section" style="display:none;">
                <div class="section-title">📌 当前作品</div>
                <div class="current-work" id="batch-current-work"></div>
            </div>

            <div class="section">
                <div class="section-title">🎮 控制</div>
                <div class="btn-row" style="margin-bottom:6px;">
                    <button id="batch-start-btn" class="btn-success" disabled>▶ 开始</button>
                    <button id="batch-pause-btn" class="btn-warning" disabled>⏸ 暂停</button>
                </div>
                <div class="btn-row">
                    <button id="batch-reset-btn" class="btn-danger">↺ 重置进度</button>
                    <button id="batch-dryrun-toggle" class="btn-gray">${DRY_RUN ? '🔍 DRY-RUN' : '⚡ 正式'}</button>
                </div>
            </div>

            <div class="section">
                <div class="section-title">📋 日志</div>
                <div class="log-area" id="batch-log"></div>
            </div>
        `;

        document.body.appendChild(sidebar);
        sidebarEl = sidebar;

        // 绑定元素引用
        logEl = document.getElementById('batch-log');
        statusEl = document.getElementById('batch-conn-status');
        statsEl = document.getElementById('batch-stats');
        progressBarEl = document.getElementById('batch-progress-fill');
        currentWorkEl = document.getElementById('batch-current-work');

        // 绑定事件
        document.getElementById('batch-load-btn').addEventListener('click', loadWorksJson);
        document.getElementById('batch-start-btn').addEventListener('click', startBatch);
        document.getElementById('batch-pause-btn').addEventListener('click', pauseBatch);
        document.getElementById('batch-reset-btn').addEventListener('click', resetBatch);

        // 初始化时尝试恢复进度
        restoreProgress();
    }

    // ==================== 日志系统 ====================

    /** 日志级别枚举 */
    const LOG_LEVEL = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
    /** 控制台日志最小级别（DEBUG 会输出所有） */
    const CONSOLE_LOG_LEVEL = LOG_LEVEL.DEBUG;

    /**
     * 统一日志输出：同时输出到浏览器控制台和侧边栏日志区
     * @param {string} msg - 日志内容
     * @param {string} level - 级别: 'DEBUG'|'INFO'|'WARN'|'ERROR'
     */
    function log(msg, level) {
        level = level || 'INFO';
        const now = new Date();
        const ts = now.toLocaleTimeString('zh-CN', { hour12: false }) + '.' + String(now.getMilliseconds()).padStart(3, '0');
        const prefix = `[${ts}]`;
        const fullMsg = `${prefix} ${msg}`;

        // 控制台输出
        const consoleLevel = LOG_LEVEL[level] || LOG_LEVEL.INFO;
        if (consoleLevel >= CONSOLE_LOG_LEVEL) {
            switch (level) {
                case 'ERROR': console.error(fullMsg); break;
                case 'WARN':  console.warn(fullMsg); break;
                case 'DEBUG': console.debug(fullMsg); break;
                default:      console.log(fullMsg); break;
            }
        }

        // 侧边栏输出
        if (logEl) {
            let color;
            switch (level) {
                case 'ERROR': color = '#e76f51'; break;
                case 'WARN':  color = '#fca311'; break;
                case 'DEBUG': color = '#999'; break;
                default:      color = '#333'; break;
            }
            logEl.innerHTML += `<span style="color:${color}">${escHtml(fullMsg)}</span>\n`;
            logEl.scrollTop = logEl.scrollHeight;
        }
    }

    // ==================== UI 更新 ====================

    function updateStatus(dotClass, text) {
        if (statusEl) {
            statusEl.innerHTML = `<span class="status-dot ${dotClass}"></span>${text}`;
        }
    }

    function updateUI() {
        if (!sidebarEl) return;

        const total = worksList.length;
        const completed = completedCount;
        const remaining = total - completed;
        const current = queueIndex < total ? worksList[queueIndex] : null;

        // 统计
        if (total > 0) {
            document.getElementById('batch-stats-section').style.display = '';
            statsEl.innerHTML = `总数: ${total} | 已完成: ${completed} | 待投稿: ${remaining}`;
            progressBarEl.style.width = total > 0 ? Math.round((completed / total) * 100) + '%' : '0%';
        }

        // 当前作品
        if (current) {
            document.getElementById('batch-current-section').style.display = '';
            currentWorkEl.innerHTML = `#${queueIndex + 1}: <b>${escHtml(current.title)}</b><br>ID: ${current.work_id}`;
        }

        // 按钮状态
        const startBtn = document.getElementById('batch-start-btn');
        const pauseBtn = document.getElementById('batch-pause-btn');
        const resetBtn = document.getElementById('batch-reset-btn');

        if (isRunning) {
            startBtn.disabled = true;
            pauseBtn.disabled = false;
            resetBtn.disabled = true;
        } else {
            startBtn.disabled = (total === 0);
            pauseBtn.disabled = true;
            resetBtn.disabled = (total === 0);
        }
    }

    function escHtml(s) {
        if (!s) return '';
        return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    /** 帮助函数 */
    function sleep(ms) {
        return new Promise(r => setTimeout(r, ms));
    }

    // ==================== 操作处理 ====================

    async function loadWorksJson() {
        const url = document.getElementById('batch-json-url').value.trim();
        if (!url) {
            alert('请输入 JSON 文件地址');
            return;
        }

        updateStatus('yellow', '加载中...');
        log('📥 [INIT] 加载 JSON: ' + url, 'INFO');

        try {
            const loadStart = Date.now();
            const data = await fetchJson(url);
            log(`📥 [INIT] ⏱ 下载耗时 ${Date.now() - loadStart}ms`, 'DEBUG');

            if (!Array.isArray(data)) {
                throw new Error('JSON 格式错误：期望一个数组，实际得到 ' + typeof data);
            }

            worksList = data;
            log('✅ [INIT] 加载成功，共 ' + worksList.length + ' 个作品', 'INFO');
            log('  [INIT] 首作品示例: ' + (data[0] ? data[0].work_id + ' - ' + data[0].title : 'N/A'), 'DEBUG');

            // 恢复进度
            const progress = getProgress();
            const completedSet = new Set(progress.completed_ids);

            // 过滤已完成的作品
            const remaining = worksList.filter(w => !completedSet.has(w.work_id));
            completedCount = completedSet.size;
            queueIndex = 0;

            // 更新进度: 如果之前有进度且 URL 相同，从上次位置继续
            if (progress.json_url === url && progress.current_index > 0) {
                worksList = remaining;
                log('📌 [INIT] 恢复进度：已完成 ' + completedCount + '，剩余 ' + worksList.length, 'INFO');
                log('  [INIT] 已完成IDs: ' + progress.completed_ids.slice(-5).join(', ') + (progress.completed_ids.length > 5 ? ' ...' : ''), 'DEBUG');
            } else {
                // 新批次
                worksList = remaining;
                const newProgress = {
                    json_url: url,
                    completed_ids: [],
                    current_index: 0,
                    total_count: remaining.length
                };
                saveProgress(newProgress);
                completedCount = 0;
                log('🆕 [INIT] 新批次，共 ' + worksList.length + ' 个待投稿作品', 'INFO');
            }

            updateStatus('green', '已连接，共 ' + worksList.length + ' 个待处理');
            updateUI();

        } catch (err) {
            updateStatus('red', '连接失败');
            log('❌ [INIT] 加载失败: ' + err.message, 'ERROR');
            console.error('[INIT] 完整错误:', err);
            alert('❌ 加载失败\n\n' + err.message
                + '\n\n请确认：\n1. 本地 IIS 已启动\n2. 路径配置正确\n3. 地址栏中的 URL 可访问\n\n调试完成后重新点击「加载 JSON」。');
        }
    }

    function startBatch() {
        if (worksList.length === 0) {
            alert('请先加载作品列表');
            return;
        }
        isRunning = true;
        updateUI();
        log('▶ [INIT] 开始批量投稿，共 ' + worksList.length + ' 个', 'INFO');
        batchLoop();
    }

    function pauseBatch() {
        isRunning = false;
        log('⏸ [CTRL] 已暂停，当前处理到第 ' + (queueIndex + 1) + ' 个', 'INFO');
        updateUI();
    }

    function resetBatch() {
        if (isRunning) {
            alert('请先暂停再重置');
            return;
        }
        if (!confirm('确定要重置全部进度吗？这将清除所有已完成记录。')) return;
        resetProgress();
        worksList = [];
        completedCount = 0;
        queueIndex = 0;
        updateStatus('yellow', '进度已重置');
        updateUI();
        log('↺ [CTRL] 进度已重置', 'INFO');
    }

    function restoreProgress() {
        const progress = getProgress();
        if (progress.json_url && progress.completed_ids && progress.completed_ids.length > 0) {
            document.getElementById('batch-json-url').value = progress.json_url;
            updateStatus('yellow', '发现之前的进度：已完成 ' + progress.completed_ids.length + ' 个');
            log('📌 [INIT] 检测到之前的投稿进度 (json_url=' + progress.json_url + ' 已完成=' + progress.completed_ids.length + ')', 'INFO');
            log('  [INIT] 请点击「加载 JSON」恢复', 'INFO');
        }
    }

    // ==================== 初始化 ====================

    function init() {
        log('🚀 [INIT] Pixiv 批量投稿助手已加载 (v1.02)', 'INFO');
        log('  [INIT] 当前URL: ' + location.href, 'DEBUG');
        log('  [INIT] IIS_BASE_URL: ' + IIS_BASE_URL, 'DEBUG');
        log('  [INIT] DRY_RUN: ' + (DRY_RUN ? '开启(调试模式)' : '关闭(正式模式)'), 'INFO');
        if (DRY_RUN) {
            log('🔍 [INIT] DRY-RUN 模式：会在投稿前停止并弹出检查对话框', 'WARN');
        }
        createSidebar();
        restoreProgress();
    }

    // 等待页面加载完成后初始化
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();
