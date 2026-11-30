// ==UserScript==
// @name         chichi-pui 批量生成
// @namespace    https://github.com/chibimiku/site-utils
// @version      1.03
// @description  在 chichi-pui 生成页面左侧添加批量提示词输入面板，支持自动排队生成并持久化进度
// @author       chibimiku
// @match        https://pui.chichi-pui.com/generator/
// @match        https://pui.chichi-pui.com/generator/?page=generator
// @match        https://www.chichi-pui.com/generator/5pmidol/*
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const STORAGE_KEY = 'chichi-pui-batch-progress';
  const WAIT_AFTER_GENERATE_MS = 1000;
  const GENERATE_TIMEOUT_MS = 300000;
  const isIdolGenerator = location.hostname === 'www.chichi-pui.com';
  if (isIdolGenerator && location.pathname !== '/generator/5pmidol/') return;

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

  function saveProgress(prompts, currentIndex, pending = false) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      prompts,
      currentIndex,
      pending,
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
    const prototype = el.tagName === 'INPUT' ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype;
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      prototype, 'value'
    ).set;
    nativeInputValueSetter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function isVisible(el) {
    return el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
  }

  function findIdolControls() {
    const editable = 'textarea, input[type="text"], input:not([type])';
    const inputs = [...document.querySelectorAll(editable)].filter(el =>
      !el.closest('#chichi-pui-batch-panel') && !el.readOnly && isVisible(el)
    );
    const promptName = /prompt|プロンプト|呪文/i;
    const positiveInputs = [];
    const otherTextareas = [];
    for (const input of inputs) {
      const labels = Array.from(input.labels || [], label => label.textContent);
      const fieldLabel = input.closest('.field')?.querySelector('label')?.textContent;
      const description = [input.id, input.name, input.placeholder, input.getAttribute('aria-label'), fieldLabel, ...labels].join(' ');
      if (/negative|ネガティブ|除外/i.test(description)) continue;
      if (promptName.test(description)) positiveInputs.push(input);
      if (input.tagName === 'TEXTAREA') otherTextareas.push(input);
    }

    const candidates = positiveInputs.length ? positiveInputs : otherTextareas;
    const promptInput = candidates.length === 1 ? candidates[0] : null;
    const generateLabel = /^(?:(?:画像|イラスト)を?\s*|\d+枚\s*)?生成(?:する|開始)?(?:$|\s|[（(：:])/;
    const buttons = [...document.querySelectorAll('button, input[type="submit"], [role="button"]')].filter(el =>
      isVisible(el) && !el.closest('#chichi-pui-batch-panel') &&
      [el.getAttribute('aria-label'), el.tagName === 'INPUT' ? el.value : el.textContent].some(label =>
        label && generateLabel.test(label.trim().replace(/^(?:auto_awesome|add_photo_alternate|image)\s*/, ''))
      )
    );
    const formButtons = promptInput?.form ? buttons.filter(button =>
      button.form === promptInput.form || promptInput.form.contains(button)
    ) : [];
    const generateBtn = formButtons.length === 1 ? formButtons[0] : buttons.length === 1 ? buttons[0] : null;
    return { promptInput, generateBtn };
  }

  function idolButtonBusy(button) {
    return button.matches(':disabled, [aria-disabled="true"], [aria-busy="true"], .is-loading') ||
      /生成中|生成しています/.test(button.textContent);
  }

  function idolResultSources() {
    return [...document.querySelectorAll(
      'img[class*="result_generated_image"], [class*="generator"][class*="result"] img, img[class*="generator"][class*="result"]'
    )].filter(img => img.complete && img.naturalWidth > 0 && isVisible(img))
      .map(img => img.currentSrc || img.src)
      .filter(src => src && !/generating|placeholder|loading/i.test(src));
  }

  function findIdolDialog() {
    return [...document.querySelectorAll('dialog[open], .modal.is-active, [role="dialog"][aria-modal="true"]')]
      .find(isVisible);
  }

  async function waitForIdolGeneration(button, previousSources) {
    const started = Date.now();
    let sawBusy = idolButtonBusy(button);
    while (Date.now() - started < GENERATE_TIMEOUT_MS) {
      const current = button.isConnected ? button : findIdolControls().generateBtn;
      const busy = current && idolButtonBusy(current);
      sawBusy ||= Boolean(busy);

      const error = [...document.querySelectorAll('[role="alert"], .notification.is-danger, .help.is-danger')]
        .find(el => isVisible(el) && /失敗|エラー|不足|できません|上限/.test(el.textContent));
      if (error) throw new Error(error.textContent.trim());

      const receivedImage = idolResultSources().some(src => !previousSources.includes(src));
      const dialog = findIdolDialog();
      if (dialog && !receivedImage && !/生成中|生成しています/.test(dialog.textContent)) {
        throw new Error('页面弹出对话框，请先处理');
      }
      if (!busy && (receivedImage || (!dialog && !previousSources.length && sawBusy && current))) return;

      await delay(250);
    }
    throw new Error('未确认本次生成结果，请检查页面后再继续');
  }

  async function runIdolPrompt(prompt, recordAttempt) {
    const { promptInput, generateBtn } = findIdolControls();
    if (findIdolDialog()) throw new Error('页面有未关闭的对话框，请先处理');
    if (!promptInput) throw new Error('未找到唯一的正向提示词输入框');
    if (!generateBtn) throw new Error('未找到唯一的生成按钮');
    if (promptInput.disabled || idolButtonBusy(generateBtn)) throw new Error('生成表单暂不可用');

    setPromptInputValue(promptInput, prompt);
    await delay(300);
    if (stopRequested) return false;

    const current = findIdolControls();
    if (current.promptInput?.value !== prompt || !current.generateBtn || idolButtonBusy(current.generateBtn) || findIdolDialog()) {
      throw new Error('页面未接受提示词或生成按钮不可用');
    }
    const previousSources = idolResultSources();
    recordAttempt();
    current.generateBtn.click();
    await waitForIdolGeneration(current.generateBtn, previousSources);
    return true;
  }

  function waitForResultImage(timeoutMs) {
    return new Promise((resolve) => {
      const start = Date.now();
      const check = () => {
        const img = findResultImage();
        if (img && img.src) {
          resolve(img);
          return;
        }
        if (Date.now() - start >= timeoutMs) {
          resolve(null);
          return;
        }
        setTimeout(check, 500);
      };
      check();
    });
  }

  function waitForImageStabilize(img, timeoutMs, stableMs = 5000) {
    return new Promise((resolve, reject) => {
      let lastSrc = img.src;
      let stableTimer = null;
      let resolved = false;

      function onStable() {
        if (resolved) return;
        resolved = true;
        observer.disconnect();
        clearTimeout(timeoutTimer);
        resolve(lastSrc);
      }

      function resetStable() {
        if (stableTimer) clearTimeout(stableTimer);
        if (lastSrc.includes('generating')) return;
        stableTimer = setTimeout(onStable, stableMs);
      }

      const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'attributes' && m.attributeName === 'src') {
            if (img.src !== lastSrc) {
              lastSrc = img.src;
              resetStable();
            }
          }
        }
      });

      observer.observe(img, { attributes: true, attributeFilter: ['src'] });

      const timeoutTimer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        observer.disconnect();
        if (stableTimer) clearTimeout(stableTimer);
        reject(new Error('生成超时'));
      }, timeoutMs);

      resetStable();
    });
  }

  function dismissModals() {
    const closeSelectors = [
      '.modal.is-active .modal-close',
      '.modal.is-active .delete',
      '.modal.is-active button.close',
      '.modal.is-active .modal-background',
      '[role="dialog"] .close',
      '[role="dialog"] button[aria-label="close" i]',
      '.overlay .close',
    ];
    for (const sel of closeSelectors) {
      const el = document.querySelector(sel);
      if (el) {
        el.click();
        return;
      }
    }
    const activeModals = document.querySelectorAll('.modal.is-active');
    for (const modal of activeModals) {
      modal.classList.remove('is-active');
    }
  }

  function delay(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  async function runBatch(prompts, startIndex) {
    if (isRunning || startIndex >= prompts.length) return;
    const generateBtn = isIdolGenerator ? null : findGenerateButton();
    const promptInput = isIdolGenerator ? null : findPromptInput();

    if (!isIdolGenerator && !generateBtn) {
      alert('未找到生成按钮，请确认页面已加载完成');
      return;
    }
    if (!isIdolGenerator && !promptInput) {
      alert('未找到提示词输入框，请确认页面已加载完成');
      return;
    }

    isRunning = true;
    stopRequested = false;
    updatePanelState('running');

    let i = startIndex;
    try {
      if (isIdolGenerator) saveProgress(prompts, i);
      for (; i < prompts.length && !stopRequested; i++) {
        const prompt = prompts[i].trim();
        if (!prompt) continue;
        updateProgress(i, prompts.length);

        if (isIdolGenerator) {
          const completed = await runIdolPrompt(prompt, () => saveProgress(prompts, i, true));
          if (!completed) break;
          saveProgress(prompts, i + 1);
          await delay(WAIT_AFTER_GENERATE_MS);
          continue;
        }

        setPromptInputValue(promptInput, prompt);
        await delay(300);
        if (stopRequested) break;

        dismissModals();
        await delay(200);
        if (stopRequested) break;

        generateBtn.click();
        saveProgress(prompts, i);

        try {
          const resultImg = await waitForResultImage(10000);
          if (resultImg) {
            await waitForImageStabilize(resultImg, GENERATE_TIMEOUT_MS);
          }
          await delay(WAIT_AFTER_GENERATE_MS);
        } catch (e) {
          console.warn('[chichi-pui批量] 生成可能失败，继续下一个:', e.message);
          await delay(2000);
        }
      }

      if (i === prompts.length) clearProgress();
      updateProgress(i, prompts.length, i === prompts.length ? '已完成' : '已停止');
    } catch (error) {
      updateProgress(i, prompts.length, `第 ${i + 1} 行已暂停：${error.message}`);
    } finally {
      isRunning = false;
      updatePanelState('idle');
    }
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
      top: isIdolGenerator ? '80px' : '220px',
      left: '20px',
      width: '320px',
      maxWidth: 'calc(100vw - 72px)',
      maxHeight: isIdolGenerator ? 'calc(100vh - 116px)' : 'calc(100vh - 40px)',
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
    progressBar.setAttribute('role', 'status');
    progressBar.style.cssText = 'font-size:12px;text-align:center;color:#aaa;min-height:18px;';
    panel.appendChild(progressBar);

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';

    function makeBtn(text, bgColor, onClick) {
      const btn = document.createElement('button');
      btn.type = 'button';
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

    const startButton = makeBtn('▶ 开始生成', '#4CAF50', () => {
      const lines = textarea.value.split('\n').map(l => l.trim()).filter(Boolean);
      if (lines.length === 0) {
        alert('请先输入提示词');
        return;
      }
      runBatch(lines, 0);
    });
    startButton.id = 'chichi-pui-batch-start';
    btnRow.appendChild(startButton);

    const resumeButton = makeBtn('⏩ 继续进度', '#FF9800', () => {
      const progress = getProgress();
      if (!progress) return;
      const lines = textarea.value.split('\n').map(l => l.trim()).filter(Boolean);
      if (lines.length <= progress.currentIndex) {
        alert(`请保留从第 ${progress.currentIndex + 1} 行开始的待处理提示词`);
        return;
      }
      const pending = progress.pending ? ' 上一次提交结果未知，继续可能重新生成这一行。' : '';
      if (!confirm(`将从第 ${progress.currentIndex + 1}/${lines.length} 行继续。${pending}`)) return;
      runBatch(lines, progress.currentIndex);
    });
    resumeButton.id = 'chichi-pui-batch-resume';
    btnRow.appendChild(resumeButton);

    const stopButton = makeBtn('⏹ 停止', '#f44336', stopBatch);
    stopButton.id = 'chichi-pui-batch-stop';
    btnRow.appendChild(stopButton);
    panel.appendChild(btnRow);

    document.body.appendChild(panel);
    updatePanelState('idle');

    if (saved && saved.currentIndex < saved.prompts.length) {
      updateProgress(saved.currentIndex, saved.prompts.length, '可继续');
    }
  }

  function updateProgress(current, total, status = '') {
    const bar = document.getElementById('chichi-pui-batch-progress');
    if (bar) {
      bar.textContent = `进度: ${current}/${total}${status ? ` · ${status}` : ''}`;
    }
  }

  function updatePanelState(state) {
    const panel = document.getElementById('chichi-pui-batch-panel');
    if (!panel) return;
    const running = state === 'running';
    const saved = getProgress();
    panel.style.opacity = running ? '0.85' : '1';
    panel.querySelector('#chichi-pui-batch-textarea').disabled = running;
    panel.querySelector('#chichi-pui-batch-start').disabled = running;
    const resumeButton = panel.querySelector('#chichi-pui-batch-resume');
    resumeButton.disabled = running;
    resumeButton.hidden = !saved || saved.currentIndex >= saved.prompts.length;
    panel.querySelector('#chichi-pui-batch-stop').disabled = !running;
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
