/* 纯逻辑单元测试：node test-logic.cjs */
const assert = require('node:assert');
const {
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
} = require('./sky-journal.user.js');

let pass = 0;
function ok(name, fn) {
  fn();
  pass++;
  console.log('  ✓', name);
}

// ---------- 帧解析 ----------
console.log('parseSocketFrame');
ok('解析 skydiving:update 文本帧', () => {
  const frame = '42["skydiving:update",{"phase":"falling","currentMultiplier":1.4}]';
  const r = parseSocketFrame(frame);
  assert.equal(r.event, 'skydiving:update');
  assert.equal(r.data.currentMultiplier, 1.4);
});
ok('带 ack id 的帧也能解析', () => {
  const r = parseSocketFrame('421["skydiving:state",{"phase":"betting"}]');
  assert.equal(r.event, 'skydiving:state');
});
ok('非 engine.io 帧返回 null', () => {
  assert.equal(parseSocketFrame('hello'), null);
  assert.equal(parseSocketFrame(''), null);
  assert.equal(parseSocketFrame(null), null);
});

// ---------- 赔付 ----------
console.log('payoutOf');
ok('现行赔付：押 100 ×1.00 → 100（无加成）', () => assert.equal(payoutOf(100, 1), 100));
ok('现行赔付：押 100 ×2.00 → 200（无加成）', () => assert.equal(payoutOf(100, 2), 200));
ok('现行赔付按 round(m*100)/100 取整：×1.234 → 押 100 赔 123', () =>
  assert.equal(payoutOf(100, 1.234), 123));
ok('常量与实测一致：AC=1、机毁率 6%、理论 RTP 94%', () => {
  assert.equal(AC, 1);
  assert.equal(CRASH_MASS, 0.06);
  assert.ok(Math.abs(THEORY_RTP - 0.94) < 1e-12);
});

// ---------- 回放构造 ----------
console.log('buildRecord');
const betPlayer = (id, name, bet, deploy, status) => ({
  user: { id, name },
  bet,
  currency: 'tokens',
  deployedMultiplier: deploy,
  status,
});

ok('未结算返回 null', () => {
  assert.equal(buildRecord({ phase: 'falling', roundNumber: 1 }), null);
  assert.equal(buildRecord(null), null);
});

ok('赢家赔付、输家归零', () => {
  const rec = buildRecord({
    phase: 'settled',
    roundId: 'r1',
    roundNumber: 89800,
    settledAt: 1,
    safeMultiplier: 1.5,
    planeExploded: false,
    players: [
      betPlayer('u1', '早开伞', 1000, 1.1, 'landed'),
      betPlayer('u2', '晚开伞', 1000, 2.0, 'crashed'),
      betPlayer('u3', '没开伞', 500, null, 'ready'),
    ],
  });
  assert.equal(rec.n, 89800);
  assert.equal(rec.safe, 1.5);
  const [a, b, c] = rec.players;
  assert.equal(a.won, true);
  assert.equal(a.payout, Math.floor(1000 * 1.1 * AC));
  assert.equal(a.net, a.payout - 1000);
  assert.equal(b.won, false);
  assert.equal(b.payout, 0);
  assert.equal(b.net, -1000);
  assert.equal(c.won, false);
  assert.equal(c.net, -500);
});

ok('buildRecord 优先用站点帧里的真实 payout（没有才按公式估）', () => {
  const withSite = (id, bet, deploy, payout) => ({
    user: { id, name: id },
    bet,
    deployedMultiplier: deploy,
    status: 'landed',
    payout,
  });
  const rec = buildRecord({
    phase: 'settled',
    roundId: 'r2',
    roundNumber: 1,
    settledAt: 1,
    safeMultiplier: 2,
    planeExploded: false,
    players: [withSite('u1', 100, 1.5, 999), withSite('u2', 100, 1.5, undefined)],
  });
  assert.equal(rec.players[0].payout, 999); // 站点真实值优先
  assert.equal(rec.players[0].sitePayout, 999);
  assert.equal(rec.players[1].payout, 150); // 缺失时按现行公式估算
  assert.equal(rec.players[1].sitePayout, null);
});

ok('没有 status 时用 deploy<=safe 判定', () => {
  const rec = buildRecord({
    phase: 'settled',
    roundId: 'r2',
    roundNumber: 89801,
    safeMultiplier: 1.2,
    planeExploded: false,
    players: [betPlayer('u1', 'A', 100, 1.19, null), betPlayer('u2', 'B', 100, 1.21, null)],
  });
  assert.equal(rec.players[0].won, true);
  assert.equal(rec.players[1].won, false);
});

ok('玩家名取 user.displayName（站点实际字段）', () => {
  const rec = buildRecord({
    phase: 'settled',
    roundId: 'r4',
    roundNumber: 89803,
    safeMultiplier: 2,
    planeExploded: false,
    players: [
      { user: { id: 'u1', displayName: '玩家甲', name: '不该用这个', avatarUrl: 'https://x/a.png' }, bet: 100, currency: 'tokens', deployedMultiplier: 1.5, status: 'landed' },
      { user: { id: 'u2' }, bet: 100, currency: 'tokens', deployedMultiplier: null, status: 'ready' },
    ],
  });
  assert.equal(rec.players[0].name, '玩家甲');
  assert.equal(rec.players[0].avatar, 'https://x/a.png');
  assert.equal(rec.players[1].name, '玩家 u2'); // 没有名字时用 id 兜底，不再是“匿名”
});

ok('displayName 缺失时退回 name/username', () => {
  const rec = buildRecord({
    phase: 'settled',
    roundId: 'r5',
    roundNumber: 89804,
    safeMultiplier: 1.5,
    planeExploded: false,
    players: [
      { user: { id: 'u3', name: '旧字段' }, bet: 100, currency: 'tokens', deployedMultiplier: 1.2, status: 'landed' },
      { user: { id: 'u4', username: 'login名' }, bet: 100, currency: 'tokens', deployedMultiplier: 1.2, status: 'landed' },
    ],
  });
  assert.equal(rec.players[0].name, '旧字段');
  assert.equal(rec.players[1].name, 'login名');
});

ok('机毁班全员输，safe 记为 null', () => {
  const rec = buildRecord({
    phase: 'settled',
    roundId: 'r3',
    roundNumber: 89802,
    safeMultiplier: 0.7,
    planeExploded: true,
    players: [betPlayer('u1', 'A', 100, 1.0, 'crashed')],
  });
  assert.equal(rec.exploded, true);
  assert.equal(rec.safe, null);
  assert.equal(rec.players[0].payout, 0);
});

// ---------- 聚合 ----------
console.log('aggregate / stats');
// 用确定性伪随机数生成，安全线按站点模型 S=min(50, 0.95/U) 抽样
let seed = 20261120;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return (seed + 1) / 2147483649;
};
const rounds = [];
for (let i = 0; i < 20000; i++) {
  const s = Math.min(50, 0.94 / rnd());
  const exploded = s < 1;
  const safe = exploded ? null : s;
  const mk = (id, name, bet, deploy) => ({
    id,
    name,
    bet,
    currency: 'tokens',
    deploy,
    status: null,
    won: !exploded && deploy <= s,
    payout: !exploded && deploy <= s ? payoutOf(bet, deploy) : 0,
    net: 0,
  });
  rounds.push({
    id: 'x' + i,
    n: 100 + i,
    at: i,
    safe,
    exploded,
    players: [mk('a', 'Alice', 1000, 1.1), mk('b', 'Bob', 500, 3)],
  });
}
for (const r of rounds) for (const p of r.players) p.net = p.payout - p.bet;
const crashed = rounds.filter((r) => r.exploded).length;

ok('玩家聚合：局数/胜负/盈亏', () => {
  const agg = aggregate(rounds);
  const alice = agg.players.find((p) => p.id === 'a');
  const bob = agg.players.find((p) => p.id === 'b');
  assert.equal(alice.rounds, 20000);
  assert.equal(alice.wins + alice.losses, 20000);
  assert.ok(alice.avgDeploy > 1.09 && alice.avgDeploy < 1.11);
  assert.equal(bob.wins + bob.losses, 20000);
  assert.equal(agg.wagered, 20000 * 1500);
});

ok('实际返还率落在 94% 附近（±2pp）', () => {
  const agg = aggregate(rounds);
  const rtp = agg.returned / agg.wagered;
  assert.ok(Math.abs(rtp - 0.94) < 0.02, `实测返还率 ${(rtp * 100).toFixed(1)}%`);
  assert.equal(crashed, rounds.filter((r) => r.exploded).length);
});

ok('统计：机毁率、顶格、分位数', () => {
  const st = stats(rounds);
  assert.equal(st.total, 20000);
  assert.equal(st.crashes, crashed);
  assert.ok(Math.abs(st.crashRate - 0.06) < 0.03, `机毁率 ${(st.crashRate * 100).toFixed(1)}%`);
  assert.ok(st.medianSafe > 1.5 && st.medianSafe < 2.3, `中位数 ${st.medianSafe}`);
  assert.ok(st.p90 >= st.medianSafe);
  const t2 = st.thresholds.find((t) => t.t === 2);
  assert.ok(Math.abs(t2.theory - 0.47) < 1e-9);
  assert.ok(Math.abs(t2.measured - 0.47) < 0.06, `m=2 实测 ${(t2.measured * 100).toFixed(1)}%`);
});

ok('estimateSiteParams：从已记录班次估计机毁率/返还率/赔付系数/顶格率', () => {
  const est = estimateSiteParams(rounds);
  assert.equal(est.samples, 20000);
  assert.ok(Math.abs(est.crashRate - crashed / 20000) < 1e-12);
  const agg = aggregate(rounds);
  assert.ok(Math.abs(est.rtp - agg.returned / agg.wagered) < 1e-9);
  // 注：生成样例没有 sitePayout 字段 → 赔付系数无法反推
  assert.equal(est.bonus, null);
  assert.equal(est.bonusSamples, 0);
  // 顶格率理论 = P(S≥50) = 0.94/50 = 1.88%（论坛实测 1.96%，z≈0.65，相符）
  assert.ok(Math.abs(est.capRate - 0.0188) < 0.006, `顶格率 ${(est.capRate * 100).toFixed(2)}%`);
  // 空数据
  const empty = estimateSiteParams([]);
  assert.deepEqual(empty, {
    samples: 0,
    crashRate: null,
    rtp: null,
    bonus: null,
    bonusSamples: 0,
    capRate: null,
  });
});

ok('赔付系数反推：站点真实 payout ÷ floor 前的 bet×round(m*100)/100', () => {
  const mk = (payout, bet, deploy) => ({
    exploded: false,
    safe: deploy + 0.1,
    players: [{ bet, deploy, payout, sitePayout: payout }],
  });
  // 无加成：150 / (100×1.5) = 1.0
  assert.equal(estimateSiteParams([mk(150, 100, 1.5)]).bonus, 1);
  // 旧版 1.015789 加成：152 / 150 ≈ 1.013（取整误差内）
  const old = estimateSiteParams([mk(152, 100, 1.5)]).bonus;
  assert.ok(Math.abs(old - 1.0133) < 0.001);
  // 混合样本取中位数
  const mixed = estimateSiteParams([mk(150, 100, 1.5), mk(300, 200, 1.5), mk(151, 100, 1.5)]);
  assert.equal(mixed.bonus, 1);
});

ok('空数据不崩', () => {
  const st = stats([]);
  assert.equal(st.total, 0);
  assert.equal(st.medianSafe, null);
  const agg = aggregate([]);
  assert.equal(agg.players.length, 0);
});

// ---------- 分布校验（蒙特卡洛：按 0.94/U 生成，赔付无加成时 EV 应恒等于 0.94） ----------
ok('按 P(S>=m)=0.94/m 生成时，任意 m 的 EV≈0.94（无加成）', () => {
  const N = 200000;
  const targets = [1, 1.2, 2, 5];
  const hits = Object.fromEntries(targets.map((t) => [t, 0]));
  for (let i = 0; i < N; i++) {
    const u = Math.random();
    const s = Math.min(50, 0.94 / u); // 6% 概率 S<1（机毁）
    for (const t of targets) if (s >= t) hits[t]++;
  }
  for (const t of targets) {
    const ev = (hits[t] / N) * t * AC;
    assert.ok(Math.abs(ev - 0.94) < 0.012, `m=${t} 的 EV=${ev.toFixed(4)} 偏离 0.94`);
  }
});

// ---------- 倍数外推 ----------
console.log('growMultiplier');
ok('13%/秒复利：1.0 一秒钟后是 1.13', () => {
  assert.ok(Math.abs(growMultiplier(1, 1000) - 1.13) < 1e-9);
});
ok('100ms 后从 1.10 外推到约 1.1137', () => {
  const v = growMultiplier(1.1, 100);
  assert.ok(Math.abs(v - 1.1 * Math.pow(1.13, 0.1)) < 1e-12);
  assert.ok(Math.abs(v - 1.1137) < 5e-4, `实得 ${v}`);
});
ok('0 或负延迟不倒退', () => {
  assert.equal(growMultiplier(1.2, 0), 1.2);
  assert.equal(growMultiplier(1.2, -50), 1.2);
});
ok('提前量阈值换算：leadMs=100 时目标等效 ×1.2→×1.1855', () => {
  const thr = 1.2 * Math.pow(1.13, -0.1);
  assert.ok(thr < 1.2 && thr > 1.18, `阈值 ${thr}`);
  // 到达时刻应比原目标早约 100ms
  const tFull = Math.log(1.2 / 1.0) / Math.log(1.13) * 1000;
  const tLead = Math.log(thr / 1.0) / Math.log(1.13) * 1000;
  assert.ok(Math.abs(tFull - tLead - 100) < 1, `${tFull - tLead}`);
});

// ---------- 回放回测（纯逻辑，不产生真实操作） ----------
console.log('playthrough');
// 真实站点约 60s 一班；单测里按 60s 间隔生成时间戳（同一天内）
const T0 = Date.UTC(2026, 0, 2, 10, 0, 0);
const mkRound = (i, safe, exploded = false) => ({
  id: 'bt' + i,
  n: 90000 + i,
  at: T0 + i * 60000,
  safe: exploded ? null : safe,
  exploded,
  players: [],
});
const many = (n, safe, exploded = false) => Array.from({ length: n }, (_, i) => mkRound(i, safe, exploded));

ok('全赢：每班都赢，净额按赔付公式累加', () => {
  const r = playthrough(many(150, 2), { startBank: 10000, bet: 1000, target: 1.5, maxRounds: 100 });
  assert.equal(r.rows.length, 100);
  assert.ok(r.rows.every((x) => x.won && x.safe === 2));
  const per = payoutOf(1000, 1.5) - 1000;
  assert.equal(per, 500); // 1000×1.5 无加成 → 净赚 500
  assert.equal(r.finalNet, per * 100);
  assert.equal(r.finalBank, 10000 + per * 100);
  assert.equal(r.wins, 100);
  assert.equal(r.losses, 0);
  assert.equal(r.maxLossStreak, 0);
  assert.equal(r.maxDrawdown, 0);
  assert.ok(Math.abs(r.actualRtp - payoutOf(1000, 1.5) / 1000) < 1e-12);
});

ok('全输：机毁班每班亏一注，最长连亏 = 班数', () => {
  const r = playthrough(many(60, null, true), { startBank: 100000, bet: 1000, target: 1.2, maxRounds: 50 });
  assert.equal(r.rows.length, 50);
  assert.equal(r.finalNet, -50000);
  assert.equal(r.wins, 0);
  assert.equal(r.maxLossStreak, 50);
  assert.equal(r.actualRtp, 0);
  assert.equal(r.stopReason, '跑满 50 班');
});

ok('交替：赢输各半，净额 = 赢班净额 − 输班注额之和', () => {
  const alt = Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? mkRound(i, 2) : mkRound(i, null, true)));
  const r = playthrough(alt, { startBank: 10000, bet: 1000, target: 1.2, maxRounds: 10 });
  const winNet = payoutOf(1000, 1.2) - 1000; // 200
  assert.equal(r.rows.length, 10);
  assert.equal(r.wins, 5);
  assert.equal(r.maxLossStreak, 1);
  assert.equal(r.finalNet, winNet * 5 - 1000 * 5);
  // 峰值 10200，末值 6000
  assert.equal(r.maxDrawdown, 10200 - 6000);
  assert.ok(r.maxDrawdownPct > 0 && r.maxDrawdownPct < 1);
});

ok('止损触发：累计净额触线即停', () => {
  const r = playthrough(many(50, null, true), {
    startBank: 10000,
    bet: 1000,
    target: 1.2,
    maxRounds: 50,
    stopLoss: 2500,
  });
  assert.equal(r.rows.length, 3);
  assert.equal(r.finalNet, -3000);
  assert.equal(r.stopReason, '第 90002 班触发止损 2,500');
  assert.equal(r.ruined, false);
});

ok('止盈触发：累计净额触线即停', () => {
  const r = playthrough(many(50, 3), {
    startBank: 10000,
    bet: 1000,
    target: 1.2,
    maxRounds: 50,
    stopProfit: 500,
  });
  assert.equal(r.rows.length, 3);
  assert.equal(r.finalNet, 600);
  assert.equal(r.stopReason, '第 90002 班触发止盈 500');
});

ok('资金亏光判定：余额不够下一注就停，并记下第几班', () => {
  const r = playthrough(many(20, null, true), { startBank: 2500, bet: 1000, target: 1.2, maxRounds: 20 });
  assert.equal(r.rows.length, 2);
  assert.equal(r.ruined, true);
  assert.equal(r.ruinedAt, 2);
  assert.equal(r.finalNet, -2000);
  assert.equal(r.finalBank, 500);
  assert.ok(/资金亏光/.test(r.stopReason));
});

ok('余额百分比：每班按当前余额重算注额（并按整百对齐）', () => {
  const r = playthrough(many(3, 2), {
    startBank: 10000,
    betMode: 'percent',
    percent: 25,
    target: 1.2,
    maxRounds: 3,
  });
  // 2500 → 余额涨到 10547，25% = 2636 → 向下对齐 2600 → 余额 11116，25% = 2779 → 2700
  assert.equal(r.rows[0].bet, 2500);
  assert.equal(r.rows[1].bet, 2600);
  assert.equal(r.rows[2].bet, 2700);
});

ok('单注上限：固定押注也被 maxBet 截断', () => {
  const r = playthrough(many(5, 2), { startBank: 10000, bet: 1000, maxBet: 300, target: 1.2, maxRounds: 5 });
  assert.ok(r.rows.every((x) => x.bet === 300));
});

ok('样本不足：<10 班给提示，≥10 班不提示', () => {
  const few = playthrough(many(9, 2), { startBank: 10000, bet: 100, target: 1.2, maxRounds: 10 });
  assert.equal(few.lowSample, true);
  assert.ok(few.sampleWarning.includes('样本不足'));
  assert.equal(few.rows.length, 9);
  const enough = playthrough(many(10, 2), { startBank: 10000, bet: 100, target: 1.2, maxRounds: 10 });
  assert.equal(enough.lowSample, false);
  assert.equal(enough.sampleWarning, null);
});

ok('参数归一化：越界值被钳制，不产生负资金', () => {
  const c = normalizeBtCfg({ target: 99, maxRounds: 0, startBank: 0, percent: 999, betMode: 'percent' });
  assert.equal(c.target, 50);
  assert.equal(c.maxRounds, 0); // 0 = 不限，跑完记录
  assert.ok(c.startBank >= 1);
  assert.equal(c.percent, 100);
  assert.equal(c.betMode, 'percent');
  assert.equal(btDefaults().minBet, 100);
  const all = playthrough(many(12, 2), { startBank: 1000, bet: 100, target: 1.2, maxRounds: 0 });
  assert.equal(all.rows.length, 12);
});

console.log('后台模式：模式判定 / 帧驱动登机等待 / 帧驱动重试');

ok('后台模式判定：hidden=true → 后台，false/undefined → 前台', () => {
  assert.equal(modeFromHidden(true), 'background');
  assert.equal(modeFromHidden(false), 'foreground');
  assert.equal(modeFromHidden(undefined), 'foreground');
});

ok('帧驱动登机：进入可登机阶段满 2000ms 才允许点（1999ms 不行）', () => {
  const t = 1000000;
  assert.equal(boardWaitReady(t, t + 1999), false);
  assert.equal(boardWaitReady(t, t + 2000), true);
  assert.equal(boardWaitReady(t, t + 2500), true);
  // 没记录过进入时间 → 不允许点
  assert.equal(boardWaitReady(0, t + 5000), false);
  assert.equal(boardWaitReady(undefined, t + 5000), false);
  // 自定义等待时长
  assert.equal(boardWaitReady(t, t + 600, 500), true);
});

ok('帧驱动重试：没排定就允许，未来时间不允许，到点/过点允许', () => {
  const now = 500000;
  assert.equal(retryDue(0, now), true);
  assert.equal(retryDue(undefined, now), true);
  assert.equal(retryDue(now + 1, now), false);
  assert.equal(retryDue(now, now), true);
  assert.equal(retryDue(now - 1, now), true);
});

console.log('回测风控：冷却 / 单日上限 / 会话时长 / 无时间戳降级');

ok('回测连输冷却：冷却班不下注但班数照计，冷却结束后恢复下注', () => {
  // 6 班全输，连输 2 班冷却 1 班（连输计数在进入冷却时归零，重新数）：
  // 第 1,2 班下注 → 连输 2 → 第 3 班冷却 → 第 4,5 班下注 → 连输 2 → 第 6 班冷却
  const r = playthrough(many(6, null, true), {
    startBank: 100000,
    bet: 1000,
    target: 1.2,
    maxRounds: 6,
    cooldownAfter: 2,
    cooldownRounds: 1,
  });
  assert.equal(r.rows.length, 6);
  assert.deepEqual(
    r.rows.map((x) => x.bet),
    [1000, 1000, 0, 1000, 1000, 0]
  );
  assert.deepEqual(
    r.rows.map((x) => !!x.cooling),
    [false, false, true, false, false, true]
  );
  assert.equal(r.rows[2].net, 0);
  assert.equal(r.coolingRounds, 2);
  assert.equal(r.finalNet, -4000);
  assert.equal(r.stopReason, '跑满 6 班');
});

ok('回测单日亏损上限：当日触线停止；跨日归零后继续', () => {
  const base = { startBank: 100000, bet: 1000, target: 1.2, dailyLossLimit: 2000, maxRounds: 20 };
  // 同一天连输 3 班 → 第 2 班触线（-2000）停止
  const sameDay = many(5, null, true);
  const a = playthrough(sameDay, base);
  assert.equal(a.rows.length, 2);
  assert.equal(a.stopReason, '第 90001 班触发单日亏损上限 2,000（当日净额 −2,000）');
  // 第 1 天只输 1 班（-1000 不触线），第 2 班起跨日 → 当日归零；
  // 次日再输 2 班才触线 → 共 3 班
  const crossDay = many(5, null, true).map((x, i) => ({ ...x, at: x.at + (i >= 1 ? 24 * 3600 * 1000 : 0) }));
  const b = playthrough(crossDay, base);
  assert.equal(b.rows.length, 3);
  assert.equal(b.stopReason, '第 90002 班触发单日亏损上限 2,000（当日净额 −2,000）');
});

ok('回测会话时长：首班到当前班超过上限即停', () => {
  // 每 5 分钟一班，上限 10 分钟 → 第 1 班 0 分，第 2 班 5 分，第 3 班 10 分触线
  const spaced = many(5, 2).map((x, i) => ({ ...x, at: T0 + i * 5 * 60000 }));
  const r = playthrough(spaced, { startBank: 100000, bet: 1000, target: 1.2, maxRounds: 10, sessionMinutes: 10 });
  assert.equal(r.rows.length, 2);
  assert.equal(r.stopReason, '第 90002 班前触发会话时长上限 10 分钟');
});

ok('回测无时间戳：降级为不模拟单日上限 / 会话时长，并在结果里注明', () => {
  const noTs = many(5, null, true).map((x) => ({ ...x, at: 0 }));
  const r = playthrough(noTs, {
    startBank: 100000,
    bet: 1000,
    target: 1.2,
    maxRounds: 5,
    dailyLossLimit: 2000,
    sessionMinutes: 1,
  });
  // 两项都没生效：跑满 5 班
  assert.equal(r.rows.length, 5);
  assert.equal(r.stopReason, '跑满 5 班');
  assert.ok(r.skippedRisk.includes('dailyLossLimit'));
  assert.ok(r.skippedRisk.includes('sessionMinutes'));
  assert.ok(r.riskNotice.includes('单日亏损上限'));
  assert.ok(r.riskNotice.includes('会话时长'));
  // 有时间戳时不该有降级说明
  const okRun = playthrough(many(5, null, true), { startBank: 100000, bet: 1000, target: 1.2, maxRounds: 5 });
  assert.equal(okRun.skippedRisk.length, 0);
  assert.equal(okRun.riskNotice, '');
});

console.log('betSize / 冷却 / 单日上限 / 会话时长');
const ladderCfg = {
  betMode: 'ladder',
  bet: 100,
  ladderAfter: 2,
  ladderFactor: 2,
  maxBet: 10000,
  minBet: 100,
};

ok('固定金额：单注上限截断', () => {
  assert.equal(betSize({ betMode: 'fixed', bet: 500, minBet: 100, maxBet: 0 }, { bank: 10000 }), 500);
  assert.equal(betSize({ betMode: 'fixed', bet: 5000, minBet: 100, maxBet: 2000 }, { bank: 10000 }), 2000);
});

ok('余额百分比：按余额算，低于最低注额时抬到 100', () => {
  assert.equal(betSize({ betMode: 'percent', percent: 5, minBet: 100 }, { bank: 10000 }), 500);
  assert.equal(betSize({ betMode: 'percent', percent: 1, minBet: 100 }, { bank: 5000 }), 100);
});

ok('阶梯：连亏 N 班起逐班 ×factor', () => {
  const bets = [0, 1, 2, 3, 4].map((lossStreak) => betSize(ladderCfg, { bank: 1e6, lossStreak }));
  assert.deepEqual(bets, [100, 100, 200, 400, 800]);
});

ok('阶梯：单注上限封顶，赢后（streak=0）回落基础注额', () => {
  assert.equal(betSize({ ...ladderCfg, maxBet: 500 }, { bank: 1e6, lossStreak: 5 }), 500);
  assert.equal(betSize(ladderCfg, { bank: 1e6, lossStreak: 0 }), 100);
});

ok('注额一律对齐整百：所有模型都 floor(x/100)*100，最小 100', () => {
  // 百分比 1.5% × 10000 = 150 → 100（站点会因非整百禁用登机）
  assert.equal(betSize({ betMode: 'percent', percent: 1.5 }, { bank: 10000 }), 100);
  assert.equal(betSize({ betMode: 'percent', percent: 1.55 }, { bank: 10000 }), 100);
  assert.equal(betSize({ betMode: 'percent', percent: 12.34 }, { bank: 10000 }), 1200);
  // 阶梯 100 × 1.5 = 150 → 100
  assert.equal(
    betSize({ betMode: 'ladder', bet: 100, ladderAfter: 1, ladderFactor: 1.5 }, { bank: 1e6, lossStreak: 1 }),
    100
  );
  // 固定金额也收口，且不低于 100
  assert.equal(betSize({ betMode: 'fixed', bet: 150 }, { bank: 1e6 }), 100);
  assert.equal(betSize({ betMode: 'fixed', bet: 50 }, { bank: 1e6 }), 100);
  // 上限同样按整百向下取
  assert.equal(betSize({ betMode: 'fixed', bet: 1000, maxBet: 950 }, { bank: 1e6 }), 900);
});

ok('betPlan：给出原始注额与对齐标记（150 → 100 提示，300 不提示）', () => {
  const a = betPlan({ betMode: 'ladder', bet: 100, ladderAfter: 1, ladderFactor: 1.5 }, { bank: 1e6, lossStreak: 1 });
  assert.deepEqual(a, { raw: 150, bet: 100, aligned: true });
  const b = betPlan({ betMode: 'ladder', bet: 200, ladderAfter: 1, ladderFactor: 1.5 }, { bank: 1e6, lossStreak: 1 });
  assert.deepEqual(b, { raw: 300, bet: 300, aligned: false });
  const c = betPlan({ betMode: 'fixed', bet: 1000 }, { bank: 1e6 });
  assert.deepEqual(c, { raw: 1000, bet: 1000, aligned: false });
  // 低于最低注额时抬到 100，属于「最低注额」而不是整百对齐，不提示
  const d = betPlan({ betMode: 'percent', percent: 0.5 }, { bank: 10000 });
  assert.equal(d.bet, 100);
  assert.equal(d.aligned, false);
});

ok('cooldownTick：连输 3 停 2 —— 冷却时计数归零，不出现 streak=8（论坛反馈的 bug）', () => {
  // 持续输 20 班，全程喂 cooldownTick，记录每班状态
  const cfg = { cooldownAfter: 3, cooldownRounds: 2 };
  let st = { cooldownLeft: 0, lossStreak: 0 };
  const trace = [];
  let coolingRounds = 0;
  let maxStreak = 0;
  for (let i = 1; i <= 20; i++) {
    const wasCooling = st.cooldownLeft > 0;
    if (wasCooling) {
      const out = cooldownTick(cfg, { ...st, wasCooling: true });
      st = { cooldownLeft: out.cooldownLeft, lossStreak: out.lossStreak };
      coolingRounds++;
      trace.push({ i, action: 'cooling', streak: st.lossStreak, left: st.cooldownLeft });
      continue;
    }
    const out = cooldownTick(cfg, { ...st, wasCooling: false, won: false });
    st = { cooldownLeft: out.cooldownLeft, lossStreak: out.lossStreak };
    maxStreak = Math.max(maxStreak, out.maxStreak);
    trace.push({ i, action: 'bet', streak: out.maxStreak, enteredCool: out.cooldownLeft });
  }

  // 冷却只出现在 #4-5 / #9-10 / #14-15 / #19-20，共 8 班
  const cooling = trace.filter((x) => x.action === 'cooling').map((x) => x.i);
  assert.deepEqual(cooling, [4, 5, 9, 10, 14, 15, 19, 20]);
  assert.equal(coolingRounds, 8);
  // 真实连输长度最多到 3（进冷却后归零重新数）
  assert.equal(maxStreak, 3);
  // 冷却结束后从 1 重新数，而不是继续累加
  const betStreaks = trace.filter((x) => x.action === 'bet').map((x) => x.streak);
  assert.deepEqual(betStreaks, [1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3]);
  // 关键回归：全程不存在 streak>=4
  assert.ok(trace.every((x) => x.streak <= 3));
  // 进入冷却时计数已归零
  assert.equal(st.lossStreak, 0);
});

ok('cooldownTick：不设冷却（cooldownRounds=0）时连输计数正常累加不清零', () => {
  const cfg = { cooldownAfter: 3, cooldownRounds: 0 };
  let st = { cooldownLeft: 0, lossStreak: 0 };
  let maxStreak = 0;
  for (let i = 0; i < 20; i++) {
    const out = cooldownTick(cfg, { ...st, wasCooling: false, won: false });
    st = { cooldownLeft: out.cooldownLeft, lossStreak: out.lossStreak };
    maxStreak = Math.max(maxStreak, out.maxStreak);
  }
  assert.equal(st.lossStreak, 20);
  assert.equal(maxStreak, 20);
  assert.equal(st.cooldownLeft, 0);
});

ok('cooldownTick：赢一班把连输计数归零，冷却中计数不变', () => {
  assert.deepEqual(cooldownTick({ cooldownAfter: 2, cooldownRounds: 2 }, { lossStreak: 1, won: true }), {
    cooldownLeft: 0,
    lossStreak: 0,
    maxStreak: 0,
  });
  const inCool = cooldownTick({ cooldownAfter: 2, cooldownRounds: 2 }, { cooldownLeft: 2, lossStreak: 0, wasCooling: true });
  assert.deepEqual(inCool, { cooldownLeft: 1, lossStreak: 0, maxStreak: 0 });
});

ok('cooldownTick：连亏触线后开 M 班，逐班递减，关闭时恒为 0', () => {
  // 连输 2 班（已含当前班）→ 开 3 班冷却，计数归零
  assert.deepEqual(cooldownTick({ cooldownAfter: 2, cooldownRounds: 3 }, { lossStreak: 1, wasCooling: false, won: false }), {
    cooldownLeft: 3,
    lossStreak: 0,
    maxStreak: 2,
  });
  // 只连输 1 班 → 不冷却
  assert.equal(
    cooldownTick({ cooldownAfter: 2, cooldownRounds: 3 }, { lossStreak: 0, wasCooling: false, won: false }).cooldownLeft,
    0
  );
  // 冷却递减
  assert.equal(cooldownTick({ cooldownAfter: 2, cooldownRounds: 3 }, { cooldownLeft: 3, wasCooling: true }).cooldownLeft, 2);
  assert.equal(cooldownTick({ cooldownAfter: 2, cooldownRounds: 3 }, { cooldownLeft: 1, wasCooling: true }).cooldownLeft, 0);
  // 关掉冷却：任意连输都不开冷却
  assert.equal(
    cooldownTick({ cooldownAfter: 0, cooldownRounds: 0 }, { lossStreak: 9, wasCooling: false, won: false }).cooldownLeft,
    0
  );
  assert.equal(
    cooldownTick({ cooldownAfter: 1, cooldownRounds: 0 }, { lossStreak: 5, wasCooling: false, won: false }).cooldownLeft,
    0
  );
});

ok('单日净额：同日累加，跨日归零', () => {
  const t1 = new Date(2026, 11, 2, 10, 0, 0).getTime();
  const t2 = new Date(2026, 11, 3, 0, 30, 0).getTime();
  assert.equal(dayKey(t1), '2026-12-02');
  const d1 = applyDaily({ date: '2026-12-02', net: -500 }, t1, -300);
  assert.deepEqual(d1, { date: '2026-12-02', net: -800 });
  const d2 = rollDaily(d1, t2);
  assert.deepEqual(d2, { date: '2026-12-03', net: 0 });
  assert.equal(applyDaily(d2, t2, -200).net, -200);
});

ok('单日最大亏损判定', () => {
  assert.equal(dailyLimitHit({ dailyLossLimit: 1000 }, -1000), true);
  assert.equal(dailyLimitHit({ dailyLossLimit: 1000 }, -999), false);
  assert.equal(dailyLimitHit({ dailyLossLimit: 0 }, -1e9), false);
});

ok('会话时长上限', () => {
  assert.equal(sessionExpired({ sessionMinutes: 30 }, 0, 30 * 60000), true);
  assert.equal(sessionExpired({ sessionMinutes: 30 }, 0, 30 * 60000 - 1), false);
  assert.equal(sessionExpired({ sessionMinutes: 0 }, 0, 1e12), false);
});

ok('阶梯没设单注上限 → 拦截；其它模式不拦', () => {
  assert.ok(ladderBlocked({ betMode: 'ladder', maxBet: 0 }));
  assert.equal(ladderBlocked({ betMode: 'ladder', maxBet: 500 }), null);
  assert.equal(ladderBlocked({ betMode: 'fixed', maxBet: 0 }), null);
});

ok('回放用阶梯：连亏升级、赢后回落', () => {
  const seq = [
    mkRound(0, null, true),
    mkRound(1, null, true),
    mkRound(2, null, true),
    mkRound(3, 2), // 赢
    mkRound(4, null, true),
  ];
  const r = playthrough(seq, {
    startBank: 100000,
    bet: 100,
    betMode: 'ladder',
    ladderAfter: 2,
    ladderFactor: 2,
    maxBet: 10000,
    minBet: 100,
    target: 1.2,
    maxRounds: 5,
  });
  assert.deepEqual(r.rows.map((x) => x.bet), [100, 100, 200, 400, 100]);
});

console.log('ruinEstimate');
ok('资金亏光概率：历史全输必亏光，并给出平均撑到第几班', () => {
  const allLose = many(10, null, true);
  const est = ruinEstimate(
    allLose,
    { startBank: 1500, bet: 1000, betMode: 'fixed', target: 1.2, maxRounds: 5, maxBet: 1000, minBet: 100 },
    { sims: 20, seed: 1 }
  );
  assert.equal(est.historical.prob, 1);
  assert.equal(est.historical.avgRuinRound, 2);
  assert.ok(est.theory.prob > 0 && est.theory.prob <= 1);
});

ok('资金亏光概率：理论抽样可复现；资金远超风险时 0% 亏光', () => {
  const allLose = many(10, null, true);
  const cfg = {
    startBank: 1000,
    bet: 100,
    betMode: 'ladder',
    ladderAfter: 1,
    ladderFactor: 2,
    maxBet: 800,
    minBet: 100,
    target: 1.2,
    maxRounds: 10,
  };
  const a = ruinEstimate(allLose, cfg, { sims: 30, seed: 99 });
  const b = ruinEstimate(allLose, cfg, { sims: 30, seed: 99 });
  assert.deepEqual(a, b);
  assert.equal(a.historical.prob, 1);
  assert.equal(a.historical.avgRuinRound, 4);

  const safe = ruinEstimate(
    allLose,
    { startBank: 1e6, bet: 100, betMode: 'fixed', target: 1.2, maxRounds: 5, maxBet: 1000, minBet: 100 },
    { sims: 50, seed: 7 }
  );
  assert.equal(safe.theory.prob, 0);
  assert.equal(safe.theory.avgRuinRound, null);
});

ok('资金亏光概率：没有历史记录时只给理论值', () => {
  const est = ruinEstimate(
    [],
    { startBank: 10000, bet: 1000, betMode: 'fixed', target: 1.2, maxRounds: 5, maxBet: 10000, minBet: 100 },
    { sims: 10, seed: 5 }
  );
  assert.equal(est.historical, null);
  assert.ok(est.theory.prob >= 0 && est.theory.prob <= 1);
});

ok('风控配置归一化：默认固定金额、阶梯默认关闭、越界钳制', () => {
  const d = normalizeRiskCfg({});
  assert.equal(riskDefaults().betMode, 'fixed');
  assert.equal(d.betMode, 'fixed');
  assert.equal(d.dailyLossLimit, 0);
  assert.equal(d.cooldownAfter, 0);
  assert.equal(d.sessionMinutes, 0);
  const bad = normalizeRiskCfg({
    betMode: 'ladder',
    startBank: 0,
    ladderFactor: 99,
    cooldownAfter: -3,
    cooldownRounds: -1,
    sessionMinutes: -1,
  });
  assert.equal(bad.betMode, 'ladder');
  assert.ok(bad.startBank >= 1);
  assert.equal(bad.ladderFactor, 10);
  assert.equal(bad.cooldownAfter, 0);
  assert.equal(bad.cooldownRounds, 0);
  assert.equal(bad.sessionMinutes, 0);
});


console.log('chartWindow / topByAbsNet');
ok('概览窗口：只取最近 N 班，N 大于记录数时按实际班数，非法 N 回默认 60', () => {
  const rounds = Array.from({ length: 80 }, (_, i) => ({ id: 'w' + i }));
  assert.equal(chartWindow(rounds, 30).length, 30);
  assert.equal(chartWindow(rounds, 60).length, 60);
  assert.equal(chartWindow(rounds, 120).length, 80);
  assert.equal(chartWindow(rounds, 240).length, 80);
  assert.equal(chartWindow(rounds, 100).length, 60); // 不在 30/60/120/240 里 → 默认
  assert.equal(chartWindow(rounds, 30)[0].id, 'w50');
  assert.equal(chartWindow(rounds, 120).at(-1).id, 'w79');
  assert.equal(chartWindow([], 60).length, 0);
  assert.equal(rounds.length, 80); // 不改原数组
});

ok('玩家精简：按净额绝对值取前 N，赢最多/输最多都算突出', () => {
  const players = [
    { id: 'a', net: 100 },
    { id: 'b', net: -900 },
    { id: 'c', net: 50 },
    { id: 'd', net: -20 },
    { id: 'e', net: 300 },
    { id: 'f', net: 0 },
  ];
  const top2 = topByAbsNet(players, 2).map((p) => p.id);
  assert.deepEqual(top2, ['b', 'e']);
  assert.equal(topByAbsNet(players, 5).length, 5);
  assert.equal(topByAbsNet(players, 99).length, 6);
  assert.deepEqual(topByAbsNet([], 5), []);
  assert.equal(players.length, 6);
});

console.log('migrateStrategyCfg');
ok('老配置 dryRun=true：迁移成回测模式，实盘子开关强制关闭', () => {
  const c = migrateStrategyCfg({ dryRun: true, autoBoard: true, autoDeploy: true, bet: 2000, target: 1.5 });
  assert.equal(c.backtestMode, true);
  assert.equal(c.autoBoard, false);
  assert.equal(c.autoDeploy, false);
  assert.equal(c.bet, 2000);
  assert.equal(c.target, 1.5);
});

ok('老配置 dryRun=false：保留实盘与原有自动开关；新 backtestMode=false 不被改回测', () => {
  const a = migrateStrategyCfg({ dryRun: false, autoBoard: true, autoDeploy: false });
  assert.equal(a.backtestMode, false);
  assert.equal(a.autoBoard, true);
  assert.equal(a.autoDeploy, false);
  const b = migrateStrategyCfg({ backtestMode: false, autoBoard: true });
  assert.equal(b.backtestMode, false);
  assert.equal(b.autoBoard, true);
  const d = migrateStrategyCfg({});
  assert.equal(d.backtestMode, true);
  assert.equal(d.autoBoard, false);
  assert.equal(d.autoDeploy, false);
});

ok('新建配置默认自动登机/开伞打开；老配置保持原值，回测模式不再清空子开关', () => {
  assert.equal(STRAT_DEFAULTS.autoBoard, true);
  assert.equal(STRAT_DEFAULTS.autoDeploy, true);
  assert.equal(STRAT_DEFAULTS.backtestMode, true);

  // 老配置里明确存过 false：迁移后仍是 false，不会被新默认值翻成开
  const old = migrateStrategyCfg({ backtestMode: false, autoBoard: false, autoDeploy: false });
  assert.equal(old.autoBoard, false);
  assert.equal(old.autoDeploy, false);

  // 回测模式（非 dryRun 迁移）保留子开关原值，切换回实盘不会丢
  const bt = migrateStrategyCfg({ backtestMode: true, autoBoard: true, autoDeploy: true });
  assert.equal(bt.autoBoard, true);
  assert.equal(bt.autoDeploy, true);
});

console.log(`\n全部通过：${pass} 项`);