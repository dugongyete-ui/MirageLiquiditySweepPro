/**
 * Mirage LSP — Simplified Backtest (Node.js)
 * Faithful to Pine Script v1.3.1 logic (Section 7, 8, 9)
 * Data source: Yahoo Finance GC=F (Gold Futures daily, max history)
 *
 * Simplifications vs full Pine Script:
 *  - Volume component: set to 0.5 (neutral) — daily vol available but noisy
 *  - HTF component: set to 0.5 (neutral) — no higher-TF request in backtest
 *  - Only one trade open at a time (matches Pine Script canOpen logic)
 */

// ── Settings (mirror Pine Script defaults) ──────────────────────────────────
const SWING_LEN      = 21;    // swingLenInput
const LOOKBACK_BARS  = 80;    // lookbackBarsInput
const MIN_SCORE      = 50;    // minScoreInput
const MINOR_LEN      = 8;     // minorLenInput
const CONFIRM_WIN    = 13;    // confirmWindowInput
const ATR_LEN        = 14;    // atrLenRiskInput
const SL_BUF         = 0.25;  // effBuf (Balanced)
const EFF_TP1        = 1.0;   // Balanced TP1
const EFF_TP2        = 2.0;
const EFF_TP3        = 3.0;
const USE_BE         = true;  // Break-even after TP1
const REQUIRE_CHOCH  = true;  // requireConfirmInput

// ── Fetch historical OHLCV ───────────────────────────────────────────────────
async function fetchOHLCV(ticker = 'GC=F', interval = '1d') {
  // Daily: period1=0 works. Intraday: needs explicit period (Yahoo limits 1h to ~730d)
  const now   = Math.floor(Date.now() / 1000);
  const p1    = interval === '1d' ? 0 : now - 730 * 24 * 3600;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=${interval}&period1=${p1}&period2=${now}`;
  const res  = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const json = await res.json();
  const result = json?.chart?.result?.[0];
  if (!result) throw new Error('No data returned from Yahoo Finance');

  const ts    = result.timestamp;          // ← 'timestamp' not 'timestamps'
  const q     = result.indicators.quote[0];
  const bars  = [];
  for (let i = 0; i < ts.length; i++) {
    if (q.open[i] == null) continue;
    bars.push({
      t:     ts[i],
      open:  q.open[i],
      high:  q.high[i],
      low:   q.low[i],
      close: q.close[i],
      vol:   q.volume[i] ?? 0,
    });
  }
  return bars;
}

// ── ATR (Wilder's smoothing, matches Pine Script ta.atr) ────────────────────
function calcATR(bars, len) {
  const atr = new Array(bars.length).fill(NaN);
  let sum = 0;
  for (let i = 1; i < bars.length; i++) {
    const tr = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - bars[i - 1].close),
      Math.abs(bars[i].low  - bars[i - 1].close)
    );
    if (i < len) {
      sum += tr;
      if (i === len - 1) atr[i] = sum / len;
    } else {
      atr[i] = (atr[i - 1] * (len - 1) + tr) / len;
    }
  }
  return atr;
}

// ── Pivot High / Low (ta.pivothigh / ta.pivotlow logic) ─────────────────────
// Returns pivot value at bar i if bars[i].high is highest in [i-len .. i+len]
// In live Pine Script this is confirmed len bars after the pivot bar.
function buildPivots(bars, len) {
  const ph = new Array(bars.length).fill(NaN);
  const pl = new Array(bars.length).fill(NaN);
  for (let i = len; i < bars.length - len; i++) {
    let isHigh = true, isLow = true;
    for (let j = i - len; j <= i + len; j++) {
      if (j === i) continue;
      if (bars[j].high >= bars[i].high) isHigh = false;
      if (bars[j].low  <= bars[i].low)  isLow  = false;
    }
    if (isHigh) ph[i] = bars[i].high;
    if (isLow)  pl[i] = bars[i].low;
  }
  return { ph, pl };
}

// ── Score (mirrors f_score in Pine Script) ───────────────────────────────────
function fScore(dir, lvl, bar, atrv, volComp = 0.5, htfComp = 0.5) {
  const rng = bar.high - bar.low;
  if (rng <= 0 || atrv <= 0 || lvl == null) return 0;
  const wick    = dir === 1
    ? Math.min(bar.open, bar.close) - bar.low
    : bar.high - Math.max(bar.open, bar.close);
  const reclaim = dir === 1 ? bar.close - lvl : lvl - bar.close;
  const closePos = (bar.close - bar.low) / rng;
  const cpComp   = dir === 1 ? closePos : 1.0 - closePos;
  const wickComp = Math.min(Math.max(wick, 0) / atrv, 1.0);
  const rclComp  = Math.min(Math.max(reclaim, 0) / atrv, 1.0);
  return (wickComp * 0.30 + rclComp * 0.25 + cpComp * 0.20 + volComp * 0.15 + htfComp * 0.10) * 100;
}

// ── Main Backtest ─────────────────────────────────────────────────────────────
async function backtest() {
  const TF = '1h';
  console.log(`⏳  Fetching GC=F (Gold Futures) ${TF} data…`);
  const bars = await fetchOHLCV('GC=F', TF);
  const atr  = calcATR(bars, ATR_LEN);
  const { ph, pl } = buildPivots(bars, SWING_LEN);

  console.log(`📊  Bars loaded : ${bars.length}`);
  const d0 = new Date(bars[0].t * 1000).toISOString().slice(0, 10);
  const dN = new Date(bars[bars.length - 1].t * 1000).toISOString().slice(0, 10);
  console.log(`📅  Range       : ${d0} → ${dN}`);
  console.log('');

  // Swing memory arrays (parallel to Pine Script var arrays)
  const hiLvl = [], hiBar = [], hiUsed = [];
  const loLvl = [], loBar = [], loUsed = [];

  // Minor structure (for CHoCH)
  const mph = new Array(bars.length).fill(NaN);
  const mpl = new Array(bars.length).fill(NaN);
  buildPivots_minor(bars, MINOR_LEN, mph, mpl);

  let lastMinorHigh = NaN, lastMinorLow = NaN;

  // Trade state
  let activeEntry = NaN, activeSL = NaN;
  let activeTP1 = NaN, activeTP2 = NaN, activeTP3 = NaN;
  let activeDir = 0, entryBar = -1;
  let tp1Reached = false, beActive = false;

  // Pending CHoCH
  let pendingDir = 0, pendingStartBar = -1;
  let pendingLvl = NaN, pendingWick = NaN, pendingScore = NaN;

  // Stats
  let wins = 0, losses = 0, beStops = 0, trades = 0;
  let dbgSweeps = 0, dbgQualified = 0, dbgFired = 0;
  const WARMUP = Math.max(SWING_LEN * 2, 50);

  for (let i = 1; i < bars.length; i++) {
    const bar = bars[i];
    const atrv = atr[i];
    if (isNaN(atrv)) continue;

    // ── Register new pivots ────────────────────────────────────────────────
    // Pivot confirmed SWING_LEN bars after its bar (similar to Pine Script)
    // So at bar i, pivot is confirmed at bar i - SWING_LEN
    const pivIdx = i - SWING_LEN;
    if (pivIdx >= 0) {
      if (!isNaN(ph[pivIdx])) { hiLvl.push(ph[pivIdx]); hiBar.push(pivIdx); hiUsed.push(false); }
      if (!isNaN(pl[pivIdx])) { loLvl.push(pl[pivIdx]); loBar.push(pivIdx); loUsed.push(false); }
    }

    // Update minor structure — pivot confirmed MINOR_LEN bars after it forms
    // (mirrors Pine Script: ta.pivothigh returns pivot at bar_index - minorLen)
    const minPivIdx = i - MINOR_LEN;
    if (minPivIdx >= 0 && !isNaN(mph[minPivIdx])) lastMinorHigh = mph[minPivIdx];
    if (minPivIdx >= 0 && !isNaN(mpl[minPivIdx])) lastMinorLow  = mpl[minPivIdx];

    if (i < WARMUP) continue;

    // ── Trade management (check SL/TP on active trade) ────────────────────
    if (activeDir !== 0 && i > entryBar) {
      const effSL = activeSL;
      const slHit  = activeDir === 1 ? bar.low  <= effSL   : bar.high >= effSL;
      const tp1Hit = activeDir === 1 ? bar.high >= activeTP1 : bar.low  <= activeTP1;
      const tp3Hit = activeDir === 1 ? bar.high >= activeTP3 : bar.low  <= activeTP3;

      if (tp1Hit && !tp1Reached && !slHit) {
        tp1Reached = true;
        if (USE_BE) activeSL = activeEntry; // move SL to BE
      }

      if (slHit || tp3Hit) {
        if (tp1Reached) wins++; else { if (beActive || tp1Reached) beStops++; else losses++; }
        // BE stop counts as loss for win-rate purposes (not a win, not a full loss)
        // Actually in Pine Script: tp1Reached=true → statWins++ (BE stop = win)
        // Let me re-check Pine Script line 598-600:
        // bool tradeWin = tp1Reached
        // if tradeWin: statWins += 1
        // else: statLosses += 1
        // So BE stop (slHit after tp1Reached) = WIN. Already handled above.
        activeDir = 0; activeSL = NaN; activeEntry = NaN;
        activeTP1 = NaN; activeTP2 = NaN; activeTP3 = NaN;
        entryBar = -1; tp1Reached = false; beActive = false;
        trades++;
      }
    }

    // ── Sweep detection ───────────────────────────────────────────────────
    let bullSweep = false, bullLvl = NaN, bullWick = NaN;
    let bearSweep = false, bearLvl = NaN, bearWick = NaN;

    for (let j = loLvl.length - 1; j >= 0; j--) {
      if (loUsed[j]) continue;
      if (i - loBar[j] > LOOKBACK_BARS) continue;
      const lvl = loLvl[j];
      if (bar.close < lvl) { loUsed[j] = true; continue; }
      if (bar.low < lvl && bar.close > lvl) {
        loUsed[j] = true;
        if (!bullSweep) { bullSweep = true; bullLvl = lvl; bullWick = bar.low; }
      }
    }
    for (let j = hiLvl.length - 1; j >= 0; j--) {
      if (hiUsed[j]) continue;
      if (i - hiBar[j] > LOOKBACK_BARS) continue;
      const lvl = hiLvl[j];
      if (bar.close > lvl) { hiUsed[j] = true; continue; }
      if (bar.high > lvl && bar.close < lvl) {
        hiUsed[j] = true;
        if (!bearSweep) { bearSweep = true; bearLvl = lvl; bearWick = bar.high; }
      }
    }

    const bullScore = bullSweep ? fScore(1,  bullLvl, bar, atrv) : 0;
    const bearScore = bearSweep ? fScore(-1, bearLvl, bar, atrv) : 0;
    if (bullSweep) dbgSweeps++;
    if (bearSweep) dbgSweeps++;
    const bullQ = bullSweep && bullScore >= MIN_SCORE;
    const bearQ = bearSweep && bearScore >= MIN_SCORE;
    if (bullQ || bearQ) dbgQualified++;

    // ── Signal resolution (CHoCH or immediate) ────────────────────────────
    let fireBull = false, fireBear = false;
    let sigScore = NaN, sigWick = NaN;

    if (REQUIRE_CHOCH) {
      // Expire pending
      if (pendingDir !== 0 && (i - pendingStartBar) > CONFIRM_WIN) pendingDir = 0;

      if (bullQ) { pendingDir = 1;  pendingStartBar = i; pendingLvl = bullLvl; pendingWick = bullWick; pendingScore = bullScore; }
      if (bearQ) { pendingDir = -1; pendingStartBar = i; pendingLvl = bearLvl; pendingWick = bearWick; pendingScore = bearScore; }

      if (pendingDir === 1 && !isNaN(lastMinorHigh) && bar.close > lastMinorHigh) {
        fireBull = true; sigScore = pendingScore; sigWick = pendingWick; pendingDir = 0;
      }
      if (pendingDir === -1 && !isNaN(lastMinorLow) && bar.close < lastMinorLow) {
        fireBear = true; sigScore = pendingScore; sigWick = pendingWick; pendingDir = 0;
      }
    } else {
      if (bullQ) { fireBull = true; sigScore = bullScore; sigWick = bullWick; }
      if (bearQ) { fireBear = true; sigScore = bearScore; sigWick = bearWick; }
    }

    // ── Open trade ────────────────────────────────────────────────────────
    const canOpen = activeDir === 0;
    const conflict = fireBull && fireBear;

    if (fireBull || fireBear) dbgFired++;

    if (fireBull && !conflict && !isNaN(atrv) && canOpen) {
      const entry = bar.close;
      let rawSL = sigWick - atrv * SL_BUF;
      let dist  = Math.abs(entry - rawSL);
      if (dist < atrv * 0.5) { rawSL = entry - atrv * 0.5; dist = atrv * 0.5; }
      activeEntry = entry; activeSL = rawSL;
      activeTP1 = entry + dist * EFF_TP1;
      activeTP2 = entry + dist * EFF_TP2;
      activeTP3 = entry + dist * EFF_TP3;
      activeDir = 1; entryBar = i; tp1Reached = false; beActive = false;
    }

    if (fireBear && !conflict && !isNaN(atrv) && canOpen) {
      const entry = bar.close;
      let rawSL = sigWick + atrv * SL_BUF;
      let dist  = Math.abs(rawSL - entry);
      if (dist < atrv * 0.5) { rawSL = entry + atrv * 0.5; dist = atrv * 0.5; }
      activeEntry = entry; activeSL = rawSL;
      activeTP1 = entry - dist * EFF_TP1;
      activeTP2 = entry - dist * EFF_TP2;
      activeTP3 = entry - dist * EFF_TP3;
      activeDir = -1; entryBar = i; tp1Reached = false; beActive = false;
    }
  }

  // ── Results ───────────────────────────────────────────────────────────────
  const closed  = wins + losses;
  const winRate = closed > 0 ? (wins / closed * 100).toFixed(1) : '—';
  console.log('');
  console.log('═══════════════════════════════════════');
  console.log(` Debug: sweeps=${dbgSweeps} qualified=${dbgQualified} fired=${dbgFired} closed=${closed}`);
  console.log('═══════════════════════════════════════');
  console.log(` Total closed trades : ${closed}`);
  console.log(` Wins (TP1+)         : ${wins}`);
  console.log(` Losses              : ${losses}`);
  console.log(` Win Rate            : ${winRate}%`);
  console.log('═══════════════════════════════════════');
}

function buildPivots_minor(bars, len, outH, outL) {
  for (let i = len; i < bars.length - len; i++) {
    let isHigh = true, isLow = true;
    for (let j = i - len; j <= i + len; j++) {
      if (j === i) continue;
      if (bars[j].high >= bars[i].high) isHigh = false;
      if (bars[j].low  <= bars[i].low)  isLow  = false;
    }
    if (isHigh) outH[i] = bars[i].high;
    if (isLow)  outL[i] = bars[i].low;
  }
}

backtest().catch(console.error);
