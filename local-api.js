/*
 * 手机 DeepSeek · iPhone 独立版
 *
 * 这个文件只做一件事：在浏览器里模拟原来由电脑后端提供的接口，
 * 让 app.js 可以原封不动地工作。区别是：
 *   · 没有电脑后端，也没有任何中间服务器
 *   · API Key 用访问口令（PBKDF2 + AES-GCM）加密后只存在这台手机的 localStorage
 *   · 对话与余额请求由手机浏览器直接发往 https://api.deepseek.com
 *
 * 密钥只在解锁后的内存里以明文存在；页面关闭 / 刷新 / 锁定后需要重新输入口令。
 */

(() => {
  'use strict';

  const API_BASE = 'https://api.deepseek.com';
  const CRED_KEY = 'phone-deepseek-standalone.credentials.v1';
  const MODELS = new Set(['deepseek-flash', 'deepseek-v4-pro']);
  const EFFORTS = new Set(['low', 'high', 'max']);
  const PBKDF2_ITERATIONS = 210_000;
  const MAX_MESSAGES = 120;
  const MAX_TOTAL_CHARS = 600_000;

  const nativeFetch = window.fetch.bind(window);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  /** @type {{apiKey:string, cryptoKey:CryptoKey, dataKey:CryptoKey, dataKeyB64:string, mask:string} | null} */
  let session = null;

  // ─────────────────────────────────────────────
  // 小工具
  // ─────────────────────────────────────────────

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function toBase64(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < arr.length; i += chunk) {
      binary += String.fromCharCode.apply(null, arr.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function fromBase64(text) {
    const binary = atob(text);
    const arr = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) arr[i] = binary.charCodeAt(i);
    return arr;
  }

  function maskKey(key) {
    if (!key) return '';
    if (key.length <= 10) return '••••••••';
    return key.slice(0, 3) + '••••••••' + key.slice(-4);
  }

  function json(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  function apiError(status, message, extra = {}) {
    return json({ error: { message, ...extra } }, status);
  }

  function timeoutSignal(ms) {
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        return AbortSignal.timeout(ms);
      }
    } catch {}
    return undefined;
  }

  function cryptoAvailable() {
    return !!(window.crypto && window.crypto.subtle && typeof window.crypto.subtle.deriveKey === 'function');
  }

  // ─────────────────────────────────────────────
  // 本机加密凭据
  // ─────────────────────────────────────────────

  function loadCredential() {
    try {
      const record = JSON.parse(localStorage.getItem(CRED_KEY) || 'null');
      if (record && [1, 2].includes(record.v) && record.salt && record.iv && record.cipher && record.iterations) return record;
    } catch {}
    return null;
  }

  function saveCredential(record) {
    localStorage.setItem(CRED_KEY, JSON.stringify(record));
  }

  async function deriveKey(passcode, salt, iterations) {
    const material = await crypto.subtle.importKey('raw', encoder.encode(passcode), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  }

  // 凭据里保存的是 JSON：{ apiKey, dataKey }。dataKey 是随机生成的数据加密密钥，
  // 聊天记录、图片都用它加密；改口令只需要把同一把 dataKey 重新包在新口令密钥下。
  async function encryptCredentialPayload(apiKey, dataKeyB64, cryptoKey) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      cryptoKey,
      encoder.encode(JSON.stringify({ apiKey, dataKey: dataKeyB64 })),
    );
    return { iv: toBase64(iv), cipher: toBase64(cipher) };
  }

  async function makeSession(apiKey, cryptoKey, dataKeyB64) {
    const dataKey = await crypto.subtle.importKey('raw', fromBase64(dataKeyB64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    return { apiKey, cryptoKey, dataKey, dataKeyB64, mask: maskKey(apiKey) };
  }

  // ─────────────────────────────────────────────
  // DeepSeek 官方接口（浏览器直接带 Key 请求；官方支持跨域 CORS）
  // ─────────────────────────────────────────────

  async function checkApiKey(apiKey) {
    try {
      const res = await nativeFetch(API_BASE + '/user/balance', {
        headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
        cache: 'no-store',
        signal: timeoutSignal(20_000),
      });
      // 必须读掉 body，避免连接一直挂着
      await res.text().catch(() => {});
      if (res.ok) return 'ok';
      if (res.status === 401 || res.status === 403) return 'invalid';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  function upstreamErrorFromText(status, raw) {
    let message = '';
    try {
      const data = JSON.parse(raw);
      message = data?.error?.message || data?.message || '';
    } catch {
      message = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    }
    if (!message) message = 'DeepSeek 返回了 HTTP ' + status;
    return { type: 'upstream', status, message };
  }

  async function readUpstreamError(res) {
    let raw = '';
    try { raw = await res.text(); } catch {}
    return upstreamErrorFromText(res.status, raw);
  }

  async function readBody(init, input) {
    let raw = init && init.body !== undefined ? init.body : undefined;
    if (raw === undefined && input && typeof input === 'object' && typeof input.arrayBuffer === 'function') {
      try { raw = await input.clone().text(); } catch {}
    }
    if (raw === undefined || raw === null) return {};
    if (typeof raw === 'string') {
      try {
        const data = JSON.parse(raw);
        return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
      } catch { return null; }
    }
    try {
      return JSON.parse(await new Response(raw).text());
    } catch { return null; }
  }

  // ─────────────────────────────────────────────
  // /api/* 路由
  // ─────────────────────────────────────────────

  async function handleApi(route, method, init, input) {
    // ── 状态 ──
    if (route === 'status' && method === 'GET') {
      return json({
        app: 'phone-deepseek',
        edition: 'standalone',
        version: '2.0.0-standalone',
        configured: !!loadCredential(),
        authenticated: !!session,
        maskedKey: session ? session.mask : undefined,
        lanUrls: [],
        port: Number(location.port) || 0,
        localRequest: false,
        models: [...MODELS],
      });
    }

    // ── 首次设置：验证 Key → 用口令派生加密密钥 → 只保存密文 ──
    if (route === 'setup' && method === 'POST') {
      if (loadCredential()) return apiError(409, '已经设置过了。');
      if (!cryptoAvailable()) return apiError(500, '当前浏览器环境不支持加密保存。请用 Safari 通过 HTTPS 地址打开这个页面（不要用无痕模式）。');
      const body = await readBody(init, input);
      if (!body) return apiError(400, '请求格式不正确');
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const passcode = typeof body.passcode === 'string' ? body.passcode : '';
      if (apiKey.length < 16 || apiKey.length > 300 || /\s/.test(apiKey)) {
        return apiError(400, 'API Key 看起来不完整，请重新复制（通常以 sk- 开头）。');
      }
      if (passcode.length < 4 || passcode.length > 128) return apiError(400, '访问口令需要 4～128 个字符。');

      const verdict = await checkApiKey(apiKey);
      if (verdict === 'invalid') {
        return apiError(400, 'DeepSeek 拒绝了这个 API Key，请检查是否复制完整、是否已被删除。');
      }

      const salt = crypto.getRandomValues(new Uint8Array(16));
      const cryptoKey = await deriveKey(passcode, salt, PBKDF2_ITERATIONS);
      const dataKeyB64 = toBase64(crypto.getRandomValues(new Uint8Array(32)));
      const sealed = await encryptCredentialPayload(apiKey, dataKeyB64, cryptoKey);
      saveCredential({
        v: 2,
        kdf: 'PBKDF2-SHA256',
        iterations: PBKDF2_ITERATIONS,
        salt: toBase64(salt),
        iv: sealed.iv,
        cipher: sealed.cipher,
        updatedAt: Date.now(),
      });
      session = await makeSession(apiKey, cryptoKey, dataKeyB64);
      return json({ ok: true, authenticated: true, maskedKey: session.mask, keyCheck: verdict });
    }

    // ── 解锁：只有口令正确、解出 Key，才算登录成功 ──
    if (route === 'login' && method === 'POST') {
      const record = loadCredential();
      if (!record) return apiError(409, '还没有完成首次设置。');
      if (!cryptoAvailable()) return apiError(500, '当前浏览器环境不支持加密解密。请用 Safari 通过 HTTPS 地址打开这个页面。');
      const body = await readBody(init, input);
      if (!body) return apiError(400, '请求格式不正确');
      const passcode = typeof body.passcode === 'string' ? body.passcode : '';
      if (!passcode) return apiError(401, '访问口令不正确。');
      await sleep(220);
      let apiKey = '';
      let dataKeyB64 = '';
      let cryptoKey = null;
      let needsUpgrade = false;
      try {
        cryptoKey = await deriveKey(passcode, fromBase64(record.salt), record.iterations);
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: fromBase64(record.iv) },
          cryptoKey,
          fromBase64(record.cipher),
        );
        const plainText = decoder.decode(plain);
        try {
          const parsed = JSON.parse(plainText);
          if (parsed && typeof parsed.apiKey === 'string' && typeof parsed.dataKey === 'string') {
            apiKey = parsed.apiKey;
            dataKeyB64 = parsed.dataKey;
          } else {
            apiKey = plainText;
            needsUpgrade = true;
          }
        } catch {
          // v1 的旧格式：密文解密出来就是 API Key 字符串。
          apiKey = plainText;
          needsUpgrade = true;
        }
        if (!apiKey) throw new Error('empty');
      } catch {
        await sleep(280);
        return apiError(401, '访问口令不正确。');
      }
      if (!dataKeyB64) {
        dataKeyB64 = toBase64(crypto.getRandomValues(new Uint8Array(32)));
        needsUpgrade = true;
      }
      if (needsUpgrade) {
        const sealed = await encryptCredentialPayload(apiKey, dataKeyB64, cryptoKey);
        saveCredential({
          ...record,
          v: 2,
          iv: sealed.iv,
          cipher: sealed.cipher,
          updatedAt: Date.now(),
        });
      }
      session = await makeSession(apiKey, cryptoKey, dataKeyB64);
      return json({ ok: true, maskedKey: session.mask });
    }

    if (route === 'logout' && method === 'POST') {
      session = null;
      return json({ ok: true });
    }

    // 以下接口都要先解锁
    if (['config', 'balance', 'chat', 'asr', 'ocr'].includes(route)) {
      if (!session) return apiError(401, '请先输入访问口令。');
    }

    // ── 更换 Key / 修改口令 ──
    if (route === 'config' && method === 'POST') {
      const body = await readBody(init, input);
      if (!body) return apiError(400, '请求格式不正确');
      let record = loadCredential();
      if (!record) return apiError(409, '还没有完成首次设置。');
      let reauth = false;

      if (body.apiKey !== undefined) {
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
        if (apiKey.length < 16 || apiKey.length > 300 || /\s/.test(apiKey)) {
          return apiError(400, 'API Key 看起来不完整，请重新复制（通常以 sk- 开头）。');
        }
        if (apiKey !== session.apiKey) {
          const verdict = await checkApiKey(apiKey);
          if (verdict === 'invalid') return apiError(400, 'DeepSeek 拒绝了这个 API Key，请检查后重试。');
          const sealed = await encryptCredentialPayload(apiKey, session.dataKeyB64, session.cryptoKey);
          record = { ...record, v: 2, iv: sealed.iv, cipher: sealed.cipher, updatedAt: Date.now() };
          session.apiKey = apiKey;
          session.mask = maskKey(apiKey);
        }
      }

      if (body.passcode !== undefined) {
        const passcode = typeof body.passcode === 'string' ? body.passcode : '';
        if (passcode.length < 4 || passcode.length > 128) return apiError(400, '访问口令需要 4～128 个字符。');
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const newKey = await deriveKey(passcode, salt, record.iterations || PBKDF2_ITERATIONS);
        const sealed = await encryptCredentialPayload(session.apiKey, session.dataKeyB64, newKey);
        record = {
          ...record,
          v: 2,
          salt: toBase64(salt),
          iv: sealed.iv,
          cipher: sealed.cipher,
          iterations: record.iterations || PBKDF2_ITERATIONS,
          updatedAt: Date.now(),
        };
        session.cryptoKey = newKey;
        reauth = true;
      }

      saveCredential(record);
      return json({ ok: true, maskedKey: session.mask, reauth });
    }

    // ── 查官方余额 ──
    if (route === 'balance' && method === 'GET') {
      try {
        const res = await nativeFetch(API_BASE + '/user/balance', {
          headers: { Authorization: 'Bearer ' + session.apiKey, Accept: 'application/json' },
          cache: 'no-store',
          signal: timeoutSignal(20_000),
        });
        if (!res.ok) return json({ error: await readUpstreamError(res) }, 502);
        let data;
        try { data = await res.json(); } catch { return apiError(502, 'DeepSeek 返回了无法识别的内容，请稍后再试。'); }
        const infos = Array.isArray(data.balance_infos) ? data.balance_infos : [];
        return json({
          is_available: data.is_available === true,
          balance_infos: infos.map((b) => ({
            currency: String(b.currency ?? ''),
            total_balance: String(b.total_balance ?? ''),
            granted_balance: String(b.granted_balance ?? ''),
            topped_up_balance: String(b.topped_up_balance ?? ''),
          })),
        });
      } catch (err) {
        return json({
          error: {
            type: err && err.name === 'TimeoutError' ? 'timeout' : 'network',
            message: '无法连接 DeepSeek 查询余额，请检查手机网络后重试。',
          },
        }, 502);
      }
    }

    // ── 语音识别：浏览器录好的 16k 单声道 WAV 直接转发到 DeepSeek ASR ──
    if (route === 'asr' && method === 'POST') {
      const incoming = init && init.body;
      if (!(incoming instanceof FormData)) return apiError(400, '请求格式不正确');
      const file = incoming.get('file');
      if (!file || typeof file === 'string') return apiError(400, '没有收到音频文件');
      const form = new FormData();
      form.append('file', file, file.name || 'recording.wav');
      try {
        const res = await nativeFetch(API_BASE + '/v1/tools/asr', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + session.apiKey },
          body: form,
          signal: init && init.signal,
        });
        const raw = await res.text().catch(() => '');
        if (!res.ok) return json({ error: upstreamErrorFromText(res.status, raw) }, 502);
        let data;
        try { data = JSON.parse(raw); } catch { return apiError(502, '语音识别返回了无法识别的内容。'); }
        if (!data || typeof data.text !== 'string') return apiError(502, '语音识别没有返回文字，请重试。');
        return json({ text: data.text, duration_ms: Number(data.duration_ms) || 0, request_id: data.request_id || '' });
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        return json({ error: { type: 'network', message: '无法连接 DeepSeek 语音识别，请检查手机网络后重试。' } }, 502);
      }
    }

    // ── 文档 / 图片 OCR：把 multipart 表单转发到 DeepSeek OCR，返回逐页文字 ──
    if (route === 'ocr' && method === 'POST') {
      const incoming = init && init.body;
      if (!(incoming instanceof FormData)) return apiError(400, '请求格式不正确');
      const file = incoming.get('file');
      const purpose = incoming.get('purpose') === 'rich_layout_recognition' ? 'rich_layout_recognition' : 'text_recognition';
      if (!file || typeof file === 'string') return apiError(400, '没有收到文档文件');
      const form = new FormData();
      form.append('purpose', purpose);
      form.append('file', file, file.name || 'document');
      try {
        const res = await nativeFetch(API_BASE + '/v1/tools/ocr', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + session.apiKey },
          body: form,
          signal: init && init.signal,
        });
        const raw = await res.text().catch(() => '');
        if (!res.ok) return json({ error: upstreamErrorFromText(res.status, raw) }, 502);
        let data;
        try { data = JSON.parse(raw); } catch { return apiError(502, 'OCR 返回了无法识别的内容，请稍后再试。'); }
        if (data && data.error) {
          return json({ error: { type: 'upstream', status: 500, message: data.error.message || 'OCR 识别失败', code: data.error.code || '' } }, 502);
        }
        if (!data || !Array.isArray(data.pages)) return apiError(502, 'OCR 没有返回页面文字，请稍后再试。');
        return json({
          id: data.id || '',
          purpose: data.purpose || purpose,
          page_count: Number(data.page_count) || data.pages.length,
          pages: data.pages.map((p) => ({
            index: Number(p.index) || 0,
            text: typeof p.text === 'string' ? p.text : '',
            finish_reason: p.finish_reason || 'stop',
          })),
          usage: data.usage || null,
        });
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        return json({ error: { type: 'network', message: '无法连接 DeepSeek OCR，请检查手机网络后重试。' } }, 502);
      }
    }

    // ── 对话：把和电脑版相同的请求直接发给官方接口 ──
    if (route === 'chat' && method === 'POST') {
      const body = await readBody(init, input);
      if (!body) return apiError(400, '请求格式不正确');
      const { messages, model, thinking, reasoningEffort, systemPrompt, webSearch } = body;
      if (!Array.isArray(messages) || messages.length === 0) return apiError(400, '没有可发送的消息');
      if (messages.length > MAX_MESSAGES) return apiError(400, '对话太长了，请新开一个对话');
      if (!MODELS.has(model)) return apiError(400, '不支持的模型');
      let total = 0;
      let imageCount = 0;
      const cleaned = [];
      for (const m of messages) {
        if (!m || typeof m !== 'object') return apiError(400, '消息格式不正确');
        if (m.role !== 'user' && m.role !== 'assistant') return apiError(400, '消息角色不正确');
        if (typeof m.content === 'string') {
          total += m.content.length;
          if (total > MAX_TOTAL_CHARS) return apiError(400, '对话太长了，请新开一个对话');
          const item = { role: m.role, content: m.content };
          if (m.role === 'assistant' && Array.isArray(m.server_tool_calls)) {
            // 联网工具的多轮上下文：保留服务端工具调用（包括 read_link 的 signature）。
            try { item.server_tool_calls = JSON.parse(JSON.stringify(m.server_tool_calls)); } catch { return apiError(400, '消息格式不正确'); }
          }
          cleaned.push(item);
          continue;
        }
        // 带图片的 user 消息使用 OpenAI 兼容的 content 数组：text + image_url(data URL)
        if (m.role !== 'user' || !Array.isArray(m.content)) return apiError(400, '消息内容不正确');
        const parts = [];
        for (const part of m.content) {
          if (!part || typeof part !== 'object') return apiError(400, '消息内容不正确');
          if (part.type === 'text' && typeof part.text === 'string') {
            total += part.text.length;
            if (total > MAX_TOTAL_CHARS) return apiError(400, '对话太长了，请新开一个对话');
            parts.push({ type: 'text', text: part.text });
          } else if (
            part.type === 'image_url' && part.image_url &&
            typeof part.image_url.url === 'string' &&
            /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,/i.test(part.image_url.url)
          ) {
            imageCount += 1;
            if (imageCount > 32) return apiError(400, '图片太多了，请新开一个对话');
            const detail = ['low', 'high', 'original', 'auto'].includes(part.image_url.detail) ? part.image_url.detail : 'auto';
            parts.push({ type: 'image_url', image_url: { url: part.image_url.url, detail } });
          } else {
            return apiError(400, '消息内容不正确');
          }
        }
        if (!parts.length) return apiError(400, '消息内容不正确');
        cleaned.push({ role: 'user', content: parts });
      }
      if (cleaned[cleaned.length - 1].role !== 'user') return apiError(400, '最后一条消息必须来自用户');
      if (imageCount > 0 && model !== 'deepseek-flash') {
        return apiError(400, '当前模型不支持图片理解，请在模型菜单切换到 DeepSeek Flash 后再试。');
      }
      if (webSearch === true && model !== 'deepseek-flash') {
        return apiError(400, '联网搜索目前只支持 DeepSeek Flash，请切换到 Flash 后再试。');
      }

      const outgoing = {
        model,
        messages: cleaned,
        stream: true,
        stream_options: { include_usage: true },
        thinking: { type: thinking === true ? 'enabled' : 'disabled' },
      };
      if (thinking === true && EFFORTS.has(reasoningEffort)) outgoing.reasoning_effort = reasoningEffort;
      if (webSearch === true) {
        // DeepSeek 官方服务端工具：由模型决定是否搜索，以及是否读取最后一条用户消息里的链接。
        outgoing.tools = [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }];
      }
      if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
        if (systemPrompt.length > 20_000) return apiError(400, '系统设定太长了（最多 20000 字）');
        outgoing.messages.unshift({ role: 'system', content: systemPrompt.trim() });
      }

      let upstream;
      try {
        upstream = await nativeFetch(API_BASE + '/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + session.apiKey,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          body: JSON.stringify(outgoing),
          signal: init && init.signal,
        });
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        return json({
          error: {
            type: err && err.name === 'TimeoutError' ? 'timeout' : 'network',
            message: '无法连接 DeepSeek，请检查手机网络后重试。',
          },
        }, 502);
      }

      if (!upstream.ok) {
        return json({ error: await readUpstreamError(upstream) }, 502);
      }
      if (!upstream.body) return apiError(502, 'DeepSeek 没有返回内容，请稍后再试。');
      return new Response(upstream.body, {
        status: 200,
        headers: {
          'Content-Type': upstream.headers.get('content-type') || 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
        },
      });
    }

    return apiError(404, '接口不存在');
  }

  // ─────────────────────────────────────────────
  // 拦截本页的 /api/* 请求；其他请求照常走浏览器原生 fetch
  // ─────────────────────────────────────────────

  // 给 app.js 用的本地加密服务：只用解锁后的 dataKey 加密/解密字符串。
  // 口令本身不暴露；锁定后 session 为 null，这两个函数会失败。
  window.phoneDeepSeekVault = {
    async encrypt(plainText) {
      if (!session || !session.dataKey) throw new Error('vault locked');
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, session.dataKey, encoder.encode(String(plainText)));
      return 'dsenc1:' + toBase64(iv) + ':' + toBase64(cipher);
    },
    async decrypt(token) {
      if (!session || !session.dataKey) throw new Error('vault locked');
      const parts = String(token).split(':');
      if (parts.length !== 3 || parts[0] !== 'dsenc1') throw new Error('bad ciphertext');
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(parts[1]) }, session.dataKey, fromBase64(parts[2]));
      return decoder.decode(plain);
    },
  };

  window.fetch = async function standaloneFetch(input, init = {}) {
    let url;
    try {
      const raw = typeof input === 'string' ? input : (input instanceof URL ? input.href : input && input.url);
      url = new URL(raw, location.href);
    } catch {
      return nativeFetch(input, init);
    }
    const match = url.origin === location.origin ? url.pathname.match(/\/api\/(status|setup|login|logout|config|balance|chat|asr|ocr)\/?$/) : null;
    if (!match) return nativeFetch(input, init);

    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    try {
      return await handleApi(match[1], method, init, input);
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      // 不要把任何凭据写进日志；只给出通用错误。
      return apiError(500, '本机处理失败，请刷新页面后重试。');
    }
  };
})();
