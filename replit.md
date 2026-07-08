# Mirage LSP Telegram Bot

Webhook server yang menerima alert dari TradingView (Pine Script **Mirage Liquidity Sweep Pro v1.3.1**) dan meneruskannya ke Telegram bot.

## Cara Kerja

```
TradingView Chart (XAUUSD)
  └── Pine Script: Mirage LSP
        └── Alert webhook (JSON)
              └── POST /webhook  ← server ini
                    └── Telegram Bot → Chat/Group
```

## Setup TradingView

1. Buka chart XAUUSD di TradingView, tambahkan indicator **Mirage LSP**
2. Di settings indicator, aktifkan **Webhook JSON Format** (GRP_ALERT section)
3. Buat Alert → Notifications → aktifkan **Webhook URL**
4. Isi URL: `https://YOUR-REPLIT-DOMAIN/webhook?token=YOUR_SECRET`

## Environment Variables (Secrets)

| Key | Keterangan |
|-----|-----------|
| `TELEGRAM_BOT_TOKEN` | Token bot dari @BotFather |
| `TELEGRAM_CHAT_ID` | ID chat/group tujuan |
| `WEBHOOK_SECRET` | (Opsional) Token keamanan webhook |

## Endpoints

| Method | Path | Fungsi |
|--------|------|--------|
| `GET` | `/` | Status page |
| `POST` | `/webhook` | Terima alert dari TradingView |

## Alert yang Didukung

Semua alert dari Pine Script Section 15:
- **Long/Short signal** (JSON format via `webhookInput = true`)
- **SL Hit / BE Stop-out** (text)
- **TP1 / TP2 / TP3 Hit** (text)
- **Break-even activated** (text)

## Stack

- Node.js 18+ (native `fetch`)
- Express 4
- Telegram Bot API (langsung via HTTP)

## User Preferences

- Bahasa diskusi: Indonesia
- Pair utama: XAUUSD
- Signal source: TradingView Pine Script (Mirage LSP v1.3.1)
- Delivery: Telegram bot (personal/internal)
