/* ============================================================================
   AURICPULSE — AUTONOMOUS XAU/USD AI BOT, DEMO/MT5 AUTO-TRADER & BACKTESTER
   Strategy: 1D Trend & PDH/PDL + 3H FVG + Session H/L Sweep/Break + 5M Max-Vol
   ============================================================================ */

const state = {
  timeframe: '5M',
  bars5m: [],
  playIndex: 0,
  isPlaying: false,
  timerId: null,
  speedMs: 200,
  killLocked: false,

  viewBarsCount: 90,
  viewOffset: 0,
  hoverX: null,
  hoverY: null,
  isDragging: false,
  dragStartX: 0,
  dragStartOffset: 0,
  layers: { pdhl: true, fvg: true, sessions: true, maxvol: true, trades: true },

  fundScore: 2,
  corrDxy: -0.82,
  corrYield: -0.71,
  newsItems: [],
  calendar: [],
  newsBlackoutAfterMins: 0,

  activePOI: null,
  openTrade: null,
  journal: [],
  balance: 10000,
  equity: 10000,
  dailyPnl: 0,
  dailyTrades: 0,
  consecLosses: 0,
  cooldownBars: 0,
  lastTradeBarIdx: -20,
  agentLogs: [],

  backtestEquity: [],
  backtestTrades: [],
  aiRecommendation: null,

  mt5Connected: false,
  mt5Enabled: false,
  mt5BridgeUrl: 'http://127.0.0.1:5055',
  mt5Symbol: 'XAUUSD',
  mt5Login: '',
  mt5Magic: 202612
};

const settings = {
  mode: 'auto',
  volTrigger: 'both',
  trendMode: 'strict',
  sessionFilter: 'all',
  minConf: 65,
  newsGuard: true,
  spreadGuard: true,
  autoBE: true,
  trailing: true,
  sound: true,
  balance: 10000,
  riskPct: 1.0,
  rr: 2.5,
  leverage: 100,
  dailyMaxLoss: 3.0,
  maxSpread: 0.90,
  maxConsecLoss: 2,
  spread: 0.35,
  poiTol: 2.50
};

/* ---------------- UTILITIES ---------------- */
const fmt = (n, d = 2) => Number(n).toFixed(d);
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

function fmtTime(ts) {
  const d = new Date(ts);
  return `${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')} ${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`;
}

function getSessionName(ts) {
  const h = new Date(ts).getUTCHours();
  if (h >= 0 && h < 8) return 'Asia';
  if (h >= 8 && h < 13) return 'London';
  if (h >= 13 && h < 21) return 'New York';
  return 'Rollover';
}

function pearsonCorr(arrX, arrY) {
  const n = Math.min(arrX.length, arrY.length);
  if (n < 5) return 0;
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += arrX[i]; sy += arrY[i];
    sxx += arrX[i] * arrX[i]; syy += arrY[i] * arrY[i]; sxy += arrX[i] * arrY[i];
  }
  const num = n * sxy - sx * sy;
  const den = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
  return den <= 1e-9 ? 0 : clamp(num / den, -1, 1);
}

function playBeep(freq = 680) {
  if (!settings.sound) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.type = 'sine'; osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.05, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.22);
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(); osc.stop(ctx.currentTime + 0.22);
  } catch (e) {}
}

function showToast(title, msg, type = 'gold') {
  const box = document.getElementById('toastBox');
  const el = document.createElement('div');
  el.className = 'toast';
  const col = type === 'bull' ? 'var(--bull)' : type === 'bear' ? 'var(--bear)' : 'var(--gold)';
  el.style.borderColor = col; el.style.borderLeftColor = col;
  el.innerHTML = `<strong style="color:${col}">${title}</strong><div style="margin-top:2px;">${msg}</div>`;
  box.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function addAgentLog(msg, type = 'gold') {
  const t = state.bars5m[state.playIndex] ? fmtTime(state.bars5m[state.playIndex].time) : 'NOW';
  state.agentLogs.unshift({ time: t, msg, type });
  if (state.agentLogs.length > 35) state.agentLogs.pop();
  renderAgentLogs();
}

/* ---------------- SYNCHRONIZED MARKET GENERATOR (XAU + DXY + US10Y) ---------------- */
function generate5MBars(daysCount = 10, scenario = 'mixed', startGold = 3538, startDxy = 104.25, startYield = 4.28) {
  const bars = [];
  const totalBars = daysCount * 288;
  const baseStart = Date.UTC(2026, 11, 21, 0, 0, 0);
  let gold = startGold, dxy = startDxy, yld = startYield, drift = 0;

  for (let i = 0; i < totalBars; i++) {
    const ts = baseStart + i * 5 * 60 * 1000;
    const sess = getSessionName(ts);

    let volMult = 1.0, baseVol = 900;
    if (sess === 'Asia') { volMult = 0.65; baseVol = 650; }
    else if (sess === 'London') { volMult = 1.35; baseVol = 1650; }
    else if (sess === 'New York') { volMult = 1.65; baseVol = 2250; }

    let bias = 0;
    if (scenario === 'bull') bias = 0.08;
    else if (scenario === 'bear') bias = -0.08;
    else if (scenario === 'mixed') bias = Math.sin(i / 250) * 0.14;
    else if (scenario === 'volatile') { bias = Math.sin(i / 100) * 0.26; volMult *= 1.38; }

    if (i % 144 === 0) drift = (Math.random() - 0.5) * 0.34;

    const move = bias + drift + (Math.random() - 0.5) * 2.1 * volMult;
    const open = gold;
    const close = Number((open + move).toFixed(2));

    dxy = Number(clamp(dxy - (move * 0.014) + (Math.random() - 0.5) * 0.018, 98, 110).toFixed(3));
    yld = Number(clamp(yld - (move * 0.0022) + (Math.random() - 0.5) * 0.004, 3.2, 5.4).toFixed(3));

    const isSpike = Math.random() < 0.085;
    const wickUp = Math.abs(Math.random() * (isSpike ? 4.2 : 1.5) * volMult);
    const wickDown = Math.abs(Math.random() * (isSpike ? 4.2 : 1.5) * volMult);
    const high = Number((Math.max(open, close) + wickUp).toFixed(2));
    const low = Number((Math.min(open, close) - wickDown).toFixed(2));
    const volume = Math.round(baseVol * (isSpike ? (2.2 + Math.random() * 1.9) : (0.6 + Math.random() * 1.1)));
    const spread = Number((settings.spread + (isSpike ? 0.15 : 0)).toFixed(2));

    gold = close;
    bars.push({ idx: i, time: ts, open, high, low, close, volume, session: sess, dxy, us10y: yld, spread });
  }
  return bars;
}

function aggregateBars(bars5m, groupMinutes) {
  const step = groupMinutes / 5, out = [];
  for (let i = 0; i < bars5m.length; i += step) {
    const sl = bars5m.slice(i, i + step);
    if (!sl.length) continue;
    let high = -Infinity, low = Infinity, vol = 0;
    for (const b of sl) { if (b.high > high) high = b.high; if (b.low < low) low = b.low; vol += b.volume; }
    out.push({ idx: out.length, time: sl[0].time, open: sl[0].open, high, low, close: sl[sl.length - 1].close, volume: vol });
  }
  return out;
}

/* ---------------- LOCKED STRATEGY ENGINE (1D -> 3H -> SESSION -> 5M MAX-VOL) ---------------- */
function get1DContext(bars5mSlice) {
  const bars1d = aggregateBars(bars5mSlice, 1440);
  if (bars1d.length < 2) {
    const b = bars1d[0] || bars5mSlice[0];
    return { trend: 'BULLISH', pdh: b.high, pdl: b.low };
  }
  const prev = bars1d[bars1d.length - 2], curr = bars1d[bars1d.length - 1];
  const look = bars1d.slice(-4);
  const ema = look.reduce((s, x) => s + x.close, 0) / look.length;
  return { trend: (curr.close >= prev.close || curr.close >= ema) ? 'BULLISH' : 'BEARISH', pdh: prev.high, pdl: prev.low };
}

function getActive3HFVGs(bars5mSlice) {
  const bars3h = aggregateBars(bars5mSlice, 180), fvgs = [];
  for (let i = 2; i < bars3h.length - 1; i++) {
    const c1 = bars3h[i - 2], c3 = bars3h[i];
    if (c1.high < c3.low && (c3.low - c1.high) >= 0.8) {
      let mit = false;
      for (let k = i + 1; k < bars3h.length; k++) if (bars3h[k].low <= c1.high) { mit = true; break; }
      if (!mit) fvgs.push({ type: 'BULL_FVG', low: c1.high, high: c3.low });
    }
    if (c1.low > c3.high && (c1.low - c3.high) >= 0.8) {
      let mit = false;
      for (let k = i + 1; k < bars3h.length; k++) if (bars3h[k].high >= c1.low) { mit = true; break; }
      if (!mit) fvgs.push({ type: 'BEAR_FVG', low: c3.high, high: c1.low });
    }
  }
  return fvgs.slice(-6);
}

function getCompletedSessions(bars5mSlice) {
  const sessions = []; let curr = null;
  for (let i = 0; i < bars5mSlice.length; i++) {
    const b = bars5mSlice[i];
    if (b.session === 'Rollover') { if (curr) { sessions.push(curr); curr = null; } continue; }
    if (!curr || curr.name !== b.session || (b.time - curr.endTime) > 3600000) {
      if (curr) sessions.push(curr);
      curr = { name: b.session, high: b.high, low: b.low, endTime: b.time };
    } else {
      curr.high = Math.max(curr.high, b.high); curr.low = Math.min(curr.low, b.low); curr.endTime = b.time;
    }
  }
  return sessions.slice(-4);
}

function evaluateBar(bars5m, idx, ctxState, cfg) {
  if (idx < 300) return null;
  const slice = bars5m.slice(0, idx + 1);
  const b = bars5m[idx], prev = bars5m[idx - 1];

  const { trend, pdh, pdl } = get1DContext(slice);
  const fvgs = getActive3HFVGs(slice);
  const sessions = getCompletedSessions(slice);
  const tol = cfg.poiTol;

  const win20 = bars5m.slice(Math.max(0, idx - 19), idx + 1);
  const xArr = win20.map(x => x.close), dArr = win20.map(x => x.dxy), yArr = win20.map(x => x.us10y);
  const corrDxy = pearsonCorr(xArr, dArr), corrYield = pearsonCorr(xArr, yArr);
  const dxyDelta = dArr[dArr.length - 1] - dArr[0], yldDelta = yArr[yArr.length - 1] - yArr[0];
  const macroBias = (dxyDelta < -0.02 && yldDelta <= 0.01) ? 'BULL' : ((dxyDelta > 0.02 && yldDelta >= -0.01) ? 'BEAR' : 'NEUTRAL');

  let sessionAllowed = true;
  if (cfg.sessionFilter === 'lon_ny' && b.session !== 'London' && b.session !== 'New York') sessionAllowed = false;
  if (cfg.sessionFilter === 'ny' && b.session !== 'New York') sessionAllowed = false;

  let tappedPOI = null, sessEvent = null;
  if (Math.abs(b.high - pdh) <= tol || (b.low <= pdh && b.high >= pdh)) tappedPOI = { label: '1D PDH', level: pdh };
  else if (Math.abs(b.low - pdl) <= tol || (b.low <= pdl && b.high >= pdl)) tappedPOI = { label: '1D PDL', level: pdl };

  if (!tappedPOI) {
    for (let f = fvgs.length - 1; f >= 0; f--) {
      const z = fvgs[f];
      if (b.low <= z.high + tol * 0.4 && b.high >= z.low - tol * 0.4) {
        tappedPOI = { label: z.type === 'BULL_FVG' ? '3H Bull FVG' : '3H Bear FVG', level: (z.low + z.high) / 2 };
        break;
      }
    }
  }

  if (!tappedPOI && sessions.length > 0) {
    const s = sessions[sessions.length - 1];
    if (b.high >= s.high - tol * 0.5 && b.low <= s.high + tol * 0.5) {
      sessEvent = (b.high > s.high && b.close < s.high) ? `${s.name} High Sweep` : (b.close > s.high ? `${s.name} High Break` : `${s.name} High Tap`);
      tappedPOI = { label: sessEvent, level: s.high };
    } else if (b.low <= s.low + tol * 0.5 && b.high >= s.low - tol * 0.5) {
      sessEvent = (b.low < s.low && b.close > s.low) ? `${s.name} Low Sweep` : (b.close < s.low ? `${s.name} Low Break` : `${s.name} Low Tap`);
      tappedPOI = { label: sessEvent, level: s.low };
    }
  }

  if (tappedPOI) {
    if (!ctxState.activePOI || ctxState.activePOI.label !== tappedPOI.label || (idx - ctxState.activePOI.lastTouchIdx) > 18) {
      ctxState.activePOI = { ...tappedPOI, startIdx: Math.max(0, idx - 6), lastTouchIdx: idx };
    } else ctxState.activePOI.lastTouchIdx = idx;
  }
  if (ctxState.activePOI && (idx - ctxState.activePOI.lastTouchIdx) > 24) ctxState.activePOI = null;

  const nextRed = ctxState.nextRedMins !== undefined ? ctxState.nextRedMins : getNextRedNewsMins(ctxState);
  const spreadOk = !cfg.spreadGuard || (b.spread <= cfg.maxSpread);
  const newsSafe = !cfg.newsGuard || (nextRed > 15 && (ctxState.newsBlackoutAfterMins || 0) <= 0);

  if (!ctxState.activePOI) {
    return { trend, pdh, pdl, fvgs, sessions, poi: null, maxVolBar: null, corrDxy, corrYield, dxyDelta, yldDelta, macroBias, spreadOk, newsSafe, signal: null, score: 15 };
  }

  let maxVolBar = bars5m[ctxState.activePOI.startIdx];
  for (let k = ctxState.activePOI.startIdx; k <= idx; k++) {
    if (bars5m[k].volume > maxVolBar.volume) maxVolBar = bars5m[k];
  }

  let triggerType = null, tradeSide = null;
  if (idx > maxVolBar.idx) {
    const bullSweep = b.low < maxVolBar.low && b.close > maxVolBar.low && b.close >= b.open;
    const bearSweep = b.high > maxVolBar.high && b.close < maxVolBar.high && b.close <= b.open;
    const bullBreak = b.close > maxVolBar.high && b.close > b.open && prev.close <= maxVolBar.high;
    const bearBreak = b.close < maxVolBar.low && b.close < b.open && prev.close >= maxVolBar.low;

    if ((cfg.volTrigger === 'both' || cfg.volTrigger === 'sweep') && bullSweep) { triggerType = '5M Vol Sweep'; tradeSide = 'BUY'; }
    else if ((cfg.volTrigger === 'both' || cfg.volTrigger === 'sweep') && bearSweep) { triggerType = '5M Vol Sweep'; tradeSide = 'SELL'; }
    else if ((cfg.volTrigger === 'both' || cfg.volTrigger === 'breakout') && bullBreak) { triggerType = '5M Vol Breakout'; tradeSide = 'BUY'; }
    else if ((cfg.volTrigger === 'both' || cfg.volTrigger === 'breakout') && bearBreak) { triggerType = '5M Vol Breakout'; tradeSide = 'SELL'; }
  }

  const trendAligned = tradeSide ? ((tradeSide === 'BUY' && trend === 'BULLISH') || (tradeSide === 'SELL' && trend === 'BEARISH')) : true;
  const macroAligned = tradeSide ? ((tradeSide === 'BUY' && macroBias !== 'BEAR') || (tradeSide === 'SELL' && macroBias !== 'BULL')) : (macroBias !== 'NEUTRAL');
  const fundAligned = tradeSide ? ((tradeSide === 'BUY' && ctxState.fundScore >= 0) || (tradeSide === 'SELL' && ctxState.fundScore <= 0)) : Math.abs(ctxState.fundScore) >= 2;

  let score = 20;
  if (trendAligned) score += 20;
  if (triggerType) score += 25;
  if (macroAligned) score += 15;
  if (fundAligned) score += 20;

  let blockedReason = null;
  if (tradeSide) {
    if (!sessionAllowed) blockedReason = `Blocked: ${b.session} outside Session Filter`;
    else if (cfg.trendMode === 'strict' && !trendAligned) blockedReason = `Blocked: ${tradeSide} counter to 1D ${trend}`;
    else if (!newsSafe) blockedReason = `Safety Guard: News Blackout Active`;
    else if (!spreadOk) blockedReason = `Safety Guard: Spread $${b.spread} > Max $${cfg.maxSpread}`;
    else if (score < cfg.minConf) blockedReason = `Confluence ${score}% < Min ${cfg.minConf}%`;
  }

  let signal = null;
  if (tradeSide && !blockedReason) {
    const entry = tradeSide === 'BUY' ? b.close + b.spread : b.close;
    const rawSl = tradeSide === 'BUY' ? Math.min(b.low, maxVolBar.low) - 1.2 : Math.max(b.high, maxVolBar.high) + 1.2;
    const slDist = clamp(Math.abs(entry - rawSl), 2.2, 14.0);
    const sl = Number((tradeSide === 'BUY' ? entry - slDist : entry + slDist).toFixed(2));
    const tp = Number((tradeSide === 'BUY' ? entry + slDist * cfg.rr : entry - slDist * cfg.rr).toFixed(2));
    signal = {
      side: tradeSide, session: b.session, poi: ctxState.activePOI.label, trigger: triggerType,
      entry: Number(entry.toFixed(2)), sl, tp, slDist: Number(slDist.toFixed(2)), score
    };
  }

  return { trend, pdh, pdl, fvgs, sessions, poi: ctxState.activePOI, maxVolBar, sessEvent, triggerType, corrDxy, corrYield, dxyDelta, yldDelta, macroBias, spreadOk, newsSafe, blockedReason, signal, score };
}

/* ---------------- CALENDAR & FUNDAMENTAL NEWS ---------------- */
function initCalendarAndNews() {
  state.calendar = [
    { id: 1, minsLeft: 25, impact: 'HIGH', name: 'US Core CPI (m/m)', prev: '0.3%', fcst: '0.3%', actual: '--', unit: '%' },
    { id: 2, minsLeft: 85, impact: 'HIGH', name: 'FOMC Rate Decision', prev: '4.25%', fcst: '4.00%', actual: '--', unit: '%' },
    { id: 3, minsLeft: 145, impact: 'MED', name: 'Initial Jobless Claims', prev: '218K', fcst: '220K', actual: '--', unit: 'K' },
    { id: 4, minsLeft: 240, impact: 'HIGH', name: 'US Non-Farm Payrolls', prev: '185K', fcst: '175K', actual: '--', unit: 'K' },
    { id: 5, minsLeft: 320, impact: 'MED', name: 'US Core PPI (m/m)', prev: '0.2%', fcst: '0.2%', actual: '--', unit: '%' }
  ];
  state.newsItems = [
    { time: 'WGC', title: 'Central Bank Gold Reserves Accumulation Steady', impact: 'HIGH', score: +4, desc: 'Institutional demand supports 1D PDL & 3H Bullish FVG sweeps.' },
    { time: 'TREASURY', title: 'US 10Y Yields Steady at 4.28% Ahead of CPI', impact: 'MED', score: -2, desc: 'Yields watched closely for DXY direction.' }
  ];
  recalcFundScore(); renderCalendar(); renderNewsFeed();
}

function getNextRedNewsMins(ctx) {
  if (!ctx.calendar || !ctx.calendar.length) return 999;
  const reds = ctx.calendar.filter(e => e.impact === 'HIGH' && e.actual === '--');
  return reds.length ? Math.min(...reds.map(r => r.minsLeft)) : 999;
}

function recalcFundScore() {
  state.fundScore = clamp(Math.round(state.newsItems.slice(0, 5).reduce((s, n) => s + n.score, 0)), -10, 10);
}

function scoreCustomNews() {
  const inp = document.getElementById('customNewsInput'), txt = inp.value.trim();
  if (!txt) return;
  const t = txt.toLowerCase();
  let sc = 0;
  ['cut','dovish','cool','miss','drop','weak','war','escalation','gold buying','reserve','yield fall','lower'].forEach(w => { if (t.includes(w)) sc += 3; });
  ['hike','hawkish','hot','beat','surge','strong','ceasefire','yield rise','dxy surge','higher'].forEach(w => { if (t.includes(w)) sc -= 3; });
  if (sc === 0) sc = t.includes('bull') ? 4 : (t.includes('bear') ? -4 : 1);
  sc = clamp(sc, -10, 10);

  state.newsItems.unshift({ time: 'AI NLP', title: txt, impact: Math.abs(sc) >= 5 ? 'HIGH' : 'MED', score: sc, desc: `AuricPulse Sentiment: ${sc>0?'+':''}${sc}/10` });
  if (state.newsItems.length > 8) state.newsItems.pop();
  inp.value = ''; recalcFundScore(); renderNewsFeed(); updateHeaderMacro();
  addAgentLog(`AI News Scorer: "${txt}" -> ${sc>0?'+':''}${sc}/10`, sc >= 0 ? 'bull' : 'bear');
}

function releaseCalendarEvent(ev) {
  const bullGold = Math.random() < 0.52;
  const fcstNum = parseFloat(ev.fcst);
  let actStr = ev.fcst;
  if (!isNaN(fcstNum)) {
    const higherBull = ev.name.includes('Claims');
    const delta = ev.unit === 'K' ? Math.round(5 + Math.random() * 25) : Number((0.1 + Math.random() * 0.2).toFixed(2));
    actStr = `${Number(((bullGold === higherBull) ? (fcstNum + delta) : (fcstNum - delta)).toFixed(2))}${ev.unit}`;
  }
  ev.actual = actStr;
  const sc = ev.impact === 'HIGH' ? (bullGold ? +6 : -6) : (bullGold ? +3 : -3);
  state.newsItems.unshift({
    time: 'CALENDAR', title: `${ev.name} Actual: ${ev.actual} (Fcst: ${ev.fcst})`, impact: ev.impact, score: sc,
    desc: bullGold ? 'Dovish / USD Negative -> Bullish Gold + DXY Pullback' : 'Hawkish / USD Positive -> Bearish Gold + Yield Spike'
  });
  if (state.newsItems.length > 8) state.newsItems.pop();
  if (ev.impact === 'HIGH') state.newsBlackoutAfterMins = 10;

  const b = state.bars5m[state.playIndex];
  if (b) {
    const shock = (bullGold ? 1 : -1) * (ev.impact === 'HIGH' ? 5.2 : 2.4);
    b.close = Number((b.close + shock).toFixed(2));
    b.high = Math.max(b.high, b.close + 1.8); b.low = Math.min(b.low, b.close - 1.8);
    b.dxy = Number((b.dxy + (bullGold ? -0.45 : 0.48)).toFixed(3));
    b.us10y = Number((b.us10y + (bullGold ? -0.07 : 0.08)).toFixed(3));
    b.volume = Math.round(b.volume * 2.5);
    b.spread = Number((settings.spread + (ev.impact === 'HIGH' ? 0.85 : 0.25)).toFixed(2));
  }
  recalcFundScore(); renderCalendar(); renderNewsFeed();
  addAgentLog(`📅 ${ev.name} Actual: ${ev.actual} (Fcst ${ev.fcst}) | Bias: ${sc>0?'+':''}${sc}`, bullGold ? 'bull' : 'bear');
  showToast(`Calendar: ${ev.name}`, `Actual: ${ev.actual} vs ${ev.fcst}`, bullGold ? 'bull' : 'bear');
}

function triggerNextCalendarEvent() {
  const nxt = state.calendar.find(e => e.actual === '--');
  if (!nxt) { initCalendarAndNews(); return showToast('Calendar Refreshed', 'New macro cycle loaded.', 'cyan'); }
  nxt.minsLeft = 0; releaseCalendarEvent(nxt); updateHeaderMacro(); drawMainChart();
}

function injectNewsShock(dir) {
  const isBull = dir === 'bull', sc = isBull ? +7 : -7;
  const title = isBull ? 'BREAKING: Fed Pivot Signal + Geopolitical Safe-Haven Bid' : 'BREAKING: Hot Inflation Surprise Drives DXY & Yields Higher';
  state.newsItems.unshift({ time: 'LIVE WIRE', title, impact
