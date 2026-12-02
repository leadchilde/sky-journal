// ==UserScript==
// @name         跳伞航班记录仪
// @namespace    dsh.local/sky-journal
// @version      1.3.0
// @description  记录每一班「极限跳伞」：安全线、押注、开伞倍数、赔付与盈亏；策略执行器支持固定/百分比/连亏阶梯注额与风控；概览图可调窗口并悬停看数值；可离线回放并估算打爆概率。数据只存在本机。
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
   * 常量（来自站点前端 bundle：$C=.965 EC=.95 AC=$C/EC B4=100 D4=50）
   * ------------------------------------------------------------------ */
  const AC = 0.965 / 0.95;   // 0.965/0.95 = 1.015789…  赔付倍数 = m * AC
  const M_PER_UNIT = 100;    // 1.00x = 100 米
  const MAX_MULT = 50;       // 安全线上限 50x = 5,000 米
  const CRASH_MASS = 0.05;   // 5% 的班开局机毁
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
  function payoutOf(bet, deployMult) {
    return Math.floor(bet * deployMult * AC);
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
      const payout = won && p.deploy !== null ? payoutOf(p.bet, p.deploy) : 0;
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
      // 理论存活率：P(S>=t)=0.95/t（t<=50）
      const theory = Math.min(1, 0.95 / t);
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
    autoBoard: true,
    autoDeploy: true,
    leadMs: 0,        // 提前量：抵消点击到服务端的延迟
    dryRun: true,
  };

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
    ruinEst: null,
    log: [],
    stopReason: '',
    lastActionAt: 0,
  };

  function loadStrategy() {
    try {
      const raw = localStorage.getItem(STRAT_KEY);
      if (!raw) return;
      const cfg = JSON.parse(raw);
      if (cfg && typeof cfg === 'object') runner.cfg = { ...STRAT_DEFAULTS, ...cfg };
    } catch {
      /* ignore */
    }
  }

  function saveStrategy() {
    try {
      localStorage.setItem(STRAT_KEY, JSON.stringify(runner.cfg));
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

  function runnerBet() {
    return betSize(runner.risk, { bank: runnerBank(), lossStreak: runner.lossStreak });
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

  function findBoardButton() {
    return siteButtons().find((b) => {
      const t = (b.textContent || '').trim();
      return t.indexOf('登机') === 0 && !b.disabled;
    });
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

    // 记录倍数样本：用本地时钟做外推，抵消 socket 帧间隔
    if (state.phase === 'falling' && Number.isFinite(Number(state.currentMultiplier))) {
      runner.sample = { m: Number(state.currentMultiplier), t: now() };
    }

    if (fromTimer) {
      maybeDeploy(state, r);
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
          if (!cfg.dryRun && cfg.target > 1) {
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
        runner.lossStreak = won ? 0 : runner.lossStreak + 1;
        addDailyNet(net);
        runner.seenRounds++;
      } else if (!wasCooling) {
        stratLog(`#${r.n} 本班没押（跳过）`, 'n');
      }

      // 冷却按「已结算的班」推进；冷却期不登机，但班数照跑
      if (wasCooling) {
        runner.cooldownLeft = nextCooldown(runner.risk, { cooldownLeft: runner.cooldownLeft, wasCooling: true });
        if (!mine) {
          runner.seenRounds++;
          stratLog(`#${r.n} 冷却中，本班不登机（剩 ${runner.cooldownLeft} 班）`, 'n');
        }
      } else if (mine) {
        runner.cooldownLeft = nextCooldown(runner.risk, { lossStreak: runner.lossStreak, wasCooling: false });
        if (runner.cooldownLeft > 0) stratLog(`连亏 ${runner.lossStreak} 班，强制冷却 ${runner.cooldownLeft} 班`, 'dn');
      }

      checkStop();
      scheduleRender(true);
      return;
    }

    // 登机：冷却期不自动登机
    if (state.phase === 'betting' && cfg.autoBoard && !r.boarded && !r.boarding && runner.cooldownLeft === 0) {
      if (boardedInDom(state)) {
        r.boarded = true;
      } else {
        const left = (Number(state.phaseEndsAt) || 0) - (Number(state.serverNow) || Date.now());
        if (left > 1500) {
          const bet = runnerBet();
          if (runnerBank() < bet) {
            stopRunner(`预算不足：余额 ${fmtInt(runnerBank())} < 单注 ${fmtInt(bet)}`);
            return;
          }
          if (cfg.dryRun) {
            r.boarded = true;
            r.bet = bet;
            stratLog(`#${r.n} 试运行：假设押 ${fmtInt(bet)}`, 'n');
          } else {
            const btn = findBoardButton();
            const input = findBetInput();
            if (btn && input) {
              r.boarding = true; // 立刻上锁，挡住这 60ms 内的重复帧
              setNativeValue(input, bet);
              setTimeout(() => {
                try {
                  const b2 = findBoardButton();
                  if (b2) {
                    b2.click();
                    r.boarded = true;
                    r.bet = bet;
                    stratLog(`#${r.n} 登机 ${fmtInt(bet)}`, 'n');
                  } else if (boardedInDom(state)) {
                    r.boarded = true;
                    r.bet = bet;
                    stratLog(`#${r.n} 已登机（页面状态确认）`, 'n');
                  } else {
                    r.boarding = false;
                    stratLog(`#${r.n} 没找到登机按钮`, 'dn');
                  }
                } finally {
                  scheduleRender(true);
                }
              }, 60);
            } else {
              stratLog(`#${r.n} 找不到押注框/登机按钮`, 'dn');
            }
          }
        }
      }
    }

    // 手动登机也算
    if (!r.boarded && state.phase !== 'betting' && myPlayer(state)) r.boarded = true;
    maybeDeploy(state, r);
  }

  function maybeDeploy(state, r) {
    const cfg = runner.cfg;
    if (!cfg.autoDeploy || r.deployed || r.done) return;
    if (state.phase !== 'falling') return;
    if (!r.boarded) return;

    const predicted = predictedMultiplier(state);
    if (predicted === null) return;
    // 提前量：把判定阈值往回推，抵消点击到服务端之间的延迟
    const lead = Math.max(0, Number(cfg.leadMs) || 0);
    const threshold = cfg.target * Math.pow(GROWTH, -lead / 1000);
    if (predicted < threshold) return;

    if (cfg.dryRun) {
      r.deployed = true;
      r.depth = predicted;
      stratLog(`#${r.n} 试运行：在 ×${predicted.toFixed(2)} 开伞`, 'n');
      scheduleRender(true);
      return;
    }

    const btn = findDeployButton();
    if (!btn) {
      if (!r.warned) {
        r.warned = true;
        stratLog(`#${r.n} 开伞按钮还没出现，继续等`, 'n');
      }
      return;
    }
    btn.click();
    r.deployed = true;
    r.depth = predicted;
    stratLog(`#${r.n} 开伞 ×${predicted.toFixed(2)}（目标 ×${cfg.target}）`, 'n');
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

  function startRunner() {
    const rk = normalizeRiskCfg(runner.risk);
    runner.daily = rollDaily(runner.daily, Date.now());
    saveDaily();

    // 阶梯：没设上限 / 没算过破产概率，一律不许跑
    const blocked = ladderBlocked(rk);
    if (blocked) {
      runner.stopReason = blocked;
      stratLog(`无法开始：${blocked}`, 'dn');
      scheduleRender(true);
      return;
    }
    if (rk.betMode === 'ladder') {
      const est = runner.ruinEst;
      if (!est || est.sig !== ruinSig()) {
        runner.stopReason = '阶梯参数还没算破产概率';
        stratLog('无法开始：先点「算破产概率」，看到打爆概率才允许跑阶梯', 'dn');
        scheduleRender(true);
        return;
      }
      const h = est.result.historical;
      const t = est.result.theory;
      stratLog(
        `阶梯破产概率（${est.result.sims} 次 × ${est.result.horizon} 班）：历史 ${h ? pct(h.prob) : '—'} / 理论 ${pct(t.prob)}`,
        'n'
      );
    }
    if (dailyLimitHit(rk, runner.daily.net)) {
      runner.stopReason = `今日已亏 ${signed(runner.daily.net)}，达到单日上限`;
      stratLog(`无法开始：${runner.stopReason}`, 'dn');
      scheduleRender(true);
      return;
    }

    runner.running = true;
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
    if (runner.cfg.dryRun) stratLog('试运行模式：不会真的押注', 'n');
    if (runner.timer) clearInterval(runner.timer);
    // 40ms 快循环：不等 socket 帧，用本地时钟外推倍数来抓开伞时机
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
    }, 40);
    scheduleRender(true);
  }

  function stopRunner(reason) {
    if (!runner.running) return;
    runner.running = false;
    if (runner.timer) {
      clearInterval(runner.timer);
      runner.timer = 0;
    }
    runner.stopReason = reason || '手动停止';
    stratLog(`停止：${runner.stopReason}`, 'dn');
    scheduleRender(true);
  }

  /* ------------------------------------------------------------------ *
   * 回放回测：拿已记录的班次离线重放任意参数，不产生任何真实操作
   * 纯函数，只读传入的 rounds；不点站点按钮、不发请求、不写 localStorage
   * ------------------------------------------------------------------ */
  const BT_KEY = 'dsh.sky-journal.backtest.v1';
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
    };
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
  function betSize(cfg, ctx) {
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
    if (bet < minBet) bet = minBet;
    if (maxBet > 0 && bet > maxBet) bet = maxBet;
    return Math.max(1, Math.floor(bet));
  }

  /** 纯函数：一班的冷却状态推进。wasCooling=该班是否处于冷却期 */
  function nextCooldown(cfg, ctx) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    const after = Math.max(0, Math.floor(asNum(c.cooldownAfter, 0)));
    const rounds = Math.max(0, Math.floor(asNum(c.cooldownRounds, 0)));
    const left = Math.max(0, Math.floor(asNum(ctx && ctx.cooldownLeft, 0)));
    const streak = Math.max(0, Math.floor(asNum(ctx && ctx.lossStreak, 0)));
    if (ctx && ctx.wasCooling) return left > 0 ? left - 1 : 0;
    if (after > 0 && rounds > 0 && streak >= after) return rounds;
    return 0;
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
    let wins = 0;
    let wagered = 0;
    let returned = 0;
    let ruined = false;
    let ruinedAt = null;
    let stopReason = '';

    for (let i = 0; i < src.length && (c.maxRounds === 0 || rows.length < c.maxRounds); i++) {
      const bet = betSize(c, { bank, lossStreak: streak });
      if (bank < bet) {
        ruined = true;
        ruinedAt = i;
        stopReason = `破产：余额 ${Math.floor(bank)} 不够单注 ${bet}`;
        break;
      }
      const r = src[i] || {};
      const safeNum = Number(r.safe);
      const exploded = r.exploded === true || !Number.isFinite(safeNum);
      const safe = exploded ? null : safeNum;
      const won = !exploded && safe >= c.target;
      const payout = won ? payoutOf(bet, c.target) : 0;
      const net = payout - bet;
      bank += net;
      wagered += bet;
      returned += payout;
      if (won) {
        wins++;
        streak = 0;
      } else {
        streak++;
        if (streak > maxLossStreak) maxLossStreak = streak;
      }
      if (bank > peak) peak = bank;
      const dd = peak - bank;
      if (dd > maxDrawdown) {
        maxDrawdown = dd;
        maxDrawdownPct = peak > 0 ? dd / peak : 0;
      }
      rows.push({
        i,
        n: Number(r.n) || 0,
        at: Number(r.at) || 0,
        safe,
        exploded,
        bet,
        won,
        payout,
        net,
        bank,
        cumNet: bank - c.startBank,
      });
      if (c.stopLoss > 0 && bank - c.startBank <= -c.stopLoss) {
        stopReason = `触发止损 ${c.stopLoss}`;
        break;
      }
      if (c.stopProfit > 0 && bank - c.startBank >= c.stopProfit) {
        stopReason = `触发止盈 ${c.stopProfit}`;
        break;
      }
    }

    if (!stopReason && c.maxRounds > 0 && rows.length >= c.maxRounds) stopReason = `跑满 ${c.maxRounds} 班`;
    const lowSample = rows.length < 10;
    return {
      cfg: c,
      available: src.length,
      rows,
      rounds: rows.length,
      wins,
      losses: rows.length - wins,
      finalBank: bank,
      finalNet: bank - c.startBank,
      maxDrawdown,
      maxDrawdownPct,
      maxLossStreak,
      wagered,
      returned,
      actualRtp: wagered > 0 ? returned / wagered : null,
      theoryRtp: 0.965,
      ruined,
      ruinedAt,
      stopReason,
      sourceExhausted: !ruined && stopReason === '',
      lowSample,
      sampleWarning: lowSample ? `样本不足：本次只回放了 ${rows.length} 班（<10），结果波动很大，仅供参考` : null,
    };
  }

  /** 解析导入的 JSON：既接受 {rounds:[...]}，也接受直接数组 */
  function parseRoundsJson(text) {
    let data;
    try {
      data = JSON.parse(String(text));
    } catch {
      return { ok: false, error: '不是合法的 JSON 文件', rounds: [], skipped: 0 };
    }
    const arr = Array.isArray(data) ? data : Array.isArray(data && data.rounds) ? data.rounds : null;
    if (!arr) return { ok: false, error: 'JSON 里找不到 rounds 数组', rounds: [], skipped: 0 };

    const rounds = [];
    let skipped = 0;
    for (const r of arr) {
      if (!r || typeof r !== 'object') {
        skipped++;
        continue;
      }
      const id = String(r.id ?? r.roundId ?? r.roundNumber ?? '').trim();
      if (!id) {
        skipped++;
        continue;
      }
      const rawSafe = r.safe ?? r.safeMultiplier;
      const safeNum = rawSafe === null || rawSafe === undefined || rawSafe === '' ? NaN : Number(rawSafe);
      // 没有安全线的一律按机毁处理（站点记录里 safe=null 就是机毁）
      const exploded = r.exploded === true || r.planeExploded === true || !Number.isFinite(safeNum);
      rounds.push({
        id,
        n: Number(r.n ?? r.roundNumber) || 0,
        at: Number(r.at ?? r.settledAt) || 0,
        safe: exploded ? null : safeNum,
        exploded,
        impact:
          r.impact === null || r.impact === undefined || !Number.isFinite(Number(r.impact))
            ? null
            : Number(r.impact),
        players: Array.isArray(r.players) ? r.players : [],
      });
    }
    if (!rounds.length) return { ok: false, error: '没有一条可用班次（至少需要 id 和 safe/exploded）', rounds: [], skipped };
    return { ok: true, error: null, rounds, skipped };
  }

  /** 合并班次：按 id 去重，新班接在后面，只留最近 cap 班 */
  function mergeRounds(existing, incoming, cap) {
    const limit = Math.max(1, Number(cap) || MAX_ROUNDS);
    const out = Array.isArray(existing) ? existing.slice() : [];
    const seen = new Set(out.map((r) => (r && r.id ? String(r.id) : '')).filter(Boolean));
    const add = [];
    for (const r of Array.isArray(incoming) ? incoming : []) {
      if (!r || !r.id || seen.has(String(r.id))) continue;
      seen.add(String(r.id));
      add.push(r);
    }
    add.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
    out.push(...add);
    return out.length > limit ? out.slice(-limit) : out;
  }

  /** 纯函数：概览图只取最近 N 班（N 只认 30/60/120/240，默认 60） */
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

  /** 确定性伪随机（测试可复现） */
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
   * 纯函数：按某套注额配置估算「资金打爆」概率。
   * 历史重抽：每次从已记录班次里有放回抽 horizon 班（没有记录则跳过）；
   * 理论抽样：按站点模型 S=min(50, 0.95/U)，U~Uniform(0,1)，5% 机毁。
   * 不考虑止损/止盈（只衡量阶梯本身的爆仓风险）。
   */
  function ruinEstimate(rounds, cfg, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const sims = Math.max(1, Math.min(5000, Math.floor(asNum(o.sims, 300))));
    const seed = Math.floor(asNum(o.seed, 20261202));
    const c = normalizeBtCfg({ ...(cfg || {}), stopLoss: 0, stopProfit: 0 });
    const src = Array.isArray(rounds) ? rounds : [];
    const horizon = c.maxRounds > 0 ? c.maxRounds : src.length || 200;
    const runCfg = { ...c, maxRounds: horizon, stopLoss: 0, stopProfit: 0 };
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
        const safe = Math.min(MAX_MULT, 0.95 / u);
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
    };
  }

  /* ---- 回放界面的状态（参数存 BT_KEY，结果只放内存） ---- */
  const BT_GROUPS = ['A', 'B', 'C'];
  const BT_COLORS = { A: '#d6b26a', B: '#7fb6d6', C: '#7fd6a0' };
  const bt = { groups: {}, active: 'A', results: null, msg: '' };
  for (const k of BT_GROUPS) bt.groups[k] = { ...btDefaults(), enabled: k === 'A' };

  function loadBt() {
    try {
      const raw = localStorage.getItem(BT_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data && data.groups) {
        for (const k of BT_GROUPS) {
          const g = data.groups[k];
          if (g && typeof g === 'object') bt.groups[k] = { ...btDefaults(), enabled: k === 'A', ...g };
        }
      }
      if (data && BT_GROUPS.includes(data.active)) bt.active = data.active;
    } catch {
      /* ignore */
    }
  }

  function saveBt() {
    try {
      localStorage.setItem(BT_KEY, JSON.stringify({ v: 1, active: bt.active, groups: bt.groups }));
    } catch {
      /* ignore */
    }
  }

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
:host { all: initial; display: block; }
* { box-sizing: border-box; }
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
.morebar { display: flex; align-items: center; gap: 8px; margin: 0 0 8px; color: #8a7a63; font-size: 10px; }
.morebar button { padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(214,178,106,.3); background: rgba(255,255,255,.04); color: #d8c3a0; cursor: pointer; font-size: 10px; }
.morebar button:hover { background: rgba(214,178,106,.16); }
.log { margin: 8px 0 0; padding: 0; list-style: none; font-size: 11px; max-height: 150px; overflow: auto; }
.log li { padding: 2px 0; border-bottom: 1px dashed rgba(214,178,106,.13); color: #b6a184; }
.log li.up { color: #7fd6a0; }
.log li.dn { color: #ef8f8f; }
.live { color: #7fd6a0; }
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
.bt-tabs { display: flex; align-items: center; gap: 4px; margin-bottom: 8px; flex-wrap: wrap; }
.bt-tabs button { min-width: 38px; padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(214,178,106,.3); background: transparent; color: #bda98a; cursor: pointer; font-size: 11px; }
.bt-tabs button.on { background: rgba(214,178,106,.22); color: #f0d9a8; border-color: rgba(214,178,106,.6); }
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
          refreshLadderLock();
        }
        return;
      }
      // 回放参数：数字输入边打边存，不重渲染（保住光标）
      if (el.dataset.btcfg && el.tagName === 'INPUT') {
        const g = bt.groups[bt.active];
        const n = Number(el.value);
        if (g && Number.isFinite(n)) {
          g[el.dataset.btcfg] = n;
          saveBt();
        }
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
          if (key === 'betMode' && el.value === 'ladder') computeRuin();
          else renderNow();
        } else {
          // 数字提交（失焦/回车）：刷新「是否要重算概率」的提示
          renderNow();
        }
        return;
      }
      // 阶梯相关的基础注额/目标/班数改了也要让运行按钮重新锁上
      if (el.dataset.cfg && el.tagName === 'INPUT' && runner.risk.betMode === 'ladder') renderNow();
      if (el.dataset.btcfg && el.tagName === 'SELECT') {
        const g = bt.groups[bt.active];
        if (g) {
          g[el.dataset.btcfg] = el.value;
          saveBt();
          renderNow();
        }
        return;
      }
      if (el.dataset.btEnable) {
        const k = el.dataset.btEnable;
        if (bt.groups[k]) {
          bt.groups[k].enabled = el.checked;
          saveBt();
          renderNow();
        }
      }
    });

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
      ${card('机毁率', st.crashRate == null ? '—' : pct(st.crashRate), '理论 5%')}
      ${card('顶格 5,000m', st.cappedRate == null ? '—' : pct(st.cappedRate), '理论 1.9%')}
    </div>`;
    html += `<div class="cards">
      ${card('总押注', fmtCoin(agg.wagered))}
      ${card('总赔付', fmtCoin(agg.returned))}
      ${card('玩家净额', signed(agg.returned - agg.wagered))}
      ${card('实际返还率', edge == null ? '—' : pct(1 + edge), '理论 96.5%')}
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
        ${card('平均返还率', rtp == null ? '—' : pct(rtp), '理论 96.5%')}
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
    return `
      <table><thead><tr><th class="l">开伞阈值</th><th>达标</th><th>实测存活</th><th>理论 95/t</th><th>偏差</th></tr></thead>
      <tbody>${rows}</tbody></table>
      <p class="hint">理论值来自赔付常数（AC=0.965/0.95）推出的 P(S≥t)=0.95/t；样本少于 30 班时偏差很正常。</p>`;
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function riskNum(key, label, min, step, max, hint) {
    const rk = runner.risk;
    return `<label class="fld"><span>${label}${hint ? `<i>${hint}</i>` : ''}</span>
      <input data-risk="${key}" type="number" min="${min}" step="${step}" max="${max}" value="${rk[key]}"></label>`;
  }

  /** 破产概率对应的参数指纹：任何影响结果的参数变了都要重算 */
  function ruinSig() {
    const rk = normalizeRiskCfg(runner.risk);
    return [
      rk.betMode,
      Math.floor(Number(runner.cfg.bet) || 0),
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
    const isLadder = runner.risk.betMode === 'ladder';
    const ready = !isLadder || (ruinFresh() && !ladderBlocked(normalizeRiskCfg(runner.risk)));
    const btn = body.querySelector('[data-act="strat-run"]');
    if (btn) btn.disabled = runner.running || !ready;
    const warn = body.querySelector('[data-ladder-warn]');
    if (warn) warn.hidden = !(isLadder && !ready);
  }

  function computeRuin() {
    const rk = normalizeRiskCfg(runner.risk);
    const blocked = ladderBlocked(rk);
    if (blocked) {
      runner.stopReason = blocked;
      stratLog(`无法计算：${blocked}`, 'dn');
      renderNow();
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
      `破产概率（${est.sims} 次 × ${est.horizon} 班）：历史 ${h ? pct(h.prob) : '—'} / 理论 ${pct(t.prob)}`,
      'n'
    );
    renderNow();
  }

  function ruinSideText(side, label) {
    if (!side) return `${label}：暂无历史记录`;
    const avg = side.avgRuinRound == null ? '未打爆' : `平均第 ${side.avgRuinRound.toFixed(1)} 班`;
    return `${label}：打爆 ${pct(side.prob)}，${avg}`;
  }

  function renderRuinBox() {
    const rk = normalizeRiskCfg(runner.risk);
    const blocked = ladderBlocked(rk);
    if (blocked) return `<div class="ruin bad"><b>${blocked}，不能运行阶梯。</b></div>`;
    const est = runner.ruinEst;
    if (!ruinFresh()) {
      return `<div class="ruin bad">
        <b>还没算破产概率。</b><span>阶梯必须先看到打爆概率才能运行。</span>
        <button data-act="strat-ruin">算破产概率</button></div>`;
    }
    const r = est.result;
    return `<div class="ruin">
      <b>按此注额阶梯（预算 ${fmtInt(rk.startBank)}，最多 ${r.horizon} 班，${r.sims} 次抽样）：</b>
      <span>${ruinSideText(r.historical, '历史重抽')}</span>
      <span>${ruinSideText(r.theory, '理论抽样')}</span>
      <button data-act="strat-ruin">重新计算</button>
    </div>`;
  }

  function strategyLadderReady() {
    const rk = runner.risk;
    return rk.betMode !== 'ladder' || (ruinFresh() && !ladderBlocked(normalizeRiskCfg(rk)));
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
    if (runner.running) {
      return `<b class="live">运行中</b> · ${phaseText}${multNow ? ` · 当前 ×${multNow.toFixed(2)}` : ''} · 第 ${runner.seenRounds}/${c.maxRounds} 班 · 押 ${st.rounds} 班 · 净额 <b class="${st.net >= 0 ? 'up' : 'dn'}">${signed(st.net)}</b>${dailyNote}${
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

  function renderStrategy() {
    const c = runner.cfg;
    const rk = runner.risk;
    const running = runner.running;
    const ladderReady = strategyLadderReady();

    const num = (key, label, min, step, max, hint) => `
      <label class="fld"><span>${label}${hint ? `<i>${hint}</i>` : ''}</span>
        <input data-cfg="${key}" type="number" min="${min}" step="${step}" max="${max}" value="${c[key]}"></label>`;

    const chk = (key, label) =>
      `<label class="chk"><input type="checkbox" data-cfg="${key}" ${c[key] ? 'checked' : ''}><span>${label}</span></label>`;

    const modeField =
      rk.betMode === 'percent'
        ? riskNum('percent', '余额百分比', 0.01, 0.5, 100, '%')
        : num('bet', rk.betMode === 'ladder' ? '基础注额' : '押注 (tokens)', 100, 100, 100000, '100 起');
    const ladderFields =
      rk.betMode === 'ladder'
        ? `<div class="grid2">
            ${riskNum('ladderAfter', '连亏 N 班起加注', 1, 1, 50, '')}
            ${riskNum('ladderFactor', '每班加注倍率', 1.01, 0.1, 10, '×')}
          </div>
          ${renderRuinBox()}`
        : '';

    return `
      <div class="strat">
        <div class="grid2">
          <label class="fld"><span>注额模式</span>
            <select data-risk="betMode">
              <option value="fixed" ${rk.betMode === 'fixed' ? 'selected' : ''}>固定金额</option>
              <option value="percent" ${rk.betMode === 'percent' ? 'selected' : ''}>余额百分比</option>
              <option value="ladder" ${rk.betMode === 'ladder' ? 'selected' : ''}>连亏阶梯</option>
            </select></label>
          ${num('target', '目标开伞倍数', 1, 0.05, 50, '×1.20 ≈ 120 m')}
        </div>
        <div class="grid2">
          ${modeField}
          ${riskNum('startBank', '策略预算', 100, 1000, 1e9, '虚拟余额')}
        </div>
        <div class="grid2">
          ${riskNum('maxBet', '单注上限', 0, 100, 1e9, '0=不限')}
          ${num('maxRounds', '最多班数', 1, 1, 999, '')}
        </div>
        <div class="grid2">
          ${num('stopLoss', '止损', 0, 100, 1e9, '0=不限')}
          ${num('stopProfit', '止盈', 0, 100, 1e9, '0=不限')}
        </div>
        <div class="grid2">
          ${riskNum('dailyLossLimit', '单日最大亏损', 0, 100, 1e9, '0=不限')}
          ${riskNum('sessionMinutes', '会话上限 (分)', 0, 1, 1440, '0=不限')}
        </div>
        <div class="grid2">
          ${riskNum('cooldownAfter', '连亏 N 班冷却', 0, 1, 50, '0=关')}
          ${riskNum('cooldownRounds', '冷却 M 班', 0, 1, 100, '0=关')}
        </div>
        <div class="grid2">
          ${num('leadMs', '提前量 (ms)', 0, 10, 1000, '抵消延迟')}
          <span></span>
        </div>
        ${ladderFields}
        <div class="chks">
          ${chk('dryRun', '试运行（不真押注，只算结果）')}
          ${chk('autoBoard', '自动登机')}
          ${chk('autoDeploy', '自动开伞')}
        </div>
        <div class="row gap">
          <button class="go" data-act="strat-run" ${running || !ladderReady ? 'disabled' : ''}>运行</button>
          <button data-act="strat-stop" ${running ? '' : 'disabled'}>停止</button>
        </div>
        ${
          rk.betMode === 'ladder'
            ? `<p class="bt-warn" data-ladder-warn ${ladderReady ? 'hidden' : ''}>阶梯参数已改：先点上方「算破产概率」，看到打爆概率后才能运行。</p>`
            : ''
        }
        <p class="status" data-strat-status>${strategyStatusHtml()}</p>
        <p class="hint">胜率参考：目标 ×${c.target.toFixed(2)} 的理论存活率约 ${pct(Math.min(1, 0.95 / c.target))}（含 5% 机毁）。期望返还固定 96.5%，不随倍数变化。单注按站点最低 100、上限 ${Number(rk.maxBet) > 0 ? fmtInt(rk.maxBet) : '不限'} 计算。</p>
        <div data-strat-log>${strategyLogHtml()}</div>
      </div>
      ${renderBacktest()}`;
  }

  /* ---- 回放回测：UI（只读本机记录，永远不动站点） ---- */
  function btNumField(key, label, min, step, max, hint) {
    const g = bt.groups[bt.active];
    return `<label class="fld"><span>${label}${hint ? `<i>${hint}</i>` : ''}</span>
      <input data-btcfg="${key}" type="number" min="${min}" step="${step}" max="${max}" value="${g[key]}"></label>`;
  }

  function renderBacktest() {
    const g = bt.groups[bt.active];
    const available = state.store.rounds.length;
    const enabled = BT_GROUPS.filter((k) => bt.groups[k].enabled);
    const tabs = BT_GROUPS.map(
      (k) =>
        `<button data-bt="group" data-g="${k}" class="${k === bt.active ? 'on' : ''}">${k}${
          bt.groups[k].enabled ? ' ●' : ''
        }</button>`
    ).join('');
    const modeField =
      g.betMode === 'percent'
        ? `<label class="fld"><span>余额百分比<i>%</i></span><input data-btcfg="percent" type="number" min="0.01" step="0.5" max="100" value="${g.percent}"></label>`
        : `<label class="fld"><span>${g.betMode === 'ladder' ? '基础注额' : '固定押注'}<i>tokens</i></span><input data-btcfg="bet" type="number" min="100" step="100" max="100000" value="${g.bet}"></label>`;
    const ladderFields =
      g.betMode === 'ladder'
        ? `<div class="grid2">
            ${btNumField('ladderAfter', '连亏 N 班起加注', 1, 1, 50, '')}
            ${btNumField('ladderFactor', '每班加注倍率', 1.01, 0.1, 10, '×')}
          </div>`
        : '';

    return `<div class="bt">
      <div class="bt-hd"><b>回放回测</b><span>用已记录的班次离线重放参数，不点站点按钮、不发请求</span></div>
      <div class="bt-src">数据源：本机已记录 <b>${available}</b> 班（最多 400）
        <button data-bt="import">导入 JSON</button>
        <button data-bt="export" ${available ? '' : 'disabled'}>导出 JSON</button>
      </div>
      <div class="bt-tabs">${tabs}
        <label class="chk"><input type="checkbox" data-bt-enable="${bt.active}" ${g.enabled ? 'checked' : ''}><span>启用 ${bt.active} 组</span></label>
      </div>
      <div class="grid2">
        ${btNumField('startBank', '起始资金', 100, 1000, 1e9, '')}
        <label class="fld"><span>押注模式</span>
          <select data-btcfg="betMode">
            <option value="fixed" ${g.betMode === 'fixed' ? 'selected' : ''}>固定金额</option>
            <option value="percent" ${g.betMode === 'percent' ? 'selected' : ''}>余额百分比</option>
            <option value="ladder" ${g.betMode === 'ladder' ? 'selected' : ''}>连亏阶梯</option>
          </select></label>
      </div>
      <div class="grid2">${modeField}${btNumField('target', '目标开伞倍数', 1, 0.05, 50, '×1.20 ≈ 120 m')}</div>
      ${ladderFields}
      <div class="grid2">${btNumField('maxRounds', '最多班数', 0, 1, 999, '0=不限')}${btNumField('maxBet', '单注上限', 0, 100, 1e9, '0=不限')}</div>
      <div class="grid2">${btNumField('stopLoss', '止损', 0, 100, 1e9, '0=不限')}${btNumField('stopProfit', '止盈', 0, 100, 1e9, '0=不限')}</div>
      <div class="row gap">
        <button class="go" data-bt="run" ${enabled.length ? '' : 'disabled'}>跑回放（${enabled.length} 组）</button>
      </div>
      ${bt.msg ? `<p class="bt-msg">${esc(bt.msg)}</p>` : ''}
      ${renderBtResults()}
      <p class="hint">回放只读本机记录；真下注仍由上面的「运行」控制，默认试运行。单注按站点最低 100 起算。回放假设每班都在目标倍数精确开伞，不模拟点击延迟。</p>
    </div>`;
  }

  function renderBtResults() {
    const res = bt.results;
    if (!res) return `<p class="empty">调好参数点「跑回放」。可勾选 2–3 组一起跑，基于同一批班次。</p>`;
    const ks = BT_GROUPS.filter((k) => res.groups[k]);
    if (!ks.length) return `<p class="empty">这次没有跑任何组</p>`;
    const warn = ks.map((k) => res.groups[k].sampleWarning).filter(Boolean)[0];
    const rows = ks
      .map((k) => {
        const r = res.groups[k];
        const mode =
          r.cfg.betMode === 'percent'
            ? `${r.cfg.percent}%`
            : r.cfg.betMode === 'ladder'
              ? `阶梯 ${fmtCoin(r.cfg.bet)} ×${r.cfg.ladderFactor}`
              : fmtCoin(r.cfg.bet);
        const ruin = r.ruined ? `<span class="dn">第 ${r.ruinedAt + 1} 班</span>` : '—';
        return `<tr>
          <td class="l"><b style="color:${BT_COLORS[k]}">${k}</b></td>
          <td class="l">${mode}</td>
          <td>${r.rounds}${r.available > r.rounds ? `<i>/${r.available}</i>` : ''}</td>
          <td class="${r.finalNet >= 0 ? 'up' : 'dn'}">${signed(r.finalNet)}</td>
          <td>${fmtCoin(r.maxDrawdown)}<i>${pct(r.maxDrawdownPct)}</i></td>
          <td>${r.maxLossStreak}</td>
          <td>${ruin}</td>
          <td>${r.actualRtp == null ? '—' : pct(r.actualRtp)}</td>
        </tr>`;
      })
      .join('');

    const cur = res.groups[bt.active];
    let detail = '';
    if (cur && cur.rows.length) {
      const tail = cur.rows.slice(-24);
      detail = `<div class="chartbar"><span>${bt.active} 组逐班明细（最近 ${tail.length} 班）</span><span>理论返还 ${pct(0.965)}</span></div>
        <div class="bt-detail"><table><thead><tr><th class="l">班次</th><th>押注</th><th class="l">安全线</th><th class="l">结果</th><th>净额</th><th>资金</th></tr></thead>
        <tbody>${tail
          .map(
            (r) => `<tr>
            <td class="l">#${r.n || r.i + 1}</td>
            <td>${fmtCoin(r.bet)}</td>
            <td class="l">${r.exploded ? '<span class="dn">机毁</span>' : multRaw(r.safe)}</td>
            <td class="l ${r.won ? 'up' : 'dn'}">${r.won ? `赢 ×${cur.cfg.target.toFixed(2)}` : '输'}</td>
            <td class="${r.net >= 0 ? 'up' : 'dn'}">${signed(r.net)}</td>
            <td>${fmtCoin(r.bank)}</td>
          </tr>`
          )
          .join('')}</tbody></table></div>`;
    }

    return `<div class="chartbar"><span>净额曲线 · 同一批班次</span></div>
      <canvas data-bt-chart height="110"></canvas>
      <table class="bt-sum"><thead><tr>
        <th class="l">组</th><th class="l">注额</th><th>班</th><th>最终净额</th>
        <th>最大回撤</th><th>最长连亏</th><th>破产</th><th>返还率</th>
      </tr></thead><tbody>${rows}</tbody></table>
      ${ks
        .map((k) => {
          const ru = res.groups[k].ruin;
          if (!ru) return '';
          const t = ru.theory;
          const h = ru.historical;
          const avg = t.avgRuinRound == null ? '未打爆' : `平均第 ${t.avgRuinRound.toFixed(1)} 班`;
          return `<p class="bt-warn">${k} 组阶梯：理论打爆 ${pct(t.prob)}（${avg}）· 历史重抽 ${h ? pct(h.prob) : '—'}</p>`;
        })
        .join('')}
      ${warn ? `<p class="bt-warn">${warn}</p>` : ''}
      <p class="hint">实际返还率对照理论 96.5%，样本越多越接近。「破产」= 余额不够下一注所需金额。阶梯的破产概率按理论分布 + 历史重抽各 200 次估算。</p>
      ${detail}`;
  }

  function drawBacktest(canvas, res) {
    if (!canvas || !res) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 380;
    const h = 110;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.height = h + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const ks = BT_GROUPS.filter((k) => res.groups[k] && res.groups[k].rows.length);
    if (!ks.length) return;
    const maxLen = Math.max(...ks.map((k) => res.groups[k].rows.length));
    const vals = [0];
    for (const k of ks) for (const r of res.groups[k].rows) vals.push(r.cumNet);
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
    const X = (i) => left + (maxLen <= 1 ? 0 : (i / (maxLen - 1)) * (w - left - right));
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

    for (const k of ks) {
      const rows = res.groups[k].rows;
      ctx.strokeStyle = BT_COLORS[k];
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(X(0), Y(0));
      rows.forEach((r, i) => ctx.lineTo(X(i + 1), Y(r.cumNet)));
      ctx.stroke();
    }
  }

  function runBacktest() {
    const rounds = state.store.rounds;
    const ks = BT_GROUPS.filter((k) => bt.groups[k].enabled);
    if (!ks.length) {
      bt.msg = '至少启用一组参数再跑';
      renderNow();
      return;
    }
    const blocked = ks.map((k) => ladderBlocked(bt.groups[k])).filter(Boolean)[0];
    if (blocked) {
      bt.msg = `${blocked}，阶梯回放不能跑`;
      renderNow();
      return;
    }
    const groups = {};
    for (const k of ks) {
      const r = playthrough(rounds, bt.groups[k]);
      if (bt.groups[k].betMode === 'ladder') r.ruin = ruinEstimate(rounds, bt.groups[k], { sims: 200, seed: 20261202 });
      groups[k] = r;
    }
    bt.results = { at: Date.now(), sourceCount: rounds.length, groups };
    bt.msg = `回放完成：${rounds.length} 班 × ${ks.length} 组（${ks.join(' / ')}）`;
    renderNow();
  }

  function handleBacktestClick(act, k) {
    if (act === 'group') {
      if (k && bt.groups[k]) {
        bt.active = k;
        saveBt();
        renderNow();
      }
      return;
    }
    if (act === 'run') return runBacktest();
    if (act === 'import') return importRoundsFile();
    if (act === 'export') return exportRoundsJson();
  }

  function downloadText(name, text, type) {
    const blob = new Blob([text], { type: type || 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  function stamp() {
    return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  }

  function exportRoundsJson() {
    const rounds = state.store.rounds;
    if (!rounds.length) return;
    const payload = { v: 1, kind: 'sky-journal-rounds', exportedAt: new Date().toISOString(), rounds };
    downloadText(`sky-journal-rounds-${stamp()}.json`, JSON.stringify(payload, null, 2), 'application/json');
    bt.msg = `已导出 ${rounds.length} 班 JSON`;
    renderNow();
  }

  function importRoundsFile() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener(
      'change',
      async () => {
        const file = input.files && input.files[0];
        input.remove();
        if (!file) return;
        let text = '';
        try {
          text = await file.text();
        } catch {
          bt.msg = '读取文件失败';
          renderNow();
          return;
        }
        const parsed = parseRoundsJson(text);
        if (!parsed.ok) {
          bt.msg = `导入失败：${parsed.error}`;
          renderNow();
          return;
        }
        const before = new Set(state.store.rounds.map((r) => r.id));
        const fresh = parsed.rounds.filter((r) => !before.has(r.id)).length;
        state.store.rounds = mergeRounds(state.store.rounds, parsed.rounds, MAX_ROUNDS);
        for (const r of state.store.rounds) state.seen.add(r.id);
        saveStore(state.store);
        const capNote = state.store.rounds.length >= MAX_ROUNDS ? '（已到 400 班上限，旧班被挤出）' : '';
        bt.msg = `导入完成：新增 ${fresh} 班${parsed.skipped ? `，跳过 ${parsed.skipped} 条` : ''}，现在共 ${state.store.rounds.length} 班${capNote}`;
        renderNow();
      },
      { once: true }
    );
    input.click();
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
    else if (d.btcfg) sel = `[data-btcfg="${d.btcfg}"]`;
    else if (d.btEnable) sel = `[data-bt-enable="${d.btEnable}"]`;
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
    const run = body.querySelector('[data-act="strat-run"]');
    const stop = body.querySelector('[data-act="strat-stop"]');
    if (run) run.disabled = runner.running || !strategyLadderReady();
    if (stop) stop.disabled = !runner.running;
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
      if (state.collapsed) {
        R.panel.hidden = true;
        R.fab.hidden = false;
        return;
      }
      R.panel.hidden = false;
      R.fab.hidden = true;
      if (state.size) {
        R.panel.style.width = `${state.size.w}px`;
        R.panel.style.height = `${state.size.h}px`;
        R.panel.style.maxHeight = 'none';
      } else {
        R.panel.style.width = '';
        R.panel.style.height = '';
        R.panel.style.maxHeight = '';
      }
    }

    R.sub.textContent = `${st.total} 班 · ${state.store.rounds.reduce((a, r) => a + r.players.length, 0)} 人次`;
    R.edge.textContent = edge == null ? '等待数据…' : `实际返还 ${pct(1 + edge)} · 理论 96.5%`;
    if (passive && snapR && state.tab === 'strategy') {
      // 正在编辑策略参数：不要替换 DOM，只刷新状态/日志/按钮
      updateStrategyLive();
    } else {
      R.body.innerHTML = tabHtml(st);
      if (state.tab === 'overview' && !docked) drawChart(R.body.querySelector('canvas'), state.store.rounds, state.chart);
      if (state.tab === 'strategy') {
        const run = R.body.querySelector('[data-act="strat-run"]');
        const stop = R.body.querySelector('[data-act="strat-stop"]');
        if (run) run.disabled = runner.running || !strategyLadderReady();
        if (stop) stop.disabled = !runner.running;
        drawBacktest(R.body.querySelector('[data-bt-chart]'), bt.results);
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
    loadBt();
    loadSize();
    loadChartWin();
    loadLists();
    loadDockW();
    loadMode();
    for (const r of state.store.rounds) state.seen.add(r.id);
    hookWebSocket();
    hookFetch();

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
      parseSocketFrame,
      growMultiplier,
      AC,
      btDefaults,
      riskDefaults,
      normalizeBetCfg,
      normalizeBtCfg,
      normalizeRiskCfg,
      betSize,
      nextCooldown,
      dayKey,
      rollDaily,
      applyDaily,
      dailyLimitHit,
      sessionExpired,
      ladderBlocked,
      ruinEstimate,
      playthrough,
      parseRoundsJson,
      mergeRounds,
      chartWindow,
      topByAbsNet,
    };
  } else {
    boot();
  }
})();
