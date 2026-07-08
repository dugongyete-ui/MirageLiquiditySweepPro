// ══════════════════════════════════════════════════════════
// MIRAGE LSP — Telegram Bot Server
// Receives TradingView webhook alerts from Mirage Liquidity
// Sweep Pro Pine Script and forwards them to Telegram.
// ══════════════════════════════════════════════════════════

'use strict';

const express = require('express');
const app = express();

// ── Config ───────────────────────────────────────────────
const BOT_TOKEN      = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID        = process.env.TELEGRAM_CHAT_ID;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;   // optional security token
const PORT           = process.env.PORT || 5000;

// ── Body parsers ─────────────────────────────────────────
// TradingView may send application/json OR text/plain
app.use(express.json({ limit: '16kb' }));
app.use(express.text({ type: 'text/plain', limit: '16kb' }));
// Catch-all for TradingView which sometimes omits Content-Type
app.use(express.text({ type: '*/*', limit: '16kb' }));

// ══════════════════════════════════════════════════════════
// Telegram helper — uses native fetch (Node 18+)
// ══════════════════════════════════════════════════════════
async function sendTelegram(text, parseMode = 'HTML') {
  if (!BOT_TOKEN || !CHAT_ID) {
    throw new Error('TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not configured.');
  }

  const url  = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  const body = JSON.stringify({
    chat_id:                  CHAT_ID,
    text,
    parse_mode:               parseMode,
    disable_web_page_preview: true
  });

  const res  = await fetch(url, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Telegram: ${data.description}`);
  return data;
}

// ══════════════════════════════════════════════════════════
// Formatters
// Formats a JSON signal payload from Pine Script Section 15
// (webhookInput = true) into a clean Telegram HTML message.
// ══════════════════════════════════════════════════════════
function formatEntrySignal(d) {
  const isBuy  = String(d.action).toLowerCase() === 'buy';
  const icon   = isBuy ? '🟢' : '🔴';
  const dir    = isBuy ? 'LONG  ▲' : 'SHORT ▼';
  const time   = new Date().toUTCString();

  return (
    `${icon} <b>${dir} — ${d.ticker}</b>\n` +
    `\n` +
    `🏅 Score:  <b>${d.score}/100</b>\n` +
    `💰 Entry:  <code>${d.price}</code>\n` +
    `\n` +
    `🛑 SL:     <code>${d.sl}</code>\n` +
    `🎯 TP1:    <code>${d.tp1}</code>\n` +
    `🎯🎯 TP2: <code>${d.tp2}</code>\n` +
    `🏆 TP3:    <code>${d.tp3}</code>\n` +
    `\n` +
    `⚖️  R:R:   <b>${d.rr}R</b>\n` +
    `\n` +
    `⏰ ${time}\n` +
    `📡 <i>Mirage LSP v1.3.1</i>`
  );
}

// Plain-text alerts (SL hit, TP hit, break-even) come as
// already-formatted strings from Pine Script — pass through as-is.
function formatTextAlert(raw) {
  return raw;
}

// ══════════════════════════════════════════════════════════
// Routes
// ══════════════════════════════════════════════════════════

// ── POST /webhook ────────────────────────────────────────
// TradingView sends a POST to this URL when an alert fires.
// Configure in TradingView: Notifications → Webhook URL.
// Add ?token=YOUR_SECRET if WEBHOOK_SECRET is set.
app.post('/webhook', async (req, res) => {

  // Optional security: validate token in query string or header
  if (WEBHOOK_SECRET) {
    const provided = req.query.token || req.headers['x-webhook-token'];
    if (provided !== WEBHOOK_SECRET) {
      console.warn(`[${ts()}] ⚠️  Unauthorized request from ${req.ip}`);
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
  }

  try {
    let body = req.body;

    // If body arrived as a string, try to parse it as JSON first
    if (typeof body === 'string') {
      try { body = JSON.parse(body.trim()); } catch (_) { /* keep as string */ }
    }

    let message;

    if (body && typeof body === 'object' && body.action) {
      // ── JSON signal (webhookInput = true in Pine Script) ──
      message = formatEntrySignal(body);
      console.log(`[${ts()}] 📨 ${body.action.toUpperCase()} signal — ${body.ticker} | score ${body.score}`);
    } else if (typeof body === 'string' && body.length > 0) {
      // ── Plain-text alert (SL hit, TP hit, break-even, etc.) ──
      message = formatTextAlert(body);
      console.log(`[${ts()}] 📨 Text alert — ${body.substring(0, 60)}...`);
    } else {
      console.warn(`[${ts()}] ⚠️  Empty or unrecognised payload`);
      return res.status(400).json({ ok: false, error: 'Empty or unrecognised payload' });
    }

    await sendTelegram(message);
    res.json({ ok: true });

  } catch (err) {
    console.error(`[${ts()}] ❌ ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── GET / ─────────────────────────────────────────────────
// Status page — shows configuration and webhook URL hint.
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
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Segoe UI', system-ui, sans-serif;
      background: #0d1117; color: #e6edf3;
      display: flex; justify-content: center; align-items: center;
      min-height: 100vh; padding: 24px;
    }
    .card {
      background: #161b22; border: 1px solid #30363d;
      border-radius: 12px; padding: 32px; max-width: 560px; width: 100%;
    }
    h1 { font-size: 1.4rem; margin-bottom: 4px; }
    .sub { color: #8b949e; font-size: 0.85rem; margin-bottom: 24px; }
    .badge {
      display: inline-block; padding: 4px 12px; border-radius: 20px;
      font-size: 0.8rem; font-weight: 600; margin-bottom: 20px;
    }
    .ok   { background: #1f4a2e; color: #3fb950; }
    .warn { background: #4a1f1f; color: #f85149; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
    td { padding: 8px 0; border-bottom: 1px solid #21262d; font-size: 0.9rem; }
    td:first-child { color: #8b949e; width: 45%; }
    code {
      background: #21262d; padding: 3px 8px; border-radius: 6px;
      font-size: 0.8rem; word-break: break-all; color: #79c0ff;
    }
    .url-box {
      background: #0d1117; border: 1px solid #30363d; border-radius: 8px;
      padding: 12px 16px; margin-top: 8px;
    }
    .label { color: #8b949e; font-size: 0.75rem; margin-bottom: 4px; }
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
      <tr><td>Chat ID</td><td>${CHAT_ID ? '✅ Set' : '❌ Missing'}</td></tr>
      <tr><td>Webhook Secret</td><td>${WEBHOOK_SECRET ? '🔒 Enabled' : '⚠️ Not set'}</td></tr>
    </table>

    <div class="label">TradingView Webhook URL</div>
    <div class="url-box"><code>${wUrl}</code></div>
  </div>
</body>
</html>`);
});

// ── 404 ──────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ ok: false, error: 'Not found' });
});

// ══════════════════════════════════════════════════════════
// Helpers
// ══════════════════════════════════════════════════════════
function ts() {
  return new Date().toISOString();
}

// ══════════════════════════════════════════════════════════
// Start
// ══════════════════════════════════════════════════════════
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 Mirage LSP Bot — port ${PORT}`);
  console.log(`   Token   : ${BOT_TOKEN  ? '✅ set' : '❌ TELEGRAM_BOT_TOKEN missing'}`);
  console.log(`   Chat ID : ${CHAT_ID    ? '✅ set' : '❌ TELEGRAM_CHAT_ID missing'}`);
  console.log(`   Secret  : ${WEBHOOK_SECRET ? '🔒 enabled' : '⚠️  none (anyone can POST)'}`);
  console.log(`\n   POST /webhook  ← TradingView alert endpoint`);
  console.log(`   GET  /         ← Status page\n`);
});
