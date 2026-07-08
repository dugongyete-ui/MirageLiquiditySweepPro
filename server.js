// ══════════════════════════════════════════════════════════
// MIRAGE LSP — Telegram Bot Server
// Receives TradingView webhook alerts (Mirage Liquidity Sweep
// Pro v1.3.1) and forwards them to Telegram.
// Also handles Telegram bot commands via long-polling.
// ══════════════════════════════════════════════════════════

'use strict';

const express = require('express');
const app     = express();

// ── Config ───────────────────────────────────────────────
const BOT_TOKEN      = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID        = process.env.TELEGRAM_CHAT_ID;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const PORT           = process.env.PORT || 5000;

// ── Body parsers ─────────────────────────────────────────
app.use(express.json({ limit: '16kb' }));
app.use(express.text({ type: 'text/plain', limit: '16kb' }));
app.use(express.text({ type: '*/*',        limit: '16kb' }));

// ══════════════════════════════════════════════════════════
// In-memory Signal Store
// Resets automatically at midnight UTC.
// ══════════════════════════════════════════════════════════
const store = {
  signals:    [],   // [{ action, ticker, price, score, sl, tp1, tp2, tp3, rr, time }]
  wins:       0,    // TP1 touched at least once before close
  losses:     0,    // SL hit without TP1
  beHits:     0,    // break-even stop-out
  lastSignal: null, // most recent entry signal object
  startedAt:  new Date(),
  lastReset:  new Date()
};

function checkDayReset() {
  const now  = new Date();
  const last = store.lastReset;
  if (now.toDateString() !== last.toDateString()) {
    store.signals  = [];
    store.wins     = 0;
    store.losses   = 0;
    store.beHits   = 0;
    store.lastReset = now;
    console.log(`[${ts()}] 🔄 Day reset — stats cleared`);
  }
}

// ══════════════════════════════════════════════════════════
// Helpers
// ══════════════════════════════════════════════════════════
function ts() {
  return new Date().toISOString();
}

// Escape HTML special chars for Telegram parse_mode: HTML
function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function buildGauge(pct, width = 10) {
  const filled = Math.round(Math.min(Math.max(pct, 0), 100) / 100 * width);
  return '▰'.repeat(filled) + '▱'.repeat(width - filled);
}

function fmtUptime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}j ${m}m`;
  if (m > 0) return `${m}m ${s}d`;
  return `${s}d`;
}

// ══════════════════════════════════════════════════════════
// Telegram API wrapper
// Supports long-poll timeout (getUpdates) and retries.
// ══════════════════════════════════════════════════════════
async function tgRequest(method, body = {}, maxRetries = 3) {
  if (!BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN not configured');

  const url          = `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
  const isLongPoll   = method === 'getUpdates';
  const fetchTimeout = isLongPoll ? 35_000 : 8_000;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer      = setTimeout(() => controller.abort(), fetchTimeout);

    try {
      const res = await fetch(url, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(body),
        signal:  controller.signal
      });
      clearTimeout(timer);

      if (res.status === 429 || res.status >= 500) {
        const retryAfter = parseInt(res.headers.get('retry-after') || '2', 10);
        const delay      = Math.min(retryAfter * 1000, 8_000) * attempt;
        if (attempt < maxRetries) { await sleep(delay); continue; }
        throw new Error(`Telegram/${method}: HTTP ${res.status}`);
      }

      const data = await res.json();
      if (!data.ok) throw new Error(`Telegram/${method}: ${data.description}`);
      return data;

    } catch (err) {
      clearTimeout(timer);

      // Long-poll timeout is normal — return empty result
      if (isLongPoll && err.name === 'AbortError') return { ok: true, result: [] };

      if (err.name === 'AbortError') err = new Error(`Telegram/${method}: timed out`);
      if (attempt < maxRetries) { await sleep(1_500 * attempt); continue; }
      throw err;
    }
  }
}

async function sendMessage(chatId, text, parseMode = 'HTML') {
  return tgRequest('sendMessage', {
    chat_id:                  chatId,
    text,
    ...(parseMode ? { parse_mode: parseMode } : {}),
    disable_web_page_preview: true
  });
}

// Register bot command menu in Telegram
async function registerCommands() {
  return tgRequest('setMyCommands', {
    commands: [
      { command: 'start',  description: 'Mulai & welcome message' },
      { command: 'today',  description: 'Sinyal yang masuk hari ini' },
      { command: 'stats',  description: 'Statistik & win rate hari ini' },
      { command: 'last',   description: 'Detail sinyal terakhir' },
      { command: 'status', description: 'Status bot & konfigurasi' },
      { command: 'help',   description: 'Panduan penggunaan' }
    ]
  });
}

// ══════════════════════════════════════════════════════════
// Formatters
// ══════════════════════════════════════════════════════════

// Detect decimal places from a price string/number.
// Pine Script uses format.mintick (e.g. XAUUSD = 0.01 → 2 decimals).
// JSON numbers drop trailing zeros (3310.20 → 3310.2), so we
// re-apply the correct decimal count detected from d.price.
function detectDecimals(priceVal) {
  const s   = String(priceVal);
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

function formatEntrySignal(d) {
  const isBuy = String(d.action).toLowerCase() === 'buy';
  const icon  = isBuy ? '🟢' : '🔴';
  const dir   = isBuy ? 'LONG  ▲' : 'SHORT ▼';

  // Use decimal count from `price` as the reference for all price fields.
  // e.g. price=3320.45 → 2 decimals → all prices show X.XX
  const dec  = detectDecimals(d.price);
  const fmtP = (v) => Number(v).toFixed(dec);

  // TF is present only if Pine Script JSON was modified to include it.
  // By default, Pine Script JSON (line 1073) does NOT include "tf".
  // Text-mode alerts (webhookInput=false) include TF in the message body.
  const tfLine = d.tf ? `📊 TF:      <b>${esc(d.tf)}</b>\n` : '';

  return (
    `${icon} <b>${dir} — ${esc(d.ticker)}</b>\n\n` +
    `🏅 Score:   <b>${esc(d.score)}/100</b>\n` +
    `💰 Entry:   <code>${fmtP(d.price)}</code>\n` +
    tfLine +
    `\n` +
    `🛑 SL:      <code>${fmtP(d.sl)}</code>\n` +
    `🎯 TP1:     <code>${fmtP(d.tp1)}</code>\n` +
    `🎯🎯 TP2:  <code>${fmtP(d.tp2)}</code>\n` +
    `🏆 TP3:     <code>${fmtP(d.tp3)}</code>\n\n` +
    `⚖️  R:R:    <b>${esc(d.rr)}R</b>\n\n` +
    `⏰ ${new Date().toUTCString()}\n` +
    `📡 <i>Mirage LSP v1.3.1</i>`
  );
}

// ══════════════════════════════════════════════════════════
// Bot Command Handlers
// ══════════════════════════════════════════════════════════
async function handleCommand(chatId, cmd) {
  checkDayReset();

  // ── /start & /help ──────────────────────────────────────
  if (cmd === '/start' || cmd === '/help') {
    await sendMessage(chatId,
      `📡 <b>Mirage LSP Telegram Bot</b>\n` +
      `<i>Mirage Liquidity Sweep Pro · v1.3.1</i>\n\n` +
      `Bot ini meneruskan sinyal liquidity sweep dari TradingView langsung ke Telegram.\n\n` +
      `<b>🗂 Menu tersedia:</b>\n\n` +
      `/today  — 📋 Daftar sinyal hari ini\n` +
      `/stats  — 📊 Statistik & win rate\n` +
      `/last   — 🔍 Detail sinyal terakhir\n` +
      `/status — ⚙️ Status bot\n` +
      `/help   — ℹ️ Pesan ini\n\n` +
      `<i>Sinyal masuk otomatis. Tidak perlu cek manual.</i>`
    );
    return;
  }

  // ── /today ───────────────────────────────────────────────
  if (cmd === '/today') {
    if (store.signals.length === 0) {
      await sendMessage(chatId,
        `📭 <b>Sinyal Hari Ini</b>\n\n` +
        `Belum ada sinyal yang masuk hari ini.\n` +
        `<i>Sinyal akan muncul otomatis saat Pine Script men-trigger alert.</i>`
      );
      return;
    }

    const lines = store.signals.map((s, i) => {
      const icon = s.action === 'buy' ? '🟢' : '🔴';
      const dir  = s.action === 'buy' ? 'LONG' : 'SHORT';
      const time = new Date(s.time).toUTCString().replace(' GMT', '');
      return `${i + 1}. ${icon} <b>${dir}</b> ${esc(s.ticker)}  score: ${s.score}\n    ⏰ <i>${time}</i>`;
    });

    await sendMessage(chatId,
      `📋 <b>Sinyal Hari Ini</b> (${store.signals.length} total)\n\n` +
      lines.join('\n\n')
    );
    return;
  }

  // ── /stats ───────────────────────────────────────────────
  if (cmd === '/stats') {
    const total  = store.wins + store.losses;
    const wr     = total > 0 ? (store.wins / total * 100) : 0;
    const wrStr  = total > 0 ? wr.toFixed(1) + '%' : '—';
    const gauge  = buildGauge(wr);
    const longs  = store.signals.filter(s => s.action === 'buy').length;
    const shorts = store.signals.filter(s => s.action === 'sell').length;
    const avgSc  = store.signals.length > 0
      ? (store.signals.reduce((a, s) => a + Number(s.score), 0) / store.signals.length).toFixed(0)
      : '—';

    const wrColor = wr >= 55 ? '🟢' : wr >= 45 ? '🟡' : '🔴';

    await sendMessage(chatId,
      `📊 <b>Statistik Hari Ini</b>\n\n` +
      `<b>Sinyal</b>\n` +
      `├ 🟢 Long:    <b>${longs}</b>\n` +
      `├ 🔴 Short:   <b>${shorts}</b>\n` +
      `├ 📈 Total:   <b>${store.signals.length}</b>\n` +
      `└ 🏅 Avg score: <b>${avgSc}/100</b>\n\n` +
      `<b>Performa</b>\n` +
      `├ ✅ Win:    <b>${store.wins}</b>\n` +
      `├ ❌ Loss:   <b>${store.losses}</b>\n` +
      `└ 🛡️ BE:     <b>${store.beHits}</b>\n\n` +
      `${wrColor} <b>Win Rate: ${wrStr}</b>\n` +
      `<code>${gauge}</code>\n\n` +
      `<i>Win = TP1 tercapai · Loss = SL hit tanpa TP1</i>`
    );
    return;
  }

  // ── /last ────────────────────────────────────────────────
  if (cmd === '/last') {
    if (!store.lastSignal) {
      await sendMessage(chatId,
        `📭 <b>Sinyal Terakhir</b>\n\nBelum ada sinyal sejak bot nyala.`
      );
      return;
    }
    await sendMessage(chatId, formatEntrySignal(store.lastSignal));
    return;
  }

  // ── /status ──────────────────────────────────────────────
  if (cmd === '/status') {
    const uptime = fmtUptime(process.uptime());
    await sendMessage(chatId,
      `⚙️ <b>Status Bot</b>\n\n` +
      `🟢 <b>Running</b>\n` +
      `⏱️ Uptime: <b>${uptime}</b>\n\n` +
      `<b>Konfigurasi</b>\n` +
      `├ Telegram token: ✅\n` +
      `├ Chat ID:        ✅\n` +
      `└ Webhook secret: ${WEBHOOK_SECRET ? '🔒 Aktif' : '⚠️ Tidak aktif'}\n\n` +
      `<b>Hari ini</b>\n` +
      `├ Sinyal masuk: <b>${store.signals.length}</b>\n` +
      `├ Win:  <b>${store.wins}</b>  Loss: <b>${store.losses}</b>\n` +
      `└ BE:   <b>${store.beHits}</b>\n\n` +
      `<code>POST /webhook</code> — TradingView endpoint`
    );
    return;
  }
}

// ══════════════════════════════════════════════════════════
// Telegram Long-Polling Loop
// Polls getUpdates every ~25s. On message, handles commands.
// Ignores updates from chats other than CHAT_ID (security).
// ══════════════════════════════════════════════════════════
async function startPolling() {
  if (!BOT_TOKEN) {
    console.warn(`[${ts()}] ⚠️  Polling disabled — TELEGRAM_BOT_TOKEN not set`);
    return;
  }

  try {
    await registerCommands();
    console.log(`[${ts()}] ✅ Bot commands registered`);
  } catch (e) {
    console.warn(`[${ts()}] ⚠️  Could not register commands: ${e.message}`);
  }

  console.log(`[${ts()}] 🔄 Long-polling started`);
  let offset = 0;

  while (true) {
    try {
      const data = await tgRequest(
        'getUpdates',
        { offset, timeout: 25, allowed_updates: ['message'] },
        1   // no retry on long-poll — just loop again
      );

      for (const update of (data.result || [])) {
        offset = update.update_id + 1;

        const msg = update.message;
        if (!msg?.text) continue;

        const fromChat = String(msg.chat.id);
        const cmd      = msg.text.split(' ')[0].toLowerCase();

        // Only respond to the authorised chat
        if (CHAT_ID && fromChat !== String(CHAT_ID)) {
          console.warn(`[${ts()}] ⚠️  Ignored command from unauthorised chat ${fromChat}`);
          continue;
        }

        if (cmd.startsWith('/')) {
          handleCommand(fromChat, cmd).catch(e =>
            console.error(`[${ts()}] ❌ Command "${cmd}" error: ${e.message}`)
          );
        }
      }

    } catch (e) {
      const msg = e.message || '';
      if (!msg.includes('timed out') && !msg.includes('aborted')) {
        console.error(`[${ts()}] ❌ Polling error: ${msg}`);
      }
      await sleep(3_000);
    }
  }
}

// ══════════════════════════════════════════════════════════
// Express Routes
// ══════════════════════════════════════════════════════════

// ── POST /webhook ─────────────────────────────────────────
// TradingView sends here when Pine Script fires an alert.
app.post('/webhook', async (req, res) => {
  if (WEBHOOK_SECRET) {
    const provided = req.query.token || req.headers['x-webhook-token'];
    if (provided !== WEBHOOK_SECRET) {
      console.warn(`[${ts()}] ⚠️  Unauthorized webhook from ${req.ip}`);
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
  }

  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body.trim()); } catch (_) {}
    }

    let message, parseMode;

    if (body && typeof body === 'object' && body.action) {
      // ── JSON entry signal ─────────────────────────────
      checkDayReset();
      store.signals.push({ ...body, time: Date.now() });
      store.lastSignal = body;
      message   = formatEntrySignal(body);
      parseMode = 'HTML';
      console.log(`[${ts()}] 📨 ${String(body.action).toUpperCase()} — ${body.ticker} | score ${body.score}`);

    } else if (typeof body === 'string' && body.length > 0) {
      // ── Plain-text alert (SL, TP, BE) ────────────────
      message   = body;
      parseMode = null;   // no HTML parsing — raw text from Pine Script
      // Update win/loss counters from text content
      if (body.includes('TP1 HIT'))    store.wins   += 1;
      if (body.includes('SL HIT'))     store.losses += 1;
      if (body.includes('BE STOP'))  { store.losses += 1; store.beHits += 1; }
      console.log(`[${ts()}] 📨 Text alert: ${body.substring(0, 70)}`);

    } else {
      console.warn(`[${ts()}] ⚠️  Empty or unrecognised payload`);
      return res.status(400).json({ ok: false, error: 'Empty or unrecognised payload' });
    }

    await sendMessage(CHAT_ID, message, parseMode);
    res.json({ ok: true });

  } catch (err) {
    console.error(`[${ts()}] ❌ ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── GET /health ───────────────────────────────────────────
// Used by external cron job to keep the process alive.
// Returns lightweight JSON — no Telegram call.
app.get('/health', (req, res) => {
  res.json({
    ok:            true,
    uptime_sec:    Math.floor(process.uptime()),
    signals_today: store.signals.length,
    wins:          store.wins,
    losses:        store.losses,
    be:            store.beHits
  });
});

// ── GET / ─────────────────────────────────────────────────
app.get('/', (req, res) => {
  const ready = !!(BOT_TOKEN && CHAT_ID);
  const host  = req.headers.host || 'your-replit-domain';
  const wUrl  = `https://${host}/webhook${WEBHOOK_SECRET ? '?token=YOUR_SECRET' : ''}`;

  res.setHeader('Content-Type', 'text/html');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Mirage LSP Bot</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:'Segoe UI',system-ui,sans-serif;background:#0d1117;color:#e6edf3;
         display:flex;justify-content:center;align-items:center;min-height:100vh;padding:24px}
    .card{background:#161b22;border:1px solid #30363d;border-radius:12px;
          padding:32px;max-width:560px;width:100%}
    h1{font-size:1.4rem;margin-bottom:4px}
    .sub{color:#8b949e;font-size:.85rem;margin-bottom:24px}
    .badge{display:inline-block;padding:4px 12px;border-radius:20px;
           font-size:.8rem;font-weight:600;margin-bottom:20px}
    .ok  {background:#1f4a2e;color:#3fb950}
    .warn{background:#4a1f1f;color:#f85149}
    table{width:100%;border-collapse:collapse;margin-bottom:20px}
    td{padding:8px 0;border-bottom:1px solid #21262d;font-size:.9rem}
    td:first-child{color:#8b949e;width:45%}
    code{background:#21262d;padding:3px 8px;border-radius:6px;
         font-size:.8rem;word-break:break-all;color:#79c0ff}
    .url-box{background:#0d1117;border:1px solid #30363d;border-radius:8px;
             padding:12px 16px;margin-top:8px}
    .label{color:#8b949e;font-size:.75rem;margin-bottom:4px}
    .cmds{margin-top:20px;padding-top:16px;border-top:1px solid #21262d}
    .cmd{font-family:monospace;color:#79c0ff;font-size:.85rem}
  </style>
</head>
<body>
  <div class="card">
    <h1>📡 Mirage LSP Telegram Bot</h1>
    <div class="sub">Mirage Liquidity Sweep Pro · v1.3.1</div>

    <span class="badge ${ready ? 'ok' : 'warn'}">
      ${ready ? '✅ Running' : '❌ Not configured'}
    </span>

    <table>
      <tr><td>Telegram Token</td><td>${BOT_TOKEN ? '✅ Set' : '❌ Missing'}</td></tr>
      <tr><td>Chat ID</td>       <td>${CHAT_ID   ? '✅ Set' : '❌ Missing'}</td></tr>
      <tr><td>Webhook Secret</td><td>${WEBHOOK_SECRET ? '🔒 Enabled' : '⚠️ Not set'}</td></tr>
      <tr><td>Signals today</td> <td>${store.signals.length}</td></tr>
      <tr><td>Win / Loss</td>    <td>${store.wins} / ${store.losses}</td></tr>
    </table>

    <div class="label">TradingView Webhook URL</div>
    <div class="url-box"><code>${wUrl}</code></div>

    <div class="cmds">
      <div class="label" style="margin-bottom:8px">Bot Commands</div>
      <span class="cmd">/today</span> · <span class="cmd">/stats</span> ·
      <span class="cmd">/last</span> · <span class="cmd">/status</span> ·
      <span class="cmd">/help</span>
    </div>
  </div>
</body>
</html>`);
});

// ── 404 ──────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ ok: false, error: 'Not found' });
});

// ── Error handler (malformed JSON, etc.) ─────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'Invalid JSON body' });
  }
  console.error(`[${ts()}] ❌ Unhandled: ${err.message}`);
  res.status(500).json({ ok: false, error: 'Internal server error' });
});

// ══════════════════════════════════════════════════════════
// Start
// ══════════════════════════════════════════════════════════
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 Mirage LSP Bot — port ${PORT}`);
  console.log(`   Token   : ${BOT_TOKEN      ? '✅ set' : '❌ TELEGRAM_BOT_TOKEN missing'}`);
  console.log(`   Chat ID : ${CHAT_ID        ? '✅ set' : '❌ TELEGRAM_CHAT_ID missing'}`);
  console.log(`   Secret  : ${WEBHOOK_SECRET ? '🔒 enabled' : '⚠️  none (anyone can POST)'}`);
  console.log(`\n   POST /webhook  ← TradingView alert endpoint`);
  console.log(`   GET  /health   ← Cronjob keep-alive endpoint`);
  console.log(`   GET  /         ← Status page\n`);

  // Start Telegram command listener
  startPolling();
});
