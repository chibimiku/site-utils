// ==UserScript==
// @name         Twitter/X 内容采集器
// @namespace    http://tampermonkey.net/
// @version      1.21
// @description  自动采集 Twitter/X 首页时间线上的内容，滚动采集后分批保存，支持 LLM 分类。
// @author       AI Assistant
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        unsafeWindow
// @connect      localhost
// @connect      127.0.0.1
// @connect      pbs.twimg.com
// @connect      video.twimg.com
// @connect      twimg.com
// ==/UserScript==

(function () {
  "use strict";

  // ==================== 配置 ====================

  const SERVER_URL = "http://127.0.0.1:8765";
  const BATCH_SIZE = 50; // 每 N 条汇总一次
  const MAX_DURATION_MS = 30 * 60 * 1000; // 最大采集时长（30 分钟）
  const SCROLL_INTERVAL_MS = 2000; // 滚动间隔
  const IDLE_THRESHOLD_MS = 10000; // 连续无新内容超过此时间则停止
  const RETRY_DELAYS = [3000, 6000, 12000, 30000]; // 重试延迟(ms)，4 次后保持最后间隔
  const CLASSIFICATION_CATEGORIES = [
    "lolita服装写真",
    "lolita服装贩售",
    "梗图",
    "R-18",
    "游戏制作",
    "生活",
    "其他",
  ];

  // ==================== 状态 ====================

  let running = false;
  let collecting = false; // 防止 setInterval 重入（录制视频时阻塞后续调用）
  let startTime = null;
  let collectedTweets = []; // 当前批次缓存
  let allSentIds = new Set(); // 已发送到服务端的推文 ID（用于全局去重）
  let batchIndex = 0;
  let lastNewContentTime = Date.now();
  let scrollTimer = null;
  let idleTimer = null;
  let maxDurationTimer = null;
  let retryTimer = null; // 重试定时器
  let panelEl = null;
  let blocked = false; // 后端不可用时阻塞采集
  let retryCount = 0; // 当前重试次数
  let pendingBatch = null; // 待重试的批次 { tweets, batchIdx }
  let unclassifiedBatchCount = 0; // 未分类批次计数（触发增量分类用）
  let classifying = false; // 正在分类中，避免重复触发

  const AUTO_CLASSIFY_THRESHOLD = 3; // 积累 N 批未分类数据后自动触发增量分类

  // ==================== 日志 ====================

  function log(msg, style) {
    const extra = style || "";
    console.log("%c[TwitterCollector]%c " + msg,
      "background:#1da1f2;color:#fff;padding:1px 4px;border-radius:2px;", extra);
  }

  // ==================== HTTP 通信 ====================

  function apiRequest(method, path, body, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const url = SERVER_URL + path;
      const opts = {
        method: method,
        url: url,
        headers: { "Content-Type": "application/json" },
        timeout: timeoutMs,
        onload: (r) => {
          try {
            resolve(JSON.parse(r.responseText));
          } catch (e) {
            reject(new Error("JSON 解析失败: " + r.responseText));
          }
        },
        onerror: (e) => reject(new Error("网络请求失败: " + url)),
        ontimeout: () => reject(new Error("请求超时: " + url)),
      };
      if (body) {
        opts.data = JSON.stringify(body);
      }
      GM_xmlhttpRequest(opts);
    });
  }

  // ==================== 推文提取 ====================

  function extractTweet(article) {
    // 获取推文链接作为唯一 ID
    const linkEl = article.querySelector('a[href*="/status/"]');
    let href = linkEl ? linkEl.getAttribute("href") : null;
    if (!href) return null;

    // 补全为完整 URL
    if (href.startsWith("/")) {
      href = "https://x.com" + href;
    }

    // 生成唯一 ID
    const match = href.match(/\/status\/(\d+)/);
    const id = match ? match[1] : href;

    // 提取文本
    const textEl = article.querySelector('[data-testid="tweetText"]');
    const text = textEl ? textEl.innerText.trim() : "";

    // 提取用户名区域
    const nameEl = article.querySelector('[data-testid="User-Name"]');
    const displayName = nameEl ? _extractDisplayName(nameEl) : "";
    const handle = nameEl ? _extractHandle(nameEl) : "";

    // === 图片 ===
    const images = _extractImages(article);
    // === 视频 ===
    const videos = _extractVideos(article);

    // 时间
    const timeEl = article.querySelector("time");
    const timestamp = timeEl ? timeEl.getAttribute("datetime") : "";

    // 互动数据
    const likeEl = article.querySelector('[data-testid="like"]');
    const replyEl = article.querySelector('[data-testid="reply"]');
    const repostEl = article.querySelector('[data-testid="retweet"]');

    const likes = likeEl ? (likeEl.getAttribute("aria-label") || "").replace(/\D/g, "") || "0" : "";
    const replies = replyEl ? (replyEl.getAttribute("aria-label") || "").replace(/\D/g, "") || "0" : "";
    const reposts = repostEl ? (repostEl.getAttribute("aria-label") || "").replace(/\D/g, "") || "0" : "";

    // 日志：发现媒体资源时输出
    if (images.length > 0 || videos.length > 0) {
      log(`📎 @${handle}: ${images.length} 图片, ${videos.length} 视频`, "color:#8899a6;");
    }

    return {
      id: id,
      href: href,
      displayName: displayName,
      handle: handle,
      text: text,
      hasImage: images.length > 0,
      hasVideo: videos.length > 0,
      images: images,
      videos: videos,
      timestamp: timestamp,
      likes: likes,
      replies: replies,
      reposts: reposts,
      collectedAt: new Date().toISOString(),
    };
  }

  /** 从 User-Name 区域内提取 @handle */
  function _extractHandle(nameEl) {
    // 方案1：查找所有直接包含 @ 的 span/div
    const allSpans = nameEl.querySelectorAll("span");
    for (const span of allSpans) {
      const t = span.innerText.trim();
      if (t.startsWith("@")) return t;
    }

    // 方案2：查找 User-Name 下第二个链接（第一个是用户名，第二个有时是 @handle）
    const links = nameEl.querySelectorAll("a");
    for (const link of links) {
      const t = link.innerText.trim();
      if (t.startsWith("@")) return t;
      // 有些情况下 href 直接包含 handle
      const lh = link.getAttribute("href") || "";
      const m = lh.match(/^\/(\w+)/);
      if (m && t && !t.includes("·")) return "@" + m[1];
    }

    // 方案3：回退到全文拆分
    const full = nameEl.innerText.trim();
    const parts = full.split("\n").filter(Boolean);
    for (const p of parts) {
      if (p.startsWith("@")) return p;
    }
    return parts.length > 1 ? parts[1] : "";
  }

  /** 从 User-Name 区域内提取显示名称 */
  function _extractDisplayName(nameEl) {
    // 直接取第一个链接中的文本（通常是显示名称）
    const firstLink = nameEl.querySelector("a");
    if (firstLink) {
      const spans = firstLink.querySelectorAll("span");
      // 取第一个非空的 span 文本
      for (const s of spans) {
        const t = s.innerText.trim();
        if (t && !t.startsWith("@")) return t;
      }
      const t = firstLink.innerText.trim();
      if (t && !t.startsWith("@")) return t;
    }

    // 回退：取全文中第一行
    const full = nameEl.innerText.trim();
    const parts = full.split("\n").filter(Boolean);
    return parts.length > 0 ? parts[0] : "";
  }

  /** 提取推文中的所有图片 URL（只获取推文内容中的媒体图片，过滤头像/emoji/视频缩略图） */
  function _extractImages(article) {
    const urls = new Set();

    // 多种方式获取图片 URL
    const imgs = article.querySelectorAll('img');
    const photoContainers = article.querySelectorAll('[data-testid="tweetPhoto"] img');

    const allImgEls = [...imgs, ...photoContainers];
    let totalImgs = allImgEls.length;
    let filtered = 0;

    for (const img of allImgEls) {
      // 优先用 .src 属性（浏览器已解码 &amp; → &），fallback 到 attribute
      let src = img.src || img.currentSrc || "";
      if (!src || src.startsWith("data:") || src.startsWith("blob:")) {
        src = img.getAttribute("data-src") || "";
      }
      if (!src) {
        src = img.getAttribute("srcset") || "";
        if (src) {
          const parts = src.split(",");
          const last = parts[parts.length - 1].trim();
          src = last.split(" ")[0];
        }
      }
      // fallback: getAttribute 可能含 HTML 实体 &amp;（浏览器不解析 data-src/srcset 的值）
      if (!src) {
        src = img.getAttribute("src") || "";
      }
      // 统一处理 HTML 实体
      if (src) {
        src = src.replace(/&amp;/g, "&");
      }

      if (!src || !src.startsWith("http")) continue;

      // 过滤掉非内容图片
      if (src.includes("/profile_images/") ||
          src.includes("/emoji/") ||
          src.includes("/amplify_video_thumb/") ||
          src.includes("/ext_tw_video_thumb/")) {
        filtered++;
        continue;
      }

      // 必须是 twimg.com 的媒体图片
      if (!src.includes("twimg.com")) continue;
      if (!src.includes("/media/") && !src.includes("/ton.")) continue;

      // 转为原图 URL：确保 &name=orig
      if (src.includes("&name=")) {
        src = src.replace(/&name=[^&]+/, "&name=orig");
      } else {
        src = src.includes("?") ? src + "&name=orig" : src + "?name=orig";
      }

      urls.add(src);
    }

    return [...urls];
  }

  /** 提取推文中的视频信息（预览图 + 视频源 + 可下载URL） */
  function _extractVideos(article) {
    const result = [];
    const videos = article.querySelectorAll("video");
    if (videos.length > 0) {
      log(`  [extract] 发现 ${videos.length} 个 <video> 元素`, "color:#8899a6;");
    }
    for (const video of videos) {
      const entry = {};
      const poster = video.getAttribute("poster");
      if (poster) {
        entry.poster = poster;
        // 从 poster URL 提取 video_id
        const idMatch = poster.match(/\/(\d{15,})\//);
        if (idMatch) entry.video_id = idMatch[1];
      }

      // 收集所有 source URL
      const sources = video.querySelectorAll("source");
      entry.sources = [];
      entry.download_url = null;
      for (const src of sources) {
        const srcUrl = src.getAttribute("src") || "";
        if (!srcUrl) continue;
        entry.sources.push(srcUrl);
        if (!srcUrl.startsWith("blob:") && !entry.download_url) {
          entry.download_url = srcUrl;
        }
      }

      // 如果 source 里没有真实 URL，尝试从 poster 构造下载地址
      if (!entry.download_url && entry.video_id) {
        if (poster.includes("amplify_video_thumb")) {
          entry.download_url = `https://video.twimg.com/amplify_video/${entry.video_id}/vid/avc1/`;
        } else if (poster.includes("ext_tw_video_thumb")) {
          entry.download_url = `https://video.twimg.com/ext_tw_video/${entry.video_id}/pu/vid/avc1/`;
        }
      }

      if (entry.poster || entry.sources.length > 0 || entry.video_id) {
        result.push(entry);
      }
    }
    if (result.length > 0) {
      log(`  [extract] 提取到 ${result.length} 个视频: sources=${result.map(v=>v.sources.length).join(',')}, dl=${result.map(v=>v.download_url||'null').join(',')}`, "color:#8899a6;");
    }
    return result;
  }

  function scanTweets() {
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    if (!articles.length) {
      log("未找到推文元素，当前页面可能不是时间线视图");
      return [];
    }

    const newTweets = [];
    for (const article of articles) {
      const tweet = extractTweet(article);
      if (!tweet) continue;

      // 使用 id 去重（全局 + 当前批次）
      if (allSentIds.has(tweet.id)) continue;

      // 检查当前批次内是否已有
      const exists = collectedTweets.some((t) => t.id === tweet.id);
      if (exists) continue;

      newTweets.push(tweet);
      allSentIds.add(tweet.id);
    }

    return newTweets;
  }

  // ==================== 服务器连通性检测 ====================

  async function testServerConnection() {
    log("正在检测服务器连接...", "color:#1da1f2;");
    updateServerStatus("检测中...");
    try {
      const resp = await apiRequest("GET", "/api/status");
      if (resp.ok) {
        const info = `在线 | ${resp.batches} 批 / ${resp.total_tweets} 条`;
        log(`服务器连接正常 - ${info}`, "color:#4caf50;");
        updateServerStatus(info);
        return { ok: true, info: info };
      }
      throw new Error("状态异常");
    } catch (e) {
      log(`服务器连接失败: ${e.message}`, "color:#f44336;");
      updateServerStatus("离线 ✗");
      return { ok: false, error: e.message };
    }
  }

  // ==================== 数据发送 ====================

  /** 实际执行一次保存请求 */
  async function _doSendBatch(tweets, batchIdx) {
    log(`发送第 ${batchIdx} 批，共 ${tweets.length} 条推文...`);
    const resp = await apiRequest("POST", "/api/data/save", {
      tweets: tweets,
      batch_index: batchIdx,
    });
    if (!resp.ok) {
      throw new Error(resp.error || "服务器返回失败");
    }
    return resp;
  }

  /** 带重试的批次发送。失败时进入阻塞模式，持续重试直到成功 */
  async function sendBatch() {
    if (collectedTweets.length === 0) return;

    batchIndex++;
    const tweets = [...collectedTweets];
    collectedTweets = [];

    const success = await _sendWithRetry(tweets, batchIndex);
    if (success) {
      retryCount = 0;
      // 成功后检查是否需要增量分类
      unclassifiedBatchCount++;
      _tryIncrementalClassify();
    }
  }

  // ==================== 媒体下载（浏览器端，有登录态） ====================

  /** Twitter 视频常见分辨率 */
  const TWITTER_VIDEO_RESOLUTIONS = [
    "1920x1080", "1280x720", "640x360", "320x180",
    "1080x1920", "720x1280", "360x640",
    "1080x1080", "720x720", "480x480", "240x240",
  ];

  /** Twitter 视频文件名常见模式 */
  const TWITTER_VIDEO_FILENAME_PATTERNS = [
    "{res}.mp4", "{res}_1.mp4", "{res}_2.mp4",
    "{res}v1.mp4", "{res}v2.mp4",
    "{res}v3.mp4", "{res}v4.mp4",
  ];

  /** 用 GM_xmlhttpRequest 下载文件，返回 { blob, filename, status } 或 { error } */
  function _gmDownload(url, timeoutMs = 120000) {
    return new Promise((resolve) => {
      const opts = {
        method: "GET",
        url: url,
        responseType: "blob",
        timeout: timeoutMs,
        onload: (r) => {
          if (r.status === 200 && r.response) {
            // 从 URL 推断扩展名：path 或 format 参数
            let baseName = url.split("/").pop().split("?")[0];
            let ext = "";
            try {
              const u = new URL(url);
              const fmt = u.searchParams.get("format") || "";
              if (fmt && fmt.includes("jp")) ext = ".jpg";
              else if (fmt === "png") ext = ".png";
              else if (fmt === "webp") ext = ".webp";
              else if (fmt === "gif") ext = ".gif";
            } catch (e) {}
            // fallback: 从 path 推断
            if (!ext) {
              const m = baseName.match(/\.(jpe?g|png|webp|gif|mp4)(\?|$)/i);
              if (m) ext = "." + m[1].toLowerCase();
            }
            // 最终兜底
            if (!ext) ext = ".jpg";
            const fname = baseName + ext;
            resolve({ blob: r.response, filename: fname, status: 200 });
          } else {
            resolve({ error: `HTTP ${r.status}`, status: r.status });
          }
        },
        onerror: () => resolve({ error: "网络错误" }),
        ontimeout: () => resolve({ error: "超时" }),
      };

      // Twitter CDN 需要 Referer，否则返回 403
      if (url.includes("twimg.com")) {
        opts.headers = {
          "Referer": "https://x.com/",
          "Origin": "https://x.com",
        };
      }

      GM_xmlhttpRequest(opts);
    });
  }

  /** 上传文件到服务器 */
  function _gmUpload(tweetId, blob, filename, mediaType) {
    return new Promise((resolve) => {
      const formData = new FormData();
      formData.append("file", blob, filename);
      formData.append("tweet_id", tweetId);
      formData.append("media_type", mediaType);
      formData.append("filename", filename);

      GM_xmlhttpRequest({
        method: "POST",
        url: SERVER_URL + "/api/media/upload",
        data: formData,
        timeout: 120000,
        onload: (r) => {
          try { resolve(JSON.parse(r.responseText)); } catch (e) { resolve(null); }
        },
        onerror: () => resolve(null),
        ontimeout: () => resolve(null),
      });
    });
  }

  /** 浏览器端下载单张图片并上传 */
  async function _downloadImage(tweetId, imgUrl) {
    log(`  [img] ↓ 下载中: ${imgUrl.split("/").pop().split("?")[0]}`, "color:#8899a6;");
    const result = await _gmDownload(imgUrl, 60000);
    if (result.error) {
      log(`  [img] ✗ ${result.error}: ${imgUrl.split("/").pop()}`, "color:#ff9800;");
      return false;
    }
    const uploadRes = await _gmUpload(tweetId, result.blob, result.filename, "image");
    if (uploadRes && uploadRes.ok) {
      log(`  [img] ✓ 已保存: ${result.filename}`, "color:#4caf50;");
      return true;
    }
    log(`  [img] ✗ 上传失败: ${result.filename}`, "color:#ff9800;");
    return false;
  }

  /** 浏览器端下载单个视频（尝试候选URL列表，取第一个成功的）并上传 */
  async function _downloadVideo(tweetId, candidateUrls, tweetUrl) {
    // 逐个尝试候选 URL（并发 3 个一批，找到第一个成功的就停止）
    const BATCH = 3;
    for (let i = 0; i < candidateUrls.length; i += BATCH) {
      const batch = candidateUrls.slice(i, i + BATCH);
      const results = await Promise.all(batch.map((url) => _gmDownload(url, 180000)));
      for (const r of results) {
        if (r && !r.error && r.blob && r.blob.size > 1000) {
          const uploadRes = await _gmUpload(tweetId, r.blob, r.filename, "video");
          if (uploadRes && uploadRes.ok) {
            log(`  [video] ✓ ${r.filename} (${(r.blob.size / 1024 / 1024).toFixed(1)}MB)`, "color:#4caf50;");
            return true;
          }
          log(`  [video] ✗ 上传失败: ${r.filename}`, "color:#ff9800;");
        }
      }
      // 本轮全部失败，输出第一个错误作为参考
      const firstErr = results.find(r => r && r.error);
      if (firstErr) {
        log(`  [video] 第${Math.floor(i/BATCH)+1}轮 ${batch.length} 个全失败 (例: ${firstErr.error})`, "color:#ff9800;");
      }
    }

    // 所有候选 URL 都失败，尝试服务端 yt-dlp 兜底
    if (tweetUrl) {
      try {
        const resp = await apiRequest("POST", "/api/media/download-video", { tweet_url: tweetUrl }, 300000);
        if (resp.ok && resp.count > 0) {
          log(`  [video] ✓ yt-dlp 兜底成功 (${resp.count} 个文件)`, "color:#4caf50;");
          return true;
        } else {
          log(`  [video] ✗ yt-dlp 兜底失败: ${resp.error || "无文件"}`, "color:#ff9800;");
        }
      } catch (e) {
        log(`  [video] ✗ yt-dlp 请求失败: ${e.message}`, "color:#ff9800;");
      }
    }
    return false;
  }

  /** 通过 MediaRecorder 录制播放中的视频（blob URL 被 MediaSource 独占时唯一可靠方式） */
  async function _downloadBlobVideo(tweetId, vid) {
    const videoId = vid.video_id;
    if (!videoId) {
      log(`  [video] ✗ 无 video_id`, "color:#ff9800;");
      return false;
    }

    const videoEl = document.querySelector(`video[poster*="${videoId}"]`);
    if (!videoEl) {
      log(`  [video] ✗ 找不到 <video>`, "color:#ff9800;");
      return false;
    }

    if (typeof MediaRecorder === "undefined") {
      log(`  [video] ✗ 浏览器不支持 MediaRecorder`, "color:#ff9800;");
      return false;
    }

    log(`  [video] 🎬 播放触发缓冲...`, "color:#8899a6;");
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.currentTime = 0;
    videoEl.playbackRate = 1;

    // 先播放，等待视频数据加载（有轨道后 captureStream 才有效）
    try { await videoEl.play(); } catch (e) {
      log(`  [video] play() 被阻止: ${e.message}`, "color:#ff9800;");
    }

    // 等待视频轨道可用（captureStream 需要至少一个音视频轨道）
    log(`  [video] 等待轨道就绪...`, "color:#8899a6;");
    await new Promise((resolve) => {
      const check = () => {
        try {
          const s = videoEl.captureStream();
          if (s.getVideoTracks().length > 0 || s.getAudioTracks().length > 0) {
            s.getTracks().forEach(t => t.stop());
            resolve("tracks_ready");
            return;
          }
        } catch (e) { /* 继续等待 */ }
        if (videoEl.readyState >= 2) {
          resolve("readyState=" + videoEl.readyState);
          return;
        }
        t = setTimeout(check, 500);
      };
      let t = setTimeout(check, 500);
      const forceTimeout = setTimeout(() => resolve("timeout"), 15000);
      videoEl.addEventListener("playing", () => {
        clearTimeout(forceTimeout);
        clearTimeout(t);
        // playing 后再等一秒让轨道稳定
        setTimeout(() => resolve("playing"), 1000);
      }, { once: true });
    });
    log(`  [video] 轨道就绪, readyState=${videoEl.readyState}`, "color:#8899a6;");

    // 暂停并回到开头（之前播放触发的缓冲已读秒，需要重头开始录）
    videoEl.pause();
    videoEl.currentTime = 0;
    log(`  [video] 回到 0s, 准备录制`, "color:#8899a6;");

    // 用 captureStream 获取视频流
    let stream;
    try {
      stream = videoEl.captureStream();
    } catch (e) {
      log(`  [video] ✗ captureStream 失败: ${e.message}`, "color:#ff9800;");
      return false;
    }
    if (stream.getVideoTracks().length === 0) {
      log(`  [video] ✗ 视频流无轨道`, "color:#ff9800;");
      return false;
    }

    // 选择最佳编码器
    // ...
    const mimeTypes = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
    let selectedMime = "";
    for (const mt of mimeTypes) {
      if (MediaRecorder.isTypeSupported(mt)) { selectedMime = mt; break; }
    }
    if (!selectedMime) {
      log(`  [video] ✗ 无可用编码器`, "color:#ff9800;");
      return false;
    }

    // 开始录制（每秒收集一次数据）
    const chunks = [];
    let recError = null;
    const recorder = new MediaRecorder(stream, { mimeType: selectedMime, videoBitsPerSecond: 5000000 });
    recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
    recorder.onerror = (e) => { recError = e; };
    recorder.start(1000);
    log(`  [video] 录制已启动 (mime: ${selectedMime})`, "color:#8899a6;");

    // 从头播放，等播完
    try { await videoEl.play(); } catch (e) {
      log(`  [video] play() 被阻止: ${e.message}`, "color:#ff9800;");
    }

    const dur = videoEl.duration;
    log(`  [video] duration=${dur}s, readyState=${videoEl.readyState}, chunks=${chunks.length}`, "color:#8899a6;");
    const maxWait = (isFinite(dur) && dur > 0) ? (dur * 1000 + 10000) : 120000;

    // 等待视频播完
    await new Promise((resolve) => {
      const done = (reason) => {
        clearTimeout(t);
        videoEl.removeEventListener("ended", done);
        log(`  [video] 播放结束: ${reason}`, "color:#8899a6;");
        resolve();
      };
      const t = setTimeout(() => done("timeout"), maxWait);
      videoEl.addEventListener("ended", done, { once: true });
    });

    // 请求剩余数据并停止录制
    if (recorder.state === "recording") {
      recorder.requestData(); // 先清空缓冲区
      recorder.stop();
      await new Promise((r) => { recorder.onstop = r; });
    }

    videoEl.pause();
    log(`  [video] 录制结束: chunks=${chunks.length}, totalSize=${(chunks.reduce((s,c)=>s+c.size,0)/1024/1024).toFixed(2)}MB`, "color:#8899a6;");

    if (recError) {
      log(`  [video] ✗ 录制出错: ${recError}`, "color:#ff9800;");
      return false;
    }
    if (chunks.length === 0) {
      log(`  [video] ✗ 录制数据为空`, "color:#ff9800;");
      return false;
    }

    // 合并 chunks 并上传
    const blob = new Blob(chunks, { type: selectedMime });
    const ext = selectedMime.includes("webm") ? "webm" : "mp4";
    const fname = `video_${tweetId}_${(blob.size / 1024 / 1024).toFixed(1)}MB.${ext}`;
    log(`  [video] ↓ 上传: ${(blob.size / 1024 / 1024).toFixed(1)}MB`, "color:#8899a6;");

    const uploadRes = await _gmUpload(tweetId, blob, fname, "video");
    if (uploadRes && uploadRes.ok) {
      log(`  [video] ✓ 已保存`, "color:#4caf50;");
      return true;
    }
    log(`  [video] ✗ 上传失败`, "color:#ff9800;");
    return false;
  }

  /** 构造 Twitter 视频的候选下载 URL 列表 */
  function _buildVideoCandidateUrls(videoInfo) {
    const urls = new Set();

    // 策略1: source 标签中的直接 URL
    for (const src of (videoInfo.sources || [])) {
      if (src && !src.startsWith("blob:")) {
        urls.add(src);
      }
    }

    // 策略2: download_url 如果是完整 URL
    const dlUrl = videoInfo.download_url || "";
    if (dlUrl && dlUrl.startsWith("http") && !dlUrl.endsWith("/")) {
      urls.add(dlUrl);
    }

    // 策略3: download_url 是 base URL，拼接分辨率+文件名
    if (dlUrl && dlUrl.endsWith("/")) {
      for (const res of TWITTER_VIDEO_RESOLUTIONS) {
        for (const pattern of TWITTER_VIDEO_FILENAME_PATTERNS) {
          urls.add(dlUrl + pattern.replace("{res}", res));
        }
      }
    }

    return [...urls].filter((u) => u.startsWith("http"));
  }

  /** 立即下载单条推文中的媒体文件（DOM 元素仍在页面上，定位可靠） */
  async function _downloadTweetMedia(tweet) {
    if (!tweet.hasImage && !tweet.hasVideo) return;
    const tid = tweet.id;

    // === 下载图片 ===
    if (tweet.hasImage && tweet.images.length > 0) {
      for (const imgUrl of tweet.images) {
        if (!imgUrl || !imgUrl.startsWith("http")) continue;
        await _downloadImage(tid, imgUrl);
      }
    }

    // === 下载视频 ===
    if (tweet.hasVideo && tweet.videos.length > 0) {
      log(`  [video] ↓ 推文 ${tid} 含 ${tweet.videos.length} 个视频`, "color:#8899a6;");
      for (const vid of tweet.videos) {
        // 先尝试 blob 录制（MediaRecorder）
        const blobOk = await _downloadBlobVideo(tid, vid);
        if (blobOk) continue;

        // blob 失败，yt-dlp 兜底
        if (tweet.href) {
          try {
            const resp = await apiRequest("POST", "/api/media/download-video", { tweet_url: tweet.href }, 300000);
            log(`  [video] yt-dlp 响应: ok=${resp.ok}, count=${resp.count}, error=${resp.error || "无"}`, "color:#8899a6;");
            if (resp.ok && resp.count > 0) {
              log(`  [video] ✓ yt-dlp 兜底成功 (${resp.count} 个文件)`, "color:#4caf50;");
            } else {
              log(`  [video] ✗ yt-dlp 兜底失败: ${resp.error || "yt-dlp 未找到视频"}`, "color:#ff9800;");
            }
          } catch (e) {
            log(`  [video] ✗ yt-dlp 请求失败: ${e.message}`, "color:#ff9800;");
          }
        } else {
          log(`  [video] ✗ 无 tweet URL，无法 yt-dlp 兜底`, "color:#ff9800;");
        }
      }
    }
  }

  /** 积累到阈值时触发增量分类（仅未分类的推文） */
  function _tryIncrementalClassify() {
    const autoClassify = GM_getValue("auto_classify", false);
    if (!autoClassify) return;
    if (classifying) return;
    if (unclassifiedBatchCount < AUTO_CLASSIFY_THRESHOLD) return;

    classifying = true;
    unclassifiedBatchCount = 0;
    log(`已积累 ${AUTO_CLASSIFY_THRESHOLD} 批新数据，触发增量分类...`, "color:#1da1f2;");
    updateClassifyStatus("增量分类中...");

    // 用 source=unclassified 只分类新数据，服务端自动追踪已分类 ID
    _doClassify("unclassified").finally(() => {
      classifying = false;
    });
  }

  /** 实际执行分类请求 */
  async function _doClassify(source) {
    const apiKey = GM_getValue("llm_api_key", "");
    const baseUrl = GM_getValue("llm_base_url", "");
    const model = GM_getValue("llm_model", "gpt-5-mini");
    const startedAt = Date.now();

    // 每 5 秒输出一次进度点，让用户知道还在跑
    const progressInterval = setInterval(() => {
      const elapsed = Math.round((Date.now() - startedAt) / 1000);
      log(`分类进行中... 已耗时 ${elapsed}s`, "color:#888;");
    }, 5000);

    try {
      const body = { source: source };
      if (apiKey) {
        body.api_config = {
          api_key: apiKey,
          base_url: baseUrl || undefined,
          model: model || "gpt-5-mini",
        };
      }
      log(`开始 LLM 分类 (source=${source})，请耐心等待...`, "color:#1da1f2;");
      const resp = await apiRequest("POST", "/api/classify", body, 300000); // 5分钟超时
      clearInterval(progressInterval);

      if (resp.ok) {
        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        if (resp.skipped) {
          log("所有推文已分类完毕", "color:#4caf50;");
          updateClassifyStatus("已全部完成 ✓");
        } else {
          log(`分类完成! 累计 ${resp.total_classified} 条已分类 (耗时 ${elapsed}s)`, "color:#4caf50;");
          updateClassifyStatus(`累计 ${resp.total_classified} 条 ✓`);
          showClassificationResult(resp.result);
        }
      } else {
        log(`分类失败: ${resp.error}`, "color:#f44336;");
        updateClassifyStatus("分类失败 ✗");
      }
    } catch (e) {
      clearInterval(progressInterval);
      log(`分类异常: ${e.message}`, "color:#f44336;");
      updateClassifyStatus("分类异常 ✗");
    }
  }

  /** 发送并阻塞重试，返回 true 表示成功 */
  async function _sendWithRetry(tweets, batchIdx) {
    while (true) {
      try {
        const resp = await _doSendBatch(tweets, batchIdx);
        log(`第 ${batchIdx} 批已保存 (${resp.tweet_count} 条)`, "color:#4caf50;");
        blocked = false;
        pendingBatch = null;
        updateStats();
        updateBlockedBanner(false);
        return true;
      } catch (e) {
        log(`保存失败: ${e.message}`, "color:#f44336;");
        if (!running) {
          // 已停止，放回缓存
          collectedTweets = tweets.concat(collectedTweets);
          batchIndex--;
          return false;
        }
        // 进入阻塞模式
        blocked = true;
        pendingBatch = { tweets: tweets, batchIdx: batchIdx };
        updateBlockedBanner(true);

        // 计算延迟
        const delay = retryCount < RETRY_DELAYS.length
          ? RETRY_DELAYS[retryCount]
          : RETRY_DELAYS[RETRY_DELAYS.length - 1];
        retryCount++;
        log(`将在 ${(delay / 1000).toFixed(0)}s 后重试 (第 ${retryCount} 次)...`, "color:#ff9800;");

        await new Promise((r) => { retryTimer = setTimeout(r, delay); });
        retryTimer = null;
      }
    }
  }

  // ==================== 主循环 ====================

  function scrollDown() {
    const scrollAmount = window.innerHeight * 0.8;
    window.scrollBy({ top: scrollAmount, behavior: "smooth" });
  }

  async function collectStep() {
    if (!running || collecting) return;
    collecting = true;

    try {    // 后端不可用时阻塞，不继续采集
    if (blocked) {
      // 如果还有待重试的批次，尝试重试
      if (pendingBatch) {
        const success = await _sendWithRetry(pendingBatch.tweets, pendingBatch.batchIdx);
        if (success) {
          retryCount = 0;
          // 重试成功后继续滚动
          scrollDown();
        }
      }
      return;
    }

    // 提取当前可见推文
    const newTweets = scanTweets();
    if (newTweets.length > 0) {
      collectedTweets = collectedTweets.concat(newTweets);
      lastNewContentTime = Date.now();
      log(`采集到 ${newTweets.length} 条新推文 (当前批次累计: ${collectedTweets.length}/${BATCH_SIZE})`);
      updateStats();
      // 立即下载每条推文的媒体（DOM 还新鲜，MediaRecorder 能找到 video 元素）
      // 必须 await 等待完成，否则滚动会把视频移出视口导致录制中断
      for (const tweet of newTweets) {
        if (!tweet.hasImage && !tweet.hasVideo) continue;
        try {
          await _downloadTweetMedia(tweet);
        } catch (e) {
          log(`[媒体] 异常: ${e.message}`, "color:#f44336;");
        }
      }
    }

    // 达到批次大小则发送
    if (collectedTweets.length >= BATCH_SIZE) {
      await sendBatch();
    }

    // 检查空闲超时（非阻塞状态下）
    if (!blocked && Date.now() - lastNewContentTime > IDLE_THRESHOLD_MS && collectedTweets.length === 0) {
      log("长时间无新内容，自动停止", "color:#ff9800;");
      stop();
      return;
    }

    // 非阻塞状态下才滚动
    if (!blocked) {
      scrollDown();
    }
    } finally {
      collecting = false;
    }
  }

  // ==================== 启动/停止 ====================

  async function start() {
    if (running) return;

    // 先测试服务器连接
    const testResult = await testServerConnection();
    if (!testResult.ok) {
      alert("无法连接到本地数据服务器！\n\n请确认已启动 python twitter_data_server.py\n\n" + testResult.error);
      return;
    }

    // 加载已采集过的 ID 做去重
    try {
      const resp = await apiRequest("GET", "/api/data/last-batch");
      if (resp.found && resp.tweets) {
        for (const t of resp.tweets) {
          allSentIds.add(t.id);
        }
        log(`已加载 ${allSentIds.size} 个历史 ID 用于去重`);
      }
    } catch (e) {
      log(`加载历史 ID 失败: ${e.message}`, "color:#f44336;");
      alert("无法从服务器加载去重数据！\n\n" + e.message);
      return;
    }

    running = true;
    startTime = Date.now();
    lastNewContentTime = Date.now();
    collectedTweets = [];
    batchIndex = 0;
    blocked = false;
    retryCount = 0;
    pendingBatch = null;

    updatePanelState();
    updateBlockedBanner(false);
    log("===== 开始采集 =====", "color:#4caf50;font-weight:bold;");

    // 主循环
    scrollTimer = setInterval(() => collectStep(), SCROLL_INTERVAL_MS);

    // 最大时长计时器
    maxDurationTimer = setTimeout(async () => {
      log("达到最大采集时长，自动停止", "color:#ff9800;");

      // 发送剩余数据
      if (collectedTweets.length > 0) {
        await sendBatch();
      }
      stop();
    }, MAX_DURATION_MS);
  }

  function stop() {
    if (!running) return;

    running = false;
    blocked = false;
    if (scrollTimer) clearInterval(scrollTimer);
    if (idleTimer) clearTimeout(idleTimer);
    if (maxDurationTimer) clearTimeout(maxDurationTimer);
    if (retryTimer) clearTimeout(retryTimer);
    scrollTimer = null;
    idleTimer = null;
    maxDurationTimer = null;
    retryTimer = null;
    pendingBatch = null;
    retryCount = 0;

    updateBlockedBanner(false);

    // 最后一次发送
    if (collectedTweets.length > 0) {
      sendBatch().then(() => {
        log("===== 采集已停止 =====", "color:#ff9800;font-weight:bold;");
        updatePanelState();
        _tryAutoClassify();
      });
    } else {
      log("===== 采集已停止 =====", "color:#ff9800;font-weight:bold;");
      updatePanelState();
      _tryAutoClassify();
    }

    updatePanelState();
  }

  /** 如果开启了自动分类，则在停止后自动触发 */
  function _tryAutoClassify() {
    const autoClassify = GM_getValue("auto_classify", false);
    if (!autoClassify) return;
    // 稍等一下让服务器处理完
    setTimeout(() => {
      log("自动分类已启用，开始分类...", "color:#1da1f2;");
      classifyData();
    }, 2000);
  }

  function toggle() {
    if (running) {
      stop();
    } else {
      start();
    }
  }

  // ==================== LLM 分类 ====================

  async function classifyData() {
    log("正在调用 LLM 进行分类...", "color:#1da1f2;");
    updateClassifyStatus("分类中...");
    _doClassify("all");
  }

  function showClassificationResult(result) {
    if (!result || !result.results) return;

    const summary = result.summary || "";
    const results = result.results || [];
    const batchCount = result.batch_count || 1;

    // 统计分类数量
    const countMap = {};
    for (const r of results) {
      countMap[r.category] = (countMap[r.category] || 0) + 1;
    }

    // 移除旧面板
    const oldPanel = document.getElementById("tc-summary-panel");
    if (oldPanel) oldPanel.remove();

    // 构建新面板
    const panel = document.createElement("div");
    panel.id = "tc-summary-panel";
    panel.style.cssText = `
      position:fixed; top:60px; right:10px; z-index:99999;
      background:#15202b; color:#e7e9ea; border:1px solid #38444d;
      border-radius:12px; padding:16px 20px; max-width:420px;
      max-height:70vh; overflow-y:auto; font-size:13px;
      line-height:1.5; box-shadow:0 8px 32px rgba(0,0,0,.5);
    `;

    // 标题
    let html = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">';
    html += `<b style="font-size:15px;color:#1da1f2;">分类完成 (${results.length}条/${batchCount}批)</b>`;
    html += '<span id="tc-summary-close" style="cursor:pointer;color:#71767b;font-size:16px;">✕</span>';
    html += '</div>';

    // 摘要正文
    if (summary) {
      html += '<div style="background:#1d2c3b;border-radius:8px;padding:10px 12px;margin-bottom:10px;">';
      html += '<div style="font-size:11px;color:#71767b;margin-bottom:4px;">📋 摘要汇总</div>';
      html += `<div style="white-space:pre-wrap;">${escapeHTML(summary)}</div>`;
      html += '</div>';
    }

    // 分类统计
    html += '<div style="display:flex;flex-wrap:wrap;gap:4px;">';
    const sorted = Object.entries(countMap).sort((a, b) => b[1] - a[1]);
    for (const [cat, count] of sorted) {
      const pct = Math.round(count / results.length * 100);
      html += `<span style="background:#1d2c3b;padding:2px 8px;border-radius:10px;font-size:12px;">${cat} ${count}(${pct}%)</span>`;
    }
    html += '</div>';

    // 如果「其他」超过 20%，标红提醒
    const otherCount = countMap["其他"] || 0;
    if (otherCount > results.length * 0.2) {
      html += `<div style="margin-top:8px;color:#ff9800;font-size:11px;">⚠ 其他超过20% (${otherCount}条)，摘要中已附分类建议</div>`;
    }

    // 自动提炼信息
    const refined = result.refined;
    if (refined) {
      html += '<div style="margin-top:8px;background:#0d3b28;border-radius:8px;padding:8px 10px;">';
      html += '<div style="font-size:11px;color:#4caf50;">✨ 已自动提炼新分类</div>';
      html += `<div style="font-size:12px;margin-top:2px;">`;
      html += `新增: <b>${(refined.new_categories || []).join("、")}</b><br>`;
      html += `已重新归类 <b>${refined.reclassified}</b> 条（剩余 ${refined.still_other} 条）`;
      html += '</div></div>';
    }

    panel.innerHTML = html;
    document.body.appendChild(panel);

    // 关闭按钮
    panel.querySelector("#tc-summary-close").addEventListener("click", () => panel.remove());
    // 30秒后自动关闭
    setTimeout(() => { if (panel.parentNode) panel.remove(); }, 30000);
  }

  function escapeHTML(str) {
    const el = document.createElement("span");
    el.textContent = str;
    return el.innerHTML;
  }

  // ==================== UI 控制面板 ====================

  function updateClassifyStatus(msg) {
    const el = document.getElementById("tc-classify-status");
    if (el) el.textContent = msg;
  }

  function updateServerStatus(msg) {
    const el = document.getElementById("tc-server-status");
    if (el) el.textContent = "📡 " + msg;
  }

  function updateBlockedBanner(show) {
    const el = document.getElementById("tc-blocked-banner");
    if (el) el.style.display = show ? "" : "none";
    if (show) {
      const retryDelay = retryCount < RETRY_DELAYS.length
        ? RETRY_DELAYS[retryCount]
        : RETRY_DELAYS[RETRY_DELAYS.length - 1];
      el.textContent = `⚠ 后端离线，${(retryDelay / 1000).toFixed(0)}s 后重试 (${retryCount})`;
    }
  }

  function updateStats() {
    const el = document.getElementById("tc-stats");
    if (!el) return;
    const elapsed = startTime ? Math.floor((Date.now() - startTime) / 1000) : 0;
    const min = Math.floor(elapsed / 60);
    const sec = elapsed % 60;
    el.textContent = `批次 #${batchIndex} | 缓存 ${collectedTweets.length} | ${min}:${String(sec).padStart(2, "0")}`;
  }

  function updatePanelState() {
    const btn = document.getElementById("tc-toggle-btn");
    if (btn) {
      btn.textContent = running ? "⏹ 停止" : "▶ 开始采集";
      btn.style.background = running ? "#f44336" : "#4caf50";
    }
  }

  function createPanel() {
    if (panelEl) return;

    panelEl = document.createElement("div");
    panelEl.id = "tc-panel";
    panelEl.innerHTML = `
      <style>
        #tc-panel {
          position: fixed; top: 60px; right: 16px; z-index: 99999;
          width: 260px;
          background: #15202b; color: #e1e8ed;
          border: 1px solid #38444d;
          border-radius: 12px;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          font-size: 13px;
          box-shadow: 0 4px 20px rgba(0,0,0,0.5);
          overflow: hidden;
        }
        #tc-panel .tc-header {
          background: #1da1f2; color: #fff; padding: 8px 12px;
          font-weight: bold; font-size: 14px;
          display: flex; align-items: center; justify-content: space-between;
        }
        #tc-panel .tc-header .tc-collapse {
          cursor: pointer; font-size: 16px; background: none; border: none; color: #fff;
        }
        #tc-panel .tc-body {
          padding: 10px 12px;
        }
        #tc-panel button {
          display: block; width: 100%; padding: 8px; margin: 4px 0;
          border: none; border-radius: 6px; cursor: pointer; font-size: 13px;
          font-weight: 600; color: #fff;
          transition: opacity 0.2s;
        }
        #tc-panel button:hover { opacity: 0.85; }
        #tc-panel button:disabled { opacity: 0.5; cursor: not-allowed; }
        #tc-panel .tc-stats {
          text-align: center; color: #8899a6; font-size: 12px; margin: 6px 0;
        }
        #tc-panel .tc-settings-row {
          display: flex; gap: 4px; margin: 4px 0; align-items: center;
        }
        #tc-panel .tc-settings-row label {
          width: 70px; flex-shrink: 0; color: #8899a6; font-size: 12px;
        }
        #tc-panel .tc-settings-row input,
        #tc-panel .tc-settings-row select {
          flex: 1; padding: 4px 6px; border-radius: 4px; border: 1px solid #38444d;
          background: #192734; color: #e1e8ed; font-size: 12px;
        }
        #tc-panel .tc-divider {
          border-top: 1px solid #38444d; margin: 8px 0;
        }
        #tc-panel .tc-blocked-banner {
          display: none;
          background: #f44336; color: #fff; padding: 6px 10px;
          font-size: 12px; text-align: center;
        }
        #tc-panel .tc-server-status {
          text-align: center; color: #8899a6; font-size: 11px; margin: 4px 0;
        }
      </style>
      <div class="tc-header">
        <span>🐦 Twitter 采集器</span>
        <button class="tc-collapse" id="tc-collapse-btn">−</button>
      </div>
      <div class="tc-body" id="tc-body">
        <button id="tc-toggle-btn" style="background:#4caf50;">▶ 开始采集</button>
        <div class="tc-stats" id="tc-stats">就绪</div>

        <div id="tc-blocked-banner" class="tc-blocked-banner"></div>

        <div class="tc-divider"></div>
        <div class="tc-server-status" id="tc-server-status">📡 未检测</div>
        <button id="tc-test-server-btn" style="background:#38444d;font-size:12px;">🔍 测试服务器连接</button>

        <div class="tc-divider"></div>
        <button id="tc-classify-btn" style="background:#1da1f2;">🤖 LLM 分类</button>
        <div class="tc-stats" id="tc-classify-status"></div>
        <button id="tc-view-btn" style="background:#30363d;font-size:12px;">📋 打开分类结果</button>
        <div class="tc-settings-row" style="margin-top:4px;">
          <label style="width:auto;flex:1;">采集停止后自动分类</label>
          <input type="checkbox" id="tc-auto-classify" style="flex:none;width:16px;height:16px;">
        </div>

        <div class="tc-divider"></div>
        <div style="font-weight:bold;margin-bottom:6px;color:#8899a6;">⚙ 设置</div>
        <div class="tc-settings-row">
          <label>API Key</label>
          <input type="password" id="tc-api-key" placeholder="sk-...">
        </div>
        <div class="tc-settings-row">
          <label>Base URL</label>
          <input type="text" id="tc-base-url" placeholder="默认 OpenAI">
        </div>
        <div class="tc-settings-row">
          <label>模型</label>
          <input type="text" id="tc-model" value="gpt-5-mini">
        </div>
        <div class="tc-settings-row">
          <label>服务器</label>
          <input type="text" id="tc-server-url" value="${SERVER_URL}">
        </div>
        <button id="tc-save-settings" style="background:#38444d;">💾 保存设置</button>
      </div>
    `;
    document.body.appendChild(panelEl);

    // 事件绑定
    document.getElementById("tc-toggle-btn").addEventListener("click", toggle);

    document.getElementById("tc-classify-btn").addEventListener("click", classifyData);

    document.getElementById("tc-view-btn").addEventListener("click", () => {
      window.open(SERVER_URL + "/view", "_blank");
    });

    document.getElementById("tc-auto-classify").addEventListener("change", (e) => {
      GM_setValue("auto_classify", e.target.checked);
      log(e.target.checked ? "已开启自动分类" : "已关闭自动分类");
    });

    document.getElementById("tc-test-server-btn").addEventListener("click", testServerConnection);

    document.getElementById("tc-save-settings").addEventListener("click", () => {
      const apiKey = document.getElementById("tc-api-key").value.trim();
      const baseUrl = document.getElementById("tc-base-url").value.trim();
      const model = document.getElementById("tc-model").value.trim();
      if (apiKey) GM_setValue("llm_api_key", apiKey);
      if (baseUrl) GM_setValue("llm_base_url", baseUrl);
      if (model) GM_setValue("llm_model", model);
      log("设置已保存");
    });

    document.getElementById("tc-collapse-btn").addEventListener("click", () => {
      const body = document.getElementById("tc-body");
      const btn = document.getElementById("tc-collapse-btn");
      if (body.style.display === "none") {
        body.style.display = "";
        btn.textContent = "−";
      } else {
        body.style.display = "none";
        btn.textContent = "+";
      }
    });

    // 恢复设置
    setTimeout(() => {
      const savedKey = GM_getValue("llm_api_key", "");
      const savedUrl = GM_getValue("llm_base_url", "");
      const savedModel = GM_getValue("llm_model", "");
      const autoClassify = GM_getValue("auto_classify", false);
      if (savedKey) document.getElementById("tc-api-key").value = savedKey;
      if (savedUrl) document.getElementById("tc-base-url").value = savedUrl;
      if (savedModel) document.getElementById("tc-model").value = savedModel;
      document.getElementById("tc-auto-classify").checked = autoClassify;
    }, 100);
  }

  // ==================== 键盘快捷键 ====================

  function setupKeyboard() {
    document.addEventListener("keydown", (e) => {
      // Ctrl+Shift+T 切换开始/停止
      if (e.ctrlKey && e.shiftKey && e.key === "T") {
        e.preventDefault();
        toggle();
      }
    });
  }

  // ==================== 初始化 ====================

  function init() {
    log("Twitter/X 内容采集器已加载");

    // 等待页面加载完成后创建面板
    const waitForBody = setInterval(() => {
      if (document.body) {
        clearInterval(waitForBody);
        createPanel();
        setupKeyboard();
      }
    }, 300);
  }

  init();
})();
