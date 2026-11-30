// ==UserScript==
// @name         闲鱼多关键词搜索助手
// @namespace    https://www.goofish.com/
// @version      1.0.0
// @description  在闲鱼依次搜索多个关键词（每行一个），自动翻页3页，提取标题/价格/卖家，保存结果
// @author       You
// @match        https://www.goofish.com/*
// @match        https://*.goofish.com/*
// @icon         https://www.goofish.com/favicon.ico
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        window.close
// @grant        unsafeWindow
// @run-at       document-end
// ==/UserScript==

(function () {
    'use strict';

    // ===================== 配置 =====================
    const CONFIG = {
        MAX_PAGES: 3,           // 每个关键词搜索前几页
        SEARCH_DELAY: 3000,     // 搜索后等待页面加载的延迟(ms)
        PAGE_DELAY: 2000,       // 翻页后等待加载的延迟(ms)
        RETRY_COUNT: 3,         // 加载超时重试次数
        STORAGE_KEY: 'goofish_search_results',
        STORAGE_KEYWORDS_KEY: 'goofish_keywords',
        PANEL_WIDTH: 380,
    };

    // 搜索结果 DOM 解析策略（按顺序尝试）
    const SELECTOR_STRATEGIES = {
        // 策略1: 卡片容器选择器
        cardContainers: [
            // 闲鱼搜索卡片 - 通过链接特征匹配
            'a[href*="/item/"]',
            'a[href*="/goods/"]',
            // 通用卡片容器
            '[class*="searchCard"]',
            '[class*="SearchCard"]',
            '[class*="card"][class*="search"]',
            '[class*="Card"][class*="Search"]',
            '[class*="item"]',
            '[class*="Item"]',
            '[class*="list"] [class*="item"]',
            'div[data-spm]',
            // 更通用的 fallback
            'a[href*="id="]',
        ],
        // 策略2: 价格选择器
        priceSelectors: [
            '[class*="price"]',
            '[class*="Price"]',
            '[class*="money"]',
            '[class*="Money"]',
            '[class*="amount"]',
            'em',
            'span:has(> em)',
            '*:contains("￥")',
            '*:contains("¥")',
        ],
        // 策略3: 标题选择器
        titleSelectors: [
            '[class*="title"]',
            '[class*="Title"]',
            '[class*="name"]',
            '[class*="Name"]',
            '[class*="desc"]',
            '[class*="text"]:not([class*="price"])',
            'a > span',
            'a > div > span',
            'img[alt]',
        ],
        // 策略4: 卖家选择器
        sellerSelectors: [
            '[class*="seller"]',
            '[class*="Seller"]',
            '[class*="user"]',
            '[class*="User"]',
            '[class*="nick"]',
            '[class*="Nick"]',
            '[class*="owner"]',
            '[class*="author"]',
            '[class*="shop"]',
            'a[href*="/user/"]',
            'a[href*="/profile/"]',
        ],
    };

    // ===================== 状态管理 =====================
    const state = {
        isRunning: false,
        isStopped: false,
        keywords: [],
        currentKeywordIndex: 0,
        currentPage: 1,
        allResults: [],       // 本次/累积结果
        sessionResults: [],   // 本轮搜索的结果
        totalItems: 0,
    };

    // ===================== 工具函数 =====================
    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function log(...args) {
        console.log('[闲鱼搜索助手]', ...args);
    }

    // 安全获取元素文本
    function safeText(el) {
        if (!el) return '';
        return (el.textContent || el.innerText || '').trim();
    }

    // 从文本中提取价格数字
    function extractPrice(text) {
        if (!text) return '';
        // 匹配常见价格格式: ¥12.34, ￥12.34, 12.34元, 12.34
        const matches = text.match(/[¥￥]\s*([\d,]+\.?\d*)/) || text.match(/([\d,]+\.?\d*)\s*[元块]/) || text.match(/([\d,]+\.?\d{2})/);
        if (matches) {
            return '¥' + matches[1].replace(/,/g, '');
        }
        const clean = text.replace(/[^\d.]/g, '').trim();
        if (clean && parseFloat(clean) > 0) {
            return '¥' + clean;
        }
        return text.trim();
    }

    // 递归查找元素内匹配选择器的第一个元素
    function findInElement(el, selectors) {
        if (!el) return null;
        for (const sel of selectors) {
            try {
                const found = el.querySelector(sel);
                if (found) return found;
            } catch (e) {
                // 选择器无效，跳过
            }
        }
        return null;
    }

    // 递归查找所有匹配的元素
    function findAllInElement(el, selectors) {
        if (!el) return [];
        for (const sel of selectors) {
            try {
                const found = el.querySelectorAll(sel);
                if (found && found.length > 0) return Array.from(found);
            } catch (e) { }
        }
        return [];
    }

    // ===================== 结果解析引擎 =====================
    function parseSearchResults() {
        const items = [];
        const processedUrls = new Set();
        const cards = findResultCards();

        log(`找到 ${cards.length} 个候选卡片`);

        for (const card of cards) {
            // 获取商品链接，用于去重
            let itemUrl = '';
            if (card.tagName === 'A' && card.href) {
                itemUrl = card.href;
            } else {
                const link = card.querySelector('a[href*="/item/"], a[href*="/goods/"], a[href*="id="]');
                if (link) itemUrl = link.href;
            }
            if (!itemUrl || processedUrls.has(itemUrl)) continue;
            processedUrls.add(itemUrl);

            const result = extractItemInfo(card, itemUrl);
            if (result && result.title && result.price) {
                items.push(result);
            }
        }

        // 去重逻辑：如果卡片级提取不到，尝试全局提取
        if (items.length === 0) {
            log('卡片级提取失败，尝试全局提取...');
            return parseResultsGlobal();
        }

        log(`成功解析 ${items.length} 个结果`);
        return items;
    }

    function findResultCards() {
        // 先尝试 CSS 选择器
        for (const sel of SELECTOR_STRATEGIES.cardContainers) {
            try {
                const items = document.querySelectorAll(sel);
                if (items && items.length > 0) {
                    // 过滤掉太小的元素和明显的非商品元素
                    const filtered = Array.from(items).filter(el => {
                        const text = safeText(el);
                        // 至少包含价格特征
                        return text.length > 5 &&
                            (text.includes('¥') || text.includes('￥') || /[\d]+/.test(text));
                    });
                    if (filtered.length >= 1) {
                        log(`使用选择器 "${sel}" 找到 ${filtered.length} 个卡片`);
                        return filtered;
                    }
                }
            } catch (e) { }
        }

        // Fallback: 找到所有包含价格的链接或div
        const allLinks = document.querySelectorAll('a[href]');
        const cards = [];
        const seen = new Set();
        for (const link of allLinks) {
            const href = link.href || '';
            if ((href.includes('/item/') || href.includes('/goods/')) && !seen.has(href)) {
                seen.add(href);
                // 向上找到卡片容器
                let card = link;
                for (let i = 0; i < 6; i++) {
                    if (card.parentElement && card.parentElement !== document.body) {
                        card = card.parentElement;
                    } else {
                        break;
                    }
                }
                cards.push(card);
            }
        }
        if (cards.length > 0) {
            log(`通过链接特征找到 ${cards.length} 个卡片`);
        }
        return cards;
    }

    function extractItemInfo(card, itemUrl) {
        let title = '';
        let price = '';
        let seller = '';

        // 提取标题
        // 方式1: 使用 img 的 alt 属性
        const img = card.querySelector('img');
        if (img && img.alt && img.alt.length > 2) {
            title = img.alt.trim();
        }

        // 方式2: 使用标题选择器
        if (!title) {
            const titleEl = findInElement(card, SELECTOR_STRATEGIES.titleSelectors);
            if (titleEl) {
                title = safeText(titleEl);
                // 如果文本太长或包含太多价格信息，截取合理部分
                if (title.length > 100) {
                    title = title.substring(0, 100);
                }
            }
        }

        // 方式3: 从卡片文本中提取
        if (!title) {
            const allSpans = card.querySelectorAll('span, div');
            let bestSpan = null;
            let bestLen = 0;
            for (const span of allSpans) {
                const text = safeText(span);
                if (text.length > bestLen && text.length < 120 &&
                    !text.includes('¥') && !text.includes('￥') &&
                    !text.match(/^\d+$/) && text.length > 3) {
                    bestSpan = span;
                    bestLen = text.length;
                }
            }
            if (bestSpan) title = safeText(bestSpan);
        }

        // 方式4: 从链接文本提取
        if (!title && card.tagName === 'A') {
            title = safeText(card);
        }

        // 提取价格
        // 遍历价格选择器
        for (const sel of SELECTOR_STRATEGIES.priceSelectors) {
            try {
                const priceEls = card.querySelectorAll(sel);
                for (const el of priceEls) {
                    const text = safeText(el);
                    if ((text.includes('¥') || text.includes('￥') || /^\d+\.?\d*$/.test(text)) &&
                        text.length < 20) {
                        price = extractPrice(text);
                        break;
                    }
                }
            } catch (e) { }
            if (price) break;
        }

        // Fallback: 正则匹配卡片全文中的价格
        if (!price) {
            const cardText = safeText(card);
            const priceMatch = cardText.match(/[¥￥]\s*([\d,]+\.?\d*)/);
            if (priceMatch) {
                price = '¥' + priceMatch[1].replace(/,/g, '');
            }
        }

        // 提取卖家
        for (const sel of SELECTOR_STRATEGIES.sellerSelectors) {
            try {
                const sellerEl = card.querySelector(sel);
                if (sellerEl) {
                    const text = safeText(sellerEl);
                    if (text.length > 0 && text.length < 30 && !text.includes('¥') && !text.includes('￥')) {
                        seller = text;
                        break;
                    }
                }
            } catch (e) { }
        }

        // 清理标题中混入的价格信息
        if (title) {
            title = title.replace(/[¥￥]\s*[\d,.]+/g, '').trim();
            // 去掉多余空格
            title = title.replace(/\s+/g, ' ').trim();
        }

        return { title, price, seller, url: itemUrl };
    }

    // 全局解析（当卡片级提取失败时）
    function parseResultsGlobal() {
        const items = [];
        const seenUrls = new Set();

        // 找到所有商品链接
        const allLinks = document.querySelectorAll('a[href*="/item/"], a[href*="/goods/"], a[href*="id="]');
        for (const link of allLinks) {
            const url = link.href || '';
            if (seenUrls.has(url)) continue;
            seenUrls.add(url);

            // 尝试提取标题
            let title = safeText(link);
            if (!title || title.length < 3) {
                const img = link.querySelector('img');
                if (img && img.alt) title = img.alt.trim();
            }

            // 从链接周围文本提取价格
            let price = '';
            const parent = link.closest('div') || link.parentElement;
            if (parent) {
                const parentText = safeText(parent);
                const priceMatch = parentText.match(/[¥￥]\s*([\d,]+\.?\d*)/);
                if (priceMatch) {
                    price = '¥' + priceMatch[1].replace(/,/g, '');
                }
            }

            // 提取卖家
            let seller = '';
            if (parent) {
                const sellerLink = parent.querySelector('a[href*="/user/"], a[href*="/profile/"]');
                if (sellerLink) seller = safeText(sellerLink);
            }

            if (title && price) {
                items.push({ title, price, seller, url });
            }
        }

        log(`全局解析获得 ${items.length} 个结果`);
        return items;
    }

    // ===================== 搜索结果验证 =====================
    function isSearchResultPage() {
        const url = location.href;
        // 检查URL是否包含搜索特征
        return url.includes('search') ||
            url.includes('q=') ||
            url.includes('keyword=') ||
            url.includes('query=');
    }

    function waitForResults(timeout = CONFIG.SEARCH_DELAY, retries = CONFIG.RETRY_COUNT) {
        return new Promise(resolve => {
            let attempts = 0;
            const check = () => {
                const results = parseSearchResults();
                if (results.length > 0) {
                    resolve(results);
                    return;
                }
                attempts++;
                if (attempts >= retries) {
                    resolve([]);
                    return;
                }
                setTimeout(check, timeout / retries);
            };
            // 初始延迟后开始检查
            setTimeout(check, 1000);
        });
    }

    // ===================== 搜索执行 =====================
    async function searchKeyword(keyword) {
        log(`开始搜索: "${keyword}"`);
        updateStatus(`正在搜索: ${keyword}`);

        // 方式1: 直接通过URL导航（更可靠）
        const searchUrl = buildSearchUrl(keyword, 1);
        log(`导航到: ${searchUrl}`);
        window.location.href = searchUrl;
        // 页面会重新加载，届时 onPageLoad 会接管

        // 注意：由于页面会重定向，此函数不会自然返回
        // 脚本会在 onPageLoad 中检测搜索URL并继续执行
    }

    function buildSearchUrl(keyword, page) {
        const encoded = encodeURIComponent(keyword);
        // 闲鱼搜索URL格式
        return `https://www.goofish.com/search?q=${encoded}&page=${page}`;
    }

    // 通过修改输入框进行搜索（备用方案）
    function searchViaInput(keyword) {
        return new Promise((resolve, reject) => {
            try {
                // 查找搜索输入框（模糊匹配）
                const input = findSearchInput();
                if (!input) {
                    log('未找到搜索输入框，使用URL导航方式');
                    reject(new Error('NO_INPUT'));
                    return;
                }

                // 设置搜索关键词
                setNativeInputValue(input, keyword);

                // 触发 input/change 事件
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));

                // 查找并点击搜索按钮，或触发 Enter 键
                setTimeout(() => {
                    const searchBtn = findSearchButton();
                    if (searchBtn) {
                        searchBtn.click();
                    } else {
                        // 触发 Enter 键提交
                        input.dispatchEvent(new KeyboardEvent('keydown', {
                            key: 'Enter',
                            keyCode: 13,
                            which: 13,
                            bubbles: true
                        }));
                    }
                    resolve();
                }, 500);
            } catch (e) {
                reject(e);
            }
        });
    }

    function findSearchInput() {
        // 按优先级尝试多个选择器
        const selectors = [
            'input[class*="search-input"]',
            'input[class*="searchInput"]',
            'input[class*="SearchInput"]',
            'input[placeholder*="搜索"]',
            'input[placeholder*="search"]',
            'input[type="search"]',
            'input[type="text"]',
            'form input[type="text"]',
            '.search-input--WY2l9QD3',  // 用户提供的精确类名
        ];
        for (const sel of selectors) {
            try {
                const el = document.querySelector(sel);
                if (el) return el;
            } catch (e) { }
        }
        return null;
    }

    function findSearchButton() {
        const selectors = [
            'button[class*="search"]',
            'button[class*="Search"]',
            'input[type="submit"]',
            'form button',
            '[class*="search-btn"]',
        ];
        for (const sel of selectors) {
            try {
                const el = document.querySelector(sel);
                if (el) return el;
            } catch (e) { }
        }
        return null;
    }

    // 设置原生 input 值（绕过 React 限制）
    function setNativeInputValue(input, value) {
        // 使用 Object.getOwnPropertyDescriptor 绕过 React 的 value setter
        const nativeSetter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype, 'value'
        );
        if (nativeSetter && nativeSetter.set) {
            nativeSetter.set.call(input, value);
        } else {
            input.value = value;
        }
        input.setAttribute('value', value);

        // 也尝试 React 内部 setter
        const reactKey = Object.keys(input).find(k =>
            k.startsWith('__reactInternalInstance$') ||
            k.startsWith('__reactFiber$')
        );
        if (reactKey) {
            try {
                const fiber = input[reactKey];
                let current = fiber;
                while (current) {
                    if (current.memoizedProps && current.memoizedProps.onChange) {
                        current.memoizedProps.onChange({ target: { value } });
                        break;
                    }
                    current = current.return || current._debugOwner;
                }
            } catch (e) { }
        }
    }

    // ===================== 翻页逻辑 =====================
    async function goToPage(pageNum) {
        log(`跳转到第 ${pageNum} 页`);
        updateStatus(`正在加载第 ${pageNum} 页...`);

        // 修改 URL 中的 page 参数
        const url = new URL(location.href);
        url.searchParams.set('page', pageNum);

        // 如果当前URL中没有page参数，尝试其他参数名
        if (!location.href.includes('page=')) {
            // 查找翻页按钮
            const pageBtn = findPageButton(pageNum);
            if (pageBtn) {
                pageBtn.click();
                await sleep(CONFIG.PAGE_DELAY);
                return;
            }
        }

        window.location.href = url.toString();
        // 页面重新加载后 onPageLoad 会接管
    }

    function findPageButton(pageNum) {
        // 查找分页按钮
        const selectors = [
            `a[href*="page=${pageNum}"]`,
            `button[class*="page"]:nth-child(${pageNum})`,
            `.pagination a`,
            `[class*="pagination"] [class*="item"]`,
            `[class*="Pagination"] [class*="item"]`,
        ];
        for (const sel of selectors) {
            try {
                const items = document.querySelectorAll(sel);
                for (const item of items) {
                    if (safeText(item).trim() === String(pageNum)) {
                        return item;
                    }
                }
            } catch (e) { }
        }
        return null;
    }

    // ===================== 主流程 =====================
    async function processCurrentPage() {
        if (state.isStopped) return;

        updateStatus(`正在解析第 ${state.currentPage} 页结果...`);

        log(`等待页面加载完成...`);
        const results = await waitForResults();

        if (results.length === 0) {
            log(`第 ${state.currentPage} 页未找到结果`);
            addLog(`⚠ 第 ${state.currentPage} 页未找到结果（可能没有更多了）`, 'warn');
            return 'no-more';
        }

        // 标记关键词
        const keyword = state.keywords[state.currentKeywordIndex];
        results.forEach(r => { r.keyword = keyword; });

        state.sessionResults.push(...results);
        state.allResults.push(...results);
        state.totalItems += results.length;

        addLog(`✓ 第 ${state.currentPage} 页: 提取 ${results.length} 条结果`, 'success');
        updateStats();

        return 'ok';
    }

    async function processKeyword(keyword) {
        if (state.isStopped) return;

        state.sessionResults = [];
        state.currentPage = 1;

        addLog(`--- 开始搜索: "${keyword}" ---`, 'info');
        updateKeywordHighlight(keyword);

        // 搜索第一页
        await searchKeyword(keyword);
        // searchKeyword 会重定向页面，所以后面的代码不会立即执行
        // 脚本会在页面重新加载后继续
    }

    // 页面加载后调用的入口
    async function onPageLoad() {
        // 检查是否是搜索页面
        if (!isSearchResultPage()) {
            // 不在搜索页面，可能是首页
            // 如果是首页且有待搜索的关键词，尝试通过输入框搜索
            if (state.isRunning && state.keywords.length > 0) {
                log('检测到非搜索页面，尝试通过输入框搜索...');
                const kw = state.keywords[state.currentKeywordIndex];
                try {
                    await searchViaInput(kw);
                    await sleep(CONFIG.SEARCH_DELAY);
                    await processCurrentPageResults();
                } catch (e) {
                    if (e.message === 'NO_INPUT') {
                        addLog('✗ 未找到搜索输入框，请确认在闲鱼首页或搜索页', 'error');
                        stopSearch();
                    }
                }
            }
            return;
        }

        if (!state.isRunning) return;

        // 检查当前URL中的关键词和页码，恢复状态
        const urlParams = new URL(location.href).searchParams;
        const currentQuery = urlParams.get('q') || urlParams.get('keyword') || urlParams.get('query') || '';
        let urlPage = parseInt(urlParams.get('page') || '1', 10);

        if (currentQuery) {
            // 解码关键词
            const decodedQuery = decodeURIComponent(currentQuery);
            // 找到匹配的关键词索引
            const kwIndex = state.keywords.findIndex(k => k === decodedQuery);
            if (kwIndex >= 0 && kwIndex !== state.currentKeywordIndex) {
                state.currentKeywordIndex = kwIndex;
                state.sessionResults = [];
            }
        }

        // 当前关键词
        const keyword = state.keywords[state.currentKeywordIndex];
        if (!keyword) {
            stopSearch();
            return;
        }

        // 处理当前页面结果
        addLog(`--- 搜索 "${keyword}" 第 ${state.currentPage} 页 ---`, 'info');
        const result = await processCurrentPageResults();

        if (result === 'no-more' || state.currentPage >= CONFIG.MAX_PAGES) {
            // 当前关键词搜索完成，进入下一个关键词
            addLog(`✓ "${keyword}" 搜索完成，共 ${state.sessionResults.length} 条结果`, 'success');
            saveResults();

            state.currentKeywordIndex++;
            if (state.currentKeywordIndex >= state.keywords.length) {
                // 全部完成
                finishSearch();
                return;
            }
            // 开始下一个关键词
            setTimeout(() => {
                processKeyword(state.keywords[state.currentKeywordIndex]);
            }, 1000);
        } else {
            // 继续翻页
            state.currentPage++;
            setTimeout(() => {
                goToPage(state.currentPage);
            }, 1000);
        }
    }

    async function processCurrentPageResults() {
        const result = await processCurrentPage();
        return result;
    }

    function finishSearch() {
        state.isRunning = false;
        updateStatus('搜索完成！');
        addLog(`========== 全部搜索完成 ==========`, 'success');
        addLog(`总计: ${state.totalItems} 条结果，${state.keywords.length} 个关键词`, 'success');
        updateStats();
        saveResults();

        // 显示导出按钮
        showExportButton();
    }

    function stopSearch() {
        state.isRunning = false;
        state.isStopped = true;
        updateStatus('已停止');
        addLog('搜索已停止', 'warn');
    }

    // ===================== 数据存储 =====================
    function saveResults() {
        try {
            const all = state.allResults;
            GM_setValue(CONFIG.STORAGE_KEY, JSON.stringify(all));
            log(`保存 ${all.length} 条结果到 localStorage`);
        } catch (e) {
            log('保存结果失败:', e);
        }
    }

    function loadResults() {
        try {
            const data = GM_getValue(CONFIG.STORAGE_KEY, '[]');
            return JSON.parse(data);
        } catch (e) {
            return [];
        }
    }

    function saveKeywords(keywords) {
        try {
            GM_setValue(CONFIG.STORAGE_KEYWORDS_KEY, JSON.stringify(keywords));
        } catch (e) { }
    }

    function loadKeywords() {
        try {
            const data = GM_getValue(CONFIG.STORAGE_KEYWORDS_KEY, '[]');
            return JSON.parse(data);
        } catch (e) {
            return [];
        }
    }

    // ===================== 导出 =====================
    function exportToCSV(results) {
        if (!results || results.length === 0) {
            alert('没有可导出的数据');
            return;
        }

        // BOM for Excel UTF-8 compatibility
        let csv = '\uFEFF';
        csv += '关键词,标题,价格,卖家,链接\n';

        for (const item of results) {
            const row = [
                escapeCSV(item.keyword || ''),
                escapeCSV(item.title || ''),
                escapeCSV(item.price || ''),
                escapeCSV(item.seller || ''),
                escapeCSV(item.url || ''),
            ];
            csv += row.join(',') + '\n';
        }

        const timestamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
        const filename = `goofish_results_${timestamp}.csv`;

        // 使用 GM_download 或 Blob 下载
        if (typeof GM_download === 'function') {
            const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            GM_download({
                url: url,
                name: filename,
                saveAs: true
            });
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } else {
            // Fallback
            const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            a.click();
            URL.revokeObjectURL(url);
        }
        addLog(`✓ 已导出: ${filename}`, 'success');
    }

    function escapeCSV(str) {
        if (!str) return '';
        str = String(str);
        if (str.includes(',') || str.includes('"') || str.includes('\n')) {
            str = '"' + str.replace(/"/g, '""') + '"';
        }
        return str;
    }

    function showExportButton() {
        const exportBtn = document.getElementById('goofish-export-btn');
        if (exportBtn) {
            exportBtn.style.display = 'block';
            exportBtn.style.background = '#52c41a';
        }
    }

    // ===================== UI 面板 =====================
    function createPanel() {
        // 主容器
        const panel = document.createElement('div');
        panel.id = 'goofish-search-panel';
        panel.innerHTML = `
        <div id="goofish-panel-header">
          <span>闲鱼搜索助手</span>
          <button id="goofish-panel-toggle" title="折叠/展开">◀</button>
        </div>
        <div id="goofish-panel-body">
          <!-- 关键词输入区 -->
          <div class="goofish-section">
            <div class="goofish-section-title">搜索关键词（每行一个）</div>
            <textarea id="goofish-keywords" placeholder="双子兔jsk
Lolita 连衣裙
汉服 襦裙" rows="6"></textarea>
          </div>

          <!-- 设置区 -->
          <div class="goofish-section">
            <div class="goofish-section-title">设置</div>
            <div class="goofish-setting-row">
              <label>搜索页数:</label>
              <input type="number" id="goofish-max-pages" value="3" min="1" max="10" style="width:50px">
            </div>
            <div class="goofish-setting-row">
              <label>搜索延迟(ms):</label>
              <input type="number" id="goofish-search-delay" value="3000" min="1000" max="10000" step="500" style="width:80px">
            </div>
          </div>

          <!-- 控制按钮 -->
          <div class="goofish-btn-row">
            <button id="goofish-start-btn" class="goofish-btn goofish-btn-primary">▶ 开始搜索</button>
            <button id="goofish-stop-btn" class="goofish-btn goofish-btn-danger" disabled>■ 停止</button>
          </div>
          <div class="goofish-btn-row">
            <button id="goofish-export-btn" class="goofish-btn goofish-btn-success">📥 导出CSV</button>
            <button id="goofish-clear-btn" class="goofish-btn goofish-btn-default">清空结果</button>
          </div>

          <!-- 状态区 -->
          <div class="goofish-section">
            <div class="goofish-section-title">搜索状态</div>
            <div id="goofish-status">待命</div>
            <div id="goofish-stats" style="display:none;">
              <span>总结果: <strong id="goofish-stat-total">0</strong></span>
              <span style="margin-left:12px">当前关键词: <strong id="goofish-stat-kw">-</strong></span>
            </div>
          </div>

          <!-- 日志区 -->
          <div class="goofish-section">
            <div class="goofish-section-title">日志</div>
            <div id="goofish-log"></div>
          </div>

          <!-- 结果预览区 -->
          <div class="goofish-section">
            <div class="goofish-section-title">最新结果预览 <span id="goofish-preview-count"></span></div>
            <div id="goofish-preview"></div>
          </div>
        </div>
      `;

        // 添加样式
        GM_addStyle(`
        #goofish-search-panel {
          position: fixed;
          top: 0;
          right: 0;
          width: ${CONFIG.PANEL_WIDTH}px;
          height: 100vh;
          z-index: 99999;
          background: #fff;
          border-left: 2px solid #e8e8e8;
          box-shadow: -4px 0 16px rgba(0,0,0,0.12);
          display: flex;
          flex-direction: column;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
          font-size: 13px;
          color: #333;
          transition: transform 0.3s ease;
          transform: translateX(0);
        }
        #goofish-search-panel.collapsed {
          transform: translateX(${CONFIG.PANEL_WIDTH - 32}px);
        }
        #goofish-search-panel.collapsed #goofish-panel-body {
          display: none;
        }
        #goofish-search-panel.collapsed #goofish-panel-toggle {
          transform: rotate(180deg);
        }

        #goofish-panel-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding: 10px 12px;
          background: linear-gradient(135deg, #ff6b35, #ff8c5a);
          color: #fff;
          font-weight: 600;
          font-size: 15px;
          cursor: default;
          user-select: none;
          flex-shrink: 0;
        }
        #goofish-panel-toggle {
          background: none;
          border: none;
          color: #fff;
          cursor: pointer;
          font-size: 14px;
          padding: 2px 6px;
          border-radius: 4px;
          transition: transform 0.3s, background 0.2s;
        }
        #goofish-panel-toggle:hover {
          background: rgba(255,255,255,0.2);
        }

        #goofish-panel-body {
          flex: 1;
          overflow-y: auto;
          padding: 10px;
          display: flex;
          flex-direction: column;
          gap: 8px;
        }

        .goofish-section {
          border: 1px solid #f0f0f0;
          border-radius: 8px;
          padding: 8px 10px;
          background: #fafafa;
        }
        .goofish-section-title {
          font-weight: 600;
          font-size: 12px;
          color: #666;
          margin-bottom: 6px;
          text-transform: uppercase;
          letter-spacing: 0.5px;
        }

        #goofish-keywords {
          width: 100%;
          box-sizing: border-box;
          border: 1px solid #d9d9d9;
          border-radius: 6px;
          padding: 8px 10px;
          font-size: 13px;
          font-family: inherit;
          resize: vertical;
          outline: none;
          transition: border-color 0.2s;
        }
        #goofish-keywords:focus {
          border-color: #ff6b35;
          box-shadow: 0 0 0 2px rgba(255,107,53,0.1);
        }

        .goofish-setting-row {
          display: flex;
          align-items: center;
          margin-bottom: 4px;
          gap: 8px;
        }
        .goofish-setting-row label {
          font-size: 12px;
          color: #666;
          min-width: 90px;
        }
        .goofish-setting-row input {
          border: 1px solid #d9d9d9;
          border-radius: 4px;
          padding: 2px 6px;
          font-size: 13px;
          outline: none;
        }
        .goofish-setting-row input:focus {
          border-color: #ff6b35;
        }

        .goofish-btn-row {
          display: flex;
          gap: 8px;
        }
        .goofish-btn {
          flex: 1;
          border: none;
          border-radius: 6px;
          padding: 8px 0;
          font-size: 13px;
          font-weight: 500;
          cursor: pointer;
          transition: all 0.2s;
        }
        .goofish-btn:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }
        .goofish-btn-primary {
          background: #ff6b35;
          color: #fff;
        }
        .goofish-btn-primary:hover:not(:disabled) {
          background: #e55a2b;
        }
        .goofish-btn-danger {
          background: #ff4d4f;
          color: #fff;
        }
        .goofish-btn-danger:hover:not(:disabled) {
          background: #e04345;
        }
        .goofish-btn-success {
          background: #73d13d;
          color: #fff;
        }
        .goofish-btn-success:hover:not(:disabled) {
          background: #5cb82b;
        }
        .goofish-btn-default {
          background: #fff;
          color: #666;
          border: 1px solid #d9d9d9;
        }
        .goofish-btn-default:hover:not(:disabled) {
          border-color: #ff6b35;
          color: #ff6b35;
        }

        #goofish-status {
          font-size: 13px;
          color: #ff6b35;
          font-weight: 500;
        }
        #goofish-stats {
          margin-top: 4px;
          font-size: 11px;
          color: #888;
        }
        #goofish-stats strong {
          color: #333;
        }

        #goofish-log {
          max-height: 120px;
          overflow-y: auto;
          font-size: 11px;
          font-family: Menlo, Consolas, monospace;
          background: #1e1e1e;
          color: #d4d4d4;
          border-radius: 4px;
          padding: 6px 8px;
          line-height: 1.5;
          white-space: pre-wrap;
          word-break: break-all;
        }
        #goofish-log .log-info { color: #569cd6; }
        #goofish-log .log-success { color: #4ec9b0; }
        #goofish-log .log-warn { color: #ce9178; }
        #goofish-log .log-error { color: #f44747; }

        #goofish-preview {
          max-height: 180px;
          overflow-y: auto;
          font-size: 11px;
        }
        #goofish-preview-count {
          font-size: 11px;
          color: #999;
          font-weight: normal;
        }
        .goofish-preview-item {
          padding: 4px 6px;
          border-bottom: 1px solid #f0f0f0;
          line-height: 1.4;
        }
        .goofish-preview-item .pi-title {
          color: #333;
          font-weight: 500;
        }
        .goofish-preview-item .pi-price {
          color: #ff6b35;
          font-weight: 600;
          margin-right: 8px;
        }
        .goofish-preview-item .pi-seller {
          color: #999;
          font-size: 10px;
        }
        .goofish-preview-item .pi-kw {
          color: #1890ff;
          font-size: 10px;
          margin-right: 6px;
          background: #e6f7ff;
          padding: 0 3px;
          border-radius: 2px;
        }

        /* 页面主体右边距，给面板让位 */
        body {
          margin-right: ${CONFIG.PANEL_WIDTH}px !important;
          transition: margin-right 0.3s ease;
        }
        #goofish-search-panel.collapsed ~ body,
        body.panel-collapsed {
          margin-right: 32px !important;
        }

        @media (max-width: 768px) {
          #goofish-search-panel {
            width: 100%;
            transform: translateX(0);
          }
          body {
            margin-right: 0 !important;
          }
          #goofish-search-panel.collapsed {
            transform: translateX(calc(100% - 32px));
          }
        }
      `);

        return panel;
    }

    function initPanel() {
        const panel = createPanel();
        document.body.appendChild(panel);

        // 恢复保存的关键词
        const savedKeywords = loadKeywords();
        if (savedKeywords.length > 0) {
            document.getElementById('goofish-keywords').value = savedKeywords.join('\n');
        }

        // 恢复保存的结果
        const savedResults = loadResults();
        if (savedResults.length > 0) {
            state.allResults = savedResults;
            state.totalItems = savedResults.length;
            updateStats();
            updatePreview(savedResults.slice(-10));
            showExportButton();
        }

        // 事件绑定
        bindEvents();

        // 更新 body 样式
        updateBodyMargin();
    }

    function updateBodyMargin() {
        if (document.body) {
            document.body.style.marginRight = CONFIG.PANEL_WIDTH + 'px';
        }
    }

    function bindEvents() {
        // 折叠/展开
        document.getElementById('goofish-panel-toggle').addEventListener('click', () => {
            const panel = document.getElementById('goofish-search-panel');
            const isCollapsed = panel.classList.toggle('collapsed');
            const toggleBtn = document.getElementById('goofish-panel-toggle');
            toggleBtn.textContent = isCollapsed ? '▶' : '◀';

            if (document.body) {
                document.body.style.marginRight = isCollapsed ? '32px' : CONFIG.PANEL_WIDTH + 'px';
            }
        });

        // 开始搜索
        document.getElementById('goofish-start-btn').addEventListener('click', startSearch);

        // 停止搜索
        document.getElementById('goofish-stop-btn').addEventListener('click', () => {
            state.isStopped = true;
            stopSearch();
            document.getElementById('goofish-stop-btn').disabled = true;
            document.getElementById('goofish-start-btn').disabled = false;
        });

        // 导出CSV
        document.getElementById('goofish-export-btn').addEventListener('click', () => {
            exportToCSV(state.allResults);
        });

        // 清空结果
        document.getElementById('goofish-clear-btn').addEventListener('click', () => {
            if (confirm('确定要清空所有搜索结果吗？')) {
                state.allResults = [];
                state.sessionResults = [];
                state.totalItems = 0;
                GM_setValue(CONFIG.STORAGE_KEY, '[]');
                updateStats();
                updatePreview([]);
                document.getElementById('goofish-export-btn').style.display = '';
                document.getElementById('goofish-preview-count').textContent = '';
                addLog('结果已清空', 'info');
            }
        });

        // 设置变更
        document.getElementById('goofish-max-pages').addEventListener('change', function () {
            CONFIG.MAX_PAGES = parseInt(this.value, 10) || 3;
        });
        document.getElementById('goofish-search-delay').addEventListener('change', function () {
            CONFIG.SEARCH_DELAY = parseInt(this.value, 10) || 3000;
        });

        // 关键词变更时自动保存
        document.getElementById('goofish-keywords').addEventListener('input', function () {
            const keywords = getKeywords();
            saveKeywords(keywords);
        });
    }

    function getKeywords() {
        const raw = document.getElementById('goofish-keywords').value || '';
        return raw.split('\n')
            .map(s => s.trim())
            .filter(s => s.length > 0);
    }

    function startSearch() {
        const keywords = getKeywords();
        if (keywords.length === 0) {
            alert('请输入至少一个搜索关键词');
            return;
        }

        state.isRunning = true;
        state.isStopped = false;
        state.keywords = keywords;
        state.currentKeywordIndex = 0;
        state.currentPage = 1;
        state.sessionResults = [];
        state.totalItems = state.allResults.length;

        document.getElementById('goofish-start-btn').disabled = true;
        document.getElementById('goofish-stop-btn').disabled = false;
        document.getElementById('goofish-log').innerHTML = '';

        addLog(`开始搜索 ${keywords.length} 个关键词，每个搜索前 ${CONFIG.MAX_PAGES} 页`, 'info');
        updateStats();

        // 开始第一个关键词的搜索
        processKeyword(keywords[0]);
    }

    function updateStatus(text) {
        const statusEl = document.getElementById('goofish-status');
        if (statusEl) statusEl.textContent = text;
    }

    function updateKeywordHighlight(keyword) {
        const el = document.getElementById('goofish-stat-kw');
        if (el) el.textContent = keyword;
    }

    function updateStats() {
        document.getElementById('goofish-stats').style.display = 'block';
        document.getElementById('goofish-stat-total').textContent = state.totalItems;
        const kw = state.keywords[state.currentKeywordIndex];
        document.getElementById('goofish-stat-kw').textContent = kw || '-';
    }

    function addLog(msg, type = 'info') {
        const logEl = document.getElementById('goofish-log');
        if (!logEl) return;
        const line = document.createElement('div');
        line.className = 'log-' + type;
        line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
        logEl.appendChild(line);
        logEl.scrollTop = logEl.scrollHeight;
    }

    function updatePreview(results) {
        const previewEl = document.getElementById('goofish-preview');
        const countEl = document.getElementById('goofish-preview-count');
        if (!previewEl) return;

        if (!results || results.length === 0) {
            previewEl.innerHTML = '<div style="color:#999;font-size:11px;">暂无结果</div>';
            if (countEl) countEl.textContent = '';
            return;
        }

        if (countEl) countEl.textContent = `(最近${Math.min(results.length, 10)}条)`;

        previewEl.innerHTML = results.slice(-10).reverse().map(r => `
        <div class="goofish-preview-item">
          <span class="pi-kw">${escapeHTML(r.keyword || '')}</span>
          <span class="pi-price">${escapeHTML(r.price || '')}</span>
          <span class="pi-title">${escapeHTML((r.title || '').substring(0, 40))}</span>
          ${r.seller ? `<span class="pi-seller">卖家:${escapeHTML(r.seller)}</span>` : ''}
        </div>
      `).join('');
    }

    function escapeHTML(str) {
        if (!str) return '';
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    // ===================== 初始化 =====================
    function init() {
        log('闲鱼多关键词搜索助手已加载');

        // 检查是否已注入面板
        if (document.getElementById('goofish-search-panel')) return;

        // 创建面板
        initPanel();

        // 检查是否在搜索页面且有待执行的任务
        const savedKeywords = loadKeywords();
        const isSearchPage = isSearchResultPage();

        if (isSearchPage && savedKeywords.length > 0) {
            log('检测到搜索页面和已保存的关键词');
        }

        // 简单的结果更新：如果在搜索页面，自动解析当前结果
        if (isSearchPage) {
            setTimeout(async () => {
                const results = await waitForResults(CONFIG.SEARCH_DELAY, 1);
                if (results.length > 0) {
                    const keyword = new URL(location.href).searchParams.get('q') || '';
                    if (keyword) {
                        results.forEach(r => { r.keyword = decodeURIComponent(keyword); });
                        state.allResults = [...state.allResults, ...results];
                        state.totalItems = state.allResults.length;
                        saveResults();
                        updateStats();
                        updatePreview(state.allResults.slice(-10));
                        showExportButton();
                    }
                    addLog(`检测到 ${results.length} 条搜索结果（自动提取）`, 'success');
                }
            }, 2000);
        }
    }

    // ===================== URL 变化监听 =====================
    // 监听 SPA 的 URL 变化（pushState/replaceState）
    let lastUrl = location.href;
    function checkUrlChange() {
        if (location.href !== lastUrl) {
            const oldUrl = lastUrl;
            lastUrl = location.href;
            log(`URL 变化: ${oldUrl} -> ${lastUrl}`);

            if (state.isRunning && isSearchResultPage()) {
                onPageLoad();
            }
        }
    }

    // 劫持 pushState 和 replaceState
    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;
    history.pushState = function () {
        originalPushState.apply(history, arguments);
        setTimeout(checkUrlChange, 100);
    };
    history.replaceState = function () {
        originalReplaceState.apply(history, arguments);
        setTimeout(checkUrlChange, 100);
    };
    window.addEventListener('popstate', () => setTimeout(checkUrlChange, 100));
    window.addEventListener('hashchange', () => setTimeout(checkUrlChange, 100));

    // 定时检查 URL 变化（兜底）
    setInterval(checkUrlChange, 2000);

    // ===================== 启动 =====================
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    log('脚本初始化完成');
})();
