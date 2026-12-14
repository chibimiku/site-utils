// ==UserScript==
// @name         Chichi-pui Image Downloader (With History)
// @namespace    http://tampermonkey.net/
// @version      1.2
// @description  自动下载图片、修改URL、支持自动翻页及localStorage去重（修复翻到末页后仍无限翻页的问题）
// @match        https://pui.chichi-pui.com/generator/*
// @grant        none
// @updateURL    http://127.0.0.1:3080/userscripts/Chichi-pui Image Downloader (With History)-1.1.user.js
// @downloadURL  http://127.0.0.1:3080/userscripts/Chichi-pui Image Downloader (With History)-1.1.user.js
// ==/UserScript==

/*
 * v1.2 修复说明 —— 原版“翻到没有内容了还在不停翻页”的原因：
 * 1) 旧版只靠「找不到“次へ”按钮」和「点击后 location.href 没变」来判断结束。
 *    但这个页面是 SPA：末页时按钮往往依然存在（只是被禁用 / 变成没有 href 的死链），
 *    URL 也照样会被 push，于是这两个判断永远不成立 -> 无限翻页。
 * 2) findNextButton 用 querySelectorAll('button, a, span, div, li') + includes('次へ')，
 *    会把「包住整个分页器的外层 div」当成按钮点，点了个寂寞，脚本却以为翻页成功了。
 * 3) 点击后只 sleep(4000) 死等，从不校验内容是否真的换了。
 * 4) 从不统计本页下了几张“新图”，也就没有“没新图了就该收工”的判断。
 *
 * 现在的终止条件（任意一条成立即停），并且会在面板上打印是哪一个条件触发的：
 * A. 点“次へ”后 10 秒内页面内容没有任何变化（最可靠的“到底了”信号，只看内容不看 URL）
 * B. 当前页内容与之前访问过的某一页完全相同（翻页没有带来新内容）
 * C. 连续 3 页都没有出现“未下载过”的新图片
 * D. 找不到 / 被禁用 / 被摘掉 href 的“次へ”按钮
 * E. 硬上限 200 页兜底
 */

(function () {
    'use strict';

    /* ==================== 可调参数 ==================== */
    const STORAGE_KEY = 'chichipui_downloaded_urls';
    const CONTAINER_SELECTOR = 'div.generator_index_column_right';
    const DOWNLOAD_INTERVAL = 500;        // 单张图片之间的间隔 (ms)
    const MAX_PAGES = 200;                // 硬性上限，兜底防止无限翻页
    const MAX_EMPTY_PAGES = 3;            // 连续这么多页都没有新图片，就判定已到底
    const PAGE_CHANGE_TIMEOUT = 10000;    // 点“次へ”后等待内容变化的最长时间 (ms)
    const PAGE_SETTLE_TIMEOUT = 4000;     // 内容变化后，再等它渲染稳定
    const PAGE_POLL_INTERVAL = 250;       // 轮询间隔 (ms)
    const IMAGE_WAIT_TIMEOUT = 6000;      // 等待本页图片加载完的最长时间 (ms)

    /* ==================== 下载记录 ==================== */
    // 读取已有的下载记录，存入 Set 以提高查找效率
    let downloadedUrls = new Set(JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'));

    // 同步到 localStorage 的辅助函数
    function saveToStorage() {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(downloadedUrls)));
    }

    /* ==================== 1. 创建悬浮 UI 面板 ==================== */
    const panel = document.createElement('div');
    Object.assign(panel.style, {
        position: 'fixed',
        top: '20px',
        right: '20px',
        zIndex: '999999',
        backgroundColor: '#ffffff',
        border: '1px solid #cccccc',
        padding: '15px',
        boxShadow: '0 4px 8px rgba(0,0,0,0.1)',
        borderRadius: '8px',
        fontFamily: 'sans-serif',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px'
    });

    // 创建复选框 (勾选自动翻页)
    const label = document.createElement('label');
    label.style.cursor = 'pointer';
    label.style.color = '#333';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.style.marginRight = '8px';

    label.appendChild(checkbox);
    label.appendChild(document.createTextNode('自动点击“次へ”翻页（到底自动停）'));

    // 创建下载按钮（运行中会变成“停止”）
    const btn = document.createElement('button');
    btn.innerText = '开始下载';
    Object.assign(btn.style, {
        padding: '8px 16px',
        cursor: 'pointer',
        backgroundColor: '#007bff',
        color: '#ffffff',
        border: 'none',
        borderRadius: '4px',
        fontWeight: 'bold'
    });

    // 创建清除记录按钮
    const clearBtn = document.createElement('button');
    clearBtn.innerText = '清除下载记录';
    Object.assign(clearBtn.style, {
        padding: '6px 12px',
        cursor: 'pointer',
        backgroundColor: '#dc3545',
        color: '#ffffff',
        border: 'none',
        borderRadius: '4px',
        fontSize: '12px'
    });

    // 状态行：显示进度和“为什么停下”
    const statusEl = document.createElement('div');
    Object.assign(statusEl.style, {
        fontSize: '12px',
        lineHeight: '1.5',
        color: '#555',
        maxWidth: '230px',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-all'
    });
    statusEl.textContent = '就绪';

    panel.appendChild(label);
    panel.appendChild(btn);
    panel.appendChild(clearBtn);
    panel.appendChild(statusEl);
    document.body.appendChild(panel);

    // --- 状态控制 ---
    let isRunning = false;

    function setStatus(text, color) {
        statusEl.textContent = text;
        statusEl.style.color = color || '#555';
        console.log('[下载器] ' + text);
    }

    function setRunningUI(running) {
        isRunning = running;
        if (running) {
            btn.innerText = '停止';
            btn.style.backgroundColor = '#6c757d';
        } else {
            btn.innerText = '开始下载';
            btn.style.backgroundColor = '#007bff';
        }
    }

    // 清除记录事件
    clearBtn.addEventListener('click', () => {
        if (confirm('确定要清除所有已下载的 URL 记录吗？清除后之前下载过的图片会被重新下载。')) {
            downloadedUrls.clear();
            localStorage.removeItem(STORAGE_KEY);
            alert('下载记录已清除！');
        }
    });

    /* ==================== 工具函数 ==================== */
    // 辅助函数：延时等待
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

    // 字符串散列，用于快速比较两页的图片集合是否相同
    function hashString(str) {
        let h = 5381;
        for (let i = 0; i < str.length; i++) {
            h = ((h << 5) + h + str.charCodeAt(i)) | 0;
        }
        return (h >>> 0).toString(36);
    }

    // 取图片真实地址（兼容懒加载）
    function getRawSrc(img) {
        return img.currentSrc || img.src || img.getAttribute('data-src') ||
            img.getAttribute('data-original') || img.getAttribute('data-lazy-src') || '';
    }

    // 与原版保持一致：去掉 cdn-cgi 中转前缀，得到直链
    // 这里刻意不改动，避免和 localStorage 里已有的历史记录对不上，导致整站重下
    function normalizeUrl(raw) {
        if (!raw || raw.startsWith('data:')) return '';
        return raw.replace(/\/cdn-cgi\/image\/[^\/]+\//, '/');
    }

    // 收集当前页容器内的所有图片直链（去重）
    function collectImages() {
        const container = document.querySelector(CONTAINER_SELECTOR);
        if (!container) return { container: null, urls: [] };

        const urls = [];
        const seen = new Set();
        container.querySelectorAll('img').forEach(img => {
            const url = normalizeUrl(getRawSrc(img));
            if (!url || seen.has(url)) return;
            seen.add(url);
            urls.push(url);
        });
        return { container, urls };
    }

    // 当前页“内容指纹”：图片数量 + 路径集合的散列
    // 只取路径（去掉 ?query），避免带缓存参数的 URL 每次都被算成“新内容”
    function getPageSnapshot() {
        const { urls } = collectImages();
        const paths = Array.from(new Set(urls.map(u => u.split('?')[0]))).sort();
        return { count: paths.length, key: paths.length + ':' + hashString(paths.join('|')) };
    }

    // 元素是否真实可见
    function isVisible(el) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
        return true;
    }

    // 自身或任意祖先处于“不可点击”状态（disabled / aria-disabled / pointer-events:none / 死链）
    function isDisabledLike(el) {
        for (let node = el; node && node !== document.body; node = node.parentElement) {
            if (node.disabled) return true;
            if (node.getAttribute && node.getAttribute('aria-disabled') === 'true') return true;
            if (node.classList && (
                node.classList.contains('disabled') ||
                node.classList.contains('is-disabled') ||
                node.classList.contains('disabled-link') ||
                node.classList.contains('pagination-disabled')
            )) return true;
            const st = window.getComputedStyle(node);
            if (st.pointerEvents === 'none') return true;
        }
        // 末页常见的做法：<a> 还在，但 href 被摘掉了，点了没反应
        if (el.tagName === 'A' && !el.hasAttribute('href')) return true;
        return false;
    }

    // 辅助函数：查找下一页按钮；返回 { el, disabled } 或 null
    function findNextButton() {
        const nodes = document.querySelectorAll('a, button, li, span, div, p');
        const matched = [];

        for (const el of nodes) {
            // 只认短标签：把“包住整个分页器的外层容器”排除掉（旧版踩的坑就在这）
            const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!text || text.length > 16) continue;
            if (!text.includes('次へ')) continue;
            if (!isVisible(el)) continue;
            matched.push(el);
        }
        if (!matched.length) return null;

        // 只保留最内层的候选（最贴近“次へ”文字的那个），避免点到外层包装元素
        const innermost = matched.filter(el => !matched.some(other => other !== el && el.contains(other)));
        const target = innermost[0];

        // 若命中的是 <a>/<button> 里的 span，就点它可点击的祖先
        const clickable = target.closest('a, button') || target;

        if (isDisabledLike(clickable)) {
            // 页面上有多个“次へ”时，只要有一个还能点就继续
            const enabled = innermost
                .map(el => el.closest('a, button') || el)
                .find(el => !isDisabledLike(el));
            if (enabled) return { el: enabled, disabled: false };
            return { el: clickable, disabled: true };
        }
        return { el: clickable, disabled: false };
    }

    // 等待容器内的图片加载完成（懒加载 / 慢网络）
    async function waitForImagesSettled(container) {
        const deadline = Date.now() + IMAGE_WAIT_TIMEOUT;
        while (Date.now() < deadline) {
            const imgs = Array.from(container.querySelectorAll('img'));
            if (imgs.length && imgs.every(img => img.complete)) break;
            await sleep(200);
        }
        await sleep(300);
    }

    /* ==================== 核心逻辑：处理当前页面的所有图片下载 ==================== */
    // 返回 { found, newCount, downloaded }
    async function processCurrentPage() {
        const { container, urls } = collectImages();
        if (!container) {
            console.warn('未找到指定的类名为 ' + CONTAINER_SELECTOR + ' 的 div 容器');
            return { found: 0, newCount: 0, downloaded: 0 };
        }

        await waitForImagesSettled(container);

        const fresh = urls.filter(url => !downloadedUrls.has(url));
        const newCount = fresh.length;
        console.log(`当前页找到 ${urls.length} 张图片，其中未下载过的新图 ${newCount} 张`);

        let downloaded = 0;
        for (let i = 0; i < fresh.length; i++) {
            if (!isRunning) break;

            const newUrl = fresh[i];
            let fileName = newUrl.split('/').pop().split('?')[0];
            if (!fileName) fileName = `image_${Date.now()}_${i}.png`;

            try {
                const response = await fetch(newUrl);
                if (!response.ok) throw new Error('HTTP ' + response.status);
                const blob = await response.blob();
                const objectUrl = URL.createObjectURL(blob);

                const a = document.createElement('a');
                a.href = objectUrl;
                a.download = fileName;
                document.body.appendChild(a);
                a.click();

                document.body.removeChild(a);
                // 立刻 revoke 有时会打断下载，延迟释放更稳
                setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);

                // 下载成功后，将 URL 加入记录并保存到 localStorage
                downloadedUrls.add(newUrl);
                saveToStorage();
                downloaded++;

                console.log(`已下载: ${fileName}`);
            } catch (error) {
                console.error(`下载失败: ${newUrl}`, error);
            }

            await sleep(DOWNLOAD_INTERVAL);
        }

        return { found: urls.length, newCount, downloaded };
    }

    // 点击“次へ”后，等待页面内容真的发生变化
    // 返回 { changed, urlChanged }；只看内容，不把 URL 变化当成翻页成功
    async function waitForContentChange(prevUrl, prevKey) {
        const deadline = Date.now() + PAGE_CHANGE_TIMEOUT;
        let changed = false;

        while (Date.now() < deadline) {
            await sleep(PAGE_POLL_INTERVAL);
            const snap = getPageSnapshot();
            if (snap.count > 0 && snap.key !== prevKey) {
                changed = true;
                break;
            }
        }

        const urlChanged = location.href !== prevUrl;
        if (!changed) return { changed: false, urlChanged };

        // 再等两次采样一致，避免把“渲染中的半成品”当成新页面
        let last = getPageSnapshot().key;
        const settleDeadline = Date.now() + PAGE_SETTLE_TIMEOUT;
        while (Date.now() < settleDeadline) {
            await sleep(400);
            const snap = getPageSnapshot();
            if (snap.count > 0 && snap.key === last) break;
            last = snap.key;
        }
        return { changed: true, urlChanged };
    }

    /* ==================== 主运行流程 ==================== */
    async function startTask() {
        if (isRunning) return;
        setRunningUI(true);
        setStatus('开始运行…');

        let pageCount = 0;
        let emptyStreak = 0;
        let stopReason = '';
        let totalDownloaded = 0;
        const visitedPageKeys = new Set();   // 访问过的页面内容指纹

        while (isRunning) {
            // E. 硬上限兜底
            if (pageCount >= MAX_PAGES) {
                stopReason = `已达到最大翻页数限制 (${MAX_PAGES} 页)，任务结束。`;
                break;
            }

            // B. 内容重复检测：当前页和之前访问过的某页完全一样 -> 翻页没有带来新内容
            const snapBefore = getPageSnapshot();
            if (snapBefore.count > 0 && visitedPageKeys.has(snapBefore.key)) {
                stopReason = '当前页内容与之前访问过的页面完全相同，翻页没有再带来新内容，判定已到底。';
                break;
            }
            if (snapBefore.count > 0) visitedPageKeys.add(snapBefore.key);

            const stats = await processCurrentPage();
            pageCount++;
            totalDownloaded += stats.downloaded;

            if (!isRunning) {
                stopReason = '已手动停止。';
                break;
            }

            console.log(`已完成第 ${pageCount} 页的处理（本页新图 ${stats.newCount} 张，下载 ${stats.downloaded} 张）。`);
            setStatus(`第 ${pageCount} 页：新图 ${stats.newCount} 张\n累计下载 ${totalDownloaded} 张`);

            // C. 连续多页没有新图片 -> 认为已经翻到底
            if (stats.newCount === 0) {
                emptyStreak++;
                console.log(`本页没有未下载过的新图片（连续 ${emptyStreak}/${MAX_EMPTY_PAGES} 页）。`);
                if (emptyStreak >= MAX_EMPTY_PAGES) {
                    stopReason = `连续 ${emptyStreak} 页都没有出现新图片，判定已经到底。`;
                    break;
                }
            } else {
                emptyStreak = 0;
            }

            if (!checkbox.checked) {
                stopReason = '未勾选自动翻页，任务结束。';
                break;
            }

            // D. 找不到 / 被禁用 / 死链的“次へ”按钮
            const next = findNextButton();
            if (!next) {
                stopReason = '找不到“次へ”按钮，已到最后一页。';
                break;
            }
            if (next.disabled) {
                stopReason = '“次へ”按钮已被禁用（或被摘掉链接），已到最后一页。';
                break;
            }

            // A. 点击后内容没变化 -> 到底了
            const prevUrl = location.href;
            const prevKey = getPageSnapshot().key;
            console.log('点击“次へ”，等待页面内容变化…');
            next.el.click();

            const result = await waitForContentChange(prevUrl, prevKey);
            if (!result.changed) {
                stopReason = result.urlChanged
                    ? '点击“次へ”后 URL 变了但内容没有变化（站点把页码夹在最后一页），停止翻页。'
                    : '点击“次へ”后页面内容没有任何变化，判定已到底，停止翻页。';
                break;
            }
        }

        setRunningUI(false);
        setStatus(`已结束：共处理 ${pageCount} 页，下载 ${totalDownloaded} 张。\n原因：${stopReason || '无'}`, '#2a9d8f');
        console.log(`[下载器] 任务结束 | 页数=${pageCount} | 下载=${totalDownloaded} | 原因: ${stopReason}`);
    }

    btn.addEventListener('click', () => {
        if (isRunning) {
            isRunning = false;
            setStatus('正在停止…');
        } else {
            startTask();
        }
    });

})();
