/* 执行器风控自测：node devtest/drive-executor.cjs <url> <outdir>
   依赖 harness 里的假 WebSocket（window.__pushSky），不连站点。 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const URL_ = process.argv[2];
const OUT = process.argv[3] || path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = (url) =>
  new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(d));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on('error', reject);
  });

(async () => {
  const list = await getJson('http://127.0.0.1:9333/json/list');
  const page = list.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let msgId = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
    }
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++msgId;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await new Promise((r) => (ws.onopen = r));
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });

  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  };
  const root = `document.getElementById('dsh-sky-journal').shadowRoot`;
  const q = (sel) => `${root}.querySelector(${JSON.stringify(sel)})`;

  const steps = [];
  const rec = (name, ok, extra) => {
    steps.push({ name, ok });
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra === undefined ? '' : ' → ' + JSON.stringify(extra)));
  };

  await send('Page.navigate', { url: URL_ });
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    const ready = await evalJs('document.readyState').catch(() => '');
    const has = await evalJs(`!!${root}`).catch(() => false);
    if (ready === 'complete' && has) break;
  }
  await sleep(400);
  await evalJs('window.__connectFakeSky()');
  await sleep(50);
  await evalJs(`${q('[data-tab="strategy"]')}.click()`);
  await sleep(200);

  const setInput = (attr, key, value) =>
    evalJs(`(() => {
      const el = ${root}.querySelector('[${attr}="${key}"]');
      if (!el) return false;
      el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
  const setSelect = (attr, key, value) =>
    evalJs(`(() => {
      const el = ${root}.querySelector('[${attr}="${key}"]');
      if (!el) return false;
      el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  const click = (sel) => evalJs(`${q(sel)}.click()`);
  const logText = () => evalJs(`${q('.log')} ? ${q('.log')}.innerText : ''`);
  const statusText = () => evalJs(`${q('.status')} ? ${q('.status')}.innerText : ''`);
  const runDisabled = () => evalJs(`${q('[data-act="strat-run"]')}.disabled`);
  const push = (state) => evalJs(`window.__pushSky(${JSON.stringify(state)})`);

  async function playRound(id, n, outcome) {
    const t = Date.now();
    await push({ phase: 'betting', roundId: id, roundNumber: n, phaseEndsAt: t + 60000, serverNow: t, players: [] });
    await sleep(160);
    await push({ phase: 'falling', roundId: id, roundNumber: n, currentMultiplier: 1.3, players: [] });
    await sleep(160);
    await push({
      phase: 'settled',
      roundId: id,
      roundNumber: n,
      safeMultiplier: outcome === 'win' ? 2 : 1.1,
      planeExploded: false,
      players: [],
    });
    await sleep(140);
  }
  async function roundLog(id, n, outcome) {
    await playRound(id, n, outcome);
    return logText();
  }

  // ---------- A：单日最大亏损 ----------
  rec('默认注额模式 = 固定金额', (await evalJs(`${q('[data-risk="betMode"]')}.value`)) === 'fixed');
  rec('默认 dryRun 勾选', (await evalJs(`${q('[data-cfg="dryRun"]')}.checked`)) === true);

  await setInput('data-cfg', 'bet', 1000);
  await setInput('data-cfg', 'target', 1.2);
  await setInput('data-cfg', 'maxRounds', 20);
  await setInput('data-risk', 'startBank', 10000);
  await setInput('data-risk', 'maxBet', 5000);
  await setInput('data-risk', 'dailyLossLimit', 2000);
  await setInput('data-risk', 'cooldownAfter', 0);
  await setInput('data-risk', 'cooldownRounds', 0);
  await setInput('data-risk', 'sessionMinutes', 0);
  await sleep(100);
  await click('[data-act="strat-run"]');
  await sleep(150);
  rec('固定金额会话已启动', (await statusText()).includes('运行中'), await statusText());

  let logs = await roundLog('a1', 1, 'loss');
  rec('第 1 班试运行押 1,000', logs.includes('假设押 1,000'), logs.split('\n').slice(0, 2));
  logs = await roundLog('a2', 2, 'loss');
  const statusA = await statusText();
  rec('连亏两班后触发单日止损', statusA.includes('单日止损'), statusA);
  rec('单日净额已落盘', (await evalJs(`JSON.parse(localStorage.getItem('dsh.sky-journal.daily.v1')).net`)) === -2000);

  // ---------- B：阶梯 + 冷却 ----------
  await setInput('data-risk', 'dailyLossLimit', 0);
  await setSelect('data-risk', 'betMode', 'ladder');
  await sleep(800);
  rec('切到阶梯后自动出现破产概率框', (await evalJs(`${q('.ruin')} ? ${q('.ruin')}.innerText : ''`)).includes('打爆'));

  await setInput('data-cfg', 'bet', 1000);
  await setInput('data-cfg', 'target', 1.2);
  await setInput('data-cfg', 'maxRounds', 20);
  await setInput('data-risk', 'startBank', 10000);
  await setInput('data-risk', 'maxBet', 5000);
  await setInput('data-risk', 'ladderAfter', 2);
  await setInput('data-risk', 'ladderFactor', 2);
  await setInput('data-risk', 'cooldownAfter', 2);
  await setInput('data-risk', 'cooldownRounds', 2);
  await sleep(100);
  rec('阶梯参数改动后运行立刻被锁', (await runDisabled()) === true);
  await click('[data-act="strat-ruin"]');
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    if ((await runDisabled()) === false) break;
  }
  const ruinText = await evalJs(`${q('.ruin')} ? ${q('.ruin')}.innerText : ''`);
  rec('重算后显示理论/历史打爆概率与平均班次', ruinText.includes('理论抽样') && ruinText.includes('平均第'), ruinText);
  rec('重算后运行解锁', (await runDisabled()) === false);
  const riskSaved = await evalJs(`JSON.parse(localStorage.getItem('dsh.sky-journal.risk.v1'))`);
  rec('新配置写进 risk.v1', riskSaved.betMode === 'ladder' && riskSaved.ladderFactor === 2, riskSaved);
  const stratSaved = await evalJs(`Object.keys(JSON.parse(localStorage.getItem('dsh.sky-journal.strategy.v1')))`);
  rec('strategy.v1 没有被塞新字段', !stratSaved.includes('betMode') && !stratSaved.includes('dailyLossLimit'), stratSaved);

  await click('[data-act="strat-run"]');
  await sleep(150);
  rec('阶梯会话已启动', (await statusText()).includes('运行中'), await statusText());
  logs = await roundLog('b1', 1, 'loss');
  logs = await roundLog('b2', 2, 'loss');
  rec('连亏触发强制冷却', logs.includes('强制冷却 2 班'), logs.split('\n')[0]);
  logs = await roundLog('b3', 3, 'loss');
  rec('冷却第 1 班不登机、班数照跑', logs.includes('冷却中，本班不登机（剩 1 班）'), logs.split('\n')[0]);
  logs = await roundLog('b4', 4, 'loss');
  rec('冷却第 2 班结束', logs.includes('剩余 0 班') || logs.includes('剩 0 班'), logs.split('\n')[0]);
  logs = await roundLog('b5', 5, 'win');
  rec('冷却结束按阶梯押 2,000', logs.includes('假设押 2,000'), logs.split('\n')[0]);
  const statusB = await statusText();
  rec('阶梯会话班数累计正确', statusB.includes('第 5/20 班'), statusB);
  await click('[data-act="strat-stop"]');
  await sleep(150);
  await evalJs(`(() => { const body = ${root}.querySelector('.body'); const log = ${root}.querySelector('.log'); body.scrollTop += log.getBoundingClientRect().top - body.getBoundingClientRect().top - 70; })()`);
  await sleep(120);
  const fB = await shot('executor-ladder-logs.png');

  // ---------- C：会话时长 ----------
  await setInput('data-risk', 'sessionMinutes', 1);
  await sleep(80);
  await click('[data-act="strat-run"]');
  await sleep(150);
  rec('超时会话已启动', (await statusText()).includes('运行中'), await statusText());
  await evalJs('window.__realNow = Date.now; Date.now = () => window.__realNow() + 61000;');
  await sleep(250);
  const statusC = await statusText();
  rec('会话超时自动停止', statusC.includes('会话超时 1 分钟'), statusC);
  await evalJs('Date.now = window.__realNow;');

  await evalJs(`${root}.querySelector('.body').scrollTop = 0`);
  await sleep(100);
  const f1 = await shot('executor-risk.png');
  await evalJs(`${root}.querySelector('.body').scrollTop = 99999`);
  await sleep(100);
  const f2 = await shot('executor-timeout.png');

  console.log('SHOTS ' + [f1, fB, f2].join(' '));
  console.log('RESULT ' + (steps.every((s) => s.ok) ? 'ALL_PASS' : 'HAS_FAIL'));
  ws.close();
  process.exit(steps.every((s) => s.ok) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
