// ==UserScript==
// @name         跳伞航班记录仪
// @namespace    dsh.local/sky-journal
// @version      1.4.3
// @description  记录每一班「极限跳伞」：安全线、押注、开伞倍数、赔付与盈亏；策略执行器支持固定/百分比/连亏阶梯注额与风控；概览图可调窗口并悬停看数值；可离线回放并估算资金亏光概率。数据只存在本机。
// @author       DSH
// @license      MIT
// @homepageURL  https://github.com/leadchilde/sky-journal
// @supportURL   https://github.com/leadchilde/sky-journal/issues
// @updateURL    https://raw.githubusercontent.com/leadchilde/sky-journal/main/sky-journal.user.js
// @downloadURL  https://raw.githubusercontent.com/leadchilde/sky-journal/main/sky-journal.user.js
// @match        https://casino.soliumbra.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 常量（2026-12 核实：站点现行 bundle assets/index-C5dWnUw-*.js + 论坛 12,218 班实测）
   * - 赔付 = floor(bet x round(m*100)/100 x h3)，h3=1：现行 bundle 无 0.965 加成
   * - 机毁率由服务端生成，bundle 无常量；论坛 12,218 班开局机毁 813/12218 约 6.65%
   *   （对 5% 是 z 约 8.4 排除，对 6% 是 z 约 3.0）→ 理论机毁率 6%，RTP = 1 - 0.06 = 94%
   * - 旧的 0.965/0.95（RTP 96.5%）已失效
   * ------------------------------------------------------------------ */
  const AC = 1;              // 赔付加成系数（现行 bundle h3=1）
  const M_PER_UNIT = 100;    // 1.00x = 100 米
  const MAX_MULT = 50;       // 安全线路上限 50x = 5,000 米
  const CRASH_MASS = 0.06;   // 6% 的班开局机毁（实测见上）
  const THEORY_RTP = 1 - CRASH_MASS; // 94%（= 1 - 机毁率，赔付无加成时 RTP 恒等于 1-p）
  const STORE_KEY = 'dsh.sky-journal.v1';
  const SIZE_KEY = 'dsh.sky-journal.size.v1';
  const CHART_WIN_KEY = 'dsh.sky-journal.chartw.v1';
  const LISTS_KEY = 'dsh.sky-journal.lists.v1';
  const DOCK_W_KEY = 'dsh.sky-journal.dockw.v1';
  const MAX_ROUNDS = 400;
  const CHART_WINDOWS = [30, 60, 120, 240];

  /* ------------------------------------------------------------------ *
   * 纯逻辑：格式化
   * ------------------------------------------------------------------ */
  const fmtInt = (n) => Math.round(n).toLocaleString('en-US');
  const fmtCoin = (n) => {
    const a = Math.abs(n);
    if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (a >= 1e4) return (n / 1e3).toFixed(1) + 'k';
    return fmtInt(n);
  };
  const signed = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + fmtCoin(Math.abs(n));
  const pct = (x, d = 1) => (x * 100).toFixed(d) + '%';
  const meters = (m) => (m == null ? '—' : fmtInt(m * M_PER_UNIT) + ' m');
  const mult = (m) => (m == null ? '—' : '×' + (m * AC).toFixed(2));
  const multRaw = (m) => (m == null ? '—' : '×' + m.toFixed(2));

  /* ------------------------------------------------------------------ *
   * 纯逻辑：从 socket state 构造一条回合记录
   * ------------------------------------------------------------------ */
  /** 站点 i9：Math.floor(e * Math.round(s*100) / 100)（h3=1） */
  function payoutOf(bet, deployMult) {
    const m = Math.round(deployMult * 100) / 100;
    return Math.floor(bet * m * AC);
  }

  /**
   * 纯函数：从已记录班次估计站点参数（校验页「实测 vs 假设」的实测侧）。
   * 机毁率按班；返还率只统计有玩家押注记录的班次（bet/payout 来自站点帧）。
   */
  function estimateSiteParams(rounds) {
    const arr = Array.isArray(rounds) ? rounds : [];
    let wagered = 0;
    let returned = 0;
    const ratios = []; // 站点真实 payout ÷ 无加成公式值 → 反推赔付系数
    for (const r of arr) {
      for (const pl of Array.isArray(r.players) ? r.players : []) {
        const bet = Number(pl.bet) || 0;
        const payout = Number(pl.payout) || 0;
        wagered += bet;
        returned += payout;
        const deploy = Number(pl.deploy);
        if (bet > 0 && deploy > 0 && Number.isFinite(pl.sitePayout) && pl.sitePayout > 0) {
          const base = bet * (Math.round(deploy * 100) / 100);
          if (base > 0) ratios.push(pl.sitePayout / base);
        }
      }
    }
    ratios.sort((a, b) => a - b);
    const median = ratios.length ? ratios[Math.floor(ratios.length / 2)] : null;
    const capped = arr.filter((r) => Number(r.safe) >= MAX_MULT - 1e-9).length;
    return {
      samples: arr.length,
      crashRate: arr.length ? arr.filter((r) => r.exploded).length / arr.length : null,
      rtp: wagered > 0 ? returned / wagered : null,
      bonus: median, // 实测赔付系数（中位数），假设 AC
      bonusSamples: ratios.length,
      capRate: arr.length ? capped / arr.length : null,
    };
  }

  function playerRow(p) {
    const deploy = Number.isFinite(p?.deployedMultiplier) ? p.deployedMultiplier : null;
    const status = p?.status || null;
    const bet = Number(p?.bet) || 0;
    const currency = p?.currency || 'tokens';
    const savedMs = Number(p?.deploy?.savedMs) || 0;
    const u = p?.user ?? {};
    // 站点乘客名单用的是 user.displayName（见渲染代码），name/username 只是兜底
    const rawName = u.displayName ?? u.name ?? u.username ?? p?.name ?? '';
    const id = String(u.id ?? p?.userId ?? '');
    const name = String(rawName).trim() || (id ? `玩家 ${id.slice(-4)}` : '匿名');
    return {
      id,
      name,
      avatar: typeof u.avatarUrl === 'string' && u.avatarUrl ? u.avatarUrl : null,
      bet,
      currency,
      deploy,
      status,
      savedMs,
      // 站点帧里的真实赔付：用来反推赔付公式（没有就退回公式估算）
      sitePayout: Number.isFinite(p?.payout) ? Number(p.payout) : null,
    };
  }

  /**
   * state: 站点 skydiving state
   * 返回 null（还没结算）或一条回合记录
   */
  function buildRecord(state) {
    if (!state || state.phase !== 'settled') return null;
    const safe = Number.isFinite(state.safeMultiplier) ? state.safeMultiplier : null;
    const exploded = state.planeExploded === true;
    if (safe === null && !exploded) return null;

    const players = Array.isArray(state.players) ? state.players.map(playerRow) : [];
    const rows = players.map((p) => {
      // 没开伞 = 摔；有明确状态就以状态为准；否则退化为 deploy <= safe
      let won = false;
      if (p.deploy !== null) {
        if (p.status === 'landed' || p.status === 'safe') won = true;
        else if (p.status === 'crashed') won = false;
        else won = safe !== null && p.deploy <= safe;
      }
      const payout =
        won && p.deploy !== null
          ? Number.isFinite(p.sitePayout)
            ? p.sitePayout
            : payoutOf(p.bet, p.deploy)
          : 0;
      return { ...p, won, payout, net: payout - p.bet };
    });

    const id = String(state.roundId ?? state.roundNumber ?? '');
    if (!id) return null;
    return {
      id,
      n: Number(state.roundNumber) || 0,
      at: Number(state.settledAt) || Date.now(),
      safe: exploded ? null : safe,
      exploded,
      impact: Number.isFinite(state.impactMultiplier) ? state.impactMultiplier : null,
      players: rows,
    };
  }

  /* ------------------------------------------------------------------ *
   * 纯逻辑：聚合
   * ------------------------------------------------------------------ */
  function aggregate(rounds) {
    const byId = new Map();
    let wagered = 0;
    let returned = 0;
    let bettors = 0;

    for (const r of rounds) {
      for (const p of r.players) {
        if (!p.bet) continue;
        bettors++;
        wagered += p.bet;
        returned += p.payout;
        let a = byId.get(p.id);
        if (!a) {
          a = {
            id: p.id,
            name: p.name,
            currency: p.currency,
            avatar: p.avatar || null,
            rounds: 0,
            wins: 0,
            losses: 0,
            nobet: 0,
            wagered: 0,
            returned: 0,
            deploySum: 0,
            deployN: 0,
            best: null,
            worst: null,
            lastSeen: 0,
          };
          byId.set(p.id, a);
        }
        a.name = p.name || a.name;
        if (p.avatar) a.avatar = p.avatar;
        a.rounds++;
        a.wagered += p.bet;
        a.returned += p.payout;
        if (p.deploy !== null) {
          a.deploySum += p.deploy;
          a.deployN++;
        }
        const net = p.payout - p.bet;
        if (net > 0) {
          a.wins++;
          if (a.best === null || net > a.best) a.best = net;
        } else {
          a.losses++;
          if (a.worst === null || net < a.worst) a.worst = net;
        }
        a.lastSeen = r.n;
      }
    }

    const rows = [...byId.values()].map((a) => ({
      ...a,
      net: a.returned - a.wagered,
      winRate: a.rounds ? a.wins / a.rounds : 0,
      avgDeploy: a.deployN ? a.deploySum / a.deployN : null,
      roi: a.wagered ? (a.returned - a.wagered) / a.wagered : 0,
    }));
    rows.sort((x, y) => y.net - x.net);
    return { players: rows, wagered, returned, bettors };
  }

  function quantile(sorted, q) {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  const THRESHOLDS = [1.05, 1.1, 1.2, 1.5, 2, 3, 5, 10, 20, 50];

  function stats(rounds) {
    const safe = rounds.filter((r) => !r.exploded && r.safe !== null).map((r) => r.safe);
    const sorted = [...safe].sort((a, b) => a - b);
    const crashes = rounds.filter((r) => r.exploded).length;
    const capped = safe.filter((s) => s >= MAX_MULT - 1e-9).length;
    const total = rounds.length;
    const sum = safe.reduce((a, b) => a + b, 0);

    const thresholds = THRESHOLDS.map((t) => {
      const hit = safe.filter((s) => s >= t).length;
      // 理论存活率：P(S>=t)=(1-机毁率)/t（t<=50）
      const theory = Math.min(1, (1 - CRASH_MASS) / t);
      return {
        t,
        measured: total ? (hit + (t <= 1 ? crashes : 0)) / total : null,
        hit,
        n: total,
        theory,
      };
    });

    return {
      total,
      crashes,
      crashRate: total ? crashes / total : null,
      capped,
      cappedRate: total ? capped / total : null,
      meanSafe: safe.length ? sum / safe.length : null,
      medianSafe: quantile(sorted, 0.5),
      p90: quantile(sorted, 0.9),
      minSafe: sorted[0] ?? null,
      maxSafe: sorted[sorted.length - 1] ?? null,
      thresholds,
    };
  }

  /* ------------------------------------------------------------------ *
   * 纯逻辑：socket 帧解析（Engine.IO 文本帧）
   * ------------------------------------------------------------------ */
  function parseSocketFrame(str) {
    if (typeof str !== 'string' || str.length < 3) return null;
    if (str[0] !== '4') return null; // engine.io message
    const start = str.indexOf('[');
    if (start < 0) return null;
    let arr;
    try {
      arr = JSON.parse(str.slice(start));
    } catch {
      return null;
    }
    if (!Array.isArray(arr) || typeof arr[0] !== 'string') return null;
    return { event: arr[0], data: arr[1] };
  }

  /* ------------------------------------------------------------------ *
   * 策略执行器
   * ------------------------------------------------------------------ */
  const STRAT_KEY = 'dsh.sky-journal.strategy.v1';
  const STRAT_DEFAULTS = {
    bet: 1000,
    target: 1.2,      // 开伞倍数
    maxRounds: 20,
    stopLoss: 5000,   // 累计净亏达到即停（0 = 不限）
    stopProfit: 0,    // 累计净赚达到即停（0 = 不限）
    autoBoard: true,  // 新建配置默认自动登机（仍需首次实盘确认）
    autoDeploy: true, // 新建配置默认自动开伞
    leadMs: 0,        // 提前量：抵消点击到服务端的延迟
    backtestMode: true, // 默认回测，绝不静默真下注
  };

  // 影响「资金亏光概率」的参数：任意一个变了都要自动重算
  const RUIN_CFG_KEYS = ['bet', 'target', 'maxRounds'];
  const RUIN_RISK_KEYS = ['percent', 'startBank', 'maxBet', 'ladderAfter', 'ladderFactor'];

  /** 老配置迁移：dryRun=true → 回测模式 + 实盘子开关关闭，绝不静默变真下注 */
  function migrateStrategyCfg(saved) {
    const s = saved && typeof saved === 'object' ? saved : {};
    const hasMode = Object.prototype.hasOwnProperty.call(s, 'backtestMode');
    const out = {
      bet: Math.max(1, Math.floor(Number(s.bet) || STRAT_DEFAULTS.bet)),
      target: Math.min(MAX_MULT, Math.max(1, Number(s.target) || STRAT_DEFAULTS.target)),
      maxRounds: Math.max(1, Math.floor(Number(s.maxRounds) || STRAT_DEFAULTS.maxRounds)),
      stopLoss: Math.max(0, Math.floor(Number(s.stopLoss) || 0)),
      stopProfit: Math.max(0, Math.floor(Number(s.stopProfit) || 0)),
      // 老配置没存过这两个字段 = 当时默认关闭，保持关闭；新配置不走这里（用 STRAT_DEFAULTS）
      autoBoard: typeof s.autoBoard === 'boolean' ? s.autoBoard : false,
      autoDeploy: typeof s.autoDeploy === 'boolean' ? s.autoDeploy : false,
      leadMs: Math.max(0, Math.min(1000, Math.floor(Number(s.leadMs) || 0))),
      backtestMode: hasMode ? s.backtestMode !== false : s.dryRun !== false,
    };
    if (!hasMode && s.dryRun === true) {
      out.autoBoard = false;
      out.autoDeploy = false;
    }
    // 回测模式不再强制清空子开关：老配置保留原值，新配置保留默认值；
    // 真下注仍由 startRunner 的首次确认把关
    return out;
  }

  const runner = {
    running: false,
    cfg: { ...STRAT_DEFAULTS },
    rounds: new Map(),
    sample: null,
    timer: 0,
    stats: { rounds: 0, wins: 0, net: 0, wagered: 0, returned: 0 },
    risk: riskDefaults(),
    lossStreak: 0,
    cooldownLeft: 0,
    seenRounds: 0,
    startedAt: 0,
    daily: { date: '', net: 0 },
    blockNotice: '',
    sessionId: 0,
    liveConfirmed: false,
    ruinEst: null,
    ruinTimer: 0,
    ruinPending: false,
    log: [],
    stopReason: '',
    lastActionAt: 0,
    mode: 'foreground',
    wakeLock: null,
  };

  function loadStrategy() {
    try {
      const raw = localStorage.getItem(STRAT_KEY);
      if (!raw) return;
      const cfg = JSON.parse(raw);
      if (cfg && typeof cfg === 'object') runner.cfg = migrateStrategyCfg(cfg);
    } catch {
      /* ignore */
    }
  }

  function saveStrategy() {
    try {
      localStorage.setItem(STRAT_KEY, JSON.stringify({ ...runner.cfg, dryRun: !!runner.cfg.backtestMode }));
    } catch {
      /* ignore */
    }
  }

  function loadRisk() {
    try {
      const raw = localStorage.getItem(RISK_KEY);
      if (!raw) return;
      const cfg = JSON.parse(raw);
      if (cfg && typeof cfg === 'object') runner.risk = { ...riskDefaults(), ...cfg };
    } catch {
      /* ignore */
    }
  }

  function saveRisk() {
    try {
      localStorage.setItem(RISK_KEY, JSON.stringify(runner.risk));
    } catch {
      /* ignore */
    }
  }

  function loadDaily() {
    try {
      const raw = localStorage.getItem(DAILY_KEY);
      if (raw) {
        const v = JSON.parse(raw);
        if (v && typeof v === 'object') runner.daily = { date: String(v.date || ''), net: asNum(v.net, 0) };
      }
    } catch {
      /* ignore */
    }
    runner.daily = rollDaily(runner.daily, Date.now());
  }

  function saveDaily() {
    try {
      localStorage.setItem(DAILY_KEY, JSON.stringify({ ...runner.daily, updatedAt: Date.now() }));
    } catch {
      /* ignore */
    }
  }

  function addDailyNet(delta) {
    runner.daily = applyDaily(runner.daily, Date.now(), delta);
    saveDaily();
  }

  /** 执行器当前预算余额（起始预算 + 本次会话净额） */
  function runnerBank() {
    return Math.max(0, Math.floor(Number(runner.risk.startBank) || 0) + runner.stats.net);
  }

  /**
   * 执行器 + 资金亏光概率共用的「当前配置」。
   * 基础注额只有一处真值：界面上那个输入框（runner.cfg.bet）；
   * runner.risk 里同名字段是历史遗留，这里统一覆盖掉，避免界面改了值、执行器还用旧值。
   */
  function liveRiskCfg() {
    return normalizeRiskCfg({ ...runner.risk, bet: runner.cfg.bet });
  }

  function runnerBetPlan() {
    return betPlan(liveRiskCfg(), { bank: runnerBank(), lossStreak: runner.lossStreak });
  }

  function runnerBet() {
    return runnerBetPlan().bet;
  }

  function betModeLabel(mode) {
    return mode === 'percent' ? '余额百分比' : mode === 'ladder' ? '连亏阶梯' : '固定金额';
  }

  function stratLog(line, tone) {
    runner.log.unshift({ line, tone: tone || 'n', at: Date.now() });
    if (runner.log.length > 80) runner.log.length = 80;
  }

  /* ---- 和站点 DOM 打交道 ---- */
  function siteButtons() {
    return Array.prototype.slice.call(document.querySelectorAll('button'));
  }

  function boardButtonEl() {
    return siteButtons().find((b) => (b.textContent || '').trim().indexOf('登机') === 0);
  }

  /** 站点的禁用态有三种写法：disabled 属性 / aria-disabled / 样式类 */
  function isDisabledEl(b) {
    if (!b) return false;
    if (b.disabled === true) return true;
    if (b.getAttribute && b.getAttribute('aria-disabled') === 'true') return true;
    return /(^|\s|-)disabled(\s|$)/i.test(String(b.className || ''));
  }

  /** 站点在按钮/押注框附近写的禁用原因，例如「须为 100 的倍数」 */
  function siteDisabledReason(btn, input) {
    const KEY = /须为|必须是|必须|至少|不能|无效|不足|倍数/;
    const roots = [];
    const push = (el) => {
      for (let i = 0; el && i < 3; i++, el = el.parentElement) roots.push(el);
    };
    push(btn);
    push(input);
    const cands = [];
    for (const root of roots) {
      for (const el of [root, ...root.querySelectorAll('*')]) {
        // 只要元素自己的文字，别把相邻按钮的「登机 / 开伞」拼进来
        let own = '';
        for (const n of el.childNodes) if (n.nodeType === 3) own += n.textContent;
        own = own.replace(/\s+/g, ' ').trim();
        if (own && own.length <= 40 && KEY.test(own)) cands.push(own);
      }
    }
    if (!cands.length) return '';
    cands.sort((a, b) => a.length - b.length);
    return cands[0];
  }

  /** 三种状态：missing 找不到 / disabled 在但被禁用 / ready 可点 */
  function boardButtonState() {
    const btn = boardButtonEl();
    if (!btn) return { state: 'missing', btn: null, reason: '' };
    if (isDisabledEl(btn)) return { state: 'disabled', btn, reason: siteDisabledReason(btn, findBetInput()) };
    return { state: 'ready', btn, reason: '' };
  }

  function findBoardButton() {
    const s = boardButtonState();
    return s.state === 'ready' ? s.btn : undefined;
  }

  /** 站点可能把注额格式化成 "1,000"，读值时去掉分隔符 */
  function readBetValue(input) {
    if (!input) return NaN;
    return Number(String(input.value == null ? '' : input.value).replace(/[,\s]/g, ''));
  }

  /** 写注额并回读校验：站点会 format / clamp，写一次不生效就再写一次 */
  function writeBetValue(input, bet) {
    if (!input) return { ok: false, actual: NaN };
    if (readBetValue(input) !== bet) setNativeValue(input, bet);
    if (readBetValue(input) !== bet) setNativeValue(input, bet);
    const actual = readBetValue(input);
    return { ok: actual === bet, actual };
  }

  function findDeployButton() {
    const b = document.querySelector('button.deploy.sky-stage-deploy');
    if (b) return b;
    return siteButtons().find((x) => x.getAttribute('aria-label') === '开伞');
  }

  function findBetInput() {
    return (
      document.querySelector('input[aria-label^="押注"]') ||
      document.querySelector('.sky-pass input[inputmode="numeric"]') ||
      document.querySelector('input[inputmode="numeric"]')
    );
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, String(value));
    else el.value = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** 站点用 li.sky-manifest-row.is-me 标出「我」这一行，据此找到自己在 players 里的条目 */
  function myPlayer(state) {
    const players = state && Array.isArray(state.players) ? state.players : [];
    const li = document.querySelector('li.sky-manifest-row.is-me');
    if (li) {
      const nameEl = li.querySelector('.sky-manifest-name');
      let name = nameEl ? (nameEl.textContent || '').trim() : '';
      name = name.replace(/^你\s*·\s*/, '');
      const hit = players.find((p) => String(p.user && p.user.displayName || '').trim() === name);
      if (hit) return hit;
    }
    return null;
  }

  function boardedInDom(state) {
    // 只认「state 里真的有我」或站点渲染出的已登机票卡；
    // 光有 is-me 的行不够——那一行在结算后也会留着
    if (state && myPlayer(state)) return true;
    return !!document.querySelector('.sky-slot-card.is-ticket');
  }

  /* ---- 每个状态更新调用一次 ---- */
  const GROWTH = 1.13; // 每秒 +13%，和站点一致
  const BOARD_WAIT_MS = 2000; // 进入可登机阶段后固定等 2s 再点登机
  const RETRY_MS = 500; // 找不到按钮时的重试间隔
  const BG_TIMER_MS = 1000; // 后台模式定时器兜底间隔

  /** 纯函数：页面隐藏 → 后台模式（按帧判断），可见 → 前台模式（定时器外推） */
  function modeFromHidden(hidden) {
    return hidden === true ? 'background' : 'foreground';
  }

  /** 纯函数：帧驱动登机——距进入可登机阶段已满等待时间（≥2000ms）才允许点 */
  function boardWaitReady(fromTs, nowTs, wait) {
    const from = asNum(fromTs, 0);
    if (!from) return false;
    return asNum(nowTs, 0) - from >= Math.max(0, asNum(wait, BOARD_WAIT_MS));
  }

  /** 纯函数：帧驱动重试——没有排定重试时间，或已到点 */
  function retryDue(retryAt, nowTs) {
    return !(asNum(retryAt, 0) > asNum(nowTs, 0));
  }

  function roundState(rid, n) {
    let r = runner.rounds.get(rid);
    if (!r) {
      r = { id: rid, n, bet: runner.cfg.bet, boarded: false, boarding: false, deployed: false, depth: null, done: false, warned: false };
      runner.rounds.set(rid, r);
      // 只留最近 12 班，避免长跑内存增长
      if (runner.rounds.size > 12) {
        const first = runner.rounds.keys().next().value;
        runner.rounds.delete(first);
      }
    }
    if (n) r.n = n;
    return r;
  }

  function growMultiplier(m, dtMs) {
    return m * Math.pow(GROWTH, Math.max(0, dtMs) / 1000);
  }

  function predictedMultiplier(state) {
    const sm = runner.sample;
    if (!sm) return null;
    const dt = now() - sm.t;
    if (!(dt >= 0) || dt > 3000) return sm.m; // 时钟异常时不要乱推
    return growMultiplier(sm.m, dt);
  }

  function now() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  function tickStrategy(state, fromTimer) {
    if (!runner.running || !state) return;
    const cfg = runner.cfg;
    const rid = String(state.roundId || '');
    if (!rid) return;
    const r = roundState(rid, state.roundNumber);

    // 记录倍数样本：只在真实状态帧更新，定时器只拿它做外推
    //（如果在 40ms 定时器里也重写样本，时间差会被不断清零，倍数永远停在最后一帧）
    if (!fromTimer && state.phase === 'falling' && Number.isFinite(Number(state.currentMultiplier))) {
      runner.sample = { m: Number(state.currentMultiplier), t: now() };
    }

    if (fromTimer) {
      maybeDeploy(state, r);
      // 登机重试不该依赖下一帧：按钮被禁用/还没出现时，定时器里也要能自己重试
      maybeBoard(state, r);
      return;
    }

    // 结算
    if (state.phase === 'settled' && !r.done) {
      r.done = true;
      const safe = Number.isFinite(state.safeMultiplier) ? state.safeMultiplier : null;
      const me = myPlayer(state);
      const mine = r.boarded || !!me;
      const bet = r.bet || (me && Number(me.bet)) || runner.cfg.bet;
      const depth =
        me && Number.isFinite(me.deployedMultiplier)
          ? me.deployedMultiplier
          : Number.isFinite(r.depth)
            ? r.depth
            : null;
      const wasCooling = runner.cooldownLeft > 0;
      let won = false;
      let payout = 0;
      let net = 0;

      if (mine) {
        if (state.planeExploded === true || safe === null) {
          net = -bet;
          stratLog(`#${r.n} 机毁 · −${fmtInt(bet)}`, 'dn');
        } else if (depth === null) {
          net = -bet;
          stratLog(`#${r.n} 押 ${fmtInt(bet)} 没开伞 · 输 −${fmtInt(bet)}`, 'dn');
        } else {
          won = depth <= safe;
          payout = won ? payoutOf(bet, depth) : 0;
          net = payout - bet;
          stratLog(
            `#${r.n} 开伞 ×${depth.toFixed(2)} / 安全线 ×${safe.toFixed(2)} → ${won ? '赢' : '输'} ${
              won ? '+' + fmtInt(net) : '−' + fmtInt(bet)
            }`,
            won ? 'up' : 'dn'
          );
          // 实测开伞点与目标的偏差 → 换算成毫秒，提示把提前量调到多少
          if (cfg.target > 1) {
            const driftMs = (Math.log(depth / cfg.target) / Math.log(GROWTH)) * 1000;
            // 只把 80–600ms 视为延迟抖动；更大偏差通常是手动开伞/没点中，不该拿来调参
            if (Math.abs(driftMs) > 80 && Math.abs(driftMs) < 600) {
              const suggest = Math.min(600, Math.max(0, Math.round((Number(cfg.leadMs) || 0) + driftMs)));
              stratLog(
                `实测比目标${driftMs > 0 ? '晚' : '早'} ~${Math.abs(Math.round(driftMs))}ms，提前量可设 ${suggest}ms`,
                'n'
              );
            }
          }
        }
        runner.stats.rounds++;
        runner.stats.wagered += bet;
        runner.stats.returned += payout;
        runner.stats.net += net;
        if (won) runner.stats.wins++;
        // 连输计数统一由 cooldownTick 推进（下面「冷却按已结算班推进」那段），这里不再手改
        // live 执行器才会走到这里；回测不会启动执行器
        addDailyNet(net);
        runner.seenRounds++;
      } else if (!wasCooling) {
        stratLog(`#${r.n} 本班没押（跳过）`, 'n');
      }

      // 冷却按「已结算的班」推进；冷却期不登机，但班数照跑。
      // 连输计数由 cooldownTick 统一推进：进入冷却时归零，冷却结束后要重新数满 N 班才会再冷却。
      const ct = cooldownTick(runner.risk, {
        cooldownLeft: runner.cooldownLeft,
        lossStreak: runner.lossStreak,
        wasCooling,
        won,
      });
      if (wasCooling) {
        runner.cooldownLeft = ct.cooldownLeft;
        if (!mine) {
          runner.seenRounds++;
          stratLog(`#${r.n} 冷却中，本班不登机（剩 ${runner.cooldownLeft} 班）`, 'n');
        }
      } else if (mine) {
        runner.lossStreak = ct.lossStreak;
        runner.cooldownLeft = ct.cooldownLeft;
        if (ct.cooldownLeft > 0) {
          runner.lossStreak = 0;
          stratLog(`连亏 ${ct.maxStreak} 班，强制冷却 ${ct.cooldownLeft} 班（连输计数归零）`, 'dn');
        }
      }

      checkStop();
      scheduleRender(true);
      return;
    }

    maybeBoard(state, r);

    // 手动登机也算
    if (!r.boarded && state.phase !== 'betting' && myPlayer(state)) r.boarded = true;
    maybeDeploy(state, r);
  }

  /** 自动登机：socket 帧和 40ms 定时器都会调，找不到/被禁用时能自己按间隔重试 */
  function maybeBoard(state, r) {
    if (state.phase !== 'betting') return;
    if (!runner.cfg.autoBoard || r.boarded || r.boarding || runner.cooldownLeft > 0) return;
    // 重试也是帧驱动：有帧（或兜底定时器）才检查，到点才重试
    if (!retryDue(r.boardRetryAt, Date.now())) return;
    if (boardedInDom(state)) {
      r.boarded = true;
      return;
    }
    const left = (Number(state.phaseEndsAt) || 0) - (Number(state.serverNow) || Date.now());
        if (left > BOARD_WAIT_MS) {
          // 帧驱动等待：记录进入可登机阶段的时间，之后每帧检查「已过 ≥2000ms」再点
          if (!r.boardWaitFrom) {
            r.boardWaitFrom = Date.now();
            return;
          }
          if (!boardWaitReady(r.boardWaitFrom, Date.now())) return;
          const plan = runnerBetPlan();
          const bet = plan.bet;
          if (runnerBank() < bet) {
            stopRunner(`预算不足：余额 ${fmtInt(runnerBank())} < 单注 ${fmtInt(bet)}`);
            return;
          }
          const input = findBetInput();
          if (!input) {
            r.boardRetryAt = Date.now() + RETRY_MS;
            stratLog(`#${r.n} 找不到押注框，${RETRY_MS}ms 后重试`, 'dn');
            return;
          }
          // 先看按钮状态，再写值：站点是因为「注额不合法」才禁用的，要把它自己的原因记下来
          const bs = boardButtonState();
          if (bs.state === 'missing') {
            r.boardRetryAt = Date.now() + RETRY_MS;
            stratLog(`#${r.n} 找不到登机按钮，${RETRY_MS}ms 后重试`, 'dn');
            return;
          }
          const wrote = writeBetValue(input, bet);
          if (bs.state === 'disabled') {
            // 把对齐后的注额写进去（站点会自己解除禁用），同时别把「禁用」误报成「找不到」
            r.boardRetryAt = Date.now() + RETRY_MS;
            stratLog(
              `#${r.n} 登机按钮被禁用${bs.reason ? `：${bs.reason}` : ''}（注额 ${fmtInt(bet)}${
                wrote.ok ? '，已写入押注框' : ''
              }），${RETRY_MS}ms 后重试`,
              'dn'
            );
            return;
          }
          if (!wrote.ok) {
            r.boardRetryAt = Date.now() + RETRY_MS;
            stratLog(
              `#${r.n} 押注框写不进 ${fmtInt(bet)}（站点显示 ${fmtInt(wrote.actual)}），${RETRY_MS}ms 后重试`,
              'dn'
            );
            return;
          }
          r.boarding = true; // 点击期间挡住重复帧（本帧同步执行，下一帧前复位）
          try {
            // 点击前再校验一次：值可能被站点 format / clamp，按钮也可能刚被禁用
            const bs2 = boardButtonState();
            const input2 = findBetInput() || input;
            if (readBetValue(input2) !== bet) {
              const fix = writeBetValue(input2, bet);
              if (!fix.ok) {
                r.boarding = false;
                r.boardRetryAt = Date.now() + RETRY_MS;
                stratLog(
                  `#${r.n} 点击前押注框变成 ${fmtInt(fix.actual)}（目标 ${fmtInt(bet)}），${RETRY_MS}ms 后重试`,
                  'dn'
                );
                return;
              }
            }
            if (bs2.state === 'disabled') {
              r.boarding = false;
              r.boardRetryAt = Date.now() + RETRY_MS;
              stratLog(
                `#${r.n} 登机按钮被禁用${bs2.reason ? `：${bs2.reason}` : ''}，${RETRY_MS}ms 后重试`,
                'dn'
              );
              return;
            }
            const b2 = bs2.state === 'ready' ? bs2.btn : null;
            if (b2) {
              b2.click();
              r.boarded = true;
              r.bet = bet;
              r.boardedAt = Date.now();
              stratLog(
                `#${r.n} 实际下注 ${fmtInt(bet)}${
                  plan.aligned ? `（已按 100 对齐，原算 ${fmtInt(plan.raw)}）` : ''
                }`,
                'n'
              );
              // 点击后等一拍再确认一次；不重复点同一个按钮
              const sid = runner.sessionId;
              setTimeout(() => {
                if (!runner.running || sid !== runner.sessionId || r.done) return;
                if (!boardedInDom(state)) stratLog(`#${r.n} 登机点击已发出，等状态确认`, 'n');
              }, 500);
            } else if (boardedInDom(state)) {
              r.boarded = true;
              r.bet = bet;
              stratLog(`#${r.n} 已登机（页面状态确认）`, 'n');
            } else {
              r.boarding = false;
              r.boardRetryAt = Date.now() + RETRY_MS;
              stratLog(`#${r.n} 登机按钮还没出现，${RETRY_MS}ms 后重试`, 'dn');
            }
          } finally {
            r.boarding = false;
            scheduleRender(true);
          }
    }

  }

  function maybeDeploy(state, r) {
    const cfg = runner.cfg;
    if (!cfg.autoDeploy || r.deployed || r.done) return;
    if (state.phase !== 'falling') return;
    if (!r.boarded) return;
    if (r.deployRetryAt && Date.now() < r.deployRetryAt) return;

    const predicted = predictedMultiplier(state);
    if (predicted === null) return;
    // 提前量：把判定阈值往回推，抵消点击到服务端之间的延迟
    const lead = Math.max(0, Number(cfg.leadMs) || 0);
    const threshold = cfg.target * Math.pow(GROWTH, -lead / 1000);
    if (predicted < threshold) return;

    const btn = findDeployButton();
    if (!btn) {
      r.deployRetryAt = Date.now() + RETRY_MS;
      if (!r.warned) {
        r.warned = true;
        stratLog(`#${r.n} 开伞按钮还没出现，${RETRY_MS}ms 后重试`, 'n');
      }
      return;
    }
    btn.click();
    r.deployed = true;
    r.depth = predicted;
    r.deployedAt = Date.now();
    stratLog(`#${r.n} 开伞 ×${predicted.toFixed(2)}（目标 ×${cfg.target}）`, 'n');
    // 点击后等一拍确认状态；无论确认与否都不重复点
    const sid = runner.sessionId;
    setTimeout(() => {
      if (!runner.running || sid !== runner.sessionId || r.done) return;
      if (state.current && state.current.phase === 'falling' && findDeployButton()) {
        stratLog(`#${r.n} 开伞点击已发出，等结算确认`, 'n');
      }
    }, 500);
    scheduleRender(true);
  }

  function checkStop() {
    const cfg = runner.cfg;
    const st = runner.stats;
    if (cfg.maxRounds > 0 && runner.seenRounds >= cfg.maxRounds) return stopRunner(`跑满 ${cfg.maxRounds} 班`);
    if (cfg.stopLoss > 0 && st.net <= -cfg.stopLoss) return stopRunner(`触发止损 ${fmtInt(-cfg.stopLoss)}`);
    if (cfg.stopProfit > 0 && st.net >= cfg.stopProfit) return stopRunner(`触发止盈 ${fmtInt(cfg.stopProfit)}`);
    if (dailyLimitHit(runner.risk, runner.daily.net))
      return stopRunner(`触发单日止损 ${fmtInt(runner.risk.dailyLossLimit)}（今日净额 ${signed(runner.daily.net)}）`);
    if (sessionExpired(runner.risk, runner.startedAt, Date.now()))
      return stopRunner(`会话超时 ${runner.risk.sessionMinutes} 分钟`);
  }

  /** 被风控拒绝启动：不进入 running，给出显式提示（不是静默点不动） */
  function blockStart(reason) {
    runner.running = false;
    runner.blockNotice = reason;
    stratLog(`无法开始：${reason}`, 'dn');
    scheduleRender(true);
  }

  function startRunner() {
    if (runner.cfg.backtestMode) return blockStart('回测模式不会启动实盘执行器，请先取消「回测模式」');
    const rk = liveRiskCfg();
    runner.blockNotice = '';
    runner.daily = rollDaily(runner.daily, Date.now());
    saveDaily();

    // 阶梯：没设单注上限是真错误，直接拦；概率没算完就在启动前自动补算一次，不拦启动
    const blocked = ladderBlocked(rk);
    if (blocked) return blockStart(blocked);
    if (rk.betMode === 'ladder' && !ruinFresh()) computeRuin({ auto: true });
    if (dailyLimitHit(rk, runner.daily.net)) {
      return blockStart(
        `今日已亏 ${signed(runner.daily.net)}，达到单日上限 ${fmtInt(runner.risk.dailyLossLimit)}，拒绝启动（明日自动重置）`
      );
    }

    if (!runner.liveConfirmed) {
      const ok =
        typeof window !== 'undefined' && typeof window.confirm === 'function'
          ? window.confirm('实盘模式：这是真实下注。脚本会替你点站点「登机 / 开伞」，可能造成资金损失。确认继续？')
          : false;
      if (!ok) return blockStart('已取消真实下注确认');
      runner.liveConfirmed = true;
    }

    runner.running = true;
    runner.sessionId++;
    runner.stopReason = '';
    runner.rounds = new Map();
    runner.sample = null;
    runner.stats = { rounds: 0, wins: 0, net: 0, wagered: 0, returned: 0 };
    runner.lossStreak = 0;
    runner.cooldownLeft = 0;
    runner.seenRounds = 0;
    runner.startedAt = Date.now();
    runner.log = [];
    saveStrategy();
    stratLog(
      `开始运行 · ${betModeLabel(rk.betMode)} · 预算 ${fmtInt(rk.startBank)} · 目标 ×${runner.cfg.target} · 最多 ${runner.cfg.maxRounds} 班`
    );
    if (rk.betMode === 'ladder' && runner.ruinEst) {
      const est = runner.ruinEst;
      const h = est.result.historical;
      const t = est.result.theory;
      stratLog(
        `阶梯资金亏光概率（${est.result.sims} 次 × ${est.result.horizon} 班）：历史 ${h ? pct(h.prob) : '—'} / 理论 ${pct(t.prob)}`,
        'n'
      );
    }
    if (!runner.cfg.autoBoard && !runner.cfg.autoDeploy) stratLog('自动登机/开伞都关着：本次不会点任何站点按钮', 'n');
    syncRunnerTimer();
    scheduleRender(true);
  }

  /**
   * 执行器定时器：前台 40ms 外推抓开伞；后台 1000ms 只做兜底。
   * 精度来源是 socket 帧（后台也会照常推送），定时器只在帧间隙补。
   */
  function syncRunnerTimer() {
    if (runner.timer) {
      clearInterval(runner.timer);
      runner.timer = 0;
    }
    if (!runner.running) return;
    const gap = runner.mode === 'background' ? BG_TIMER_MS : 40;
    runner.timer = setInterval(() => {
      try {
        if (!runner.running) return;
        if (sessionExpired(runner.risk, runner.startedAt, Date.now())) {
          stopRunner(`会话超时 ${runner.risk.sessionMinutes} 分钟`);
          return;
        }
        if (state.current) tickStrategy(state.current, true);
      } catch {
        /* ignore */
      }
    }, gap);
  }

  /** Screen Wake Lock 防锁屏：可见时请求；不支持 / 被拒绝一律静默忽略 */
  async function requestWakeLock() {
    try {
      if (typeof navigator === 'undefined' || !navigator.wakeLock) return;
      if (document.visibilityState !== 'visible') return;
      runner.wakeLock = await navigator.wakeLock.request('screen');
    } catch {
      /* ignore */
    }
  }

  /** 前台 ↔ 后台自动切换（Page Visibility API），不提供用户开关 */
  function applyRunnerMode() {
    const m = modeFromHidden(typeof document !== 'undefined' && document.hidden);
    if (runner.mode === m) return;
    runner.mode = m;
    if (runner.running) {
      stratLog(
        m === 'background'
          ? '已切到后台模式：开伞按帧判断，定时器降为 1s 兜底'
          : '已切回前台模式：恢复 40ms 定时器外推',
        'n'
      );
    }
    syncRunnerTimer();
    if (m === 'background') {
      runner.wakeLock = null; // 浏览器在页面隐藏时自动释放
    } else {
      void requestWakeLock();
    }
    scheduleRender(false);
  }

  /** 站点上可点击的登机 / 开伞按钮位置 */
  function siteControlRects() {
    const seen = new Set();
    const out = [];
    const add = (el) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) out.push(r);
    };
    add(findBoardButton());
    add(findDeployButton());
    for (const b of siteButtons()) {
      const t = (b.textContent || '').trim();
      if (t.indexOf('登机') === 0) add(b);
    }
    return out;
  }

  function rectHit(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }

  /**
   * 浮窗面板如果盖住站点「登机 / 开伞」按钮，手动点击会被面板吃掉
   *（脚本的 .click() 不受遮挡，所以自动跑正常、手动点不了）。
   * 把面板抬到按钮上方，保持可见和可操作；实在放不下就收起到小圆钮。
   */
  function avoidSiteControls() {
    if (state.docked || state.collapsed) return false;
    const core = CORE.right;
    if (!core) return false;
    const pr = core.panel.getBoundingClientRect();
    if (!pr.width || !pr.height) return false;
    const hits = siteControlRects().filter((r) => rectHit(pr, r));
    if (!hits.length) return false;
    const top = Math.min(...hits.map((r) => r.top));
    const bottomPx = Math.max(18, Math.round(window.innerHeight - top + 8));
    const maxH = Math.round(window.innerHeight - bottomPx - 18);
    if (maxH < 220) {
      state.collapsed = true;
      core.fab.textContent = runner.stopReason ? '✈ 已停止 · 展开' : '✈ 航班记录';
      return true;
    }
    state.floatAvoid = { bottom: bottomPx, maxH };
    core.panel.style.position = '';
    core.panel.style.left = '';
    core.panel.style.top = '';
    core.panel.style.right = '';
    core.panel.style.bottom = '';
    core.wrap.style.top = 'auto';
    core.wrap.style.bottom = `${bottomPx}px`;
    core.panel.style.maxHeight = `${maxH}px`;
    return true;
  }

  function stopRunner(reason) {
    if (!runner.running) return;
    runner.running = false;
    runner.sessionId++; // 让上一会话还在途的 60ms 登机回调失效
    if (runner.timer) {
      clearInterval(runner.timer);
      runner.timer = 0;
    }
    runner.stopReason = reason || '手动停止';
    stratLog(`停止：${runner.stopReason}`, 'dn');
    if (avoidSiteControls()) stratLog('面板已上移，避免挡住站点按钮（可手动拖回）', 'n');
    scheduleRender(true);
  }

  /* ------------------------------------------------------------------ *
   * 回放回测：拿已记录的班次离线重放任意参数，不产生任何真实操作
   * 纯函数，只读传入的 rounds；不点站点按钮、不发请求、不写 localStorage
   * ------------------------------------------------------------------ */
  const RISK_KEY = 'dsh.sky-journal.risk.v1'; // 注额模型 + 风控（新配置只写这个键）
  const DAILY_KEY = 'dsh.sky-journal.daily.v1'; // 当日累计净额（跨会话）

  const asNum = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  const asPos = (v, fallback) => {
    const n = asNum(v, fallback);
    return n > 0 ? n : fallback;
  };
  const asNonNeg = (v) => Math.max(0, Math.floor(asNum(v, 0)));

  /** 固定 / 百分比 / 阶梯 三种注额模型共用的默认值 */
  function betDefaults() {
    return {
      betMode: 'fixed',   // fixed | percent | ladder
      bet: 1000,          // 固定注额，也是阶梯的基础注额
      percent: 5,         // 余额百分比
      startBank: 10000,   // 策略预算（执行器的虚拟余额起点）
      maxBet: 10000,      // 单注上限（0 = 不限；阶梯必须 > 0）
      minBet: 100,        // 站点最低 100
      ladderAfter: 3,     // 连亏多少班后开始加注
      ladderFactor: 2,    // 每多连亏 1 班再乘多少
    };
  }

  function btDefaults() {
    return {
      ...betDefaults(),
      target: 1.2,       // 目标开伞倍数
      maxRounds: 100,    // 最多回放班数（0 = 不限）
      stopLoss: 0,       // 累计净亏达到即停（0 = 不限）
      stopProfit: 0,     // 累计净赚达到即停（0 = 不限）
    };
  }

  /** 执行器的注额 + 风控配置 */
  function riskDefaults() {
    return {
      ...betDefaults(),
      dailyLossLimit: 0,   // 单日最大亏损（0 = 不限）
      cooldownAfter: 0,    // 连亏 N 班触发冷却（0 = 关）
      cooldownRounds: 0,   // 冷却 M 班（0 = 关）
      sessionMinutes: 0,   // 单次会话时长上限（0 = 不限）
    };
  }

  /** 注额模型的公共归一化 */
  function normalizeBetCfg(cfg) {
    const d = betDefaults();
    const s = cfg && typeof cfg === 'object' ? { ...d, ...cfg } : d;
    return {
      betMode: s.betMode === 'percent' || s.betMode === 'ladder' ? s.betMode : 'fixed',
      bet: Math.max(1, Math.floor(asPos(s.bet, d.bet))),
      percent: Math.min(100, Math.max(0.01, asPos(s.percent, d.percent))),
      startBank: Math.max(1, Math.floor(asPos(s.startBank, d.startBank))),
      maxBet: asNonNeg(s.maxBet),
      minBet: Math.max(1, Math.floor(asPos(s.minBet, d.minBet))),
      ladderAfter: Math.max(1, Math.floor(asPos(s.ladderAfter, d.ladderAfter))),
      ladderFactor: Math.min(10, Math.max(1.01, asNum(s.ladderFactor, d.ladderFactor))),
    };
  }

  /** 把外部输入夹到合理范围；任何情况下都不返回负数资金 / 负注额 */
  function normalizeBtCfg(cfg) {
    const b = normalizeBetCfg(cfg);
    const src = cfg && typeof cfg === 'object' ? cfg : {};
    return {
      ...b,
      target: Math.min(MAX_MULT, Math.max(1, asPos(src.target, 1.2))),
      maxRounds: Math.max(0, Math.floor(asNum(src.maxRounds, 100))), // 0 = 不限
      stopLoss: asNonNeg(src.stopLoss),
      stopProfit: asNonNeg(src.stopProfit),
      // 风控是策略的一部分：回测和实盘同一套规则
      cooldownAfter: asNonNeg(src.cooldownAfter),
      cooldownRounds: asNonNeg(src.cooldownRounds),
      dailyLossLimit: asNonNeg(src.dailyLossLimit),
      sessionMinutes: asNonNeg(src.sessionMinutes),
    };
  }

  /** 纪元毫秒 → 本地日历日 key（和 dayKey 同口径） */
  function localDayKey(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  function normalizeRiskCfg(cfg) {
    const b = normalizeBetCfg(cfg);
    const src = cfg && typeof cfg === 'object' ? cfg : {};
    return {
      ...b,
      dailyLossLimit: asNonNeg(src.dailyLossLimit),
      cooldownAfter: asNonNeg(src.cooldownAfter),
      cooldownRounds: asNonNeg(src.cooldownRounds),
      sessionMinutes: asNonNeg(src.sessionMinutes),
    };
  }

  /**
   * 纯函数：当前该押多少。执行器和回放共用同一套逻辑。
   * ctx: { bank, lossStreak }
   * 阶梯：连亏 N 班起，每多连亏 1 班再 ×factor；赢一次 lossStreak 归零即回落。
   */
  const BET_LOT = 100; // 站点只收 100 的倍数：非整百会直接把「登机」按钮置灰

  /** 纯函数：把注额对齐到整百，最小 100（向下取整，绝不超过原值） */
  function alignBet(x) {
    const n = Math.floor(asNum(x, 0) / BET_LOT) * BET_LOT;
    return Math.max(BET_LOT, n);
  }

  /**
   * 纯函数：算出「原始注额」和「实际下注」。raw 是模型原值，bet 是对齐后的值；
   * aligned=true 表示发生过整百对齐（150 → 100），日志只在此时提示一句。
   */
  function betPlan(cfg, ctx) {
    const d = betDefaults();
    const c = cfg && typeof cfg === 'object' ? { ...d, ...cfg } : d;
    const bank = Math.max(0, Math.floor(asNum(ctx && ctx.bank, 0)));
    const streak = Math.max(0, Math.floor(asNum(ctx && ctx.lossStreak, 0)));
    const minBet = Math.max(1, Math.floor(asNum(c.minBet, d.minBet)));
    const maxBet = Math.max(0, Math.floor(asNum(c.maxBet, 0)));
    let bet;
    if (c.betMode === 'percent') {
      bet = Math.floor((bank * Math.min(100, Math.max(0, asNum(c.percent, 0)))) / 100);
    } else if (c.betMode === 'ladder') {
      const base = Math.max(1, Math.floor(asNum(c.bet, 1)));
      const after = Math.max(1, Math.floor(asNum(c.ladderAfter, d.ladderAfter)));
      const factor = Math.min(10, Math.max(1.01, asNum(c.ladderFactor, d.ladderFactor)));
      const level = Math.max(0, streak - after + 1);
      bet = Math.floor(base * Math.pow(factor, Math.min(level, 60)));
    } else {
      bet = Math.max(1, Math.floor(asNum(c.bet, 1)));
    }
    const raw = Math.max(1, Math.floor(bet));
    if (bet < minBet) bet = minBet;
    const beforeLot = bet;
    bet = alignBet(bet);
    const aligned = bet !== beforeLot;
    // 上限也按整百向下取；这样既守上限，也不会写出站点不接受的零头
    if (maxBet > 0 && bet > maxBet) bet = alignBet(maxBet);
    return { raw, bet, aligned };
  }

  function betSize(cfg, ctx) {
    return betPlan(cfg, ctx).bet;
  }

  /** 纯函数：一班的冷却状态推进。wasCooling=该班是否处于冷却期 */
  /**
   * 纯函数：一班的「连输计数 + 冷却」推进，实盘执行器与回测共用这一处，不复制逻辑。
   * 语义：连输 N 班 → 冷却 M 班 → 连输计数归零，重新开始数。
   *   ctx: { cooldownLeft, lossStreak, wasCooling, won }
   *   → { cooldownLeft, lossStreak, maxStreak }
   * - 冷却班：不下注、班数照计，冷却剩数递减，连输计数不变
   * - 非冷却班：赢 → 计数归零；输 → 计数 +1
   * - 计数达到 N 且 M>0 → 进入冷却 M 班，同时把计数归零（否则会「每输一班就冷却」刷成 streak=8）
   * - maxStreak 是清零前的真实连输长度，供统计「最长连输」用，不因清零而失真
   */
  function cooldownTick(cfg, ctx) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    const x = ctx && typeof ctx === 'object' ? ctx : {};
    const after = Math.max(0, Math.floor(asNum(c.cooldownAfter, 0)));
    const rounds = Math.max(0, Math.floor(asNum(c.cooldownRounds, 0)));
    const left = Math.max(0, Math.floor(asNum(x.cooldownLeft, 0)));
    const streak = Math.max(0, Math.floor(asNum(x.lossStreak, 0)));
    if (x.wasCooling) {
      return { cooldownLeft: left > 0 ? left - 1 : 0, lossStreak: streak, maxStreak: streak };
    }
    const next = x.won ? 0 : streak + 1;
    if (after > 0 && rounds > 0 && next >= after) {
      return { cooldownLeft: rounds, lossStreak: 0, maxStreak: next };
    }
    return { cooldownLeft: 0, lossStreak: next, maxStreak: next };
  }

  /** 纯函数：本地日历日（按运行机器的时区） */
  function dayKey(ts) {
    const d = new Date(asNum(ts, Date.now()));
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  /** 纯函数：跨日就归零 */
  function rollDaily(rec, ts) {
    const date = dayKey(ts);
    const net = rec && rec.date === date ? asNum(rec.net, 0) : 0;
    return { date, net };
  }

  function applyDaily(rec, ts, delta) {
    const r = rollDaily(rec, ts);
    return { date: r.date, net: r.net + asNum(delta, 0) };
  }

  function dailyLimitHit(cfg, dailyNet) {
    const limit = Math.max(0, asNum(cfg && cfg.dailyLossLimit, 0));
    if (!limit) return false;
    return asNum(dailyNet, 0) <= -limit;
  }

  function sessionExpired(cfg, startedAt, nowTs) {
    const mins = Math.max(0, asNum(cfg && cfg.sessionMinutes, 0));
    if (!mins) return false;
    return asNum(nowTs, 0) - asNum(startedAt, 0) >= mins * 60000;
  }

  /** 纯函数：阶梯没设单注上限就不许跑 */
  function ladderBlocked(cfg) {
    if (!cfg || cfg.betMode !== 'ladder') return null;
    if (!(asNum(cfg.maxBet, 0) > 0)) return '阶梯必须设置单注上限';
    return null;
  }

  /**
   * rounds: 已记录班次（需要 safe / exploded）
   * cfg:   见 btDefaults()
   * 返回逐班明细 + 汇总。纯函数：不读 localStorage、不碰 DOM。
   */
  /**
   * 纯函数：按实盘同一套规则逐班回放。
   * 风控：止损 / 止盈 / 最多班数 / 连输冷却 / 单日亏损上限 / 会话时长。
   * 单日上限和会话时长依赖班次时间戳（r.at）；没有时间戳时明确降级，并用 riskNotice 说明。
   */
  function playthrough(rounds, cfg) {
    const c = normalizeBtCfg(cfg);
    const src = Array.isArray(rounds) ? rounds : [];
    const rows = [];
    let bank = c.startBank;
    let peak = bank;
    let maxDrawdown = 0;
    let maxDrawdownPct = 0;
    let streak = 0;
    let maxLossStreak = 0;
    let cooldownLeft = 0;
    let wins = 0;
    let wagered = 0;
    let returned = 0;
    let ruined = false;
    let ruinedAt = null;
    let stopReason = '';
    let dayKeyNow = '';
    let dayNet = 0;
    let startedAt = null;
    const skippedRisk = [];

    // 没有时间戳的记录：单日上限 / 会话时长无法模拟，先记下来
    const needTs = c.dailyLossLimit > 0 || c.sessionMinutes > 0;
    if (needTs && !src.some((r) => r && Number(r.at) > 0)) {
      if (c.dailyLossLimit > 0) skippedRisk.push('dailyLossLimit');
      if (c.sessionMinutes > 0) skippedRisk.push('sessionMinutes');
    }

    const fmtStop = (n, text) => `第 ${n} 班${text}`;

    for (let i = 0; i < src.length && (c.maxRounds === 0 || rows.length < c.maxRounds); i++) {
      const r = src[i] || {};
      const at = Number(r.at) || 0;
      const roundNo = Number(r.n) || i + 1;

      // 会话时长：首班到当前班
      if (startedAt == null && at > 0) startedAt = at;
      if (!skippedRisk.includes('sessionMinutes') && sessionExpired(c, startedAt, at)) {
        stopReason = fmtStop(roundNo, `前触发会话时长上限 ${c.sessionMinutes} 分钟`);
        break;
      }

      // 单日上限：跨日归零；触线停止（与实盘 startRunner 的拦截一致）
      if (!skippedRisk.includes('dailyLossLimit')) {
        const k = at > 0 ? localDayKey(at) : dayKeyNow;
        if (k !== dayKeyNow) {
          dayKeyNow = k;
          dayNet = 0;
        }
        if (dailyLimitHit(c, dayNet)) {
          stopReason = fmtStop(roundNo, `前触发单日亏损上限 ${fmtInt(c.dailyLossLimit)}（当日净额 ${signed(dayNet)}）`);
          break;
        }
      }

      const cooling = cooldownLeft > 0;
      const safeNum = Number(r.safe);
      const exploded = r.exploded === true || !Number.isFinite(safeNum);
      const safe = exploded ? null : safeNum;
      const won = !exploded && safe >= c.target;

      if (cooling) {
        // 冷却班：不下注，班数照计，连输计数不变
        cooldownLeft = cooldownTick(c, { cooldownLeft, wasCooling: true }).cooldownLeft;
        rows.push({
          i,
          n: roundNo,
          at,
          safe,
          exploded,
          bet: 0,
          won: null,
          payout: 0,
          net: 0,
          bank,
          cumNet: bank - c.startBank,
          cooling: true,
        });
        if (cooldownLeft === 0 && c.maxRounds === 0) {
          /* 不限班数时继续 */
        }
        continue;
      }

      const bet = betSize(c, { bank, lossStreak: streak });
      if (bank < bet) {
        ruined = true;
        ruinedAt = i;
        stopReason = fmtStop(roundNo, `资金亏光：余额 ${Math.floor(bank)} 不够单注 ${bet}`);
        break;
      }
      const payout = won ? payoutOf(bet, c.target) : 0;
      const net = payout - bet;
      bank += net;
      wagered += bet;
      returned += payout;
      dayNet += net;
      if (won) wins++;
      if (bank > peak) peak = bank;
      const dd = peak - bank;
      if (dd > maxDrawdown) {
        maxDrawdown = dd;
        maxDrawdownPct = peak > 0 ? dd / peak : 0;
      }
      rows.push({
        i,
        n: roundNo,
        at,
        safe,
        exploded,
        bet,
        won,
        payout,
        net,
        bank,
        cumNet: bank - c.startBank,
        cooling: false,
      });

      // 连输计数 + 冷却：与实盘同一个纯函数（进入冷却时计数归零，冷却结束后重新数）
      const ct = cooldownTick(c, { lossStreak: streak, wasCooling: false, won });
      streak = ct.lossStreak;
      cooldownLeft = ct.cooldownLeft;
      if (ct.maxStreak > maxLossStreak) maxLossStreak = ct.maxStreak;

      if (c.stopLoss > 0 && bank - c.startBank <= -c.stopLoss) {
        stopReason = fmtStop(roundNo, `触发止损 ${fmtInt(c.stopLoss)}`);
        break;
      }
      if (c.stopProfit > 0 && bank - c.startBank >= c.stopProfit) {
        stopReason = fmtStop(roundNo, `触发止盈 ${fmtInt(c.stopProfit)}`);
        break;
      }
      if (!skippedRisk.includes('dailyLossLimit') && dailyLimitHit(c, dayNet)) {
        stopReason = fmtStop(roundNo, `触发单日亏损上限 ${fmtInt(c.dailyLossLimit)}（当日净额 ${signed(dayNet)}）`);
        break;
      }
    }

    if (!stopReason && c.maxRounds > 0 && rows.length >= c.maxRounds) stopReason = `跑满 ${c.maxRounds} 班`;
    const lowSample = rows.length < 10;
    const riskNotice = skippedRisk.length
      ? `班次记录没有时间戳，本次回测未模拟：${skippedRisk
          .map((k) => (k === 'dailyLossLimit' ? '单日亏损上限' : '会话时长上限'))
          .join('、')}（其余规则已生效）`
      : '';
    return {
      cfg: c,
      available: src.length,
      rows,
      rounds: rows.length,
      wins,
      losses: rows.length - wins - rows.filter((x) => x.cooling).length,
      finalBank: bank,
      finalNet: bank - c.startBank,
      maxDrawdown,
      maxDrawdownPct,
      maxLossStreak,
      wagered,
      returned,
      actualRtp: wagered > 0 ? returned / wagered : null,
      theoryRtp: THEORY_RTP,
      ruined,
      ruinedAt,
      stopReason,
      stopRound: stopReason && !/^跑满/.test(stopReason) ? (rows[rows.length - 1] || {}).n || null : null,
      coolingRounds: rows.filter((x) => x.cooling).length,
      skippedRisk,
      riskNotice,
      sourceExhausted: !ruined && stopReason === '',
      lowSample,
      sampleWarning: lowSample ? `样本不足：本次只回放了 ${rows.length} 班（<10），结果波动很大，仅供参考` : null,
    };
  }

  /** 纯函数：概览图取最近 N 班 */
  function chartWindow(rounds, n) {
    const arr = Array.isArray(rounds) ? rounds : [];
    const lim = CHART_WINDOWS.includes(Number(n)) ? Number(n) : 60;
    return arr.length > lim ? arr.slice(-lim) : arr.slice();
  }

  /** 纯函数：按净额绝对值挑「最突出」的 N 名（赢最多/输最多都算） */
  function topByAbsNet(players, n) {
    const arr = Array.isArray(players) ? players.slice() : [];
    const lim = Math.max(1, Math.floor(asNum(n, 5)));
    arr.sort((a, b) => {
      const an = asNum(a && a.net, 0);
      const bn = asNum(b && b.net, 0);
      return Math.abs(bn) - Math.abs(an) || bn - an;
    });
    return arr.slice(0, lim);
  }

  function mulberry32(seed) {
    let a = (Number(seed) || 1) >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * 纯函数：按某套注额配置估算「资金亏光」概率。
   * 口径：多次抽样（历史重抽 + 理论分布），应用当前风控规则（冷却 / 单日上限 / 会话时长），
   * 不含止损止盈；只统计亏光的样本算「平均撑到第几班」。
   */
  function ruinEstimate(rounds, cfg, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const sims = Math.max(1, Math.min(5000, Math.floor(asNum(o.sims, 300))));
    const seed = Math.floor(asNum(o.seed, 20261202));
    // 口径：应用当前风控（冷却 / 单日上限 / 会话时长），只去掉止损止盈——
    // 否则「止损」会先于资金亏光触发，把真正的亏光风险藏起来
    const c = normalizeBtCfg({ ...(cfg || {}), stopLoss: 0, stopProfit: 0 });
    const src = Array.isArray(rounds) ? rounds : [];
    const horizon = c.maxRounds > 0 ? c.maxRounds : src.length || 200;
    const runCfg = { ...c, maxRounds: horizon, stopLoss: 0, stopProfit: 0 };
    // 抽样样本没有时间戳：单日上限 / 会话时长无法模拟，结果里注明
    const skippedRisk = [];
    if (c.dailyLossLimit > 0) skippedRisk.push('单日亏损上限');
    if (c.sessionMinutes > 0) skippedRisk.push('会话时长上限');
    const rng = mulberry32(seed);

    const summarize = (list) => {
      const ruined = list.filter((r) => r.ruined);
      return {
        runs: list.length,
        ruined: ruined.length,
        prob: list.length ? ruined.length / list.length : null,
        avgRuinRound: ruined.length ? ruined.reduce((a, r) => a + r.ruinedAt + 1, 0) / ruined.length : null,
        avgFinalNet: list.length ? list.reduce((a, r) => a + r.finalNet, 0) / list.length : null,
      };
    };

    let historical = null;
    if (src.length) {
      const out = [];
      for (let s = 0; s < sims; s++) {
        const sample = [];
        for (let i = 0; i < horizon; i++) sample.push(src[Math.floor(rng() * src.length)]);
        out.push(playthrough(sample, runCfg));
      }
      historical = summarize(out);
    }

    const theoryOut = [];
    for (let s = 0; s < sims; s++) {
      const sample = [];
      for (let i = 0; i < horizon; i++) {
        const u = Math.max(1e-9, rng());
        const safe = Math.min(MAX_MULT, (1 - CRASH_MASS) / u);
        const exploded = safe < 1;
        sample.push({ safe: exploded ? null : safe, exploded });
      }
      theoryOut.push(playthrough(sample, runCfg));
    }

    return {
      sims,
      seed,
      horizon,
      historical,
      theory: summarize(theoryOut),
      skippedRisk,
    };
  }

  /* ---- 回测结果（只放内存，不写多组配置） ---- */
  const bt = { result: null, msg: '' };

  /* ------------------------------------------------------------------ *
   * 存储
   * ------------------------------------------------------------------ */
  function loadSize() {
    try {
      const raw = localStorage.getItem(SIZE_KEY);
      if (!raw) return;
      const v = JSON.parse(raw);
      if (v && Number(v.w) > 0 && Number(v.h) > 0) state.size = { w: Number(v.w), h: Number(v.h) };
    } catch {
      /* ignore */
    }
  }

  function saveSize() {
    try {
      if (state.size) localStorage.setItem(SIZE_KEY, JSON.stringify(state.size));
    } catch {
      /* ignore */
    }
  }

  function loadChartWin() {
    try {
      const n = Number(localStorage.getItem(CHART_WIN_KEY));
      if (CHART_WINDOWS.includes(n)) state.chartWin = n;
    } catch {
      /* ignore */
    }
  }

  function saveChartWin() {
    try {
      localStorage.setItem(CHART_WIN_KEY, String(state.chartWin));
    } catch {
      /* ignore */
    }
  }

  function loadLists() {
    try {
      const raw = localStorage.getItem(LISTS_KEY);
      if (!raw) return;
      const v = JSON.parse(raw);
      if (v && typeof v === 'object') {
        state.playersExpanded = v.players === true;
        state.roundsExpanded = v.rounds === true;
      }
    } catch {
      /* ignore */
    }
  }

  function saveLists() {
    try {
      localStorage.setItem(
        LISTS_KEY,
        JSON.stringify({ players: state.playersExpanded, rounds: state.roundsExpanded })
      );
    } catch {
      /* ignore */
    }
  }

  function loadDockW() {
    try {
      const raw = localStorage.getItem(DOCK_W_KEY);
      if (!raw) return;
      const v = JSON.parse(raw);
      if (v && typeof v === 'object') {
        state.dockW.left = Math.max(0, Number(v.left) || 0);
        state.dockW.right = Math.max(0, Number(v.right) || 0);
      }
    } catch {
      /* ignore */
    }
  }

  function saveDockW() {
    try {
      localStorage.setItem(DOCK_W_KEY, JSON.stringify({ left: state.dockW.left, right: state.dockW.right }));
    } catch {
      /* ignore */
    }
  }

  function loadStore() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return { v: 1, rounds: [] };
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.rounds)) return { v: 1, rounds: [] };
      return data;
    } catch {
      return { v: 1, rounds: [] };
    }
  }

  function saveStore(store) {
    try {
      if (store.rounds.length > MAX_ROUNDS) store.rounds = store.rounds.slice(-MAX_ROUNDS);
      localStorage.setItem(STORE_KEY, JSON.stringify(store));
    } catch {
      /* 配额溢出时静默失败 */
    }
  }

  /* ------------------------------------------------------------------ *
   * 运行时状态
   * ------------------------------------------------------------------ */
  const state = {
    store: { v: 1, rounds: [] },
    seen: new Set(),
    live: null,
    current: null,
    tab: 'overview',
    collapsed: false,
    sortKey: 'net',
    sortDir: -1,
    pos: null,
    size: null,
    chart: 'line',
    chartWin: 60,
    chartHovering: false,
    playersExpanded: false,
    roundsExpanded: false,
    playerSorted: false,
    dockW: { left: 0, right: 0 },
    floatAvoid: null,
    docked: false,
    mode: 'dock',
    lastRender: 0,
  };

  function commit(record) {
    if (!record || state.seen.has(record.id)) return false;
    state.seen.add(record.id);
    state.store.rounds.push(record);
    if (state.store.rounds.length > MAX_ROUNDS) state.store.rounds = state.store.rounds.slice(-MAX_ROUNDS);
    saveStore(state.store);
    scheduleRender(true);
    return true;
  }

  function onGameState(s) {
    if (!s || typeof s !== 'object') return;
    // 站点用 socket 增量更新（可能只带 safeMultiplier / phase），
    // 所以同一班内要和上一份状态合并，否则结算帧里可能没有 players
    const prev = state.current;
    const sameRound = !!(prev && s.roundId && prev.roundId && s.roundId === prev.roundId);
    const merged = { ...(sameRound ? prev : {}), ...s };
    if (!Array.isArray(merged.players)) {
      merged.players = sameRound && Array.isArray(prev.players) ? prev.players : [];
    }
    state.current = merged;
    const rec = buildRecord(merged);
    if (rec) commit(rec);
    tickStrategy(merged);
    scheduleRender(false);
  }

  /* ------------------------------------------------------------------ *
   * 数据采集：WebSocket / fetch / 轮询兜底
   * ------------------------------------------------------------------ */
  function hookWebSocket() {
    const Native = window.WebSocket;
    if (!Native || Native.__skyPatched) return;

    class Patched extends Native {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', (ev) => {
          try {
            const parsed = parseSocketFrame(ev.data);
            if (!parsed) return;
            if (parsed.event === 'skydiving:state' || parsed.event === 'skydiving:update') {
              onGameState(parsed.data);
            }
          } catch {
            /* 忽略解析失败 */
          }
        });
      }
    }
    // 静态常量沿用父类（继承即可读取，直接赋值会因只读属性抛错）
    Object.defineProperty(Patched, '__skyPatched', { value: true });
    window.WebSocket = Patched;
  }

  function hookFetch() {
    const nativeFetch = window.fetch;
    if (!nativeFetch || nativeFetch.__skyPatched) return;
    const wrapped = function (input, init) {
      return nativeFetch.call(this, input, init).then((res) => {
        try {
          const url = typeof input === 'string' ? input : input?.url || '';
          if (url.includes('/pve/skydiving') && res.ok && !wrapped.__busy) {
            res
              .clone()
              .json()
              .then((data) => onGameState(data))
              .catch(() => {});
          }
        } catch {
          /* ignore */
        }
        return res;
      });
    };
    wrapped.__skyPatched = true;
    window.fetch = wrapped;
  }

  async function pollOnce() {
    try {
      const res = await fetch('/api/pve/skydiving', {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  function startPolling() {
    const tick = async () => {
      const data = await pollOnce();
      if (data) onGameState(data);
      setTimeout(tick, 1500);
    };
    setTimeout(tick, 800);
  }

  /* ------------------------------------------------------------------ *
   * 渲染
   * ------------------------------------------------------------------ */
  let renderPending = false;
  let renderTimer = 0;
  const hosts = { left: null, right: null };
  const CORE = { left: null, right: null };
  const MODE_KEY = 'dsh.sky-journal.mode.v1';
  const DOCK_LEFT = 340;
  const DOCK_RIGHT = 420;
  const TAB_ALL = ['overview', 'players', 'rounds', 'check', 'strategy'];
  const TAB_RIGHT = ['players', 'rounds', 'check', 'strategy'];

  const CSS = `
:host { all: initial; display: block; pointer-events: none; }
* { box-sizing: border-box; }
.panel, .fab { pointer-events: auto; }
.panel[hidden], .fab[hidden] { display: none !important; }
.wrap { position: fixed; z-index: 2147483000; right: 18px; bottom: 18px; font: 12px/1.5 -apple-system, "PingFang SC", "Helvetica Neue", Arial, sans-serif; color: #ede4d3; }
.fab { display: flex; align-items: center; gap: 6px; padding: 9px 13px; border-radius: 999px; border: 1px solid rgba(214,178,106,.55); background: rgba(28,16,18,.92); color: #f0d9a8; cursor: pointer; box-shadow: 0 6px 22px rgba(0,0,0,.45); font-size: 12px; backdrop-filter: blur(8px); }
.panel { position: relative; width: 560px; max-height: 74vh; display: flex; flex-direction: column; background: rgba(24,14,16,.96); border: 1px solid rgba(214,178,106,.4); border-radius: 14px; box-shadow: 0 18px 50px rgba(0,0,0,.55); overflow: hidden; backdrop-filter: blur(10px); }
.hd { display: flex; align-items: center; gap: 8px; padding: 10px 12px; background: linear-gradient(180deg, rgba(74,40,30,.85), rgba(40,22,20,.85)); border-bottom: 1px solid rgba(214,178,106,.22); cursor: grab; }
.hd b { color: #f4dfae; font-size: 13px; letter-spacing: .04em; }
.hd .sub { color: #b9a184; font-size: 11px; }
.hd .sp { flex: 1; }
.iconbtn { width: 22px; height: 22px; border-radius: 6px; border: 1px solid rgba(214,178,106,.3); background: rgba(255,255,255,.04); color: #d8c3a0; cursor: pointer; line-height: 1; }
.iconbtn:hover { background: rgba(214,178,106,.18); }
nav { display: flex; gap: 2px; padding: 6px 8px 0; border-bottom: 1px solid rgba(214,178,106,.15); }
nav button { flex: 1; padding: 6px 4px; background: transparent; border: 0; border-bottom: 2px solid transparent; color: #a99579; cursor: pointer; font-size: 12px; }
nav button.on { color: #f0d9a8; border-bottom-color: #d6b26a; }
.body { overflow: auto; padding: 10px 12px 12px; }
.body::-webkit-scrollbar { width: 8px; }
.body::-webkit-scrollbar-thumb { background: rgba(214,178,106,.28); border-radius: 4px; }
.row { display: flex; gap: 8px; }
.cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 10px; }
.card { background: rgba(255,255,255,.04); border: 1px solid rgba(214,178,106,.16); border-radius: 10px; padding: 7px 9px; }
.card small { display: block; color: #9d8a70; font-size: 10px; letter-spacing: .04em; }
.card b { font-size: 15px; color: #f3e6cd; font-weight: 600; }
.card i { font-style: normal; font-size: 10px; color: #8e7c63; margin-left: 3px; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { padding: 4px 5px; text-align: right; white-space: nowrap; }
th { color: #9d8a70; font-weight: 500; font-size: 10px; position: sticky; top: 0; background: rgba(28,16,18,.98); cursor: pointer; user-select: none; }
th.l, td.l { text-align: left; }
tbody tr:hover { background: rgba(214,178,106,.07); }
td.up { color: #7fd6a0; }
td.dn { color: #ef8f8f; }
.who { display: inline-flex; align-items: center; gap: 5px; }
.av { width: 15px; height: 15px; border-radius: 50%; object-fit: cover; flex: none; background: rgba(214,178,106,.18); }
.av-ph { display: inline-flex; align-items: center; justify-content: center; font-style: normal; font-size: 9px; color: #e9d5ac; }
.pill { display: inline-block; padding: 0 5px; border-radius: 4px; font-size: 10px; border: 1px solid rgba(214,178,106,.3); color: #bda98a; }
.bar { position: relative; height: 5px; background: rgba(255,255,255,.07); border-radius: 3px; overflow: hidden; min-width: 46px; }
.bar i { position: absolute; inset: 0 auto 0 0; background: linear-gradient(90deg, #d6b26a, #8f6b32); }
.bar.th i { background: linear-gradient(90deg, rgba(120,190,255,.55), rgba(90,140,220,.45)); }
.empty { color: #8a7a63; text-align: center; padding: 22px 0; }
.foot { display: flex; align-items: center; gap: 8px; padding: 7px 12px; border-top: 1px solid rgba(214,178,106,.15); color: #8a7a63; font-size: 10px; }
.foot .sp { flex: 1; }
.foot button { background: transparent; border: 1px solid rgba(214,178,106,.28); color: #bfa87f; border-radius: 6px; padding: 3px 7px; cursor: pointer; font-size: 10px; }
.foot button:hover { background: rgba(214,178,106,.15); }
canvas { width: 100%; display: block; border-radius: 8px; background: rgba(0,0,0,.25); }
.wrap.docked { position: fixed; inset: auto; }
.wrap.docked .panel { width: 100% !important; height: 100% !important; max-height: none !important; }
.wrap.docked .body { overflow: auto; }
.wrap.docked th, .wrap.docked td { padding: 3px 4px; }
.wrap.docked th { font-size: 9px; }
.wrap.docked td { font-size: 11px; }
.wrap.docked .cards { gap: 6px; }
.wrap.docked .card { padding: 6px 7px; }
.wrap.docked .card b { font-size: 14px; }
.wrap.docked .cards { grid-template-columns: repeat(2, 1fr); }
.wrap.docked [data-act="collapse"] { display: none; }
.wrap.docked .hd { cursor: default; }
.wrap.docked .panel { border-radius: 14px; }
.chartbar { display: flex; align-items: center; gap: 6px; margin: 4px 0 4px; color: #9d8a70; font-size: 10px; flex-wrap: wrap; }
.chartbar span { flex: 1; min-width: 90px; }
.chartbar select { padding: 2px 4px; border-radius: 6px; border: 1px solid rgba(214,178,106,.3); background: rgba(24,14,16,.92); color: #d8c3a0; font-size: 10px; cursor: pointer; }
.tip { position: fixed; z-index: 2147483647; pointer-events: none; max-width: 220px; padding: 5px 7px; border-radius: 7px; background: rgba(18,10,12,.97); border: 1px solid rgba(214,178,106,.5); color: #ead8b8; font-size: 10px; line-height: 1.55; box-shadow: 0 6px 18px rgba(0,0,0,.5); white-space: nowrap; }
.tip b { color: #f4dfae; }
.tip .up { color: #7fd6a0; }
.tip .dn { color: #ef8f8f; }
.tip .gold { color: #f4dfae; }
.chartbar button { padding: 2px 8px; border-radius: 6px; border: 1px solid rgba(214,178,106,.3); background: transparent; color: #bda98a; cursor: pointer; font-size: 10px; }
.chartbar button.on { background: rgba(214,178,106,.22); color: #f0d9a8; }
.grip { position: absolute; right: 3px; bottom: 3px; width: 16px; height: 16px; cursor: nwse-resize; border-radius: 4px; opacity: .45; }
.grip::before { content: ""; position: absolute; right: 3px; bottom: 3px; width: 8px; height: 8px; border-right: 2px solid #d6b26a; border-bottom: 2px solid #d6b26a; border-radius: 0 0 3px 0; }
.grip:hover { opacity: 1; background: rgba(214,178,106,.12); }
.hint { color: #8a7a63; font-size: 10px; margin: 6px 0 0; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 8px; }
.fld { display: flex; flex-direction: column; gap: 3px; }
.fld span { color: #9d8a70; font-size: 10px; display: flex; justify-content: space-between; }
.fld span i { font-style: normal; color: #6f6250; }
.fld input { background: rgba(255,255,255,.05); border: 1px solid rgba(214,178,106,.28); border-radius: 7px; color: #f0e2c8; padding: 5px 7px; font-size: 12px; width: 100%; }
.fld input:focus { outline: none; border-color: rgba(214,178,106,.7); }
.chks { display: flex; flex-wrap: wrap; gap: 10px; margin: 10px 0 8px; }
.chk { display: inline-flex; align-items: center; gap: 5px; color: #c8b391; font-size: 11px; cursor: pointer; }
.chk input { accent-color: #c9a25e; }
.row.gap { gap: 8px; }
.strat button { flex: 1; padding: 7px 10px; border-radius: 8px; border: 1px solid rgba(214,178,106,.35); background: rgba(255,255,255,.05); color: #e8d3ac; cursor: pointer; font-size: 12px; }
.strat button.go { background: linear-gradient(180deg, #b98f4e, #8a6430); border-color: #d6b26a; color: #1d1208; font-weight: 600; }
.strat button:disabled { opacity: .45; cursor: not-allowed; }
.status { margin: 9px 0 0; font-size: 11px; color: #cbb794; }
.status .live { color: #7fd6a0; }
.sect { display: flex; align-items: baseline; gap: 8px; margin: 11px 0 6px; padding-bottom: 3px; border-bottom: 1px solid rgba(214,178,106,.15); }
.sect b { color: #f0d9a8; font-size: 12px; }
.sect span { color: #8a7a63; font-size: 10px; }
.strat-mode { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 8px; margin-bottom: 6px; border: 1px solid rgba(214,178,106,.25); border-radius: 8px; background: rgba(214,178,106,.07); }
.strat-mode .hint { margin: 0; flex: 1; min-width: 160px; }
details { margin-top: 6px; }
details summary { color: #9d8a70; font-size: 10px; cursor: pointer; }
.morebar { display: flex; align-items: center; gap: 8px; margin: 0 0 8px; color: #8a7a63; font-size: 10px; }
.morebar button { padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(214,178,106,.3); background: rgba(255,255,255,.04); color: #d8c3a0; cursor: pointer; font-size: 10px; }
.morebar button:hover { background: rgba(214,178,106,.16); }
.log { margin: 8px 0 0; padding: 0; list-style: none; font-size: 11px; max-height: 150px; overflow: auto; }
.log li { padding: 2px 0; border-bottom: 1px dashed rgba(214,178,106,.13); color: #b6a184; }
.log li.up { color: #7fd6a0; }
.log li.dn { color: #ef8f8f; }
.live { color: #7fd6a0; }
.sect { display: flex; align-items: baseline; gap: 8px; margin: 11px 0 6px; padding-bottom: 3px; border-bottom: 1px solid rgba(214,178,106,.15); }
.sect b { color: #f0d9a8; font-size: 12px; }
.sect span { color: #8a7a63; font-size: 10px; }
.strat-mode { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 8px; margin-bottom: 6px; border: 1px solid rgba(214,178,106,.25); border-radius: 8px; background: rgba(214,178,106,.07); }
.strat-mode .hint { margin: 0; flex: 1; min-width: 160px; }
details { margin-top: 6px; }
details summary { color: #9d8a70; font-size: 10px; cursor: pointer; }
.morebar { display: flex; align-items: center; gap: 8px; margin: 0 0 8px; color: #8a7a63; font-size: 10px; }
.morebar button { padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(214,178,106,.3); background: rgba(255,255,255,.04); color: #d8c3a0; cursor: pointer; font-size: 10px; }
.morebar button:hover { background: rgba(214,178,106,.16); }
.strat select { background: rgba(255,255,255,.05); border: 1px solid rgba(214,178,106,.28); border-radius: 7px; color: #f0e2c8; padding: 5px 7px; font-size: 12px; width: 100%; }
.ruin { margin: 6px 0 2px; padding: 7px 9px; border: 1px solid rgba(230,179,106,.42); border-radius: 8px; background: rgba(230,179,106,.09); color: #dcc6a0; font-size: 10px; display: flex; flex-direction: column; gap: 3px; }
.ruin.bad { border-color: rgba(239,143,143,.5); background: rgba(239,143,143,.09); color: #efb0b0; }
.ruin b { color: #f0d9a8; }
.ruin button { align-self: flex-start; margin-top: 2px; padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(214,178,106,.45); background: rgba(214,178,106,.15); color: #f0d9a8; cursor: pointer; font-size: 10px; flex: none; }
.bt { margin-top: 14px; border-top: 1px solid rgba(214,178,106,.18); padding-top: 10px; }
.bt-hd { display: flex; align-items: baseline; gap: 7px; flex-wrap: wrap; margin-bottom: 6px; }
.bt-hd b { color: #f0d9a8; font-size: 12px; }
.bt-hd span { color: #8a7a63; font-size: 10px; }
.bt-src { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: #9d8a70; font-size: 10px; margin-bottom: 7px; }
.bt-src b { color: #e8d3ac; }
.bt-src button { background: transparent; border: 1px solid rgba(214,178,106,.28); color: #bfa87f; border-radius: 6px; padding: 2px 6px; cursor: pointer; font-size: 10px; }
.bt-src button:hover { background: rgba(214,178,106,.15); }
.bt select { background: rgba(255,255,255,.05); border: 1px solid rgba(214,178,106,.28); border-radius: 7px; color: #f0e2c8; padding: 5px 7px; font-size: 12px; width: 100%; }
.bt button.go { flex: 1; padding: 7px 10px; border-radius: 8px; border: 1px solid #d6b26a; background: linear-gradient(180deg, #b98f4e, #8a6430); color: #1d1208; font-weight: 600; cursor: pointer; font-size: 12px; }
.bt button:disabled { opacity: .45; cursor: not-allowed; }
.bt .grid2 { margin-bottom: 7px; }
.bt table i { font-style: normal; color: #8e7c63; font-size: 9px; margin-left: 3px; }
.bt .up { color: #7fd6a0; }
.bt .dn { color: #ef8f8f; }
.bt-msg { margin: 7px 0 0; font-size: 10px; color: #9fb8a8; }
.bt-warn { margin: 6px 0 0; font-size: 10px; color: #e6b36a; }
.bt-detail { max-height: 160px; overflow: auto; margin-top: 2px; }
.bt-detail thead th { position: sticky; top: 0; }
.bt-sum { margin-top: 2px; }
.bt-sum th { cursor: default; }

.wrap[data-side="left"] { right: auto; left: 18px; }
`;

  function loadMode() {
    try {
      const v = localStorage.getItem(MODE_KEY);
      if (v === 'float' || v === 'dock') state.mode = v;
    } catch {
      /* ignore */
    }
  }

  function saveMode() {
    try {
      localStorage.setItem(MODE_KEY, state.mode);
    } catch {
      /* ignore */
    }
  }

  function canDock() {
    return isSkyRoute() && window.innerWidth >= 1440 && !!document.querySelector('.sky-game-layout');
  }

  /* ---- 构建一个外壳（左右各一份） ---- */
  function buildShell(side) {
    if (CORE[side]) return CORE[side];
    const host = document.createElement('div');
    host.id = side === 'left' ? 'dsh-sky-journal-overview' : 'dsh-sky-journal';
    const sh = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    sh.appendChild(style);

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.dataset.side = side;
    wrap.innerHTML = `
      <div class="panel" hidden>
        <div class="hd">
          <b>${side === 'left' ? '概览' : '航班记录仪'}</b><span class="sub" data-sub></span>
          <span class="sp"></span>
          <button class="iconbtn" data-act="mode" title="切换浮窗 / 停靠">${side === 'left' ? '⇱' : '⇲'}</button>
          <button class="iconbtn" data-act="collapse" title="收起">—</button>
        </div>
        <nav data-nav></nav>
        <div class="body"></div>
        <div class="grip" title="拖动调整大小（双击复位）"></div>
        <div class="foot">
          <span data-edge>—</span><span class="sp"></span>
          <button data-act="export">导出 CSV</button>
          <button data-act="reset">清空</button>
        </div>
      </div>
      <div class="tip" hidden></div>
      <button class="fab" data-act="expand" hidden>✈ 航班记录</button>
    `;
    sh.appendChild(wrap);
    document.documentElement.appendChild(host);

    const core = {
      host,
      shadow: sh,
      wrap,
      panel: wrap.querySelector('.panel'),
      body: wrap.querySelector('.body'),
      nav: wrap.querySelector('nav'),
      sub: wrap.querySelector('[data-sub]'),
      edge: wrap.querySelector('[data-edge]'),
      fab: wrap.querySelector('.fab'),
      grip: wrap.querySelector('.grip'),
      foot: wrap.querySelector('.foot'),
    };
    CORE[side] = core;
    hosts[side] = host;
    bindShell(side, core);
    return core;
  }

  function bindShell(side, core) {
    const sh = core.shadow;

    sh.addEventListener('click', (ev) => {
      const t = ev.target.closest('[data-act],[data-tab],[data-chart],[data-sort],[data-bt],th[data-sort]');
      if (!t) return;
      if (t.dataset.bt) {
        handleBacktestClick(t.dataset.bt, t.dataset.g);
        return;
      }
      if (t.dataset.chart) {
        state.chart = t.dataset.chart;
        renderNow();
        return;
      }
      if (t.dataset.tab) {
        state.tab = t.dataset.tab;
        renderNow();
        return;
      }
      if (t.dataset.sort) {
        const k = t.dataset.sort;
        state.playerSorted = true;
        if (state.sortKey === k) state.sortDir *= -1;
        else {
          state.sortKey = k;
          state.sortDir = k === 'name' ? 1 : -1;
        }
        renderNow();
        return;
      }
      switch (t.dataset.act) {
        case 'mode':
          toggleMode();
          break;
        case 'collapse':
          state.collapsed = true;
          renderNow();
          break;
        case 'expand':
          state.collapsed = false;
          renderNow();
          break;
        case 'export':
          exportCsv();
          break;
        case 'reset':
          if (confirm('清空本机记录的所有航班数据？')) {
            state.store = { v: 1, rounds: [] };
            state.seen.clear();
            saveStore(state.store);
            renderNow();
          }
          break;
        case 'strat-run':
          startRunner();
          break;
        case 'strat-stop':
          stopRunner('手动停止');
          break;
        case 'strat-ruin':
          computeRuin();
          break;
        case 'players-more':
          state.playersExpanded = !state.playersExpanded;
          saveLists();
          renderNow();
          break;
        case 'rounds-more':
          state.roundsExpanded = !state.roundsExpanded;
          saveLists();
          renderNow();
          break;
        default:
          break;
      }
    });

    sh.addEventListener('input', (ev) => {
      const el = ev.target;
      if (!el || !el.dataset) return;
      if (el.dataset.cfg) {
        const key = el.dataset.cfg;
        if (el.type === 'checkbox') runner.cfg[key] = el.checked;
        else {
          const n = Number(el.value);
          if (Number.isFinite(n)) runner.cfg[key] = n;
        }
        saveStrategy();
        if (key === 'backtestMode') {
          if (runner.cfg.backtestMode) {
            runner.liveConfirmed = false;
            runner.blockNotice = '';
          }
          renderNow();
          // 切回实盘且是阶梯：后台自动算一次，不用手动点
          if (!runner.cfg.backtestMode) scheduleRuin();
          return;
        }
        if (RUIN_CFG_KEYS.indexOf(key) >= 0) scheduleRuin();
        if (runner.risk.betMode === 'ladder') refreshLadderLock();
        return;
      }
      // 注额 / 风控参数：边打边存，不重渲染（保住光标）
      if (el.dataset.risk && el.tagName === 'INPUT') {
        const key = el.dataset.risk;
        const n = Number(el.value);
        if (Number.isFinite(n)) {
          runner.risk[key] = n;
          saveRisk();
          if (RUIN_RISK_KEYS.indexOf(key) >= 0) scheduleRuin();
          refreshLadderLock();
        }
        return;
      }
    });

    // 下拉框 / 勾选框走 change：切换押注模式要立刻换成对应输入框
    sh.addEventListener('change', (ev) => {
      const el = ev.target;
      if (!el || !el.dataset) return;
      if ('chartwin' in el.dataset && el.tagName === 'SELECT') {
        const n = Number(el.value);
        if (CHART_WINDOWS.includes(n)) {
          state.chartWin = n;
          saveChartWin();
          renderNow();
        }
        return;
      }
      // 注额模式：切到阶梯要立刻算一次概率，否则运行按钮保持禁用
      if (el.dataset.risk) {
        const key = el.dataset.risk;
        if (el.tagName === 'SELECT') {
          runner.risk[key] = el.value;
          saveRisk();
          renderNow();
          // 切到阶梯先重画表单，再自动排一次概率计算（300ms 防抖，显示「计算中」）
          if (key === 'betMode') scheduleRuin();
        } else {
          // 数字提交（失焦/回车）：只刷新运行锁，不重建 DOM（否则会吞掉紧接着的运行点击）
          refreshLadderLock();
        }
        return;
      }
      // 阶梯相关的基础注额/目标/班数改了要重算概率、刷新运行锁
      if (el.dataset.cfg && el.tagName === 'INPUT') {
        if (RUIN_CFG_KEYS.indexOf(el.dataset.cfg) >= 0) scheduleRuin();
        if (runner.risk.betMode === 'ladder') refreshLadderLock();
      }
    });

    // 数字输入框：滚轮经过时先失焦，别让 Chrome 用滚轮把数值改掉；页面滚动照常
    sh.addEventListener(
      'wheel',
      (ev) => {
        const el = ev.target;
        if (!el || el.tagName !== 'INPUT' || el.type !== 'number') return;
        if (sh.activeElement === el) el.blur();
      },
      { capture: true, passive: true }
    );

    // 大小手柄（仅浮动模式可见）
    let rz = null;
    core.grip.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const rect = core.panel.getBoundingClientRect();
      rz = { x: ev.clientX, y: ev.clientY, w: rect.width, h: rect.height, docked: state.docked };
      try {
        core.grip.setPointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
    });
    core.grip.addEventListener('pointermove', (ev) => {
      if (!rz) return;
      if (rz.docked) {
        // 停靠模式：只调这一侧侧栏宽度，左右互不影响
        const m = measureMargins();
        const space = m ? (side === 'left' ? m.leftSpace : m.rightSpace) : window.innerWidth;
        const maxW = Math.max(240, Math.min(480, Math.round(space - 8)));
        const w = Math.round(Math.min(maxW, Math.max(240, rz.w + ev.clientX - rz.x)));
        core.wrap.style.width = `${w}px`;
        state.dockW[side] = w;
        return;
      }
      const w = Math.min(Math.max(360, rz.w + ev.clientX - rz.x), window.innerWidth - 24);
      const h = Math.min(Math.max(240, rz.h + ev.clientY - rz.y), window.innerHeight - 24);
      state.size = { w: Math.round(w), h: Math.round(h) };
      core.panel.style.width = `${state.size.w}px`;
      core.panel.style.height = `${state.size.h}px`;
      core.panel.style.maxHeight = 'none';
    });
    const endResize = () => {
      if (!rz) return;
      const wasDocked = rz.docked;
      rz = null;
      if (wasDocked) saveDockW();
      else saveSize();
    };
    core.grip.addEventListener('pointerup', endResize);
    core.grip.addEventListener('pointercancel', endResize);
    core.grip.addEventListener('dblclick', () => {
      if (state.docked) {
        state.dockW[side] = 0;
        saveDockW();
        applyDocking();
        renderNow();
        return;
      }
      state.size = null;
      core.panel.style.width = '';
      core.panel.style.height = '';
      core.panel.style.maxHeight = '';
      try {
        localStorage.removeItem(SIZE_KEY);
      } catch {
        /* ignore */
      }
    });

    // 拖动（仅浮动模式）
    const hd = core.wrap.querySelector('.hd');
    let drag = null;
    hd.addEventListener('pointerdown', (ev) => {
      if (state.docked) return;
      if (ev.target.closest('button')) return;
      const rect = core.panel.getBoundingClientRect();
      drag = { x: ev.clientX, y: ev.clientY, left: rect.left, top: rect.top, w: rect.width };
      try {
        hd.setPointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
    });
    hd.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      const x = Math.min(Math.max(0, drag.left + ev.clientX - drag.x), window.innerWidth - drag.w);
      const y = Math.min(Math.max(0, drag.top + ev.clientY - drag.y), window.innerHeight - 80);
      core.panel.style.position = 'fixed';
      core.panel.style.left = x + 'px';
      core.panel.style.top = y + 'px';
      core.panel.style.right = 'auto';
      core.panel.style.bottom = 'auto';
    });
    hd.addEventListener('pointerup', () => (drag = null));
  }

  function ensureUI() {
    buildShell('left');
    buildShell('right');
  }

  function toggleMode() {
    state.mode = state.mode === 'dock' ? 'float' : 'dock';
    saveMode();
    applyDocking();
    renderNow();
    if (state.mode === 'float' && !runner.running) {
      setTimeout(() => {
        if (avoidSiteControls()) scheduleRender(true);
      }, 60);
    }
  }

  /* ---- 停靠：贴到页面正文两侧的空白里，不动站点网格 ---- */
  const dockState = { layout: null, origCols: '' };

  function isSkyRoute() {
    if (typeof window.__skyForceRoute === 'string') return window.__skyForceRoute === 'sky'; // 测试钩子
    const p = location.pathname.replace(/\/+$/, '');
    return p === '/sky' || p.endsWith('/sky');
  }

  /** 量出正文左右两侧真正空闲的宽度（页面正文是居中的，两侧留白在 .hall-body 外面） */
  function measureMargins() {
    const layout = document.querySelector('.sky-game-layout');
    if (!layout) return null;
    const hall = layout.closest('.hall-body') || document.querySelector('.hall-body') || layout.parentElement;
    if (!hall) return null;
    const r = hall.getBoundingClientRect();
    const navEl =
      document.querySelector('.hall-nav') ||
      document.querySelector('.side-rail') ||
      document.querySelector('nav.hall-nav') ||
      document.querySelector('[class*="hall-nav"]');
    // 认不出导航时按 64px 兜底，避免左侧面板压到那根竖排导航上
    const navRight = navEl ? navEl.getBoundingClientRect().right : 64;
    return {
      top: r.top,
      left: r.left,
      right: r.right,
      leftSpace: Math.max(0, r.left - navRight),
      rightSpace: Math.max(0, window.innerWidth - r.right),
      navRight,
    };
  }

  function canDock() {
    if (!isSkyRoute() || window.innerWidth < 1280) return false;
    const m = measureMargins();
    if (!m) return false;
    return m.leftSpace >= 256 && m.rightSpace >= 256;
  }

  function placeRail(core, side, m) {
    const space = side === 'left' ? m.leftSpace : m.rightSpace;
    const maxW = Math.max(240, Math.round(space - 8));
    const saved = Number(side === 'left' ? state.dockW.left : state.dockW.right) || 0;
    const w = Math.round(Math.min(maxW, Math.max(240, saved > 0 ? saved : Math.min(360, maxW))));
    const top = Math.round(m.top);
    const height = Math.max(320, Math.round(window.innerHeight - top - 14));
    const wrap = core.wrap;
    wrap.style.top = `${top}px`;
    wrap.style.height = `${height}px`;
    wrap.style.width = `${w}px`;
    wrap.style.left = side === 'left' ? `${Math.round(m.navRight + 8)}px` : `${Math.round(m.right + 8)}px`;
    wrap.style.right = 'auto';
    wrap.style.bottom = 'auto';
    wrap.classList.add('docked');
  }

  function applyDocking() {
    if (!hosts.left || !hosts.right) return;
    if (!isSkyRoute()) {
      hosts.left.style.display = 'none';
      hosts.right.style.display = 'none';
      if (state.docked) {
        state.docked = false;
        resetRails();
        renderNow();
      }
      return;
    }
    hosts.right.style.display = '';

    const want = state.mode === 'dock' && canDock();
    if (!want) {
      hosts.left.style.display = 'none';
      if (state.docked) {
        state.docked = false;
        resetRails();
        renderNow();
      }
      return;
    }

    const m = measureMargins();
    if (!m) return;
    hosts.left.style.display = '';
    placeRail(CORE.left, 'left', m);
    placeRail(CORE.right, 'right', m);
    if (!state.docked) {
      state.docked = true;
      renderNow();
    }
  }

  function resetRails() {
    for (const side of ['left', 'right']) {
      const core = CORE[side];
      if (!core) continue;
      core.wrap.classList.remove('docked');
      core.wrap.style.top = '';
      core.wrap.style.left = '';
      core.wrap.style.right = '';
      core.wrap.style.bottom = '';
      core.wrap.style.width = '';
      core.wrap.style.height = '';
    }
  }

  function refreshDockCols() {
    const m = measureMargins();
    if (!m) return;
    placeRail(CORE.left, 'left', m);
    placeRail(CORE.right, 'right', m);
  }

  function scheduleRender(force) {
    if (renderPending) return;
    renderPending = true;
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => {
      renderPending = false;
      renderNow(force);
    }, 60);
  }

  /* ---- 渲染 ---- */
  const TAB_LABELS = {
    overview: '概览',
    players: '玩家',
    rounds: '班次',
    check: '校验',
    strategy: '策略',
  }

  function card(label, value, note) {
    return `<div class="card"><small>${label}</small><b>${value}${note ? `<i>${note}</i>` : ''}</b></div>`;
  }

  function renderOverview(st) {
    const agg = aggregate(state.store.rounds);
    const edge = agg.wagered ? (agg.returned - agg.wagered) / agg.wagered : null;
    let html = '';
    html += `<div class="cards">
      ${card('班次', st.total, st.crashes ? `机毁 ${st.crashes}` : '')}
      ${card('安全线中位', st.medianSafe ? meters(st.medianSafe) : '—', st.p90 ? `P90 ${meters(st.p90)}` : '')}
      ${card('机毁率', st.crashRate == null ? '—' : pct(st.crashRate), '理论 6%')}
      ${card('顶格 5,000m', st.cappedRate == null ? '—' : pct(st.cappedRate), '理论 1.9%')}
    </div>`;
    html += `<div class="cards">
      ${card('总押注', fmtCoin(agg.wagered))}
      ${card('总赔付', fmtCoin(agg.returned))}
      ${card('玩家净额', signed(agg.returned - agg.wagered))}
      ${card('实际返还率', edge == null ? '—' : pct(1 + edge), '理论 94%')}
    </div>`;

    // 每班安全线图（窗口可选，悬停看数值）
    const shown = chartWindow(state.store.rounds, state.chartWin).length;
    html += `<div class="chartbar"><span>安全线 · 最近 ${shown} 班（对数）</span>
      <select data-chartwin title="显示最近 N 班">${CHART_WINDOWS.map(
        (n) => `<option value="${n}" ${state.chartWin === n ? 'selected' : ''}>${n} 班</option>`
      ).join('')}</select>
      <button data-chart="line" class="${state.chart === 'line' ? 'on' : ''}">折线</button>
      <button data-chart="bar" class="${state.chart === 'bar' ? 'on' : ''}">柱状</button></div>`;
    html += `<canvas height="132"></canvas>`;
    html += `<p class="hint">${
      state.chart === 'bar'
        ? '每根柱子是一班，越高安全线越远；红色短柱 = 机毁，金色 = 顶格 50×。悬停看班次号/米/倍。'
        : '虚线 = 50× 顶格，红点 = 机毁。悬停数据点看班次号/米/倍。'
    }</p>`;
    return html;
  }

  function renderPlayers() {
    const agg = aggregate(state.store.rounds);
    if (!agg.players.length) return `<div class="empty">还没有记录到玩家下注</div>`;
    const key = state.sortKey;
    const dir = state.sortDir;
    const cmp = (a, b) => {
      const av = key === 'name' ? a.name : key === 'avgDeploy' ? (a.avgDeploy ?? -1) : a[key];
      const bv = key === 'name' ? b.name : key === 'avgDeploy' ? (b.avgDeploy ?? -1) : b[key];
      if (typeof av === 'string') return av.localeCompare(bv) * dir;
      return (av - bv) * dir;
    };
    const totalRounds = agg.players.reduce((s, p) => s + p.rounds, 0);
    const rtp = agg.wagered ? agg.returned / agg.wagered : null;
    const compact = !state.playersExpanded;
    let rows;
    if (compact) {
      rows = topByAbsNet(agg.players, 5);
      if (state.playerSorted) rows.sort(cmp);
    } else {
      rows = [...agg.players].sort(cmp);
    }
    const sorted = !compact || state.playerSorted;
    const th = (k, label, cls) =>
      `<th class="${cls || ''}" data-sort="${k}">${label}${sorted && state.sortKey === k ? (dir > 0 ? ' ▲' : ' ▼') : ''}</th>`;
    const more =
      agg.players.length > 5
        ? `<div class="morebar"><button data-act="players-more">${
            state.playersExpanded ? '收起（只看前 5）' : `展开全部（${agg.players.length} 人）`
          }</button><span>${compact ? '按净额绝对值取前 5 · 点表头可改排序' : '全部玩家'}</span></div>`
        : '';
    return `<div class="cards">
        ${card('玩家', agg.players.length)}
        ${card('总局数', totalRounds)}
        ${card('总押注', fmtCoin(agg.wagered))}
        ${card('总赔付', fmtCoin(agg.returned))}
        ${card('整体净额', signed(agg.returned - agg.wagered))}
        ${card('平均返还率', rtp == null ? '—' : pct(rtp), '理论 94%')}
      </div>
      ${more}
      <table>
      <thead><tr>
        ${th('name', '玩家', 'l')}${th('rounds', '局')}${th('wins', '胜')}${th('winRate', '胜率')}
        ${th('avgDeploy', '均开伞')}${th('wagered', '押注')}${th('returned', '赔付')}${th('net', '净额')}
      </tr></thead>
      <tbody>${rows
        .map(
          (p) => `<tr>
        <td class="l"><span class="who">${
          p.avatar
            ? `<img class="av" src="${esc(p.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
            : `<i class="av av-ph">${esc((p.name || '?').slice(0, 1))}</i>`
        }${esc(p.name)}</span> <span class="pill">${p.currency === 'copper' ? '铜板' : 'tok'}</span></td>
        <td>${p.rounds}</td><td>${p.wins}</td><td>${pct(p.winRate, 0)}</td>
        <td>${p.avgDeploy ? multRaw(p.avgDeploy) : '—'}</td>
        <td>${fmtCoin(p.wagered)}</td><td>${fmtCoin(p.returned)}</td>
        <td class="${p.net >= 0 ? 'up' : 'dn'}">${signed(p.net)}</td>
      </tr>`
        )
        .join('')}</tbody></table>
      <p class="hint">「均开伞」= 这个人平均在多少倍开伞（×1.00 ≈ 100 米）。</p>`;
  }

  function renderRounds() {
    const all = [...state.store.rounds].reverse();
    if (!all.length) return `<div class="empty">还没有结算的班次</div>`;
    const rs = state.roundsExpanded ? all : all.slice(0, 20);
    const more = `<div class="morebar"><button data-act="rounds-more">${
      state.roundsExpanded ? '收起（只看最近 20）' : `展开全部（${all.length} 班）`
    }</button><span>${state.roundsExpanded ? `共 ${all.length} 班` : `只显示最近 ${rs.length} 班`}</span></div>`;
    return `${more}<table>
      <thead><tr><th class="l">班次</th><th>安全线</th><th class="l">结果</th>
      <th>人</th><th>押注</th><th>赔付</th><th>庄盈</th></tr></thead>
      <tbody>${rs
        .map((r) => {
          const w = r.players.reduce((a, p) => a + p.bet, 0);
          const ret = r.players.reduce((a, p) => a + p.payout, 0);
          const house = w - ret;
          const res = r.exploded
            ? '<span style="color:#ef8f8f">机毁</span>'
            : `${meters(r.safe)} <span class="pill">${multRaw(r.safe)}</span>`;
          return `<tr>
            <td class="l">#${r.n}</td><td>${res}</td>
            <td class="l">${r.exploded ? '全员输' : '已开封'}</td>
            <td>${r.players.length}</td>
            <td>${fmtCoin(w)}</td><td>${fmtCoin(ret)}</td>
            <td class="${house >= 0 ? 'up' : 'dn'}">${signed(house)}</td>
          </tr>`;
        })
        .join('')}</tbody></table>`;
  }

  function renderCheck(st) {
    if (!st.total) return `<div class="empty">至少记录一班后才能校验</div>`;
    const rows = st.thresholds
      .map((t) => {
        const barW = Math.max(1, Math.round((t.measured ?? 0) * 100));
        const thW = Math.max(1, Math.round(t.theory * 100));
        const diff = t.measured == null ? null : t.measured - t.theory;
        return `<tr>
          <td class="l">≥ ×${t.t.toFixed(2)}</td>
          <td>${t.hit}/${t.n}</td>
          <td>${t.measured == null ? '—' : pct(t.measured)}</td>
          <td>${pct(t.theory)}</td>
          <td class="${diff == null ? '' : Math.abs(diff) < 0.08 ? '' : diff > 0 ? 'up' : 'dn'}">${
            diff == null ? '—' : (diff > 0 ? '+' : '') + (diff * 100).toFixed(1) + 'pp'
          }</td>
        </tr>`;
      })
      .join('');
    const est = estimateSiteParams(state.store.rounds);
    const crashDiff = est.crashRate == null ? null : est.crashRate - CRASH_MASS;
    const rtpDiff = est.rtp == null ? null : est.rtp - THEORY_RTP;
    const bonusDiff = est.bonus == null ? null : est.bonus - AC;
    const capTheory = (1 - CRASH_MASS) / MAX_MULT; // 顶格率理论值 = P(S≥50) = 0.94/50 ≈ 1.9%
    const capDiff = est.capRate == null ? null : est.capRate - capTheory;
    const fmtDiff = (d, unit) => (d == null ? '—' : (d > 0 ? '+' : '') + (unit === 'pp' ? (d * 100).toFixed(1) + 'pp' : d.toFixed(3) + '×'));
    const cells = [
      {
        label: '开局机毁率',
        measured: est.crashRate == null ? '—' : pct(est.crashRate),
        note: `假设 ${pct(CRASH_MASS)}`,
        diff: fmtDiff(crashDiff, 'pp'),
        bad: crashDiff != null && Math.abs(crashDiff) > 0.02,
        up: crashDiff > 0,
      },
      {
        label: '实际返还率 (RTP)',
        measured: est.rtp == null ? '—' : pct(est.rtp),
        note: `假设 ${pct(THEORY_RTP)}`,
        diff: fmtDiff(rtpDiff, 'pp'),
        bad: rtpDiff != null && Math.abs(rtpDiff) > 0.02,
        up: rtpDiff > 0,
      },
      {
        label: '赔付加成系数',
        measured: est.bonus == null ? '—' : est.bonus.toFixed(3) + '×',
        note: `假设 ${AC.toFixed(2)}×（${est.bonusSamples || 0} 笔真实赔付反推）`,
        diff: fmtDiff(bonusDiff, 'x'),
        bad: bonusDiff != null && Math.abs(bonusDiff) > 0.01,
        up: bonusDiff > 0,
      },
      {
        label: '顶格 5,000 米',
        measured: est.capRate == null ? '—' : pct(est.capRate, 2),
        note: `理论 ${pct(capTheory, 2)}`,
        diff: fmtDiff(capDiff, 'pp'),
        bad: capDiff != null && Math.abs(capDiff) > 0.005,
        up: capDiff > 0,
      },
    ];
    const estRows = cells
      .map(
        (c) => `<tr>
          <td class="l">${c.label}</td>
          <td>${c.measured}</td>
          <td>${c.note}</td>
          <td class="${c.bad ? (c.up ? 'up' : 'dn') : ''}">${c.diff}</td>
        </tr>`
      )
      .join('');
    return `
      <table><thead><tr><th class="l">实测 vs 假设</th><th>实测</th><th>假设</th><th>偏差</th></tr></thead>
        <tbody>${estRows}</tbody></table>
      <p class="hint">样本 ${est.samples} 班。假设来源：现行 bundle 赔付无加成（h3=1）+ 开局机毁率 6%（论坛 12,218 班实测 6.65%，对 5% 是 z≈8.4 排除）。RTP 只统计有押注记录的班次；赔付加成用站点帧里的真实 payout 反推（中位数）。偏差长期超过阈值说明假设过时，改脚本顶部常量即可。</p>
      <table><thead><tr><th class="l">开伞阈值</th><th>达标</th><th>实测存活</th><th>理论 (1−6%)/t</th><th>偏差</th></tr></thead>
      <tbody>${rows}</tbody></table>
      <p class="hint">理论值按 P(S≥t)=(1−6%)/t（赔付无加成，RTP 94%）；样本少于 30 班时偏差很正常。</p>`;
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function riskNum(key, label, min, step, max, hint) {
    const rk = runner.risk;
    return `<label class="fld"><span>${label}${hint ? `<i>${hint}</i>` : ''}</span>
      <input data-risk="${key}" type="number" min="${min}" step="${step}" max="${max}" value="${rk[key]}"></label>`;
  }

  /** 资金亏光概率对应的参数指纹：任何影响结果的参数变了都要重算 */
  function ruinSig() {
    const rk = liveRiskCfg();
    return [
      rk.betMode,
      rk.bet,
      rk.percent,
      rk.startBank,
      rk.maxBet,
      rk.ladderAfter,
      rk.ladderFactor,
      Number(runner.cfg.target) || 0,
      Math.floor(Number(runner.cfg.maxRounds) || 0),
    ].join('|');
  }

  function ruinFresh() {
    return !!runner.ruinEst && runner.ruinEst.sig === ruinSig();
  }

  /** 输入参数时只刷新运行锁和提示，不重建 DOM（不抢输入焦点） */
  function refreshLadderLock() {
    const body = CORE.right && CORE.right.body;
    if (!body) return;
    const btn = body.querySelector('[data-act="strat-run"]');
    const warn = body.querySelector('[data-run-reason]');
    if (runner.cfg.backtestMode) {
      // 回测不花钱，永远可点；参数问题在点击后给提示
      if (btn) btn.disabled = false;
      if (warn) warn.hidden = true;
      return;
    }
    const blocked = ladderBlocked(liveRiskCfg());
    const ready = !blocked;
    if (btn) btn.disabled = runner.running || !ready;
    if (warn) {
      warn.textContent = blocked || '';
      warn.hidden = ready;
    }
  }

  /** 运行按钮的可用性只由「模式」决定：回测永远可点，帧回调/整页重建都不许改 */
  function syncRunButtons(body) {
    if (!body) return;
    const btMode = !!runner.cfg.backtestMode;
    const run = body.querySelector('[data-act="strat-run"]');
    const stop = body.querySelector('[data-act="strat-stop"]');
    if (run) run.disabled = btMode ? false : runner.running || !strategyLadderReady();
    if (stop) stop.disabled = !runner.running;
  }

  function cancelRuin() {
    if (runner.ruinTimer) {
      clearTimeout(runner.ruinTimer);
      runner.ruinTimer = 0;
    }
    runner.ruinPending = false;
  }

  /** 手动「算资金亏光概率」/ 启动前补算 / 防抖到期自动算，都走这里。auto=true 不弹整页重渲染 */
  function computeRuin(opts) {
    const auto = !!(opts && opts.auto);
    cancelRuin();
    const rk = liveRiskCfg();
    const blocked = ladderBlocked(rk);
    if (blocked) {
      runner.ruinEst = null;
      if (!auto) stratLog(`无法计算：${blocked}`, 'dn');
      updateRuinBox();
      updateStrategyLive();
      return;
    }
    const cfg = {
      ...rk,
      target: runner.cfg.target,
      maxRounds: runner.cfg.maxRounds,
      stopLoss: 0,
      stopProfit: 0,
    };
    const est = ruinEstimate(state.store.rounds, cfg, { sims: 300, seed: 20261202 });
    runner.ruinEst = { sig: ruinSig(), result: est, at: Date.now() };
    const h = est.historical;
    const t = est.theory;
    stratLog(
      `资金亏光概率（${est.sims} 次 × ${est.horizon} 班）：历史 ${h ? pct(h.prob) : '—'} / 理论 ${pct(t.prob)}`,
      'n'
    );
    updateRuinBox();
    updateStrategyLive();
  }

  /** 参数变了：300ms 防抖后自动重算，期间 UI 显示「正在计算」 */
  function scheduleRuin() {
    if (runner.cfg.backtestMode) {
      cancelRuin();
      return;
    }
    if (runner.risk.betMode !== 'ladder') {
      cancelRuin();
      return;
    }
    if (!(asNum(runner.risk.maxBet, 0) > 0)) {
      // 没设单注上限是真错误：不排计算，框里直接写原因
      cancelRuin();
      updateRuinBox();
      return;
    }
    if (runner.ruinTimer) clearTimeout(runner.ruinTimer);
    runner.ruinPending = true;
    updateRuinBox();
    runner.ruinTimer = setTimeout(() => {
      runner.ruinTimer = 0;
      computeRuin({ auto: true });
    }, 300);
  }

  function updateRuinBox() {
    const body = CORE.right && CORE.right.body;
    if (!body) return;
    const box = body.querySelector('[data-ruin-box]');
    if (box) box.innerHTML = ruinBoxHtml();
  }

  function ruinSideText(side, label) {
    if (!side) return `${label}：暂无历史记录`;
    const avg = side.avgRuinRound == null ? '没亏光' : `平均撑到第 ${side.avgRuinRound.toFixed(1)} 班`;
    return `${label}：资金亏光 ${pct(side.prob)}，${avg}`;
  }

  function ruinBoxHtml() {
    const rk = liveRiskCfg();
    const blocked = ladderBlocked(rk);
    if (blocked) {
      return `<div class="ruin bad"><b>${blocked}，阶梯不能跑。</b>
        <span>在「单注上限」里填一个大于 0 的值。</span></div>`;
    }
    if (runner.ruinPending) {
      return `<div class="ruin"><b>正在计算资金亏光概率…</b>
        <span>参数刚改过，约 0.3 秒后出结果。</span></div>`;
    }
    const est = runner.ruinEst;
    if (!est || !ruinFresh()) {
      return `<div class="ruin bad">
        <b>还没算资金亏光概率。</b><span>点「运行」会自动先算一次；也可以现在点下面按钮。</span>
        <button data-act="strat-ruin">算资金亏光概率</button></div>`;
    }
    const r = est.result;
    const riskNote = r.skippedRisk && r.skippedRisk.length
      ? `<span class="i">未模拟：${r.skippedRisk.join('、')}（抽样样本没有时间戳）</span>`
      : '';
    const TIP =
      '统计口径：按当前策略与风控参数模拟多次——「历史重抽」从已记录班次里随机抽取，「理论抽样」按 95/安全线分布生成；' +
      '概率 = 资金亏光的次数 ÷ 总次数；「平均撑到第 N 班」只统计亏光的样本；不含止损止盈（否则会把真正的亏光风险藏起来）。';
    return `<div class="ruin">
      <b title="${TIP}">按当前策略与风控，资金亏光概率（预算 ${fmtInt(rk.startBank)}，最多 ${r.horizon} 班，${r.sims} 次抽样）：</b>
      <span>${ruinSideText(r.historical, '历史重抽')}</span>
      <span>${ruinSideText(r.theory, '理论抽样')}</span>
      ${riskNote}
      <button data-act="strat-ruin">重新计算</button>
    </div>`;
  }

  function strategyLadderReady() {
    const rk = liveRiskCfg();
    return rk.betMode !== 'ladder' || !ladderBlocked(rk);
  }

  /** 实盘提示行：目标倍数 / 单注上限变了要跟着变，帧刷新时单独更新这段文字 */
  function strategyHintHtml() {
    const c = runner.cfg;
    const rk = runner.risk;
    const target = Number(c.target) || 1;
    return `胜率参考：目标 ×${target.toFixed(2)} 的理论存活率约 ${pct(
      Math.min(1, (1 - CRASH_MASS) / target)
    )}（含 6% 机毁）。期望返还固定 94%（赔付无加成、机毁率 6%），不随倍数变化。单注按 100 的倍数对齐（最低 100）、上限 ${
      Number(rk.maxBet) > 0 ? fmtInt(rk.maxBet) : '不限'
    } 计算。`;
  }

  function strategyStatusHtml() {
    const c = runner.cfg;
    const st = runner.stats;
    const rk = runner.risk;
    const cur = state.current;
    const phase = cur ? cur.phase : null;
    const phaseText = { betting: '登机中', falling: '下坠中', settled: '结算中' }[phase] || '未知';
    const multNow = cur && Number.isFinite(cur.currentMultiplier) ? cur.currentMultiplier : null;
    const dailyNote =
      Number(rk.dailyLossLimit) > 0
        ? ` · 今日净额 <b class="${runner.daily.net >= 0 ? 'up' : 'dn'}">${signed(runner.daily.net)}</b>`
        : '';
    if (c.backtestMode) {
      return '回测模式：同一套参数离线回放，不会点任何站点按钮；结果在下方。';
    }
    if (!runner.running && runner.blockNotice) {
      return `<b class="dn">无法启动</b>：${esc(runner.blockNotice)} · 押 ${st.rounds} 班 · 净额 <b class="${st.net >= 0 ? 'up' : 'dn'}">${signed(st.net)}</b>${dailyNote}`;
    }
    const modeText = runner.mode === 'background' ? '后台模式：按帧判断' : '前台模式：定时器外推';
    if (runner.running) {
      return `<b class="live">运行中</b> · ${modeText} · ${phaseText}${multNow ? ` · 当前 ×${multNow.toFixed(2)}` : ''} · 第 ${runner.seenRounds}/${c.maxRounds} 班 · 押 ${st.rounds} 班 · 净额 <b class="${st.net >= 0 ? 'up' : 'dn'}">${signed(st.net)}</b>${dailyNote}${
        runner.cooldownLeft > 0 ? ` · 冷却剩 ${runner.cooldownLeft} 班` : rk.betMode === 'ladder' ? ` · 连亏 ${runner.lossStreak}` : ''
      }`;
    }
    if (runner.stopReason) {
      return `已停止：${esc(runner.stopReason)} · 押 ${st.rounds} 班 · 净额 <b class="${st.net >= 0 ? 'up' : 'dn'}">${signed(st.net)}</b>${dailyNote}`;
    }
    return '未运行。调好参数后点「运行」。';
  }

  function strategyLogHtml() {
    return runner.log.length
      ? `<ol class="log">${runner.log
          .slice(0, 14)
          .map((l) => `<li class="${l.tone}">${esc(l.line)}</li>`)
          .join('')}</ol>`
      : '<p class="empty">还没有执行记录</p>';
  }

  function btModeOn() {
    return !!runner.cfg.backtestMode;
  }

  function liveBtCfg() {
    const rk = liveRiskCfg();
    return normalizeBtCfg({
      ...rk,
      target: runner.cfg.target,
      maxRounds: runner.cfg.maxRounds,
      stopLoss: runner.cfg.stopLoss,
      stopProfit: runner.cfg.stopProfit,
      cooldownAfter: rk.cooldownAfter,
      cooldownRounds: rk.cooldownRounds,
      dailyLossLimit: rk.dailyLossLimit,
      sessionMinutes: rk.sessionMinutes,
    });
  }

  function renderStrategy() {
    const c = runner.cfg;
    const rk = runner.risk;
    const running = runner.running;
    const btMode = btModeOn();
    const ladderReady = strategyLadderReady();
    const noHistory = state.store.rounds.length === 0;

    // 运行中锁参数：启动时读的就是这一份，避免跑着跑着被悄悄改掉
    const ro = running ? 'disabled' : '';
    const num = (key, label, min, step, max, hint) => `
      <label class="fld"><span>${label}${hint ? `<i>${hint}</i>` : ''}</span>
        <input data-cfg="${key}" type="number" min="${min}" step="${step}" max="${max}" value="${c[key]}" ${ro}></label>`;
    const risk = (key, label, min, step, max, hint) => `
      <label class="fld"><span>${label}${hint ? `<i>${hint}</i>` : ''}</span>
        <input data-risk="${key}" type="number" min="${min}" step="${step}" max="${max}" value="${rk[key]}" ${ro}></label>`;
    const chk = (key, label) =>
      `<label class="chk"><input type="checkbox" data-cfg="${key}" ${c[key] ? 'checked' : ''} ${ro}><span>${label}</span></label>`;

    const modeField =
      rk.betMode === 'percent'
        ? risk('percent', '余额百分比', 0.01, 0.5, 100, '%')
        : num('bet', rk.betMode === 'ladder' ? '基础注额' : '押注 (tokens)', 100, 100, 100000, '100 起');
    const ladderFields =
      rk.betMode === 'ladder'
        ? `<div class="grid2">
            ${risk('ladderAfter', '连亏 N 班起加注', 1, 1, 50, '')}
            ${risk('ladderFactor', '每班加注倍率', 1.01, 0.1, 10, '×')}
          </div>
          ${!btMode ? `<div data-ruin-box>${ruinBoxHtml()}</div>` : ''}`
        : '';

    const runDisabled = btMode ? false : running || !ladderReady;
    const runLabel = btMode ? '跑回测' : '运行（实盘）';

    return `
      <div class="strat">
        <div class="strat-mode">
          <label class="chk"><input type="checkbox" data-cfg="backtestMode" ${c.backtestMode ? 'checked' : ''} ${running ? 'disabled' : ''}>
            <span>回测模式（用已记录班次离线回放，不真下注）</span></label>
          <span class="hint">${
            btMode
              ? '同一套参数：勾选时只回测，取消勾选后直接用它们实盘。'
              : '实盘模式：默认自动登机/开伞；第一次运行会要求确认「这是真实下注」，可随时取消勾选。'
          }</span>
        </div>

        <div class="sect"><b>下注</b><span>注额、目标、班数、止损止盈</span></div>
        <p class="hint" data-lot-hint>注额必须是 100 的倍数：倍率与基础注额组合后不是整百会向下对齐（基础 200 × 倍率 1.5 = 300 合法；基础 100 × 倍率 1.5 → 150 会按 100 下注）。</p>
        <div class="grid2">
          <label class="fld"><span>注额模式</span>
            <select data-risk="betMode" ${ro}>
              <option value="fixed" ${rk.betMode === 'fixed' ? 'selected' : ''}>固定金额</option>
              <option value="percent" ${rk.betMode === 'percent' ? 'selected' : ''}>余额百分比</option>
              <option value="ladder" ${rk.betMode === 'ladder' ? 'selected' : ''}>连亏阶梯</option>
            </select></label>
          ${num('target', '目标开伞倍数', 1, 0.05, 50, '×1.20 ≈ 120 m')}
        </div>
        <div class="grid2">
          ${modeField}
          ${risk('startBank', '策略预算', 100, 1000, 1e9, '虚拟余额')}
        </div>
        <div class="grid2">
          ${risk('maxBet', '单注上限', 0, 100, 1e9, '0=不限')}
          ${num('maxRounds', '最多班数', 1, 1, 999, '')}
        </div>
        <div class="grid2">
          ${num('stopLoss', '止损', 0, 100, 1e9, '0=不限')}
          ${num('stopProfit', '止盈', 0, 100, 1e9, '0=不限')}
        </div>
        ${ladderFields}
        ${
          btMode
            ? '<p class="hint">风控和执行参数只在实盘生效，回测不会用它们。</p>'
            : ''
        }
        <div class="sect"><b>风控</b><span>${btMode ? '仅实盘生效' : '单日、冷却、会话'}</span></div>
        <div class="grid2">
          ${risk('dailyLossLimit', '单日最大亏损', 0, 100, 1e9, '0=不限')}
          ${risk('sessionMinutes', '会话上限 (分)', 0, 1, 1440, '0=不限')}
        </div>
        <div class="grid2">
          ${risk('cooldownAfter', '连亏 N 班冷却', 0, 1, 50, '0=关')}
          ${risk('cooldownRounds', '冷却 M 班', 0, 1, 100, '0=关')}
        </div>
        <div class="sect"><b>执行</b><span>${btMode ? '仅实盘生效 · 默认打开' : '默认打开，可随时取消'}</span></div>
        <div class="chks">
          ${chk('autoBoard', '自动登机')}
          ${chk('autoDeploy', '自动开伞')}
        </div>
        <div class="grid2">
          ${num('leadMs', '提前量 (ms)', 0, 10, 1000, '抵消延迟')}
          <span></span>
        </div>
        <p class="hint">登机固定等 2s 再点（窗口有十几秒，等页面就绪）；开伞不加延迟，仍按「最后一帧 + 本地时间 + 13%/秒 + 提前量」外推。找不到按钮按 500ms 重试，同一按钮不连点。</p>
        <div class="row gap">
          <button class="go" data-act="strat-run" ${btMode ? 'data-bt="run"' : ''} ${runDisabled ? 'disabled' : ''}>${runLabel}</button>
          ${btMode ? '' : `<button data-act="strat-stop" ${running ? '' : 'disabled'}>停止</button>`}
        </div>
        ${running ? '<p class="hint">运行中：参数已锁定，改动在下次启动生效（先点「停止」再改）。</p>' : ''}
        ${
          !btMode
            ? `<p class="bt-warn" data-run-reason ${ladderBlocked(liveRiskCfg()) ? '' : 'hidden'}>${
                ladderBlocked(liveRiskCfg()) || ''
              }</p>`
            : ''
        }
        ${runner.blockNotice && !btMode ? `<p class="bt-warn" data-start-block>无法启动：${esc(runner.blockNotice)}</p>` : ''}
        <p class="status" data-strat-status>${strategyStatusHtml()}</p>
        ${
          btMode
            ? noHistory
              ? '<p class="bt-warn">还没有历史班次：先在 /sky 跑几班，再回来跑回测。</p>'
              : ''
            : `<p class="hint" data-strat-hint>${strategyHintHtml()}</p>
        <div data-strat-log>${strategyLogHtml()}</div>`
        }
      </div>
      ${btMode ? renderBacktest() : ''}`;
  }

  /* ---- 回测：共用上方参数，单组单行 ---- */
  function btSourceHtml(n) {
    return `数据源：本机已记录 <b>${n}</b> 班（最多 400，不使用外部文件）`;
  }

  function renderBacktest() {
    const available = state.store.rounds.length;
    return `<div class="bt">
      <div class="bt-hd"><b>回测</b><span>用本机已记录的班次离线回放，一次只跑上方这一套参数</span></div>
      <div class="bt-src" data-bt-src>${btSourceHtml(available)}</div>
      <p class="bt-warn" data-bt-nohist ${available ? 'hidden' : ''}>还没有历史班次：先在 /sky 跑几班，再回来回测。</p>
      ${
        bt.msg
          ? `<p class="bt-msg">${esc(bt.msg)}</p>`
          : '<p class="hint">上方参数就是本次回测参数；点上方「跑回测」。结果默认只显示关键列。</p>'
      }
      ${renderBtResults()}
    </div>`;
  }

  function renderBtResults() {
    const res = bt.result;
    if (!res) return `<p class="empty">调好参数后点上方「跑回测」。</p>`;
    const r = res.run;
    const ruin = r.ruined ? `<span class="dn">第 ${r.ruinedAt + 1} 班</span>` : '—';
    const tail = r.rows.slice(-24);
    const detail = tail.length
      ? `<details><summary>逐班明细（最近 ${tail.length} 班）</summary>
        <div class="bt-detail"><table><thead><tr><th class="l">班次</th><th>押注</th><th class="l">安全线</th><th class="l">结果</th><th>净额</th><th>资金</th></tr></thead>
        <tbody>${tail
          .map(
            (x) => `<tr>
            <td class="l">#${x.n || x.i + 1}</td>
            <td>${fmtCoin(x.bet)}</td>
            <td class="l">${x.exploded ? '<span class="dn">机毁</span>' : multRaw(x.safe)}</td>
            <td class="l">${x.cooling ? '<span>冷却</span>' : x.won ? `<span class="up">赢 ×${r.cfg.target.toFixed(2)}</span>` : '<span class="dn">输</span>'}</td>
            <td class="${x.net >= 0 ? 'up' : 'dn'}">${signed(x.net)}</td>
            <td>${fmtCoin(x.bank)}</td>
          </tr>`
          )
          .join('')}</tbody></table></div></details>`
      : '';
    const coolingNote = r.coolingRounds > 0 ? `<span>冷却 ${r.coolingRounds} 班未下注</span>` : '';
    return `<div class="chartbar"><span>净额曲线 · 本机 ${res.sourceCount} 班</span>${coolingNote}</div>
      ${r.stopReason ? `<p class="bt-warn" data-bt-stop>已停止：${esc(r.stopReason)}（共回放 ${r.rounds} 班）</p>` : ''}
      ${r.riskNotice ? `<p class="bt-warn" data-bt-risk-notice>${esc(r.riskNotice)}</p>` : ''}
      <canvas data-bt-chart height="110"></canvas>
      <table class="bt-sum"><thead><tr>
        <th>净额</th>
        <th title="最多亏了多少（括号里是占最初资金的比例）">最多亏了多少</th>
        <th title="最长连续输掉几班">最长连输</th>
        <th title="资金亏光 = 余额不够下一注所需金额">资金亏光</th>
        <th>返还率</th>
      </tr></thead><tbody>
        <tr>
          <td class="${r.finalNet >= 0 ? 'up' : 'dn'}">${signed(r.finalNet)}</td>
          <td>${fmtCoin(r.maxDrawdown)}<i>${pct(r.maxDrawdownPct)}</i></td>
          <td>${r.maxLossStreak}</td>
          <td class="bt-ruin" title="资金亏光 = 余额不够下一注所需金额">${ruin}</td>
          <td>${r.actualRtp == null ? '—' : pct(r.actualRtp)}</td>
        </tr>
      </tbody></table>
      ${
        r.ruin
          ? `<p class="bt-warn" title="按当前策略与风控模拟多次；只统计亏光的样本算「平均撑到第几班」；不含止损止盈。">按当前策略与风控，资金亏光概率：理论抽样 ${pct(r.ruin.theory.prob)}（${
              r.ruin.theory.avgRuinRound == null
                ? '没亏光'
                : `平均撑到第 ${r.ruin.theory.avgRuinRound.toFixed(1)} 班`
            }）· 历史重抽 ${r.ruin.historical ? pct(r.ruin.historical.prob) : '—'}</p>`
          : ''
      }
      ${r.sampleWarning ? `<p class="bt-warn">${r.sampleWarning}</p>` : ''}
      <p class="hint">实际返还率对照理论 94%（2026-12 核实：赔付无加成 + 机毁率 6%）。「资金亏光」= 余额不够下一注所需金额，「最多亏了多少」括号里是占最初资金的比例。</p>
      ${detail}`;
  }

  function drawBacktest(canvas, res) {
    if (!canvas || !res || !res.run || !res.run.rows.length) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 380;
    const h = 110;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.height = h + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const rows = res.run.rows;
    const vals = [0, ...rows.map((r) => r.cumNet)];
    let lo = Math.min(...vals);
    let hi = Math.max(...vals);
    if (hi - lo < 1) {
      hi += 1;
      lo -= 1;
    }
    const top = 10;
    const bottom = 10;
    const left = 32;
    const right = 6;
    const X = (i) => left + (rows.length <= 1 ? 0 : (i / rows.length) * (w - left - right));
    const Y = (v) => h - bottom - ((v - lo) / (hi - lo)) * (h - top - bottom);

    ctx.strokeStyle = 'rgba(255,255,255,.07)';
    ctx.fillStyle = 'rgba(200,180,150,.55)';
    ctx.font = '9px -apple-system, sans-serif';
    for (const p of [1, 0.5, 0]) {
      const v = lo + (hi - lo) * p;
      const yy = Y(v);
      ctx.beginPath();
      ctx.moveTo(left, yy);
      ctx.lineTo(w, yy);
      ctx.stroke();
      ctx.fillText(fmtCoin(v), 1, yy - 2);
    }
    if (lo < 0 && hi > 0) {
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(214,178,106,.45)';
      ctx.beginPath();
      ctx.moveTo(left, Y(0));
      ctx.lineTo(w, Y(0));
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.strokeStyle = '#d6b26a';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(X(0), Y(0));
    rows.forEach((r, i) => ctx.lineTo(X(i + 1), Y(r.cumNet)));
    ctx.stroke();
  }

  function runBacktest() {
    if (!runner.cfg.backtestMode) return;
    const rounds = state.store.rounds;
    if (!rounds.length) {
      bt.msg = '还没有历史班次：先在 /sky 跑几班，再回来回测';
      bt.result = null;
      renderNow();
      return;
    }
    const cfg = liveBtCfg();
    const blocked = ladderBlocked(cfg);
    if (blocked) {
      bt.msg = `${blocked}，回测不能跑（在「单注上限」里设置一个大于 0 的值）`;
      renderNow();
      return;
    }
    const r = playthrough(rounds, cfg);
    if (cfg.betMode === 'ladder') r.ruin = ruinEstimate(rounds, cfg, { sims: 200, seed: 20261202 });
    bt.result = { at: Date.now(), sourceCount: rounds.length, run: r };
    bt.msg = `回测完成：${rounds.length} 班`;
    renderNow();
  }

  function handleBacktestClick(act) {
    if (act === 'run') runBacktest();
  }

  function navHtml(tabs) {
    return tabs
      .map((k) => `<button data-tab="${k}" class="${k === state.tab ? 'on' : ''}">${TAB_LABELS[k]}</button>`)
      .join('');
  }

  function renderOverviewPanel(core, st) {
    const tip = core.shadow.querySelector('.tip');
    if (tip) tip.hidden = true;
    core.sub.textContent = st.total ? `${st.total} 班 · ${state.store.rounds.reduce((a, r) => a + r.players.length, 0)} 人次` : '还没有数据';
    core.body.innerHTML = renderOverview(st);
    drawChart(core.body.querySelector('canvas'), state.store.rounds, state.chart);
  }

  function tabHtml(st) {
    switch (state.tab) {
      case 'overview':
        return renderOverview(st);
      case 'players':
        return renderPlayers();
      case 'rounds':
        return renderRounds();
      case 'strategy':
        return renderStrategy();
      default:
        return renderCheck(st);
    }
  }

  /** 正在编辑的控件快照：重建 DOM 后按 data 属性找回，值/光标/滚动都还原 */
  function editorSnapshot(core) {
    if (!core || !core.shadow) return null;
    const ae = core.shadow.activeElement;
    if (!ae) return null;
    if (ae.tagName !== 'INPUT' && ae.tagName !== 'SELECT' && ae.tagName !== 'TEXTAREA') return null;
    const d = ae.dataset || {};
    let sel = '';
    if (d.cfg) sel = `[data-cfg="${d.cfg}"]`;
    else if (d.risk) sel = `[data-risk="${d.risk}"]`;
    else if ('chartwin' in d) sel = '[data-chartwin]';
    if (!sel) return null;
    return {
      sel,
      tag: ae.tagName,
      type: ae.type,
      value: ae.value,
      checked: ae.checked,
      start: ae.selectionStart,
      end: ae.selectionEnd,
      dir: ae.selectionDirection,
      scroll: core.body.scrollTop,
    };
  }

  function restoreEditor(core, snap) {
    if (!snap) return;
    const el = core.body.querySelector(snap.sel);
    if (!el) return;
    try {
      if (snap.type === 'checkbox') el.checked = snap.checked;
      else el.value = snap.value;
    } catch {
      /* ignore */
    }
    try {
      el.focus({ preventScroll: true });
    } catch {
      try {
        el.focus();
      } catch {
        /* ignore */
      }
    }
    if (snap.tag !== 'SELECT' && snap.type !== 'number' && typeof el.setSelectionRange === 'function') {
      try {
        el.setSelectionRange(snap.start, snap.end, snap.dir || 'none');
      } catch {
        /* ignore */
      }
    }
    core.body.scrollTop = snap.scroll;
  }

  /** 被动刷新（socket 帧/状态 tick）时只更新文字，不重建正在编辑的表单 */
  function updateStrategyLive() {
    const body = CORE.right && CORE.right.body;
    if (!body) return;
    const status = body.querySelector('[data-strat-status]');
    if (status) status.innerHTML = strategyStatusHtml();
    const log = body.querySelector('[data-strat-log]');
    if (log) log.innerHTML = strategyLogHtml();
    const src = body.querySelector('[data-bt-src]');
    if (src) src.innerHTML = btSourceHtml(state.store.rounds.length);
    const nohist = body.querySelector('[data-bt-nohist]');
    if (nohist) nohist.hidden = state.store.rounds.length > 0;
    const hint = body.querySelector('[data-strat-hint]');
    if (hint) hint.innerHTML = strategyHintHtml();
    syncRunButtons(body);
    refreshLadderLock();
  }

  function renderNow(force) {
    ensureUI();
    const passive = force === false;
    if (!passive) state.chartHovering = false;
    const docked = state.docked;
    const st = stats(state.store.rounds);
    const agg = aggregate(state.store.rounds);
    const edge = agg.wagered ? (agg.returned - agg.wagered) / agg.wagered : null;

    // ---------- 左：概览（仅停靠时出现） ----------
    const L = CORE.left;
    const snapL = editorSnapshot(L);
    if (docked) {
      L.wrap.classList.add('docked');
      L.panel.hidden = false;
      L.panel.style.position = '';
      L.panel.style.left = '';
      L.panel.style.top = '';
      L.panel.style.right = '';
      L.panel.style.bottom = '';
      L.grip.style.display = '';
      L.wrap.querySelector('[data-act="collapse"]').style.display = 'none';
      L.foot.style.display = 'none';
      L.fab.hidden = true;
      if (!(passive && (snapL || state.chartHovering))) {
        renderOverviewPanel(L, st);
        restoreEditor(L, snapL);
      }
    } else {
      L.host.style.display = 'none';
    }

    // ---------- 右：其他标签 ----------
    const R = CORE.right;
    const snapR = editorSnapshot(R);
    R.wrap.classList.toggle('docked', docked);
    const tabs = docked ? TAB_RIGHT : TAB_ALL;
    if (!tabs.includes(state.tab)) state.tab = docked ? 'players' : 'overview';
    R.nav.innerHTML = navHtml(tabs);

    if (docked) {
      R.panel.hidden = false;
      R.fab.hidden = true;
      R.panel.style.width = '';
      R.panel.style.height = '';
      R.panel.style.maxHeight = '';
      // 浮窗拖动过的话，panel 上会留 position:fixed/left/top；进停靠必须清掉，否则整块飞出侧栏
      R.panel.style.position = '';
      R.panel.style.left = '';
      R.panel.style.top = '';
      R.panel.style.right = '';
      R.panel.style.bottom = '';
      R.grip.style.display = '';
      R.wrap.querySelector('[data-act="collapse"]').style.display = 'none';
    } else {
      R.grip.style.display = '';
      R.wrap.querySelector('[data-act="collapse"]').style.display = '';
      const av = state.floatAvoid;
      R.wrap.style.top = av ? 'auto' : '';
      R.wrap.style.bottom = av ? `${av.bottom}px` : '';
      if (state.collapsed) {
        R.panel.hidden = true;
        R.fab.hidden = false;
        R.fab.textContent = runner.stopReason ? '✈ 已停止 · 展开' : '✈ 航班记录';
        return;
      }
      R.panel.hidden = false;
      R.fab.hidden = true;
      if (state.size) {
        R.panel.style.width = `${state.size.w}px`;
        R.panel.style.height = `${state.size.h}px`;
        R.panel.style.maxHeight = av ? `${av.maxH}px` : 'none';
      } else {
        R.panel.style.width = '';
        R.panel.style.height = '';
        R.panel.style.maxHeight = av ? `${av.maxH}px` : '';
      }
    }

    R.sub.textContent = `${st.total} 班 · ${state.store.rounds.reduce((a, r) => a + r.players.length, 0)} 人次`;
    R.edge.textContent = edge == null ? '等待数据…' : `实际返还 ${pct(1 + edge)} · 理论 94%`;
    if (passive && state.tab === 'strategy' && R.body.querySelector('.strat')) {
      // 帧刷新一律不重建策略/回测 DOM：只更新状态行、日志、按钮锁、数据源计数
      updateStrategyLive();
    } else {
      R.body.innerHTML = tabHtml(st);
      if (state.tab === 'overview' && !docked) drawChart(R.body.querySelector('canvas'), state.store.rounds, state.chart);
      if (state.tab === 'strategy') {
        syncRunButtons(R.body);
        drawBacktest(R.body.querySelector('[data-bt-chart]'), bt.result);
      }
      restoreEditor(R, snapR);
    }
  }

  function drawChart(canvas, rounds, type) {
    if (type === 'bar') drawBar(canvas, rounds);
    else drawLine(canvas, rounds);
  }

  function chartTipHtml(r) {
    if (!r) return '';
    const no = r.n || r.id || '?';
    if (r.exploded || r.safe == null) {
      return `<b>#${esc(String(no))}</b><br>状态：<span class="dn">机毁（全员输）</span><br>安全线 &lt; ×1.00`;
    }
    const capped = r.safe >= MAX_MULT - 1e-9;
    return `<b>#${esc(String(no))}</b><br>安全线 ×${r.safe.toFixed(2)} · ${fmtInt(r.safe * M_PER_UNIT)} m<br>状态：<span class="up">落地</span> · ${
      capped ? '<span class="gold">顶格 50× · 5,000 m</span>' : '未顶格'
    }`;
  }

  function bindChartHover(canvas, pts) {
    if (!canvas || !pts || !pts.length) return;
    const root = canvas.getRootNode && canvas.getRootNode();
    const tip = root && root.querySelector ? root.querySelector('.tip') : null;
    const narrow = (canvas.clientWidth || 0) < 320;
    const hit = narrow ? 11 : 14;
    canvas.style.cursor = 'crosshair';
    canvas.onmouseenter = () => {
      state.chartHovering = true;
    };
    canvas.onmousemove = (ev) => {
      if (!tip) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = (ev.clientX - rect.left) * ((canvas.clientWidth || rect.width) / rect.width);
      const y = (ev.clientY - rect.top) * ((canvas.clientHeight || rect.height) / rect.height);
      let best = null;
      let bd = Infinity;
      for (const p of pts) {
        const d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
        if (d < bd) {
          bd = d;
          best = p;
        }
      }
      if (!best || bd > hit * hit) {
        tip.hidden = true;
        return;
      }
      tip.innerHTML = chartTipHtml(best.r);
      tip.hidden = false;
      const tw = tip.offsetWidth;
      const th = tip.offsetHeight;
      let tx = ev.clientX + 12;
      let ty = ev.clientY - th - 8;
      if (tx + tw > window.innerWidth - 8) tx = ev.clientX - tw - 12;
      if (tx < 8) tx = 8;
      if (ty < 8) ty = ev.clientY + 14;
      if (ty + th > window.innerHeight - 8) ty = window.innerHeight - th - 8;
      tip.style.left = `${Math.round(tx)}px`;
      tip.style.top = `${Math.round(ty)}px`;
    };
    canvas.onmouseleave = () => {
      state.chartHovering = false;
      if (tip) tip.hidden = true;
    };
  }

  function drawBar(canvas, rounds) {
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 320;
    const h = 132;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.height = h + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const rs = chartWindow(rounds, state.chartWin);
    if (!rs.length) {
      canvas.__pts = [];
      return;
    }
    const narrow = w < 320;
    const leftPad = narrow ? 22 : 26;
    const lo = 1;
    const hi = MAX_MULT;
    const padTop = 12;
    const base = h - 14;
    const yOf = (m) => {
      const t = (Math.log(Math.max(m, lo)) - Math.log(lo)) / (Math.log(hi) - Math.log(lo));
      return base - t * (base - padTop);
    };

    // 网格与刻度
    ctx.strokeStyle = 'rgba(255,255,255,.07)';
    ctx.fillStyle = 'rgba(200,180,150,.55)';
    ctx.font = `${narrow ? 8 : 9}px -apple-system, sans-serif`;
    for (const m of [1, 2, 5, 10, 20, 50]) {
      const yy = yOf(m);
      ctx.beginPath();
      ctx.moveTo(leftPad, yy);
      ctx.lineTo(w, yy);
      ctx.stroke();
      ctx.fillText('×' + m, 2, yy - 2);
    }

    const slot = (w - leftPad - 2) / Math.max(1, rs.length);
    const bw = Math.max(2, Math.min(narrow ? 12 : 16, slot * 0.72));
    const pts = [];
    rs.forEach((r, i) => {
      const x = leftPad + i * slot + (slot - bw) / 2;
      const cx = x + bw / 2;
      if (r.exploded) {
        ctx.fillStyle = 'rgba(239,143,143,.9)';
        ctx.fillRect(x, base - 3, bw, 3);
        pts.push({ x: cx, y: base - 2, r });
        return;
      }
      if (r.safe == null) {
        pts.push({ x: cx, y: base - 2, r });
        return;
      }
      const y = yOf(r.safe);
      const capped = r.safe >= MAX_MULT - 1e-9;
      const grad = ctx.createLinearGradient(0, y, 0, base);
      if (capped) {
        grad.addColorStop(0, 'rgba(244,223,174,.95)');
        grad.addColorStop(1, 'rgba(214,178,106,.45)');
      } else {
        grad.addColorStop(0, 'rgba(214,178,106,.9)');
        grad.addColorStop(1, 'rgba(143,107,50,.35)');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, bw, base - y);
      pts.push({ x: cx, y: Math.max(y, base - 2), r });
    });

    ctx.strokeStyle = 'rgba(214,178,106,.35)';
    ctx.beginPath();
    ctx.moveTo(leftPad, base);
    ctx.lineTo(w, base);
    ctx.stroke();
    canvas.__pts = pts;
    bindChartHover(canvas, pts);
  }

  function drawLine(canvas, rounds) {
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 320;
    const h = 132;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.height = h + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const rs = chartWindow(rounds, state.chartWin);
    if (!rs.length) {
      canvas.__pts = [];
      return;
    }
    const narrow = w < 320;
    const lo = 1;
    const hi = MAX_MULT;
    const y = (m) => {
      const t = (Math.log(Math.max(m, lo)) - Math.log(lo)) / (Math.log(hi) - Math.log(lo));
      return h - 8 - t * (h - 20);
    };
    const x = (i) => 6 + (i / Math.max(1, rs.length - 1)) * (w - 12);

    // 网格
    ctx.strokeStyle = 'rgba(255,255,255,.08)';
    ctx.fillStyle = 'rgba(200,180,150,.55)';
    ctx.font = `${narrow ? 8 : 9}px -apple-system, sans-serif`;
    for (const m of [1, 2, 5, 10, 20, 50]) {
      const yy = y(m);
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(w, yy);
      ctx.stroke();
      ctx.fillText('×' + m, 2, yy - 2);
    }

    // 顶格虚线
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = 'rgba(214,178,106,.4)';
    ctx.beginPath();
    ctx.moveTo(0, y(MAX_MULT));
    ctx.lineTo(w, y(MAX_MULT));
    ctx.stroke();
    ctx.setLineDash([]);

    // 折线
    ctx.strokeStyle = 'rgba(214,178,106,.85)';
    ctx.lineWidth = narrow ? 1.2 : 1.4;
    ctx.beginPath();
    let started = false;
    rs.forEach((r, i) => {
      if (r.exploded || r.safe == null) return;
      const xx = x(i);
      const yy = y(r.safe);
      if (!started) {
        ctx.moveTo(xx, yy);
        started = true;
      } else ctx.lineTo(xx, yy);
    });
    ctx.stroke();

    // 点
    const pts = [];
    rs.forEach((r, i) => {
      if (r.exploded || r.safe == null) {
        const yy = h - 6;
        ctx.fillStyle = '#ef8f8f';
        ctx.beginPath();
        ctx.arc(x(i), yy, narrow ? 1.8 : 2, 0, Math.PI * 2);
        ctx.fill();
        pts.push({ x: x(i), y: yy, r });
        return;
      }
      const yy = y(r.safe);
      ctx.fillStyle = r.safe >= MAX_MULT ? '#f4dfae' : 'rgba(214,178,106,.9)';
      ctx.beginPath();
      ctx.arc(x(i), yy, r.safe >= MAX_MULT ? (narrow ? 2.2 : 2.6) : narrow ? 1.6 : 1.8, 0, Math.PI * 2);
      ctx.fill();
      pts.push({ x: x(i), y: yy, r });
    });
    canvas.__pts = pts;
    bindChartHover(canvas, pts);
  }

  function exportCsv() {
    const head = ['班次', '结果', '安全线(倍)', '安全线(米)', '玩家', '押注', '币种', '开伞(倍)', '赔付', '净额', '状态'];
    const lines = [head.join(',')];
    for (const r of state.store.rounds) {
      if (!r.players.length) {
        lines.push([r.n, r.exploded ? '机毁' : '已落地', r.safe ?? '', r.safe ? Math.round(r.safe * 100) : '', '', '', '', '', '', '', ''].join(','));
        continue;
      }
      for (const p of r.players) {
        lines.push(
          [
            r.n,
            r.exploded ? '机毁' : '已落地',
            r.safe ?? '',
            r.safe ? Math.round(r.safe * 100) : '',
            JSON.stringify(p.name),
            p.bet,
            p.currency,
            p.deploy ?? '',
            p.payout,
            p.net,
            p.status ?? '',
          ].join(',')
        );
      }
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `sky-journal-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  /* ------------------------------------------------------------------ *
   * 启动
   * ------------------------------------------------------------------ */
  function boot() {
    state.store = loadStore();
    loadStrategy();
    loadRisk();
    loadDaily();
    loadSize();
    loadChartWin();
    loadLists();
    loadDockW();
    loadMode();
    for (const r of state.store.rounds) state.seen.add(r.id);
    hookWebSocket();
    hookFetch();
    runner.mode = modeFromHidden(document.hidden);
    document.addEventListener('visibilitychange', applyRunnerMode);
    void requestWakeLock();

    const attach = () => {
      ensureUI();
      renderNow();
      applyDocking();
      startPolling();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach, { once: true });
    else attach();

    // 路由/尺寸变化时重新决定停靠还是浮动
    setInterval(applyDocking, 600);
    window.addEventListener('resize', () => {
      applyDocking();
      if (dockState.container) refreshDockCols();
      scheduleRender(true);
    });
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = {
      buildRecord,
      aggregate,
      stats,
      payoutOf,
      estimateSiteParams,
      parseSocketFrame,
      growMultiplier,
      AC,
      CRASH_MASS,
      THEORY_RTP,
      btDefaults,
      riskDefaults,
      normalizeBetCfg,
      normalizeBtCfg,
      normalizeRiskCfg,
      betSize,
      betPlan,
      cooldownTick,
      modeFromHidden,
      boardWaitReady,
      retryDue,
      dayKey,
      rollDaily,
      applyDaily,
      dailyLimitHit,
      sessionExpired,
      ladderBlocked,
      ruinEstimate,
      playthrough,
      chartWindow,
      topByAbsNet,
      migrateStrategyCfg,
      STRAT_DEFAULTS,
    };
  } else {
    boot();
  }
})();
