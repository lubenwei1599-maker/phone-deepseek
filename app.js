/* 手机 DeepSeek —— 前端逻辑（无构建步骤，直接运行） */

(() => {
  'use strict';

  const APP_ID = 'phone-deepseek';
  const STORAGE_KEY = 'phone-deepseek.v1';
  const MAX_INPUT_CHARS = 200_000;
  const MAX_IMAGES_PER_MESSAGE = 4;
  const MAX_IMAGE_SIDE = 1600;
  const IMAGE_JPEG_QUALITY = 0.86;
  const IMAGE_DB_NAME = 'phone-deepseek-media';
  const IMAGE_STORE_NAME = 'images';

  const MODEL_INFO = {
    'deepseek-flash': { short: 'Flash', name: 'DeepSeek Flash' },
    'deepseek-v4-pro': { short: 'Pro', name: 'DeepSeek V4 Pro' },
  };
  const EFFORTS = ['low', 'high', 'max'];

  // DeepSeek 官方公示价（人民币，每百万 tokens）。更新于 2026-12-18。
  // 空闲时段为高峰时段的一半；周末全天按空闲价。法定节假日未单独判断，仅供估算。
  const PRICES = {
    'deepseek-flash': {
      peak: { hit: 0.04, miss: 2.0, out: 8.0 },
      off: { hit: 0.02, miss: 1.0, out: 4.0 },
    },
    'deepseek-v4-pro': {
      peak: { hit: 0.30, miss: 9.0, out: 27.0 },
      off: { hit: 0.15, miss: 4.5, out: 13.5 },
    },
  };

  const ICON = {
    spark: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M12 2l2.3 7.7L22 12l-7.7 2.3L12 22l-2.3-7.7L2 12l7.7-2.3L12 2z" fill="currentColor"/></svg>',
    chat: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5h16v11H9l-5 4v-15z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 6h17M9 6V4h6v2M18.5 6l-.9 14h-11L5.5 6M10 10.5v5.5M14 10.5v5.5"/></svg>',
    copy: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 012-2h10"/></svg>',
    regen: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 00-14.9-3M4 4v4h4M4 13a8 8 0 0014.9 3M20 20v-4h-4"/></svg>',
  };

  const $ = (id) => document.getElementById(id);

  // ─────────────────────────────────────────────
  // 全局状态
  // ─────────────────────────────────────────────

  let status = null; // 来自 /api/status
  let currentScreen = 'loading';
  let isBusy = false;
  let currentAbort = null;
  let activeChatId = null; // 正在流式输出的对话
  let activeMsg = null; // 正在流式输出的消息对象
  let stickToBottom = true;
  let toastTimer = null;
  let settingsHintTimer = null;
  let settingsSaveTimer = null;
  let streamRaf = null;
  let balance = { data: null, error: null, loading: false, fetchedAt: 0 };
  let lastFocusedBeforeModal = null;
  let pendingImages = []; // 待发送的图片：{ id, dataUrl, width, height, name, size }
  let isProcessingImages = false;
  const imageCache = new Map(); // id -> dataUrl（IndexedDB 的内存缓存）
  let imageDb = null;
  let imageDbPromise = null;

  let state = loadState();

  // ─────────────────────────────────────────────
  // 基础工具
  // ─────────────────────────────────────────────

  function uid() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    } catch {}
    return 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function freshState() {
    return {
      chats: [],
      activeId: null,
      settings: { model: 'deepseek-flash', thinking: false, effort: 'high', systemPrompt: '' },
    };
  }

  function loadState() {
    const fresh = freshState();
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return fresh;
      if (Array.isArray(raw.chats)) {
        fresh.chats = raw.chats
          .filter((c) => c && typeof c.id === 'string' && Array.isArray(c.messages))
          .map((c) => {
            const messages = c.messages
              .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
              .map((m) => {
                const copy = { ...m };
                if (copy.pending) {
                  copy.pending = false;
                  if (copy.content || copy.reasoning) {
                    copy.stopped = true;
                  } else {
                    copy.error = '上次回答还没完成就被打断了。可以点「重新生成」再试一次。';
                  }
                }
                return copy;
              });
            return {
              ...c,
              title: typeof c.title === 'string' && c.title.trim() ? c.title : '新对话',
              messages,
              createdAt: Number(c.createdAt) || Date.now(),
              updatedAt: Number(c.updatedAt) || Number(c.createdAt) || Date.now(),
            };
          });
      }
      if (typeof raw.activeId === 'string' && fresh.chats.some((c) => c.id === raw.activeId)) {
        fresh.activeId = raw.activeId;
      }
      const s = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
      if (MODEL_INFO[s.model]) fresh.settings.model = s.model;
      if (typeof s.thinking === 'boolean') fresh.settings.thinking = s.thinking;
      if (EFFORTS.includes(s.effort)) fresh.settings.effort = s.effort;
      if (typeof s.systemPrompt === 'string') fresh.settings.systemPrompt = s.systemPrompt.slice(0, 20_000);
      return fresh;
    } catch {
      return fresh;
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      toast('保存失败：浏览器存储空间不足。可以到设置里导出或清空旧对话。');
    }
  }

  function activeChat() {
    return state.chats.find((c) => c.id === state.activeId) || null;
  }

  function toast(message) {
    const node = $('toast');
    if (!node) return;
    node.textContent = message;
    node.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('show'), 2400);
  }

  function deriveTitle(text) {
    const line = String(text).replace(/\s+/g, ' ').trim();
    const chars = Array.from(line);
    if (!chars.length) return '新对话';
    return chars.length > 22 ? chars.slice(0, 22).join('') + '…' : line;
  }

  function fmtInt(n) {
    const num = Number(n);
    return Number.isFinite(num) ? Math.round(num).toLocaleString('zh-CN') : '0';
  }

  function formatDuration(ms) {
    const sec = Math.max(0, ms) / 1000;
    if (sec < 1) return '不到 1 秒';
    if (sec < 60) return (sec < 10 ? sec.toFixed(1) : Math.round(sec)) + ' 秒';
    return Math.floor(sec / 60) + ' 分 ' + Math.round(sec % 60) + ' 秒';
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '0';
      ta.style.opacity = '0';
      ta.style.fontSize = '16px';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  // ─────────────────────────────────────────────
  // 图片：IndexedDB 本地存储 + 发送前压缩
  // ─────────────────────────────────────────────

  function openImageDb() {
    if (imageDb) return Promise.resolve(imageDb);
    if (imageDbPromise) return imageDbPromise;
    imageDbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('indexedDB unavailable'));
        return;
      }
      let request;
      try {
        request = indexedDB.open(IMAGE_DB_NAME, 1);
      } catch (err) {
        reject(err);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(IMAGE_STORE_NAME)) db.createObjectStore(IMAGE_STORE_NAME);
      };
      request.onsuccess = () => {
        imageDb = request.result;
        resolve(imageDb);
      };
      request.onerror = () => reject(request.error || new Error('indexedDB open error'));
      request.onblocked = () => reject(new Error('indexedDB blocked'));
    }).catch((err) => {
      imageDbPromise = null;
      throw err;
    });
    return imageDbPromise;
  }

  async function idbPutImage(id, dataUrl) {
    const db = await openImageDb();
    await new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(IMAGE_STORE_NAME, 'readwrite');
      } catch (err) {
        reject(err);
        return;
      }
      tx.objectStore(IMAGE_STORE_NAME).put({ dataUrl, createdAt: Date.now() }, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('image save failed'));
      tx.onabort = () => reject(tx.error || new Error('image save aborted'));
    });
  }

  async function idbGetImage(id) {
    const db = await openImageDb();
    return new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(IMAGE_STORE_NAME, 'readonly');
      } catch (err) {
        reject(err);
        return;
      }
      const req = tx.objectStore(IMAGE_STORE_NAME).get(id);
      req.onsuccess = () => resolve(req.result && req.result.dataUrl ? req.result.dataUrl : null);
      req.onerror = () => reject(req.error || new Error('image read failed'));
    });
  }

  async function idbDeleteImages(ids) {
    if (!ids || !ids.length) return;
    const db = await openImageDb();
    await new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(IMAGE_STORE_NAME, 'readwrite');
      } catch (err) {
        reject(err);
        return;
      }
      const store = tx.objectStore(IMAGE_STORE_NAME);
      for (const id of ids) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('image delete failed'));
      tx.onabort = () => reject(tx.error || new Error('image delete aborted'));
    });
  }

  async function idbClearImages() {
    const db = await openImageDb();
    await new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(IMAGE_STORE_NAME, 'readwrite');
      } catch (err) {
        reject(err);
        return;
      }
      tx.objectStore(IMAGE_STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('image clear failed'));
      tx.onabort = () => reject(tx.error || new Error('image clear aborted'));
    });
  }

  async function getImageData(id) {
    if (imageCache.has(id)) return imageCache.get(id);
    try {
      const data = await idbGetImage(id);
      if (data) {
        imageCache.set(id, data);
        return data;
      }
    } catch {}
    return null;
  }

  async function deleteImagesQuietly(ids) {
    if (!ids || !ids.length) return;
    for (const id of ids) imageCache.delete(id);
    try { await idbDeleteImages(ids); } catch {}
  }

  async function clearImagesQuietly() {
    imageCache.clear();
    try { await idbClearImages(); } catch {}
  }

  function collectImageIds(chats) {
    const ids = [];
    for (const chat of chats || []) {
      for (const msg of chat.messages || []) {
        if (Array.isArray(msg.images)) {
          for (const im of msg.images) {
            if (im && im.id) ids.push(im.id);
          }
        }
      }
    }
    return ids;
  }

  async function closeAndDeleteImageDb() {
    imageCache.clear();
    imageDbPromise = null;
    if (imageDb) {
      try { imageDb.close(); } catch {}
      imageDb = null;
    }
    if (!('indexedDB' in window)) return;
    await new Promise((resolve) => {
      try {
        const req = indexedDB.deleteDatabase(IMAGE_DB_NAME);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('read failed'));
      reader.readAsDataURL(blob);
    });
  }

  function loadImageFromBlob(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('decode failed'));
      };
      img.src = url;
    });
  }

  /** 把用户选择的一张图片压成长边 ≤1600px 的 JPEG。Safari 能解码的 HEIC 也会在这里被转成 JPEG。 */
  async function compressImageFile(file) {
    const img = await loadImageFromBlob(file);
    const sw = img.naturalWidth || img.width;
    const sh = img.naturalHeight || img.height;
    if (!sw || !sh) throw new Error('empty image');
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * scale));
    const h = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    // 透明 PNG 转 JPEG 时先铺白底，避免变成黑底。
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', IMAGE_JPEG_QUALITY));
    if (!blob) throw new Error('encode failed');
    const dataUrl = await blobToDataUrl(blob);
    return {
      id: uid(),
      dataUrl,
      width: w,
      height: h,
      name: file.name || 'image.jpg',
      size: blob.size,
      createdAt: Date.now(),
    };
  }

  function showFormError(node, message) {
    node.textContent = message;
    node.classList.remove('hidden');
  }

  function hideFormError(node) {
    node.textContent = '';
    node.classList.add('hidden');
  }

  function friendlyError(err) {
    if (!err) return '请求失败，请稍后再试。';
    const type = err.type;
    if (type === 'upstream') {
      const s = Number(err.status);
      if (s === 401 || s === 403) return 'DeepSeek 拒绝了这个 API Key。请到「设置」里更换一个有效的 Key。';
      if (s === 402) return 'DeepSeek 账户余额不足，请到开放平台充值后再试。';
      if (s === 429) return '请求太频繁了，DeepSeek 正在限流，请稍等几秒再试。';
      if (s === 400 || s === 422) return 'DeepSeek 认为这个请求有问题：' + (err.message || '请检查后重试。');
      if (s >= 500) return 'DeepSeek 服务暂时繁忙，请稍后再试。';
      return `DeepSeek 返回了错误（${s}）：${err.message || '未知错误'}`;
    }
    if (type === 'network') return err.message || '无法连接 DeepSeek，请检查这台电脑的网络后重试。';
    if (type === 'timeout') return err.message || '等待超时了，请稍后再试。';
    if (type === 'stream') return err.message || '回答过程中连接中断，内容可能不完整。';
    if (type === 'auth') return '登录已过期，请重新输入访问口令。';
    return err.message || '请求失败，请稍后再试。';
  }

  // ─────────────────────────────────────────────
  // 屏幕切换 / 初始化
  // ─────────────────────────────────────────────

  function showScreen(name) {
    currentScreen = name;
    document.body.dataset.screen = name;
    $('loadingScreen').classList.toggle('hidden', name !== 'loading');
    $('setupScreen').classList.toggle('hidden', name !== 'setup');
    $('loginScreen').classList.toggle('hidden', name !== 'login');
    $('appScreen').classList.toggle('hidden', name !== 'app');
    if (name === 'login') {
      setTimeout(() => { if (currentScreen === 'login') $('loginPass').focus(); }, 80);
    } else if (name === 'setup') {
      setTimeout(() => { if (currentScreen === 'setup') $('setupKey').focus(); }, 80);
    }
  }

  function showLoadingError(message) {
    showScreen('loading');
    $('loadingText').textContent = message;
    const spinner = document.querySelector('#loadingScreen .spinner');
    if (spinner) spinner.classList.add('hidden');
    $('reloadBtn').classList.remove('hidden');
  }

  function enterApp() {
    if (status) status.authenticated = true;
    closeAllModals();
    closeSidebar();
    balance = { data: null, error: null, loading: false, fetchedAt: 0 };
    showScreen('app');
    renderAll();
    loadBalance(false);
  }

  function handleUnauthorized() {
    if (currentScreen === 'login') return;
    if (isBusy && currentAbort) {
      try { currentAbort.abort(); } catch {}
    }
    closeAllModals();
    closeSidebar();
    balance = { data: null, error: null, loading: false, fetchedAt: 0 };
    if (status) status.authenticated = false;
    showScreen('login');
    toast('已锁定，请重新输入访问口令');
  }

  async function init() {
    bindEvents();
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) throw new Error('bad status');
      const data = await res.json();
      if (data?.app !== APP_ID) throw new Error('not our app');
      status = data;
      if (!status.configured) {
        showScreen('setup');
      } else if (!status.authenticated) {
        showScreen('login');
      } else {
        enterApp();
      }
      if ('serviceWorker' in navigator && window.isSecureContext) {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      }
    } catch {
      showLoadingError('页面启动失败，请点下面重新加载。独立版需要通过 HTTPS 打开，并且不能禁用本地存储（请勿使用无痕模式）。');
    }
  }

  // ─────────────────────────────────────────────
  // 首次设置 / 登录
  // ─────────────────────────────────────────────

  function setBtnBusy(btn, busy, busyText) {
    const label = btn.querySelector('.btn-label');
    if (busy) {
      if (label && !btn.dataset.origLabel) btn.dataset.origLabel = label.textContent;
      btn.disabled = true;
      if (label && busyText) label.textContent = busyText;
    } else {
      btn.disabled = false;
      if (label && btn.dataset.origLabel) label.textContent = btn.dataset.origLabel;
    }
  }

  async function onSetupSubmit(event) {
    event.preventDefault();
    const errorBox = $('setupError');
    hideFormError(errorBox);
    const apiKey = $('setupKey').value.trim();
    const pass1 = $('setupPass').value;
    const pass2 = $('setupPass2').value;

    if (apiKey.length < 16 || /\s/.test(apiKey)) {
      showFormError(errorBox, '请粘贴完整的 DeepSeek API Key（通常以 sk- 开头）。');
      $('setupKey').focus();
      return;
    }
    if (pass1.length < 4) {
      showFormError(errorBox, '访问口令至少需要 4 个字符。');
      $('setupPass').focus();
      return;
    }
    if (pass1 !== pass2) {
      showFormError(errorBox, '两次输入的访问口令不一样，请再确认一下。');
      $('setupPass2').focus();
      return;
    }

    const btn = $('setupSubmit');
    setBtnBusy(btn, true, '正在向 DeepSeek 验证 Key…');
    try {
      const res = await fetch('/api/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey, passcode: pass1 }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        showFormError(errorBox, data?.error?.message || '设置失败，请稍后再试。');
        return;
      }
      status = { ...(status || {}), configured: true, authenticated: true, maskedKey: data.maskedKey };
      $('setupKey').value = '';
      $('setupPass').value = '';
      $('setupPass2').value = '';
      enterApp();
      toast('设置成功！可以在 Safari「分享」→「添加到主屏幕」');
    } catch {
      showFormError(errorBox, '处理失败，请刷新页面后再试一次。');
    } finally {
      setBtnBusy(btn, false);
    }
  }

  async function onLoginSubmit(event) {
    event.preventDefault();
    const errorBox = $('loginError');
    hideFormError(errorBox);
    const passcode = $('loginPass').value;
    if (!passcode) {
      showFormError(errorBox, '请输入访问口令。');
      return;
    }
    const btn = $('loginSubmit');
    setBtnBusy(btn, true, '正在验证…');
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        showFormError(errorBox, data?.error?.message || '登录失败，请再试一次。');
        $('loginPass').select();
        return;
      }
      status = { ...(status || {}), authenticated: true, maskedKey: data?.maskedKey };
      $('loginPass').value = '';
      enterApp();
    } catch {
      showFormError(errorBox, '处理失败，请刷新页面后再试一次。');
    } finally {
      setBtnBusy(btn, false);
    }
  }

  function togglePassword(input, button) {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
    input.focus();
  }

  // ─────────────────────────────────────────────
  // 渲染：侧栏 / 顶栏 / 余额 / 设置
  // ─────────────────────────────────────────────

  function renderAll() {
    stickToBottom = true;
    renderSidebar();
    renderHeader();
    renderMessages();
    updateComposerState();
    renderBalance();
    syncSettingsUI();
  }

  function renderSidebar() {
    const list = $('chatList');
    list.replaceChildren();
    if (!state.chats.length) {
      const empty = el('div', 'chat-empty');
      const strong = el('strong', '', '还没有对话');
      empty.append(strong, document.createTextNode('在下面输入第一句话，开始聊吧'));
      list.append(empty);
      return;
    }
    for (const chat of state.chats) {
      const item = el('div', 'chat-item' + (chat.id === state.activeId ? ' active' : ''));
      const open = el('button', 'chat-open');
      open.type = 'button';
      open.title = chat.title || '新对话';
      const bullet = el('span', 'chat-bullet');
      bullet.innerHTML = ICON.chat;
      const title = el('span', 'chat-item-title', chat.title || '新对话');
      open.append(bullet, title);
      open.addEventListener('click', () => selectChat(chat.id));

      const del = el('button', 'chat-delete');
      del.type = 'button';
      del.title = '删除这个对话';
      del.setAttribute('aria-label', '删除对话：' + (chat.title || '新对话'));
      del.innerHTML = ICON.trash;
      del.addEventListener('click', (event) => {
        event.stopPropagation();
        deleteChat(chat.id);
      });
      item.append(open, del);
      list.append(item);
    }
  }

  function renderHeader() {
    const chat = activeChat();
    $('topTitle').textContent = chat ? chat.title || '新对话' : '新对话';
    const info = MODEL_INFO[state.settings.model] || MODEL_INFO['deepseek-flash'];
    $('modelBtnLabel').textContent = info.short;
    document.querySelectorAll('.model-option').forEach((btn) => {
      const selected = btn.dataset.model === state.settings.model;
      btn.setAttribute('aria-selected', String(selected));
    });
    $('thinkingBtn').classList.toggle('on', !!state.settings.thinking);
    $('thinkingBtn').setAttribute('aria-pressed', String(!!state.settings.thinking));
    $('composerMode').textContent = info.short + ' · ' +
      (state.settings.thinking ? '深度思考 ' + state.settings.effort : '快速回答');
  }

  function updateComposerState() {
    const input = $('input');
    const empty = input.value.trim().length === 0 && pendingImages.length === 0;
    const attachBtn = $('attachBtn');
    if (attachBtn) {
      attachBtn.disabled = isBusy || isProcessingImages;
      attachBtn.classList.toggle('busy', isProcessingImages);
    }
    $('sendBtn').classList.toggle('hidden', isBusy);
    $('stopBtn').classList.toggle('hidden', !isBusy);
    $('sendBtn').disabled = empty || isBusy || isProcessingImages;
    $('stopBtn').disabled = false;
  }

  function syncSettingsUI() {
    if (!status) return;
    $('maskedKey').textContent = status.maskedKey || 'sk-••••••••••••';
    $('effortSelect').value = state.settings.effort;
    const prompt = $('systemPromptInput');
    if (document.activeElement !== prompt) prompt.value = state.settings.systemPrompt || '';
  }

  function formatMoneyInfo(infos, isAvailable) {
    if (!Array.isArray(infos) || !infos.length) {
      return { main: isAvailable === false ? '余额不足' : '暂无余额信息', detail: '', small: false, insufficient: isAvailable === false };
    }
    const values = [];
    const details = [];
    for (const b of infos) {
      const currency = String(b.currency || '').toUpperCase();
      const prefix = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : '';
      const num = Number(b.total_balance);
      const mainVal = Number.isFinite(num) ? num.toFixed(2) : String(b.total_balance ?? '—');
      values.push(prefix ? prefix + mainVal : `${mainVal} ${currency}`.trim());
      const parts = [];
      const topped = Number(b.topped_up_balance);
      const granted = Number(b.granted_balance);
      if (Number.isFinite(topped) && topped > 0) parts.push((prefix || currency + ' ') + topped.toFixed(2) + ' 充值');
      if (Number.isFinite(granted) && granted > 0) parts.push((prefix || currency + ' ') + granted.toFixed(2) + ' 赠金');
      if (parts.length) details.push(parts.join(' · '));
    }
    const main = values.join(' / ');
    return {
      main: isAvailable === false ? '余额不足' : main,
      detail: details.join(' / '),
      small: main.length > 13,
      insufficient: isAvailable === false,
    };
  }

  function renderBalance() {
    const card = $('balanceCard');
    const val = $('balanceValue');
    const detail = $('balanceDetail');
    const btn = $('refreshBalanceBtn');
    const settingsText = $('settingsBalanceText');
    card.classList.toggle('loading', !!balance.loading && !balance.data);
    card.classList.toggle('error', !!balance.error && !balance.data);
    btn.classList.toggle('spinning', !!balance.loading);
    btn.disabled = !!balance.loading;

    val.classList.remove('small', 'insufficient');
    if (balance.data) {
      const info = formatMoneyInfo(balance.data.balance_infos, balance.data.is_available);
      val.textContent = info.main;
      val.classList.toggle('small', info.small && !info.insufficient);
      val.classList.toggle('insufficient', info.insufficient);
      let d = info.detail || '点击右上角可刷新';
      if (balance.loading) d = '正在刷新…';
      if (balance.error) d = '刷新失败，显示的是上次结果';
      detail.textContent = d;
      detail.title = d;
      settingsText.textContent = info.main;
    } else if (balance.loading) {
      val.textContent = '查询中…';
      val.classList.add('small');
      detail.textContent = '正在读取 DeepSeek 官方数据';
      settingsText.textContent = '查询中…';
    } else if (balance.error) {
      val.textContent = '查询失败';
      val.classList.add('small');
      detail.textContent = balance.error;
      detail.title = balance.error;
      settingsText.textContent = '查询失败';
    } else {
      val.textContent = '—';
      detail.textContent = '连接后查询';
      settingsText.textContent = '—';
    }
  }

  async function loadBalance(silent) {
    if (balance.loading) return;
    balance.loading = true;
    if (!silent) balance.error = null;
    if (currentScreen === 'app') renderBalance();
    try {
      const res = await fetch('/api/balance', { cache: 'no-store' });
      if (res.status === 401) {
        handleUnauthorized();
        msg.error = '登录已过期，请重新登录后再点「重新生成」。';
        return;
      }
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const message = friendlyError(data?.error) || '查询余额失败';
        balance.error = message;
        if (!balance.data) balance.data = null;
      } else if (data && typeof data === 'object') {
        balance.data = data;
        balance.error = null;
        balance.fetchedAt = Date.now();
      } else {
        balance.error = '官方返回的余额格式无法识别';
      }
    } catch {
      balance.error = '无法连接 DeepSeek，请检查手机网络';
    } finally {
      balance.loading = false;
      if (currentScreen === 'app') renderBalance();
    }
  }

  // ─────────────────────────────────────────────
  // Markdown / 用量回执
  // ─────────────────────────────────────────────

  if (window.DOMPurify) {
    window.DOMPurify.addHook('afterSanitizeAttributes', (node) => {
      if (node.tagName === 'A') {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
    });
  }

  if (window.marked) {
    window.marked.setOptions({ gfm: true, breaks: true });
  }

  function renderMarkdown(text) {
    if (!text) return '';
    let html = '';
    try {
      html = window.marked.parse(text);
    } catch {
      html = '';
    }
    if (!html) {
      const p = document.createElement('pre');
      p.textContent = text;
      return p.outerHTML;
    }
    if (!window.DOMPurify) {
      // 理论上不会发生（脚本来自本地），但安全兜底：不放行 HTML。
      return '';
    }
    return window.DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'option', 'iframe', 'object', 'embed', 'link', 'meta', 'base'],
    });
  }

  function enhanceCodeBlocks(root) {
    root.querySelectorAll('pre').forEach((pre) => {
      if (pre.parentElement && pre.parentElement.classList.contains('code-block')) return;
      const code = pre.querySelector('code');
      const cls = code ? code.className || '' : '';
      const match = cls.match(/language-([^\s]+)/);
      const lang = match ? match[1] : '';
      const wrap = el('div', 'code-block');
      const head = el('div', 'code-head');
      head.append(el('span', '', lang || '代码'), el('button', 'code-copy', '复制代码'));
      const btn = head.querySelector('.code-copy');
      btn.type = 'button';
      btn.setAttribute('aria-label', '复制这段代码');
      if (pre.parentNode) {
        pre.parentNode.insertBefore(wrap, pre);
        wrap.append(head, pre);
      }
    });
  }

  function isPeakTime(date) {
    const bj = new Date(date.getTime() + 8 * 3600 * 1000);
    const day = bj.getUTCDay();
    if (day === 0 || day === 6) return false;
    const minutes = bj.getUTCHours() * 60 + bj.getUTCMinutes();
    return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60);
  }

  function estimateCost(model, usage, when) {
    const table = PRICES[model];
    if (!table || !usage) return null;
    const price = isPeakTime(new Date(when || Date.now())) ? table.peak : table.off;
    const prompt = Number(usage.prompt_tokens) || 0;
    const hit = Number.isFinite(Number(usage.prompt_cache_hit_tokens)) ? Number(usage.prompt_cache_hit_tokens) : 0;
    const missRaw = Number(usage.prompt_cache_miss_tokens);
    const miss = Number.isFinite(missRaw) ? missRaw : Math.max(0, prompt - hit);
    const out = Number(usage.completion_tokens) || 0;
    return (hit * price.hit + miss * price.miss + out * price.out) / 1_000_000;
  }

  function formatCost(cost) {
    if (!Number.isFinite(cost)) return '—';
    if (cost === 0) return '0';
    let s;
    if (cost < 0.0001) s = cost.toFixed(10);
    else if (cost < 0.01) s = cost.toFixed(6);
    else if (cost < 1) s = cost.toFixed(4);
    else s = cost.toFixed(2);
    s = s.replace(/0+$/, '').replace(/\.$/, '');
    if (!s) s = '0';
    return s;
  }

  function normalizeUsage(u) {
    if (!u || typeof u !== 'object') return null;
    const prompt = Number(u.prompt_tokens);
    const completion = Number(u.completion_tokens);
    if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
    const out = {
      prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
      completion_tokens: Number.isFinite(completion) ? completion : 0,
      total_tokens: Number.isFinite(Number(u.total_tokens)) ? Number(u.total_tokens) : (Number.isFinite(prompt) ? prompt : 0) + (Number.isFinite(completion) ? completion : 0),
    };
    let hit = u.prompt_cache_hit_tokens;
    if (hit === undefined || hit === null) hit = u.prompt_tokens_details?.cached_tokens;
    const miss = u.prompt_cache_miss_tokens;
    if (Number.isFinite(Number(hit))) out.prompt_cache_hit_tokens = Number(hit);
    if (Number.isFinite(Number(miss))) out.prompt_cache_miss_tokens = Number(miss);
    if (out.prompt_cache_hit_tokens !== undefined && out.prompt_cache_miss_tokens === undefined) {
      out.prompt_cache_miss_tokens = Math.max(0, out.prompt_tokens - out.prompt_cache_hit_tokens);
    }
    if (out.prompt_cache_miss_tokens !== undefined && out.prompt_cache_hit_tokens === undefined) {
      out.prompt_cache_hit_tokens = Math.max(0, out.prompt_tokens - out.prompt_cache_miss_tokens);
    }
    const reasoning = u.completion_tokens_details?.reasoning_tokens;
    if (Number.isFinite(Number(reasoning))) out.reasoning_tokens = Number(reasoning);
    return out;
  }

  function fillUsageReceipt(container, msg) {
    container.replaceChildren();
    container.removeAttribute('title');
    if (msg.usage) {
      const u = msg.usage;
      const model = msg.model || state.settings.model;
      const hit = Number(u.prompt_cache_hit_tokens) || 0;
      const missRaw = Number(u.prompt_cache_miss_tokens);
      const miss = Number.isFinite(missRaw) ? missRaw : Math.max(0, (Number(u.prompt_tokens) || 0) - hit);
      const cost = estimateCost(model, u, msg.createdAt);
      const caption = el('span', 'usage-caption', '本次用量');
      const chips = [];
      chips.push(el('span', 'usage-chip', '↑ 输入 ' + fmtInt(u.prompt_tokens)));
      chips.push(el('span', 'usage-chip', '↓ 输出 ' + fmtInt(u.completion_tokens)));
      if (hit > 0) chips.push(el('span', 'usage-chip cache', '缓存命中 ' + fmtInt(hit)));
      if (cost !== null) chips.push(el('span', 'usage-chip cost', '估算 ¥' + formatCost(cost)));
      const peak = isPeakTime(new Date(msg.createdAt || Date.now()));
      const titleLines = [
        'DeepSeek 接口返回的真实用量：',
        `输入 ${fmtInt(u.prompt_tokens)} tokens（缓存命中 ${fmtInt(hit)}，未命中 ${fmtInt(miss)}）`,
        `输出 ${fmtInt(u.completion_tokens)} tokens` + (u.reasoning_tokens ? `（其中思考 ${fmtInt(u.reasoning_tokens)}）` : ''),
      ];
      if (cost !== null) titleLines.push(`按官方公示价（${peak ? '高峰' : '空闲'}时段）估算约 ¥${formatCost(cost)}，实际以开放平台账单为准。`);
      container.title = titleLines.join('\n');
      container.append(caption, ...chips);
    } else if (msg.stopped) {
      container.append(el('span', 'usage-missing', '已停止 · 本次未返回用量'));
    } else if (msg.usageMissing) {
      container.append(el('span', 'usage-missing', '本次未返回用量数据'));
    }
  }

  // ─────────────────────────────────────────────
  // 消息渲染
  // ─────────────────────────────────────────────

  function renderMessages() {
    const chat = activeChat();
    const hasMessages = !!(chat && chat.messages.length);
    const scroller = $('chatScroll');
    $('welcome').classList.toggle('hidden', hasMessages);
    $('messages').classList.toggle('hidden', !hasMessages);
    $('messages').replaceChildren();
    if (!hasMessages) {
      const hour = new Date().getHours();
      let greeting = '今天想聊点什么？';
      if (hour < 5) greeting = '夜深了，想聊点什么？';
      else if (hour < 11) greeting = '早上好，今天想聊点什么？';
      else if (hour < 14) greeting = '中午好，今天想聊点什么？';
      else if (hour < 18) greeting = '下午好，今天想聊点什么？';
      else greeting = '晚上好，今天想聊点什么？';
      $('greeting').textContent = greeting;
      requestAnimationFrame(() => {
        scroller.scrollTop = 0;
        stickToBottom = true;
        $('scrollBottomBtn').classList.add('hidden');
      });
      return;
    }
    for (let i = 0; i < chat.messages.length; i += 1) {
      const msg = chat.messages[i];
      const row = createMessageRow(msg, i === chat.messages.length - 1);
      $('messages').append(row);
    }
    requestAnimationFrame(() => scrollToBottom(false));
  }

  function markImageMissing(button) {
    button.classList.add('missing');
    button.disabled = true;
    button.replaceChildren(el('span', 'img-missing', '图片已失效'));
  }

  function createUserBubble(msg) {
    if (!Array.isArray(msg.images) || !msg.images.length) {
      return el('div', 'user-bubble', msg.content);
    }
    const bubble = el('div', 'user-bubble has-images');
    const grid = el('div', 'bubble-images' + (msg.images.length === 1 ? ' single' : ''));
    for (const image of msg.images) {
      const button = el('button', 'bubble-image-btn');
      button.type = 'button';
      button.dataset.imageId = image.id;
      button.setAttribute('aria-label', '查看图片大图');
      const imgEl = document.createElement('img');
      imgEl.alt = image.name || '用户发送的图片';
      imgEl.loading = 'lazy';
      imgEl.decoding = 'async';
      button.append(imgEl);
      getImageData(image.id).then((data) => {
        if (data) imgEl.src = data;
        else markImageMissing(button);
      }).catch(() => markImageMissing(button));
      grid.append(button);
    }
    bubble.append(grid);
    if (msg.content && msg.content.trim()) bubble.append(el('div', 'bubble-text', msg.content));
    return bubble;
  }

  async function openImageViewer(id, alt) {
    const data = await getImageData(id);
    if (!data) {
      toast('这张图片已失效');
      return;
    }
    const img = $('imageViewerImg');
    img.src = data;
    img.alt = alt || '图片大图';
    openModal($('imageViewer'));
  }

  function createMessageRow(msg, isLast) {
    const row = el('div', 'msg-row ' + msg.role);
    row.dataset.id = msg.id;
    if (msg.role === 'user') {
      row.append(createUserBubble(msg));
      return row;
    }

    const avatar = el('div', 'assistant-avatar');
    avatar.innerHTML = ICON.spark;
    const body = el('div', 'assistant-body');

    if (msg.thinking || msg.reasoning) {
      const details = el('details', 'reasoning');
      const summary = el('summary');
      summary.append(el('span', 'reasoning-label', '深度思考'));
      const reasoningBody = el('div', 'reasoning-body');
      details.append(summary, reasoningBody);
      body.append(details);
    }

    const md = el('div', 'md-body');
    const msgStatus = el('div', 'msg-status hidden');
    const dots = el('span', 'typing-dots');
    dots.innerHTML = '<i></i><i></i><i></i>';
    msgStatus.append(dots, el('span', 'msg-status-text', '正在等待回复…'));
    const error = el('div', 'msg-error hidden');
    const stopped = el('div', 'msg-stopped hidden');
    const actions = el('div', 'msg-actions hidden');
    const copyBtn = el('button', 'msg-action');
    copyBtn.type = 'button';
    copyBtn.dataset.action = 'copy';
    copyBtn.innerHTML = ICON.copy + '<span>复制</span>';
    actions.append(copyBtn);
    if (isLast) {
      const regenBtn = el('button', 'msg-action');
      regenBtn.type = 'button';
      regenBtn.dataset.action = 'regenerate';
      regenBtn.innerHTML = ICON.regen + '<span>重新生成</span>';
      actions.append(regenBtn);
    }
    const usage = el('span', 'usage-receipt');
    actions.append(usage);
    body.append(md, msgStatus, error, stopped, actions);
    row.append(avatar, body);
    updateAssistantRow(msg, isLast, row);
    return row;
  }

  function updateAssistantRow(msg, isLast, existingRow) {
    const row = existingRow || document.querySelector('.msg-row[data-id="' + msg.id + '"]');
    if (!row) return;
    row.classList.toggle('streaming', !!msg.pending);

    const md = row.querySelector('.md-body');
    if (md && md._raw !== msg.content) {
      md._raw = msg.content;
      md.innerHTML = renderMarkdown(msg.content || '');
      enhanceCodeBlocks(md);
    }

    const details = row.querySelector('.reasoning');
    if (details) {
      const hasReasoning = !!(msg.reasoning && msg.reasoning.length);
      const show = hasReasoning || !!msg.pending;
      details.classList.toggle('hidden', !show);
      const label = details.querySelector('.reasoning-label');
      const reasoningBody = details.querySelector('.reasoning-body');
      if (reasoningBody) {
        if (reasoningBody._raw !== msg.reasoning) {
          reasoningBody._raw = msg.reasoning || '';
          reasoningBody.textContent = msg.reasoning || '';
        }
      }
      if (label) {
        if (msg.pending) {
          label.textContent = hasReasoning ? '正在深度思考…' : (msg.content ? '深度思考完成' : '准备深度思考…');
        } else if (hasReasoning) {
          label.textContent = '已深度思考' + (msg.durationMs ? ' · ' + formatDuration(msg.durationMs) : '');
        } else {
          label.textContent = '深度思考';
        }
      }
    }

    const statusLine = row.querySelector('.msg-status');
    if (statusLine) {
      const showStatus = !!msg.pending && !msg.content;
      statusLine.classList.toggle('hidden', !showStatus);
      const textNode = statusLine.querySelector('.msg-status-text');
      if (textNode) textNode.textContent = msg.reasoning ? '正在深度思考…' : '正在等待回复…';
    }

    const errorNode = row.querySelector('.msg-error');
    if (errorNode) {
      if (msg.error) {
        errorNode.textContent = msg.error;
        errorNode.classList.remove('hidden');
      } else {
        errorNode.classList.add('hidden');
      }
    }
    const stoppedNode = row.querySelector('.msg-stopped');
    if (stoppedNode) {
      stoppedNode.textContent = msg.stopped ? '已停止生成。' : '';
      stoppedNode.classList.toggle('hidden', !msg.stopped);
    }

    const actions = row.querySelector('.msg-actions');
    if (actions) {
      const hasSomething = !!(msg.content || msg.error || msg.stopped || msg.usage);
      actions.classList.toggle('hidden', !!msg.pending || !hasSomething);
      const copyBtn = actions.querySelector('[data-action="copy"]');
      if (copyBtn) copyBtn.classList.toggle('hidden', !msg.content);
      const regenBtn = actions.querySelector('[data-action="regenerate"]');
      if (regenBtn) regenBtn.classList.toggle('hidden', !isLast || !!msg.pending);
      const usage = actions.querySelector('.usage-receipt');
      if (usage) {
        const key = JSON.stringify(msg.usage || null) + '|' + String(!!msg.stopped) + '|' + String(!!msg.usageMissing);
        if (usage._key !== key) {
          usage._key = key;
          fillUsageReceipt(usage, msg);
        }
      }
    }
  }

  function scheduleStreamRender(msg) {
    if (streamRaf) return;
    streamRaf = requestAnimationFrame(() => {
      streamRaf = null;
      const chat = activeChat();
      if (!chat || chat.id !== activeChatId) return;
      updateAssistantRow(msg, chat.messages[chat.messages.length - 1] === msg);
      if (stickToBottom) {
        const scroller = $('chatScroll');
        scroller.scrollTop = scroller.scrollHeight;
      }
    });
  }

  // ─────────────────────────────────────────────
  // 滚动
  // ─────────────────────────────────────────────

  function updateScrollButton() {
    const scroller = $('chatScroll');
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    const chat = activeChat();
    const show = !!(chat && chat.messages.length) && distance > 220;
    $('scrollBottomBtn').classList.toggle('hidden', !show);
  }

  function scrollToBottom(smooth) {
    const scroller = $('chatScroll');
    stickToBottom = true;
    if (smooth) scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
    else scroller.scrollTop = scroller.scrollHeight;
    $('scrollBottomBtn').classList.add('hidden');
  }

  // ─────────────────────────────────────────────
  // 对话操作
  // ─────────────────────────────────────────────

  function selectChat(id) {
    if (isBusy) {
      toast('先等这条回答完成，或点停止，再切换对话。');
      return;
    }
    if (!state.chats.some((c) => c.id === id)) return;
    state.activeId = id;
    saveState();
    closeSidebar();
    renderAll();
  }

  function newChat() {
    if (isBusy) {
      toast('先等这条回答完成，或点停止，再开新对话。');
      return;
    }
    state.activeId = null;
    saveState();
    closeSidebar();
    renderAll();
    $('input').focus();
  }

  function deleteChat(id) {
    if (isBusy) {
      toast('回答生成中，先点停止再删除对话。');
      return;
    }
    const chat = state.chats.find((c) => c.id === id);
    if (!chat) return;
    if (chat.messages.length && !window.confirm(`删除对话「${chat.title || '新对话'}」？删除后无法恢复。`)) return;
    const imageIds = collectImageIds([chat]);
    state.chats = state.chats.filter((c) => c.id !== id);
    if (state.activeId === id) state.activeId = null;
    saveState();
    if (imageIds.length) deleteImagesQuietly(imageIds);
    renderAll();
    toast('对话已删除');
  }

  function stopGeneration() {
    if (!isBusy || !currentAbort) return;
    try { currentAbort.abort(); } catch {}
    toast('已停止生成');
  }

  async function runAssistant(chat, msg) {
    const startedAt = performance.now();
    try {
      const apiMessages = [];
      const supportsVision = msg.model === 'deepseek-flash';
      for (const m of chat.messages) {
        if (m === msg || m.pending) continue;
        if (m.role === 'user') {
          const imgs = Array.isArray(m.images) ? m.images : [];
          const text = typeof m.content === 'string' ? m.content : '';
          if (imgs.length && supportsVision) {
            const parts = [{ type: 'text', text: text.trim() ? text : '请看这张图片。' }];
            for (const im of imgs) {
              const data = await getImageData(im.id).catch(() => null);
              if (data) parts.push({ type: 'image_url', image_url: { url: data, detail: 'auto' } });
            }
            if (parts.length > 1) {
              apiMessages.push({ role: 'user', content: parts });
            } else {
              apiMessages.push({ role: 'user', content: (text ? text + '\n' : '') + `[这条消息带有 ${imgs.length} 张图片，但本机图片数据已丢失]` });
            }
          } else if (imgs.length) {
            const modelName = msg.model === 'deepseek-v4-pro' ? 'DeepSeek V4 Pro' : '当前模型';
            apiMessages.push({ role: 'user', content: (text ? text + '\n' : '') + `[这条消息原本带有 ${imgs.length} 张图片；现在选的是 ${modelName}，不支持看图，所以看不到图片内容]` });
          } else {
            apiMessages.push({ role: 'user', content: text });
          }
        } else if (m.role === 'assistant' && m.content.trim() && !m.error && !m.stopped) {
          apiMessages.push({ role: 'assistant', content: m.content });
        }
      }
      const payload = {
        messages: apiMessages,
        model: msg.model,
        thinking: !!msg.thinking,
        reasoningEffort: msg.thinking ? msg.effort : undefined,
        systemPrompt: (state.settings.systemPrompt || '').trim() || undefined,
      };
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: currentAbort.signal,
      });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('text/event-stream')) {
        let data = null;
        try { data = await res.json(); } catch {}
        msg.error = friendlyError(data?.error || { message: `请求失败（HTTP ${res.status}）` });
        return;
      }
      if (!res.body) {
        msg.error = '浏览器没有收到回答内容，请换一个浏览器或重新生成。';
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const processLine = (rawLine) => {
        let line = rawLine;
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (!line.startsWith('data:')) return;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') return;
        let obj;
        try { obj = JSON.parse(raw); } catch { return; }
        if (obj.error) {
          const message = typeof obj.error === 'string' ? obj.error : (obj.error.message || 'DeepSeek 返回了一个错误。');
          const e = new Error(message);
          e.appError = { type: 'stream', message };
          throw e;
        }
        const choice = obj.choices && obj.choices[0];
        if (choice && choice.delta) {
          if (typeof choice.delta.reasoning_content === 'string' && choice.delta.reasoning_content) {
            msg.reasoning = (msg.reasoning || '') + choice.delta.reasoning_content;
          }
          if (typeof choice.delta.content === 'string' && choice.delta.content) {
            msg.content += choice.delta.content;
          }
          if (choice.finish_reason) msg.finishReason = choice.finish_reason;
        }
        if (obj.usage) {
          const usage = normalizeUsage(obj.usage);
          if (usage) msg.usage = usage;
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex;
        while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          processLine(line);
        }
        scheduleStreamRender(msg);
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split('\n')) processLine(line);
      }
      if (msg.finishReason === 'length') {
        msg.content += '\n\n（回答达到长度上限，已截断。可以回复「继续」。）';
      }
    } catch (err) {
      if (err && err.appError) {
        msg.error = friendlyError(err.appError);
      } else if (err && err.name === 'AbortError') {
        msg.stopped = true;
      } else {
        msg.error = '连接中断了，回答可能不完整。请检查网络后点「重新生成」。';
      }
    } finally {
      if (streamRaf) {
        cancelAnimationFrame(streamRaf);
        streamRaf = null;
      }
      msg.pending = false;
      msg.durationMs = Math.round(performance.now() - startedAt);
      if (!msg.stopped && !msg.error && !msg.content) {
        msg.error = '这次没有收到任何回复内容，请点「重新生成」再试一次。';
      }
      if (msg.usage && !msg.error) {
        // 有 usage 就说明请求已经到达 DeepSeek，可以顺便刷新余额。
      }
      chat.updatedAt = Date.now();
      isBusy = false;
      currentAbort = null;
      activeMsg = null;
      activeChatId = null;
      saveState();
      if (currentScreen === 'app') {
        renderSidebar();
        renderHeader();
        const last = chat.messages[chat.messages.length - 1] === msg;
        updateAssistantRow(msg, last);
        updateComposerState();
        updateScrollButton();
        // 用量回执和操作按钮是最后才加上的，内容会再高一点；如果原本就在底部，补一次滚动。
        if (stickToBottom) {
          requestAnimationFrame(() => {
            if (currentScreen !== 'app' || isBusy) return;
            const scroller = $('chatScroll');
            scroller.scrollTop = scroller.scrollHeight;
            updateScrollButton();
          });
        }
        if (!msg.error) loadBalance(true);
      }
    }
  }

  async function sendMessage(rawText) {
    if (isBusy || isProcessingImages) return;
    const content = String(rawText ?? $('input').value).trim();
    const imagesToSend = pendingImages.slice();
    if (!content && imagesToSend.length === 0) return;
    if (!status || !status.authenticated) {
      showScreen('login');
      return;
    }
    if (content.length > MAX_INPUT_CHARS) {
      toast('这条消息太长了，请分成几段发送（最多 20 万字）。');
      return;
    }
    if (imagesToSend.length && state.settings.model !== 'deepseek-flash') {
      state.settings.model = 'deepseek-flash';
      saveState();
      renderHeader();
      toast('图片理解只支持 DeepSeek Flash，已自动切换');
    }
    if (imagesToSend.length) {
      const storedIds = [];
      try {
        for (const image of imagesToSend) {
          await idbPutImage(image.id, image.dataUrl);
          storedIds.push(image.id);
          imageCache.set(image.id, image.dataUrl);
        }
      } catch {
        await deleteImagesQuietly(storedIds);
        toast('图片保存失败：浏览器可能禁用了本地存储或空间不足。请退出无痕模式后再试。');
        return;
      }
    }
    let chat = activeChat();
    const now = Date.now();
    const titleSource = content || '图片对话';
    if (!chat) {
      chat = { id: uid(), title: deriveTitle(titleSource), createdAt: now, updatedAt: now, messages: [] };
      state.chats.unshift(chat);
      state.activeId = chat.id;
    } else {
      state.chats = [chat, ...state.chats.filter((c) => c.id !== chat.id)];
    }
    const userMsg = { id: uid(), role: 'user', content, createdAt: now };
    if (imagesToSend.length) {
      userMsg.images = imagesToSend.map((im) => ({
        id: im.id, width: im.width, height: im.height, name: im.name, size: im.size,
      }));
    }
    const assistantMsg = {
      id: uid(),
      role: 'assistant',
      content: '',
      reasoning: '',
      createdAt: now,
      pending: true,
      model: state.settings.model,
      thinking: !!state.settings.thinking,
      effort: state.settings.effort,
    };
    chat.messages.push(userMsg, assistantMsg);
    chat.updatedAt = now;
    if (!chat.title || chat.title === '新对话') chat.title = deriveTitle(titleSource);

    $('input').value = '';
    pendingImages = [];
    renderPendingAttachments();
    autoResizeInput();
    saveState();
    isBusy = true;
    currentAbort = new AbortController();
    activeChatId = chat.id;
    activeMsg = assistantMsg;
    stickToBottom = true;
    closeModelMenu();
    renderSidebar();
    renderHeader();
    renderMessages();
    updateComposerState();
    await runAssistant(chat, assistantMsg);
  }

  async function regenerate(msgId) {
    if (isBusy) return;
    const chat = activeChat();
    if (!chat) return;
    const last = chat.messages[chat.messages.length - 1];
    if (!last || last.role !== 'assistant' || last.id !== msgId) return;
    last.content = '';
    last.reasoning = '';
    last.usage = undefined;
    last.error = undefined;
    last.usageMissing = undefined;
    last.stopped = false;
    last.pending = true;
    last.durationMs = undefined;
    last.finishReason = undefined;
    last.createdAt = Date.now();
    last.model = state.settings.model;
    last.thinking = !!state.settings.thinking;
    last.effort = state.settings.effort;
    saveState();
    isBusy = true;
    currentAbort = new AbortController();
    activeChatId = chat.id;
    activeMsg = last;
    stickToBottom = true;
    const oldRow = document.querySelector('.msg-row[data-id="' + last.id + '"]');
    const newRow = createMessageRow(last, true);
    if (oldRow) oldRow.replaceWith(newRow);
    updateComposerState();
    await runAssistant(chat, last);
  }

  // ─────────────────────────────────────────────
  // 模型菜单 / 思考开关
  // ─────────────────────────────────────────────

  function closeModelMenu() {
    $('modelMenu').classList.add('hidden');
    $('modelBtn').setAttribute('aria-expanded', 'false');
  }

  function toggleModelMenu() {
    const menu = $('modelMenu');
    const willOpen = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !willOpen);
    $('modelBtn').setAttribute('aria-expanded', String(willOpen));
  }

  function setModel(model) {
    if (!MODEL_INFO[model]) return;
    state.settings.model = model;
    saveState();
    closeModelMenu();
    renderHeader();
  }

  function toggleThinking() {
    state.settings.thinking = !state.settings.thinking;
    saveState();
    renderHeader();
    syncSettingsUI();
  }

  // ─────────────────────────────────────────────
  // 设置 / 弹窗
  // ─────────────────────────────────────────────

  function openModal(node) {
    if (!lastFocusedBeforeModal) lastFocusedBeforeModal = document.activeElement;
    node.classList.remove('hidden');
  }

  function closeModal(node) {
    node.classList.add('hidden');
    if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === 'function') {
      try { lastFocusedBeforeModal.focus(); } catch {}
    }
    lastFocusedBeforeModal = null;
  }

  function closeAllModals() {
    $('settingsModal').classList.add('hidden');
    const viewer = $('imageViewer');
    if (viewer) viewer.classList.add('hidden');
    lastFocusedBeforeModal = null;
  }

  function openSettings() {
    syncSettingsUI();
    renderBalance();
    $('newKeyInput').value = '';
    $('newPassInput').value = '';
    openModal($('settingsModal'));
    $('settingsModal').querySelector('.modal-body').scrollTop = 0;
  }

  function markSettingsSaved(text) {
    const hint = $('settingsSavedHint');
    hint.textContent = text || '已自动保存 ✓';
    clearTimeout(settingsHintTimer);
    settingsHintTimer = setTimeout(() => {
      hint.textContent = '修改会自动保存在这个浏览器里。';
    }, 2000);
  }

  async function saveNewKey() {
    const input = $('newKeyInput');
    const value = input.value.trim();
    if (value.length < 16 || /\s/.test(value)) {
      toast('请粘贴完整的 API Key（通常以 sk- 开头）。');
      input.focus();
      return;
    }
    const btn = $('saveKeyBtn');
    btn.disabled = true;
    btn.textContent = '验证中…';
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: value }),
      });
      if (res.status === 401) { handleUnauthorized(); return; }
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        toast(data?.error?.message || '更换失败，请稍后再试。');
        return;
      }
      if (status) status.maskedKey = data.maskedKey;
      $('maskedKey').textContent = data.maskedKey || '已更新';
      input.value = '';
      toast('API Key 已更新');
      loadBalance(false);
    } catch {
      toast('更换失败，请检查手机网络后重试。');
    } finally {
      btn.disabled = false;
      btn.textContent = '更换 Key';
    }
  }

  async function saveNewPass() {
    const input = $('newPassInput');
    const value = input.value;
    if (value.length < 4) {
      toast('访问口令至少需要 4 个字符。');
      input.focus();
      return;
    }
    const btn = $('savePassBtn');
    btn.disabled = true;
    btn.textContent = '修改中…';
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: value }),
      });
      if (res.status === 401) { handleUnauthorized(); return; }
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        toast(data?.error?.message || '修改失败，请稍后再试。');
        return;
      }
      input.value = '';
      toast('访问口令已修改，下次打开请用新口令解锁');
    } catch {
      toast('修改失败，请刷新页面后重试。');
    } finally {
      btn.disabled = false;
      btn.textContent = '修改口令';
    }
  }

  async function logout() {
    if (isBusy && currentAbort) {
      try { currentAbort.abort(); } catch {}
    }
    try {
      await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    } catch {}
    closeAllModals();
    closeSidebar();
    closeModelMenu();
    balance = { data: null, error: null, loading: false, fetchedAt: 0 };
    if (status) { status.authenticated = false; status.maskedKey = undefined; }
    pendingImages = [];
    renderPendingAttachments();
    showScreen('login');
    toast('已锁定应用');
  }

  async function resetLocalApp() {
    if (!window.confirm('这会清除这台手机上保存的 API Key（之后要重新填写）和全部聊天记录，且无法恢复。确定继续吗？')) return;
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem('phone-deepseek-standalone.credentials.v1');
      sessionStorage.clear();
    } catch {}
    pendingImages = [];
    renderPendingAttachments();
    await closeAndDeleteImageDb();
    location.reload();
  }

  function exportChats() {
    if (!state.chats.length) {
      toast('还没有可以导出的对话');
      return;
    }
    const payload = {
      app: APP_ID,
      exportedAt: new Date().toISOString(),
      settings: { ...state.settings },
      chats: state.chats,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = '手机DeepSeek-对话备份-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast('已导出对话备份');
  }

  function clearAllChats() {
    if (isBusy) {
      toast('请先停止当前回答，再清空对话。');
      return;
    }
    if (!state.chats.length) {
      toast('现在没有对话需要清空');
      return;
    }
    if (!window.confirm('确定清空全部对话吗？此操作无法恢复，建议先导出备份。')) return;
    const imageIds = collectImageIds(state.chats);
    state.chats = [];
    state.activeId = null;
    saveState();
    if (imageIds.length) deleteImagesQuietly(imageIds);
    renderAll();
    toast('已清空全部对话');
  }

  // ─────────────────────────────────────────────
  // 侧栏 / 模型菜单 / 输入框
  // ─────────────────────────────────────────────

  function openSidebar() {
    $('sidebar').classList.add('open');
    $('sidebarBackdrop').classList.add('show');
  }

  function closeSidebar() {
    $('sidebar').classList.remove('open');
    $('sidebarBackdrop').classList.remove('show');
  }

  function renderPendingAttachments() {
    const bar = $('composerAttachments');
    if (!bar) return;
    bar.replaceChildren();
    bar.classList.toggle('hidden', pendingImages.length === 0);
    for (const image of pendingImages) {
      const item = el('div', 'attachment-item');
      const thumb = document.createElement('img');
      thumb.src = image.dataUrl;
      thumb.alt = image.name || '待发送图片';
      const remove = el('button', 'attachment-remove', '×');
      remove.type = 'button';
      remove.setAttribute('aria-label', '移除这张图片');
      remove.addEventListener('click', () => removePendingImage(image.id));
      item.append(thumb, remove);
      bar.append(item);
    }
  }

  function removePendingImage(id) {
    pendingImages = pendingImages.filter((image) => image.id !== id);
    renderPendingAttachments();
    updateComposerState();
  }

  async function handleImageFiles(fileList) {
    if (!fileList || !fileList.length || isBusy || isProcessingImages) return;
    const files = Array.from(fileList);
    const slots = MAX_IMAGES_PER_MESSAGE - pendingImages.length;
    if (slots <= 0) {
      toast(`每条消息最多带 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
      return;
    }
    const take = files.slice(0, slots);
    const trimmed = files.length > slots;
    isProcessingImages = true;
    updateComposerState();
    toast('正在处理图片…');
    let added = 0;
    let failed = 0;
    for (const file of take) {
      try {
        const processed = await compressImageFile(file);
        pendingImages.push(processed);
        added += 1;
      } catch {
        failed += 1;
      }
    }
    isProcessingImages = false;
    let switched = false;
    if (added > 0 && state.settings.model !== 'deepseek-flash') {
      state.settings.model = 'deepseek-flash';
      saveState();
      renderHeader();
      switched = true;
    }
    renderPendingAttachments();
    updateComposerState();
    if (added === 0) {
      toast('图片读取失败：请换一张 JPG / PNG 图片，或直接截图后再发');
    } else if (failed > 0) {
      toast(`已添加 ${added} 张图片，有 ${failed} 张读取失败`);
    } else if (switched) {
      toast('已添加图片，并切换到 DeepSeek Flash（看图需要 Flash）');
    } else if (trimmed) {
      toast(`每条消息最多 ${MAX_IMAGES_PER_MESSAGE} 张图片，已保留前 ${added} 张`);
    } else {
      toast(`已添加 ${added} 张图片`);
    }
  }

  function autoResizeInput() {
    const input = $('input');
    input.style.height = 'auto';
    const next = Math.min(input.scrollHeight, 160);
    input.style.height = Math.max(next, 44) + 'px';
    input.style.overflowY = input.scrollHeight > 160 ? 'auto' : 'hidden';
  }

  function onInputChanged() {
    autoResizeInput();
    updateComposerState();
  }

  function onInputKeydown(event) {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    if (coarse) return; // 手机上回车换行，点按钮发送
    event.preventDefault();
    if (!isBusy) sendMessage($('input').value);
  }

  // ─────────────────────────────────────────────
  // 事件绑定
  // ─────────────────────────────────────────────

  function bindEvents() {
    // 启动失败
    $('reloadBtn').addEventListener('click', () => location.reload());

    // 首次设置
    $('setupForm').addEventListener('submit', onSetupSubmit);
    $('toggleSetupKey').addEventListener('click', () => togglePassword($('setupKey'), $('toggleSetupKey')));
    $('toggleSetupPass').addEventListener('click', () => togglePassword($('setupPass'), $('toggleSetupPass')));

    // 登录
    $('loginForm').addEventListener('submit', onLoginSubmit);
    $('toggleLoginPass').addEventListener('click', () => togglePassword($('loginPass'), $('toggleLoginPass')));

    // 侧栏
    $('menuBtn').addEventListener('click', openSidebar);
    $('closeSidebarBtn').addEventListener('click', closeSidebar);
    $('sidebarBackdrop').addEventListener('click', closeSidebar);
    $('newChatBtn').addEventListener('click', newChat);
    $('openSettingsBtn').addEventListener('click', () => {
      closeSidebar();
      openSettings();
    });

    // 模型菜单 / 思考
    $('modelBtn').addEventListener('click', (event) => {
      event.stopPropagation();
      toggleModelMenu();
    });
    $('modelMenu').addEventListener('click', (event) => {
      const option = event.target.closest('.model-option');
      if (option && option.dataset.model) setModel(option.dataset.model);
    });
    document.addEventListener('pointerdown', (event) => {
      if (!$('modelMenu').classList.contains('hidden') && !event.target.closest('.model-wrap')) closeModelMenu();
    });
    $('thinkingBtn').addEventListener('click', toggleThinking);

    // 输入 / 发送 / 停止
    $('input').addEventListener('input', onInputChanged);
    $('input').addEventListener('keydown', onInputKeydown);
    $('sendBtn').addEventListener('click', () => { if (!isBusy) sendMessage($('input').value); });
    $('stopBtn').addEventListener('click', stopGeneration);
    $('attachBtn').addEventListener('click', () => {
      if (isBusy || isProcessingImages) return;
      $('imageInput').click();
    });
    $('imageInput').addEventListener('change', (event) => {
      const files = event.target.files ? Array.from(event.target.files) : [];
      event.target.value = '';
      if (files.length) handleImageFiles(files);
    });
    $('input').addEventListener('paste', (event) => {
      const items = event.clipboardData && event.clipboardData.items ? Array.from(event.clipboardData.items) : [];
      const files = items.filter((item) => item.kind === 'file' && item.type.startsWith('image/')).map((item) => item.getAsFile()).filter(Boolean);
      if (files.length) {
        event.preventDefault();
        handleImageFiles(files);
      }
    });

    // 推荐问题
    $('suggestions').addEventListener('click', (event) => {
      const btn = event.target.closest('.suggestion');
      if (!btn || isBusy) return;
      const prompt = btn.dataset.prompt;
      if (prompt) sendMessage(prompt);
    });

    // 消息操作（事件代理）
    $('messages').addEventListener('click', (event) => {
      const imageBtn = event.target.closest('.bubble-image-btn');
      if (imageBtn && !imageBtn.disabled) {
        const inner = imageBtn.querySelector('img');
        openImageViewer(imageBtn.dataset.imageId, inner && inner.alt);
        return;
      }
      const codeBtn = event.target.closest('.code-copy');
      if (codeBtn) {
        const pre = codeBtn.closest('.code-block')?.querySelector('pre code');
        if (!pre) return;
        copyText(pre.textContent || '').then((ok) => {
          if (ok) {
            codeBtn.textContent = '已复制';
            setTimeout(() => { codeBtn.textContent = '复制代码'; }, 1500);
          } else {
            toast('复制失败，请长按代码手动复制');
          }
        });
        return;
      }
      const action = event.target.closest('[data-action]');
      if (!action) return;
      const row = action.closest('.msg-row');
      const chat = activeChat();
      if (!row || !chat) return;
      const msg = chat.messages.find((m) => m.id === row.dataset.id);
      if (!msg) return;
      if (action.dataset.action === 'copy') {
        copyText(msg.content || '').then((ok) => {
          if (ok) {
            const span = action.querySelector('span');
            if (span) {
              const old = span.textContent;
              span.textContent = '已复制';
              setTimeout(() => { span.textContent = old; }, 1500);
            }
          } else {
            toast('复制失败，请长按文字手动复制');
          }
        });
      } else if (action.dataset.action === 'regenerate') {
        regenerate(msg.id);
      }
    });

    // 滚动
    $('chatScroll').addEventListener('scroll', () => {
      const scroller = $('chatScroll');
      const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      stickToBottom = distance < 120;
      updateScrollButton();
    }, { passive: true });
    $('scrollBottomBtn').addEventListener('click', () => scrollToBottom(true));
    window.addEventListener('resize', () => { updateScrollButton(); });

    // 余额
    $('refreshBalanceBtn').addEventListener('click', () => loadBalance(false));

    // 设置弹窗
    $('closeSettingsBtn').addEventListener('click', () => closeModal($('settingsModal')));
    $('closeSettingsBtn2').addEventListener('click', () => closeModal($('settingsModal')));
    $('settingsModal').addEventListener('click', (event) => {
      if (event.target === $('settingsModal')) closeModal($('settingsModal'));
    });
    $('saveKeyBtn').addEventListener('click', saveNewKey);
    $('savePassBtn').addEventListener('click', saveNewPass);
    $('newKeyInput').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); saveNewKey(); }
    });
    $('newPassInput').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); saveNewPass(); }
    });
    $('effortSelect').addEventListener('change', () => {
      state.settings.effort = $('effortSelect').value;
      saveState();
      renderHeader();
      markSettingsSaved();
    });
    $('systemPromptInput').addEventListener('input', () => {
      state.settings.systemPrompt = $('systemPromptInput').value.slice(0, 20_000);
      clearTimeout(settingsSaveTimer);
      settingsSaveTimer = setTimeout(() => {
        saveState();
        markSettingsSaved();
      }, 350);
    });
    $('exportBtn').addEventListener('click', exportChats);
    $('clearAllBtn').addEventListener('click', clearAllChats);
    $('logoutBtn').addEventListener('click', logout);
    $('resetLocalBtn').addEventListener('click', resetLocalApp);

    // 大图查看
    $('closeImageViewerBtn').addEventListener('click', () => closeModal($('imageViewer')));
    $('imageViewer').addEventListener('click', (event) => {
      if (event.target === $('imageViewer')) closeModal($('imageViewer'));
    });

    // 键盘 Esc
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (!$('imageViewer').classList.contains('hidden')) closeModal($('imageViewer'));
      else if (!$('settingsModal').classList.contains('hidden')) closeModal($('settingsModal'));
      else if (!$('modelMenu').classList.contains('hidden')) closeModelMenu();
      else closeSidebar();
    });

    // 其他标签页修改了聊天记录时同步（不打断正在生成的这一页）
    window.addEventListener('storage', (event) => {
      if (event.key !== STORAGE_KEY || isBusy) return;
      state = loadState();
      if (currentScreen === 'app') renderAll();
    });

    // 浏览器返回/切到后台不处理；保证刷新后输入框不残留旧高度
    autoResizeInput();
  }

  // 启动
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
