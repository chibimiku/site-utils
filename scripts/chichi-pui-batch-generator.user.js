// ==UserScript==
// @name         chichi-pui 批量生成
// @namespace    https://github.com/chibimiku/site-utils
// @version      1.0
// @description  在 chichi-pui 生成页面左侧添加批量提示词输入面板，支持自动排队生成并持久化进度
// @author       chibimiku
// @match        https://pui.chichi-pui.com/generator/?page=generator
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const STORAGE_KEY = 'chichi-pui-batch-progress';
  const WAIT_AFTER_GENERATE_MS = 1000;
  const GENERATE_TIMEOUT_MS = 300000;

  let isRunning = false;
  let stopRequested = false;

  function getProgress() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.prompts)) return null;
      return data;
    } catch (e) {
      return null;
    }
  }

  function saveProgress(prompts, currentIndex) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      prompts,
      currentIndex,
      updatedAt: Date.now()
    }));
  }

  function clearProgress() {
    localStorage.removeItem(STORAGE_KEY);
  }

  function findGenerateButton() {
    const buttons = document.querySelectorAll('button.button.is-primary');
    for (const btn of buttons) {
      if (btn.textContent.includes('生成する')) return btn;
    }
    return null;
  }

  function findPromptInput() {
    const selectors = [
      'textarea[placeholder*="プロンプト"]',
      'textarea[placeholder*="prompt" i]',
      'textarea.prompt',
      'textarea#prompt',
      'textarea[name="prompt"]',
      '.generator-form textarea',
      'form textarea',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    const textareas = document.querySelectorAll('textarea');
    for (const ta of textareas) {
      if (ta.offsetParent !== null && ta.rows >= 2) return ta;
    }
    return null;
  }

  function findResultImage() {
    return document.querySelector('img.generator_index_result_generated_image');
  }

  function setPromptInputValue(el, value) {
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype, 'value'
    ).set;
    nativeInputValueSetter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function waitForImageChange(img, previousSrc, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (img.src !== previousSrc) {
        resolve(img.src);
        return;
      }
      const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'attributes' && m.attributeName === 'src') {
            if (img.src !== previousSrc) {
              observer.disconnect();
              resolve(img.src);
              return;
            }
          }
        }
      });
      observer.observe(img, { attributes: true, attributeFilter: ['src'] });
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error('生成超时'));
      }, timeoutMs);
      const origResolve = resolve;
      resolve = (val) => {
        clearTimeout(timer);
        origResolve(val);
      };
    });
  }

  function delay(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  async function runBatch(prompts, startIndex) {
    const generateBtn = findGenerateButton();
    const promptInput = findPromptInput();

    if (!generateBtn) {
      alert('未找到生成按钮，请确认页面已加载完成');
      return;
    }
    if (!promptInput) {
      alert('未找到提示词输入框，请确认页面已加载完成');
      return;
    }

    isRunning = true;
    stopRequested = false;
    updatePanelState('running');

    for (let i = startIndex; i < prompts.length; i++) {
      if (stopRequested) break;
      const prompt = prompts[i].trim();
      if (!prompt) continue;

      updateProgress(i, prompts.length);

      setPromptInputValue(promptInput, prompt);
      await delay(300);

      const resultImg = findResultImage();
      const previousSrc = resultImg ? resultImg.src : '';

      generateBtn.click();
      saveProgress(prompts, i);

      try {
        if (resultImg) {
          await waitForImageChange(resultImg, previousSrc, GENERATE_TIMEOUT_MS);
        } else {
          await delay(5000);
        }
        await delay(WAIT_AFTER_GENERATE_MS);
      } catch (e) {
        console.warn('[chichi-pui批量] 生成可能失败，继续下一个:', e.message);
        await delay(2000);
      }
    }

    if (!stopRequested) {
      clearProgress();
      updateProgress(prompts.length, prompts.length);
    }
    isRunning = false;
    updatePanelState('idle');
  }

  function stopBatch() {
    stopRequested = true;
  }

  function createPanel() {
    const saved = getProgress();

    const panel = document.createElement('div');
    panel.id = 'chichi-pui-batch-panel';
    Object.assign(panel.style, {
      position: 'fixed',
      top: '20px',
      left: '20px',
      width: '320px',
      maxHeight: 'calc(100vh - 40px)',
      backgroundColor: 'rgba(30, 30, 40, 0.95)',
      color: '#eee',
      borderRadius: '12px',
      padding: '16px',
      zIndex: '99999',
      fontFamily: 'sans-serif',
      fontSize: '13px',
      boxShadow: '0 4px 24px rgba(0,0,0,0.5)',
      display: 'flex',
      flexDirection: 'column',
      gap: '10px',
      overflowY: 'auto',
    });

    const title = document.createElement('div');
    title.textContent = '🐵 批量生成';
    title.style.cssText = 'font-size:15px;font-weight:bold;text-align:center;';
    panel.appendChild(title);

    const textarea = document.createElement('textarea');
    textarea.id = 'chichi-pui-batch-textarea';
    textarea.placeholder = '每行一个提示词...';
    textarea.rows = 10;
    Object.assign(textarea.style, {
      width: '100%',
      resize: 'vertical',
      borderRadius: '6px',
      border: '1px solid #555',
      backgroundColor: '#1a1a2e',
      color: '#eee',
      padding: '8px',
      fontSize: '12px',
      fontFamily: 'monospace',
      boxSizing: 'border-box',
    });
    if (saved && saved.prompts) {
      textarea.value = saved.prompts.join('\n');
    }
    panel.appendChild(textarea);

    const progressBar = document.createElement('div');
    progressBar.id = 'chichi-pui-batch-progress';
    progressBar.style.cssText = 'font-size:12px;text-align:center;color:#aaa;min-height:18px;';
    panel.appendChild(progressBar);

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';

    function makeBtn(text, bgColor, onClick) {
      const btn = document.createElement('button');
      btn.textContent = text;
      Object.assign(btn.style, {
        flex: '1',
        minWidth: '80px',
        padding: '8px 12px',
        borderRadius: '6px',
        border: 'none',
        backgroundColor: bgColor,
        color: '#fff',
        cursor: 'pointer',
        fontSize: '12px',
        fontWeight: 'bold',
      });
      btn.addEventListener('click', onClick);
      return btn;
    }

    btnRow.appendChild(makeBtn('▶ 开始生成', '#4CAF50', () => {
      const lines = textarea.value.split('\n').map(l => l.trim()).filter(Boolean);
      if (lines.length === 0) {
        alert('请先输入提示词');
        return;
      }
      runBatch(lines, 0);
    }));

    if (saved && saved.currentIndex < saved.prompts.length) {
      btnRow.appendChild(makeBtn('⏩ 继续进度', '#FF9800', () => {
        const lines = textarea.value.split('\n').map(l => l.trim()).filter(Boolean);
        if (lines.length === 0) {
          alert('请先输入提示词');
          return;
        }
        if (!confirm(`将从第 ${saved.currentIndex + 1}/${lines.length} 个继续，确定吗？`)) return;
        runBatch(lines, saved.currentIndex);
      }));
    }

    btnRow.appendChild(makeBtn('⏹ 停止', '#f44336', stopBatch));
    panel.appendChild(btnRow);

    if (saved && saved.currentIndex < saved.prompts.length) {
      const savedInfo = document.createElement('div');
      savedInfo.style.cssText = 'font-size:11px;color:#888;text-align:center;';
      const ago = Math.floor((Date.now() - saved.updatedAt) / 60000);
      savedInfo.textContent = `上次进度: ${saved.currentIndex}/${saved.prompts.length} (${ago}分钟前)`;
      panel.appendChild(savedInfo);
    }

    document.body.appendChild(panel);

    if (saved && saved.currentIndex < saved.prompts.length) {
      updateProgress(saved.currentIndex, saved.prompts.length);
    }
  }

  function updateProgress(current, total) {
    const bar = document.getElementById('chichi-pui-batch-progress');
    if (bar) {
      bar.textContent = `进度: ${current}/${total}`;
    }
  }

  function updatePanelState(state) {
    const panel = document.getElementById('chichi-pui-batch-panel');
    if (!panel) return;
    if (state === 'running') {
      panel.style.opacity = '0.85';
    } else {
      panel.style.opacity = '1';
      updateProgress(0, 0);
    }
  }

  function init() {
    if (document.getElementById('chichi-pui-batch-panel')) return;
    createPanel();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
