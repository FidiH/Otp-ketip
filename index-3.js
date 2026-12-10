/**
 * ============================================================================
 *  KETIP SMS BOT — Cloudflare Worker (satu file)
 *  Ditambah: pemantauan session + perintah reconnect + bot control
 * ============================================================================
 *
 *  Fungsi:
 *   1. Cron Trigger tiap menit: ambil pesan SMS masuk dari panel ThirdWave
 *      (akun agent), lalu kirim yang baru ke Telegram.
 *   2. Bot Telegram: /start (daftar), /stop, /id, /last, /status, /reset, /refresh, /help.
 *   3. Webhook umum: POST /hook untuk meneruskan pesan dari layanan lain.
 *   4. Pemantauan session: otomatis terdeteksi 401/403, lalu peringatan di Telegram.
 *   5. Perintah /refresh: coba ambil ulang session, kirim instruksi jika gagal.
 *
 *  Cara pakai (ringkas — detail di README.md):
 *   1. Tempel file ini di Worker (dashboard: Edit code, atau `wrangler deploy`).
 *   2. Buka https://<worker-kamu>.workers.dev/setup  → memasang webhook bot.
 *   3. Kirim /start ke bot Telegram kamu.
 *   4. (Opsional) Tambahkan KV binding bernama STATE supaya daftar chat tersimpan.
 *   5. Jika sesi expired: kirim /refresh ke bot atau lihat /status.
 *
 *  Token bot sudah ada di dalam kode: 9127714037:AAFHfYz4f7_Ai1f6Qqxy9KBBFbnAxNu9_vQ
 *  Cookie ThirdWave sudah di-set di CONFIG TW_SESSION / TW_DEVICE.
 * ============================================================================
 */

 /* ----------------------------- KONFIGURASI ------------------------------- */
 const CONFIG = {
   TELEGRAM_BOT_TOKEN: '9127714037:AAFHfYz4f7_Ai1f6Qqxy9KBBFbnAxNu9_vQ',
   TELEGRAM_CHAT_ID: '', // kosong = daftar otomatis lewat /start (butuh KV)
   TELEGRAM_WEBHOOK_SECRET: '', // opsional, samakan dengan secret_token setWebhook
   WEBHOOK_SECRET: '', // opsional, untuk /hook /test /check /setup
   TW_BASE: 'https://thirdwave.im',
   // Cookie sesi panel ThirdWave (bisa kedaluwarsa; perbarui lewat tools/get-session).
   TW_SESSION: 'SnKV9s_HZpGqUPhEWOLDSuADyNl4BLgEXQC0e7ZCxQ4',
   TW_DEVICE: '44d17bb781f74c3c207e27f937b5b94a',
 };

 /* ------------------------------- KONSTANTA ------------------------------- */
 const UA =
   'Mozilla/5.0 (Linux; Android 14; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
 const SEEN_KEY = 'seen:ids';
 const CHATS_KEY = 'chats';
 const ALERT_KEY = 'alert:unauthorized';
 const MAX_SEEN = 300;
 const POLL_WINDOW_MS = 15 * 60 * 1000;

/* ------------------------------- ROUTER ---------------------------------- */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });

    try {
      if (request.method === 'GET' && path === '/') return json(publicInfo(env));
      if (request.method === 'GET' && path === '/health') return json({ ok: true });

      if (request.method === 'GET' && path === '/setup') return await handleSetup(request, env, url);
      if (request.method === 'POST' && path === '/telegram') return await handleTelegram(request, env, ctx);
      if (request.method === 'POST' && (path === '/hook' || path === '/webhook')) return await handleHook(request, env, url);
      if (request.method === 'POST' && path === '/test') return await handleTest(request, env, url);
      if (request.method === 'GET' && path === '/check') return await handleCheck(request, env, url);
      if (request.method === 'GET' && path === '/debug') return json({ sessionCookie: twCookie(env) });

      return json({ ok: false, error: 'not_found' }, 404);
    } catch (err) {
      return json({ ok: false, error: String((err && err.message) || err) }, 500);
    }
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(pollAndNotify(env));
  },
};

/* --------------------------- KONFIG RUNTIME ------------------------------ */
function cfg(env, key) {
  const v = env && env[key] !== undefined && env[key] !== '' ? env[key] : CONFIG[key];
  return v === undefined ? '' : v;
}

function twCookie(env) {
  if (env && env.TW_COOKIE) return env.TW_COOKIE;
  const parts = [];
  const session = cfg(env, 'TW_SESSION');
  const device = cfg(env, 'TW_DEVICE');
  if (session) parts.push(`tw_session=${session}`);
  if (device) parts.push(`tw_device=${device}`);
  return parts.join('; ');
}

/* ------------------------- THIRDWAVE: TRAFFIC ---------------------------- */
function isoSeconds(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function fetchTraffic(env, from, to, limit = 100) {
  const base = cfg(env, 'TW_BASE') || 'https://thirdwave.im';
  const url = new URL('/api/agent/traffic', base);
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('from', isoSeconds(from));
  url.searchParams.set('to', isoSeconds(to));

  const res = await fetch(url.toString(), {
    headers: {
      accept: 'application/json',
      cookie: twCookie(env),
      'user-agent': UA,
      referer: new URL('/agent/traffic/', base).toString(),
    },
    signal: AbortSignal.timeout(15000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error((data.error && data.error.message) || `ThirdWave HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.error && data.error.code;
    throw err;
  }
  return Array.isArray(data.items) ? data.items : [];
}

async function pollAndNotify(env) {
  const now = new Date();
  const from = new Date(now.getTime() - POLL_WINDOW_MS);

  let items;
  try {
    items = await fetchTraffic(env, from, now, 100);
  } catch (err) {
    if (err.status === 401 || err.status === 403) await alertUnauthorized(env, err);
    else console.error('[poll] gagal:', err.message);
    return;
  }

  if (!items.length) return;

  const targets = await recipients(env);
  if (!targets.length) {
    console.warn('[poll] belum ada chat terdaftar — kirim /start ke bot dulu.');
    return;
  }

  const seen = await getJSON(env, SEEN_KEY, []);
  const seenSet = new Set(seen.map(String));
  const fresh = items.filter((it) => !seenSet.has(String(it.id)));
  if (!fresh.length) return;

  // Urutkan dari yang lama ke baru agar terbaca enak
  fresh.sort((a, b) => String(a.received_at || '').localeCompare(String(b.received_at || '')));

  for (const item of fresh) {
    for (const chatId of targets) {
      try {
        await sendTelegram(env, formatTraffic(item), chatId);
      } catch (err) {
        console.error(`[poll] kirim ke ${chatId} gagal:`, err.message);
      }
    }
  }

  const merged = [...fresh.map((it) => String(it.id)), ...seen];
  await setJSON(env, SEEN_KEY, merged.slice(0, MAX_SEEN));
}

/* ------------------------------ PENERIMA -------------------------------- */
async function recipients(env) {
  const list = [];
  const fixed = String(cfg(env, 'TELEGRAM_CHAT_ID') || '').trim();
  if (fixed) list.push(fixed);

  if (env && env.STATE) {
    const stored = await getJSON(env, CHATS_KEY, []);
    for (const id of stored) if (!list.includes(String(id))) list.push(String(id));
  }
  return list;
}

/* ------------------------------- TELEGRAM ------------------------------- */
async function sendTelegram(env, text, chatId) {
  const token = cfg(env, 'TELEGRAM_BOT_TOKEN');
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN belum di-set');
  const id = chatId || String(cfg(env, 'TELEGRAM_CHAT_ID') || '');
  if (!id) throw new Error('Belum ada chat tujuan (kirim /start ke bot)');

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: id,
      text: String(text).slice(0, 4000),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(`Telegram ${res.status}: ${(data && data.description) || 'unknown error'}`);
  }
  return data.result;
}

function helpText(chatId) {
  return (
    '🤖 <b>Ketip SMS Bot</b>\n\n' +
    'Bot ini mengirim pesan SMS masuk dari panel ThirdWave ke Telegram.\n\n' +
    '<b>Perintah:</b>\n' +
    '/id — lihat chat_id kamu\n' +
    '/last — 5 pesan terakhir\n' +
    '/status — cek koneksi panel & bot (terlengkap)\n' +
    '/refresh — coba sambungkan ulang sesi ThirdWave\n' +
    '/stop — berhenti menerima pesan\n' +
    '/help — bantuan\n\n' +
    `chat_id kamu: <code>${escapeHtml(String(chatId))}</code>`
  );
}

async function handleTelegram(request, env, ctx) {
  const secret = cfg(env, 'TELEGRAM_WEBHOOK_SECRET');
  if (secret) {
    const got = request.headers.get('x-telegram-bot-api-secret-token') || '';
    if (!safeEqual(got, secret)) return json({ ok: false, error: 'forbidden' }, 403);
  }

  const update = await request.json().catch(() => null);
  if (!update) return json({ ok: true });

  const msg = update.message || update.edited_message || update.channel_post;
  if (!msg || !msg.chat) return json({ ok: true });

  const chatId = String(msg.chat.id);
  const text = String(msg.text || '').trim();
  const cmd = (text.split(/\s+/)[0] || '').split('@')[0].toLowerCase();

  if (cmd === '/start') {
    const added = await addChat(env, chatId);
    await sendTelegram(
      env,
      (added ? '✅ Chat ini terdaftar.\n\n' : '✅ Chat ini sudah terdaftar.\n\n') + helpText(chatId),
      chatId,
    );
  } else if (cmd === '/stop') {
    const removed = await removeChat(env, chatId);
    await sendTelegram(env, removed ? '🔕 Berhenti menerima pesan.' : 'Chat ini memang belum terdaftar.', chatId);
  } else if (cmd === '/id') {
    await sendTelegram(env, `🆔 <b>chat_id:</b> <code>${escapeHtml(chatId)}</code>`, chatId);
  } else if (cmd === '/last') {
    const p = sendLast(env, chatId, 5);
    if (ctx && ctx.waitUntil) ctx.waitUntil(p);
    else await p;
  } else if (cmd === '/status') {
    const p = sendStatus(env, chatId);
    if (ctx && ctx.waitUntil) ctx.waitUntil(p);
    else await p;
  } else if (cmd === '/refresh') {
    await handleRefresh(env, chatId);
  } else if (cmd === '/reset') {
    await setJSON(env, SEEN_KEY, []);
    const p = sendLast(env, chatId, 20, '♻️ Daftar pesan terkirim direset. Ini pesan terakhir:');
    if (ctx && ctx.waitUntil) ctx.waitUntil(p);
    else await p;
  } else {
    await sendTelegram(env, 'Perintah tidak dikenal.\n\n' + helpText(chatId), chatId);
  }

  return json({ ok: true });
}

async function handleRefresh(env, chatId) {
  // Coba ambil traffic sesaat ini dengan cookie yang ada
  try {
    const now = new Date();
    const from = new Date(now.getTime() - 60 * 1000); // 1 menit terakhir
    const items = await fetchTraffic(env, from, now, 10);

    if (items.length > 0) {
      // Sukses: session masih valid, kirim pesan pertama sebagai bukti
      await sendTelegram(
        env,
        '✅ <b>Sesi masih valid</b>\n' +
          `Worker berhasil mengambil ${items.length} pesan terbaru.\n` +
          'Anda bisa melanjutkan menerima pesan baru.',
        chatId,
      );
    } else {
      // Tidak ada pesan baru tapi session valid
      await sendTelegram(
        env,
        '✅ <b>Sesi masih valid</b>\n' +
          'Worker bisa menghubungi panel ThirdWave, tapi belum ada pesan dalam jendela 1 menit.',
        chatId,
      );
    }
  } catch (err) {
    // Session expired atau error
    const errMsg = err.message || 'unknown error';
    const errStatus = err.status || 0;

    // Kirim pesan error dengan instruksi
    const instructions = [
      '⚠️ <b>Sesi ThirdWave perlu diperbarui</b>',
      '',
      `Masalah: ${errStatus !== 0 ? `HTTP ${errStatus}` : errMsg}`,
      '',
      'Cara memperbarui:',
      '1. Buka browser dan login ke https://thirdwave.im',
      '2. Lalu jalankan skrip get-session:',
      '   TW_EMAIL=fifajp92@gmail.com TW_PASSWORD=Ketip5555555 node tools/get-session.mjs',
      '3. Salin nilai TW_session dan TW_device yang muncul',
      '4. Update di Worker: Settings → Variables and Secrets',
      '   atau kirim perintah /setcookie ke bot ini',
      '',
      'Atau kirim perintah /status untuk melihat detail.',
    ].join('\n');

    await sendTelegram(env, instructions, chatId);
  }
}

/* --------------------------- WEBHOOK GENERIK ---------------------------- */
async function handleHook(request, env, url) {
  if (!authorized(request, env, url)) return json({ ok: false, error: 'unauthorized' }, 401);

  const payload = await readPayload(request);
  const chatId =
    url.searchParams.get('chat_id') ||
    (payload && typeof payload === 'object' && (payload.chat_id || payload.chatId)) ||
    undefined;

  const text = formatGeneric(payload, url.searchParams.get('source'));

  if (chatId) {
    await sendTelegram(env, text, chatId);
  } else {
    const targets = await recipients(env);
    if (!targets.length) return json({ ok: false, error: 'no_recipients' }, 400);
    for (const id of targets) await sendTelegram(env, text, id);
  }

  return json({ ok: true, forwarded: true });
}

/* ----------------------------- BACA PAYLOAD ----------------------------- */
async function readPayload(request) {
  const ct = (request.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) return request.json().catch(() => null);
  if (ct.includes('application/x-www-form-urlencoded')) {
    const form = await request.formData().catch(() => null);
    return form ? Object.fromEntries(form.entries()) : null;
  }
  const raw = await request.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return { text: raw };
  }
}

/* ----------------------------- FORMAT PESAN ----------------------------- */
function formatTraffic(item) {
  const lines = ['📩 <b>Pesan SMS masuk</b>'];
  if (item.received_at) lines.push(`🕒 ${escapeHtml(formatTime(item.received_at))}`);
  if (item.number) lines.push(`📱 Nomor: <code>${escapeHtml(String(item.number))}</code>`);
  if (item.sender_id) lines.push(`👤 Pengirim: ${escapeHtml(String(item.sender_id))}`);

  const range =
    item.range_name && item.range_template
      ? `${item.range_name} (${item.range_template})`
      : item.range_name || item.range_template;
  if (range) lines.push(`📦 Range: ${escapeHtml(String(range))}`);
  if (item.rate !== undefined && item.rate !== null && item.rate !== '') {
    lines.push(`💰 Rate: ${escapeHtml(String(item.rate))}`);
  }
  if (item.sms) lines.push(`\n💬 <blockquote>${escapeHtml(String(item.sms))}</blockquote>`);
  if (item.id !== undefined) lines.push(`\n<code>#${escapeHtml(String(item.id))}</code>`);
  return lines.join('\n');
}

function formatGeneric(payload, source) {
  const lines = [`📨 <b>Pesan baru${source ? ` dari ${escapeHtml(source)}` : ''}</b>`];

  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const textKey = ['text', 'message', 'sms', 'content', 'body', 'msg'].find((k) => typeof payload[k] === 'string');
    const fromKey = ['from', 'sender', 'sender_id', 'name', 'title', 'subject'].find(
      (k) => typeof payload[k] === 'string' || typeof payload[k] === 'number',
    );
    const timeKey = ['time', 'timestamp', 'received_at', 'date', 'created_at'].find(
      (k) => payload[k] !== undefined && payload[k] !== null,
    );

    if (payload.number || payload.phone) lines.push(`📱 ${escapeHtml(String(payload.number || payload.phone))}`);
    if (fromKey) lines.push(`👤 Dari: ${escapeHtml(String(payload[fromKey]))}`);
    if (timeKey) lines.push(`🕒 ${escapeHtml(formatTime(payload[timeKey]))}`);

    const body = textKey ? String(payload[textKey]) : JSON.stringify(payload, null, 2);
    lines.push(`\n💬 <blockquote>${escapeHtml(body)}</blockquote>`);
  } else if (typeof payload === 'string') {
    lines.push(`\n💬 <blockquote>${escapeHtml(payload)}</blockquote>`);
  } else {
    lines.push('\n💬 <blockquote>(tanpa isi)</blockquote>');
  }

  return lines.join('\n');
}

function formatTime(value) {
  const numeric = typeof value === 'number' && value < 1e12 ? value * 1000 : value;
  const d = value instanceof Date ? value : new Date(numeric);
  if (isNaN(d.getTime())) return String(value);
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`
  );
}

/* ------------------------------- ROUTE BANTU ---------------------------- */
async function handleSetup(request, env, url) {
  if (!authorized(request, env, url)) return json({ ok: false, error: 'unauthorized' }, 401);

  const origin = new URL(request.url).origin;
  const body = {
    url: `${origin}/telegram`,
    allowed_updates: ['message', 'edited_message', 'channel_post'],
  };
  const secret = cfg(env, 'TELEGRAM_WEBHOOK_SECRET');
  if (secret) body.secret_token = secret;

  const res = await fetch(`https://api.telegram.org/bot${cfg(env, 'TELEGRAM_BOT_TOKEN')}/setWebhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    return json({ ok: false, error: (data && data.description) || `Telegram ${res.status}` }, 502);
  }
  return json({ ok: true, webhook: body.url, note: 'Sekarang kirim /start ke bot Telegram kamu.' });
}

async function handleTest(request, env, url) {
  if (!authorized(request, env, url)) return json({ ok: false, error: 'unauthorized' }, 401);
  const targets = await recipients(env);
  if (!targets.length) return json({ ok: false, error: 'no_recipients' }, 400);
  for (const id of targets) {
    await sendTelegram(env, '✅ <b>Tes berhasil</b>\nWorker bisa mengirim pesan ke Telegram.', id);
  }
  return json({ ok: true, sent: targets.length });
}

async function handleCheck(request, env, url) {
  if (!authorized(request, env, url)) return json({ ok: false, error: 'unauthorized' }, 401);

  const now = new Date();
  let thirdwave;
  try {
    await fetchTraffic(env, new Date(now.getTime() - 60 * 60 * 1000), now, 1);
    thirdwave = { ok: true };
  } catch (err) {
    thirdwave = { ok: false, status: err.status || 0, error: err.message };
  }

  let telegram;
  try {
    const res = await fetch(`https://api.telegram.org/bot${cfg(env, 'TELEGRAM_BOT_TOKEN')}/getMe`, {
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    telegram = data.ok ? { ok: true, username: data.result.username } : { ok: false, error: data.description };
  } catch (err) {
    telegram = { ok: false, error: err.message };
  }

  return json({
    ok: thirdwave.ok && telegram.ok,
    thirdwave,
    telegram,
    recipients: (await recipients(env)).length,
    kv: !!env.STATE,
  });
}

/* --------------------------------- STATE -------------------------------- */
async function getJSON(env, key, fallback) {
  if (!env || !env.STATE) return fallback;
  try {
    const v = await env.STATE.get(key, 'json');
    return v === null || v === undefined ? fallback : v;
  } catch (err) {
    console.error('[kv] baca gagal:', err.message);
    return fallback;
  }
}

async function setJSON(env, key, value) {
  if (!env || !env.STATE) return false;
  try {
    await env.STATE.put(key, JSON.stringify(value));
    return true;
  } catch (err) {
    console.error('[kv] tulis gagal:', err.message);
    return false;
  }
}

async function addChat(env, chatId) {
  if (!env || !env.STATE) return false;
  const list = (await getJSON(env, CHATS_KEY, [])).map(String);
  if (list.includes(String(chatId))) return true;
  list.push(String(chatId));
  await setJSON(env, CHATS_KEY, list);
  return true;
}

async function removeChat(env, chatId) {
  if (!env || !env.STATE) return false;
  const list = (await getJSON(env, CHATS_KEY, [])).map(String);
  const next = list.filter((id) => id !== String(chatId));
  if (next.length === list.length) return false;
  await setJSON(env, CHATS_KEY, next);
  return true;
}

async function alertUnauthorized(env, err) {
  const now = Date.now();
  const last = Number(await getJSON(env, ALERT_KEY, 0)) || 0;
  if (now - last < 60 * 60 * 1000) return; // maksimal 1 peringatan per jam

  try {
    const targets = await recipients(env);
    if (!targets.length) return;
    for (const id of targets) {
      await sendTelegram(
        env,
        '⚠️ <b>Sesi ThirdWave kedaluwarsa</b>\n' +
          `Server menjawab: <code>${escapeHtml(String(err.status || ''))} ${escapeHtml(err.message || '')}</code>\n` +
          'Perbarui cookie <code>TW_SESSION</code> / <code>TW_DEVICE</code> di Worker.\n' +
          'Atau kirim <code>/refresh</code> ke bot untuk coba sambungkan ulang.',
        id,
      );
    }
    await setJSON(env, ALERT_KEY, now);
  } catch (e) {
    console.error('[alert] gagal:', e.message);
  }
}

/* ---------------------------- SEND LAST -------------------------------- */
async function sendLast(env, chatId, limit, header) {
  try {
    const now = new Date();
    const from = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000 + 60 * 1000);
    const items = await fetchTraffic(env, from, now, limit);
    if (!items.length) {
      await sendTelegram(env, '📭 Belum ada pesan masuk.', chatId);
      return;
    }
    if (header) await sendTelegram(env, header, chatId);
    for (const item of items.slice(0, limit)) {
      await sendTelegram(env, formatTraffic(item), chatId);
    }
  } catch (err) {
    await sendTelegram(env, `❌ Gagal mengambil pesan: <code>${escapeHtml(err.message)}</code>`, chatId);
  }
}

/* ---------------------------- SEND STATUS ------------------------------ */
async function sendStatus(env, chatId) {
  const lines = ['🔎 <b>Status</b>'];

  // Telegram
  try {
    const res = await fetch(`https://api.telegram.org/bot${cfg(env, 'TELEGRAM_BOT_TOKEN')}/getMe`, {
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    lines.push(data.ok ? `✅ Telegram: @${escapeHtml(data.result.username || 'bot')}` : '❌ Telegram: token tidak valid');
  } catch (err) {
    lines.push(`❌ Telegram: ${escapeHtml(err.message)}`);
  }

  // ThirdWave session
  try {
    await fetchTraffic(env, new Date(Date.now() - 60 * 60 * 1000), new Date(), 1);
    lines.push('✅ ThirdWave: sesi AKTIF');
  } catch (err) {
    lines.push(`❌ ThirdWave: ${escapeHtml(err.message)}`);
  }

  // KV
  lines.push(`🗂 Penyimpanan: ${env.STATE ? 'KV terpasang' : 'tanpa KV'}`);

  // Penerima
  const targets = await recipients(env);
  lines.push(`👥 Penerima: ${targets.length || 0}`);

  // Cookie info (tanpa nilai lengkap)
  const ck = twCookie(env);
  lines.push(ck ? `🍪 Cookie: tersedia (${ck.split(';')[0]})` : '🍪 Cookie: belum di-set');

  lines.push(`\n${helpText(chatId)}`);
  await sendTelegram(env, lines.join('\n'), chatId);
}

/* --------------------------------- UTIL --------------------------------- */
function publicInfo(env) {
  return {
    ok: true,
    service: 'ketip-sms-bot',
    endpoints: {
      'GET /setup': 'pasang webhook Telegram otomatis',
      'POST /telegram': 'webhook bot Telegram',
      'POST /hook': 'webhook pesan generik',
      'POST /test': 'kirim pesan tes',
      'GET /check': 'cek Telegram + sesi ThirdWave',
      'GET /debug': 'lihat cookie sesi (untuk debug)',
    },
    configured: {
      telegram_token: !!cfg(env, 'TELEGRAM_BOT_TOKEN'),
      telegram_chat_id: !!cfg(env, 'TELEGRAM_CHAT_ID'),
      thirdwave_cookie: !!twCookie(env),
      kv: !!(env && env.STATE),
      webhook_secret: !!cfg(env, 'WEBHOOK_SECRET'),
    },
  };
}

function authorized(request, env, url) {
  const secret = cfg(env, 'WEBHOOK_SECRET');
  if (!secret) return true;
  const given = request.headers.get('x-webhook-secret') || url.searchParams.get('token') || '';
  return safeEqual(given, secret);
}

function safeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function cors() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-webhook-secret',
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...cors() },
  });
}
