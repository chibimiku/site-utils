// ==UserScript==
// @name         Pixiv 投稿验证码检测器
// @namespace    http://tampermonkey.net/
// @version      2.35
// @description  在 Pixiv 投稿页检测验证码和上传框，验证码或页面加载异常时定时刷新，页面恢复后发送通知。
// @author       AI Assistant
// @match        https://www.pixiv.net/illustration/create*
// @grant        GM_notification
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// ==/UserScript==

(function() {
    'use strict';

    // ==================== 隐形标记元素：供联动助手读取验证码状态 ====================
    // 在 body 可用后立即创建，联动助手通过此元素判断是否可以操作
    function ensureCaptchaMarker() {
        if (document.getElementById('__pixiv_captcha_status')) return;
        if (!document.body) {
            setTimeout(ensureCaptchaMarker, 50);
            return;
        }
        const marker = document.createElement('div');
        marker.id = '__pixiv_captcha_status';
        marker.style.display = 'none';
        marker.setAttribute('data-captcha', 'unknown');
        document.body.appendChild(marker);
        log('已创建验证码状态标记元素 #__pixiv_captcha_status (初始值=unknown)');
    }
    ensureCaptchaMarker();

    function setCaptchaStatus(hasCaptcha) {
        const marker = document.getElementById('__pixiv_captcha_status');
        const val = hasCaptcha ? 'true' : 'false';
        if (marker) {
            marker.setAttribute('data-captcha', val);
            log('标记元素已更新: data-captcha=' + val);
        } else {
            warn('标记元素 #__pixiv_captcha_status 不存在，无法更新');
        }
    }

    // ==================== 常量 ====================

    const COOKIE_KEY_NOTIFY = 'pixiv_captcha_notify_enabled';
    const COOKIE_KEY_DETECTED = 'pixiv_captcha_was_detected';
    const COOKIE_KEY_PERM_ALERTED = 'pixiv_captcha_perm_alerted'; // 避免重复弹 alert
    const REFRESH_INTERVAL_MS = 60000; // 1 分钟
    const CAPTCHA_WAIT_TIMEOUT_S = 10;
    const FORM_WAIT_TIMEOUT_MS = 30000; // 慢加载最多等 30 秒，缺失上传框不算无验证码
    const CHECK_INTERVAL_MS = 500;

    function hasUploadForm() {
        return !!document.querySelector('input[type="file"]');
    }

    function hasDraft() {
        const title = document.querySelector('input[placeholder="标题"], input[placeholder*="タイトル"]');
        return !!(title && title.value.trim()) || Array.from(document.querySelectorAll('input[type="file"]'))
            .some(input => input.files && input.files.length > 0);
    }

    // 错误页不清除验证码历史，也不改动服务端任务；刷新后仍可继续原来的检测。
    function recoverUnavailablePage() {
        const marker = document.getElementById('__pixiv_captcha_status');
        if (marker) marker.setAttribute('data-captcha', 'unknown');
        const notice = document.createElement('div');
        notice.id = '__pixiv_page_recovery';
        Object.assign(notice.style, {
            position: 'fixed', top: '48px', right: '20px', zIndex: '99999',
            padding: '10px 16px', background: '#e63946', color: '#fff', borderRadius: '8px'
        });
        document.body.appendChild(notice);
        const deadline = Date.now() + REFRESH_INTERVAL_MS;
        const timer = setInterval(function() {
            if (!location.pathname.startsWith('/illustration/create') || hasDraft()) {
                clearInterval(timer);
                notice.remove();
                warn('已离开投稿页或存在已填写内容，取消异常页刷新');
                return;
            }
            if (hasUploadForm()) {
                clearInterval(timer);
                notice.remove();
                log('上传框已恢复，重新检测验证码');
                main();
                return;
            }
            const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
            notice.textContent = 'Pixiv 投稿页加载异常，' + remaining + ' 秒后刷新重试';
            if (remaining === 0) {
                clearInterval(timer);
                location.reload();
            }
        }, 1000);
        notice.textContent = 'Pixiv 投稿页加载异常，60 秒后刷新重试';
        warn('30 秒内未出现上传框，启动异常页刷新倒计时');
    }

    // ==================== 统一日志 ====================

    function ts() {
        const d = new Date();
        return d.getHours().toString().padStart(2,'0') + ':'
             + d.getMinutes().toString().padStart(2,'0') + ':'
             + d.getSeconds().toString().padStart(2,'0') + '.'
             + String(d.getMilliseconds()).padStart(3,'0');
    }
    function log(msg) {
        console.log('%c[CaptchaDetector ' + ts() + ']%c ' + msg,
            'background:#0096fa;color:#fff;padding:1px 4px;border-radius:2px;', '');
    }
    function warn(msg) {
        console.warn('%c[CaptchaDetector ' + ts() + ']%c ' + msg,
            'background:#fca311;color:#fff;padding:1px 4px;border-radius:2px;', '');
    }

    // ==================== 启动诊断 ====================

    log('===== 脚本已加载 v2.35 =====');
    log('当前 URL: ' + location.href);
    log('Notification API: ' + ('Notification' in window ? '可用, permission=' + Notification.permission : '不可用'));
    log('GM 储存: notify=' + GM_getValue(COOKIE_KEY_NOTIFY, '<空>') + ' detected=' + GM_getValue(COOKIE_KEY_DETECTED, '<空>'));

    // ==================== 验证码检测 ====================

    function detectCaptcha() {
        const allIframes = document.querySelectorAll('iframe');
        const recaptchaIframe = document.querySelector('iframe[title="reCAPTCHA"]');
        if (recaptchaIframe) {
            log('检测到 reCAPTCHA iframe (页面共 ' + allIframes.length + ' 个 iframe)');
            return true;
        }

        const captchaEl = Array.from(document.querySelectorAll('.cf-turnstile, [class*="captcha"], [id*="captcha"]'))
            .find(el => el.id !== '__pixiv_captcha_status');
        if (captchaEl) {
            log('检测到其他验证码元素: ' + captchaEl.tagName + '.' + captchaEl.className + (captchaEl.id ? ' #' + captchaEl.id : ''));
            return true;
        }

        return false;
    }

    // ==================== 通知 ====================

    function sendNotification(title, body) {
        var tag = 'pixiv-captcha-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        log('>>> sendNotification(): title="' + title + '" tag=' + tag);
        log('    Notification.permission=' + (('Notification' in window) ? Notification.permission : 'N/A'));

        // 标准 Web Notification
        if ('Notification' in window && Notification.permission === 'granted') {
            new Notification(title, { body: body, icon: 'https://www.pixiv.net/favicon.ico', tag: tag });
            log('已通过 Notification API 发送通知');
            return;
        }

        // GM_notification 兜底
        try {
            if (typeof GM_notification !== 'undefined') {
                GM_notification({
                    title: title,
                    text: body,
                    tag: tag,
                    timeout: 10000,
                    onclick: function() { window.focus(); }
                });
                log('已通过 GM_notification 发送通知');
                return;
            }
        } catch (e) {
            warn('GM_notification 失败: ' + e.message);
        }

        // 最后兜底: alert
        warn('Notification 和 GM_notification 均不可用，使用 alert 兜底');
        alert(title + '\n\n' + body);
    }

    // ==================== 通知权限自动申请 ====================

    /**
     * 尝试自动申请通知权限。
     * Firefox 用户需在 about:config 设置 dom.webnotifications.requireuserinteraction=false
     * @returns {Promise<string>} 'granted' | 'denied' | 'default'
     */
    function tryRequestPermission() {
        return new Promise(function(resolve) {
            if (!('Notification' in window) || Notification.permission !== 'default') {
                resolve('Notification' in window ? Notification.permission : 'unavailable');
                return;
            }

            log('尝试自动申请通知权限...');
            var timeoutId = setTimeout(function() {
                log('requestPermission 无响应（被浏览器拦截）');
                resolve('default');
            }, 2000);

            Notification.requestPermission().then(function(perm) {
                clearTimeout(timeoutId);
                log('自动 requestPermission 结果: ' + perm);
                resolve(perm);
            }).catch(function(e) {
                clearTimeout(timeoutId);
                warn('requestPermission 异常: ' + e.message);
                resolve('default');
            });
        });
    }

    // ==================== 等待 reCAPTCHA 渲染 ====================

    function waitForCaptchaRender() {
        log('开始等待 reCAPTCHA 渲染 (最多 ' + CAPTCHA_WAIT_TIMEOUT_S + 's)...');
        return new Promise(function(resolve) {
            if (detectCaptcha()) {
                log('首次检查即发现验证码');
                return resolve(true);
            }
            log('首次检查未发现验证码，启动轮询 + MutationObserver');

            let resolved = false;
            const done = function(found) {
                if (resolved) return;
                resolved = true;
                clearInterval(intervalId);
                observer.disconnect();
                log('waitForCaptchaRender 结束, found=' + found);
                resolve(found);
            };

            const startedAt = Date.now();
            const intervalId = setInterval(function() {
                const elapsed = Date.now() - startedAt;
                if (detectCaptcha()) {
                    log('轮询检测到验证码 (耗时 ' + (elapsed / 1000).toFixed(1) + 's)');
                    done(true);
                } else if (elapsed >= CAPTCHA_WAIT_TIMEOUT_S * 1000 && hasUploadForm()) {
                    log('上传框已就绪，未检测到验证码');
                    done(false);
                } else if (elapsed >= FORM_WAIT_TIMEOUT_MS) {
                    warn('上传框加载超时，页面可能报错，保持验证码状态 unknown');
                    done(null);
                }
            }, CHECK_INTERVAL_MS);

            const observer = new MutationObserver(function(mutations) {
                if (detectCaptcha()) {
                    log('MutationObserver 检测到验证码被注入 (mutations=' + mutations.length + ')');
                    done(true);
                }
            });
            observer.observe(document.body, { childList: true, subtree: true });
        });
    }

    // ==================== 主逻辑 ====================

    async function main() {
        log('>>> main() 入口 <<<');

        // 进页面立即检测通知权限（不等验证码渲染）
        var perm = await tryRequestPermission();
        if (perm !== 'granted') {
            var alerted = GM_getValue(COOKIE_KEY_PERM_ALERTED, false);
            if (!alerted) {
                GM_setValue(COOKIE_KEY_PERM_ALERTED, true);
                var browserHint = '';
                if (navigator.userAgent.indexOf('Firefox') !== -1) {
                    browserHint = '\n\nFirefox 解决方案：\n1. 地址栏输入 about:config\n2. 搜索 dom.webnotifications.requireuserinteraction\n3. 双击改为 false';
                } else {
                    browserHint = '\n\nChrome/Edge 不支持关闭手势限制，请手动在浏览器设置中允许 Pixiv 通知。';
                }
                alert('Pixiv 验证码检测器\n\n' +
                    '无法自动申请通知权限（浏览器安全限制）。\n' +
                    '验证码消失时将使用弹窗或 GM_notification 提醒。' +
                    browserHint);
                log('已弹出权限配置 alert');
            }
            log('通知权限未授权 (perm=' + perm + ')');
        } else {
            log('通知权限已自动授权');
        }

        const notifyEnabled = GM_getValue(COOKIE_KEY_NOTIFY, false);
        const wasDetected = GM_getValue(COOKIE_KEY_DETECTED, false);
        log('GM 状态: notifyEnabled=' + notifyEnabled + ' wasDetected=' + wasDetected);

        const hasCaptcha = await waitForCaptchaRender();
        log('waitForCaptchaRender 返回: ' + hasCaptcha);

        if (hasCaptcha === null) {
            recoverUnavailablePage();
            return;
        }

        if (!hasCaptcha) {
            log('>>> 分支: 无验证码 <<<');

            if (notifyEnabled && wasDetected) {
                log('条件满足: 之前有验证码+通知开关开 → 发送通知！');
                sendNotification('Pixiv 投稿页', '验证码已消失，可以开始投稿了！');
            } else if (!notifyEnabled && !wasDetected) {
                log('首次进入且无验证码，不做任何动作');
            } else {
                log('部分条件不满足，跳过通知');
            }

            // 清除所有状态
            GM_deleteValue(COOKIE_KEY_NOTIFY);
            GM_deleteValue(COOKIE_KEY_DETECTED);
            GM_deleteValue(COOKIE_KEY_PERM_ALERTED);
            setCaptchaStatus(false);
            log('>>> main() 结束 (无验证码分支) <<<');
            return;
        }

        // 有验证码
        log('>>> 分支: 有验证码 <<<');

        setCaptchaStatus(true);

        GM_setValue(COOKIE_KEY_NOTIFY, true);
        GM_setValue(COOKIE_KEY_DETECTED, true);

        // 1 分钟后自动刷新
        log('将在 ' + (REFRESH_INTERVAL_MS / 1000) + ' 秒后自动刷新...');
        setTimeout(function() {
            log('定时器触发...');
            // 刷新前检查是否有人工在填表
            var titleInput = document.querySelector('input[placeholder="标题"], input[placeholder*="タイトル"]');
            if (titleInput && titleInput.value.trim() !== '') {
                log('标题已填写 ("' + titleInput.value.trim().slice(0, 30) + '")，人工在操作，取消刷新');
                GM_deleteValue(COOKIE_KEY_NOTIFY);
                GM_deleteValue(COOKIE_KEY_DETECTED);
                return;
            }
            log('执行 location.reload()...');
            location.reload();
        }, REFRESH_INTERVAL_MS);
        log('>>> main() 结束 (有验证码分支) <<<');
    }

    // ==================== 初始化 ====================

    log('初始化: readyState=' + document.readyState);
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function() {
            log('DOMContentLoaded 触发，调用 main()');
            main();
        });
    } else {
        log('页面已就绪，直接调用 main()');
        main();
    }

})();
