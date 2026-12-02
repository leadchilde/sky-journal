/* 用 CDP 驱动无头 Chrome 点一遍回放：node devtest/drive-replay.cjs <url> <outdir> */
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
  if (!page) throw new Error('找不到 Chrome page target');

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
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails));
    }
    return r.result.value;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  };
  const root = `document.getElementById('dsh-sky-journal').shadowRoot`;

  await send('Page.navigate', { url: URL_ });
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    const ready = await evalJs('document.readyState').catch(() => '');
    const has = await evalJs(`!!${root}`).catch(() => false);
    if (ready === 'complete' && has) break;
  }
  await sleep(500);

  const steps = [];
  const rec = (name, ok, extra) => {
    steps.push({ name, ok, ...(extra === undefined ? {} : { extra }) });
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra === undefined ? '' : ' → ' + JSON.stringify(extra)));
  };

  rec('面板已挂载', await evalJs(`!!${root} && !!${root}.querySelector('.panel')`));
  rec('记录班数 80', (await evalJs(`window.localStorage.getItem('dsh.sky-journal.v1') && JSON.parse(localStorage.getItem('dsh.sky-journal.v1')).rounds.length`)) === 80);

  await evalJs(`${root}.querySelector('[data-tab="strategy"]').click()`);
  await sleep(200);
  rec('策略页已打开', await evalJs(`${root}.querySelector('[data-bt="run"]') !== null`));
  rec('默认 dryRun 勾选（真下注路径未动）', await evalJs(`${root}.querySelector('[data-cfg="dryRun"]')?.checked === true`));

  // B 组：启用 + 余额百分比 5%
  await evalJs(`${root}.querySelector('[data-bt="group"][data-g="B"]').click()`);
  await sleep(120);
  await evalJs(`${root}.querySelector('[data-bt-enable="B"]').click()`);
  await sleep(120);
  await evalJs(`(() => { const s = ${root}.querySelector('[data-btcfg="betMode"]'); s.value = 'percent'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(120);
  await evalJs(`(() => { const i = ${root}.querySelector('[data-btcfg="percent"]'); i.value = '5'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);

  // C 组：启用 + 目标 ×3
  await evalJs(`${root}.querySelector('[data-bt="group"][data-g="C"]').click()`);
  await sleep(120);
  await evalJs(`${root}.querySelector('[data-bt-enable="C"]').click()`);
  await sleep(120);
  await evalJs(`(() => { const i = ${root}.querySelector('[data-btcfg="target"]'); i.value = '3'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(120);

  rec('三组都已启用', (await evalJs(`(() => { const s = ${root}; return ['A','B','C'].every((k) => !!s.querySelector('[data-bt="group"][data-g="' + k + '"]')) })()`)) === true);

  await evalJs(`${root}.querySelector('[data-bt="run"]').click()`);
  await sleep(300);

  const summary = await evalJs(`${root}.querySelector('.bt-sum')?.innerText || ''`);
  const rows = await evalJs(`${root}.querySelectorAll('.bt-sum tbody tr').length`);
  const canvasPx = await evalJs(`(() => {
    const cv = ${root}.querySelector('[data-bt-chart]');
    if (!cv || !cv.width) return 0;
    const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
    return n;
  })()`);
  const msg = await evalJs(`${root}.querySelector('.bt-msg')?.innerText || ''`);
  const detailRows = await evalJs(`${root}.querySelectorAll('.bt-detail tbody tr').length`);
  const warn = await evalJs(`${root}.querySelector('.bt-warn')?.innerText || ''`);

  rec('汇总表三行', rows === 3, rows);
  rec('净额曲线已画', canvasPx > 300, canvasPx);
  rec('无样本不足提示（80 班）', warn === '', warn);
  rec('逐班明细已渲染', detailRows > 0, detailRows);
  rec('回放完成提示', msg.includes('回放完成'), msg);
  console.log('--- 汇总表 ---');
  console.log(summary);

  await evalJs(`${root}.querySelector('.body').scrollTop = 99999`);
  await sleep(150);
  const f1 = await shot('replay-3groups.png');

  // B 组切阶梯：回放也要支持新注额模型并显示打爆概率
  await evalJs(`${root}.querySelector('[data-bt="group"][data-g="B"]').click()`);
  await sleep(120);
  await evalJs(`(() => { const s = ${root}.querySelector('[data-btcfg="betMode"]'); s.value = 'ladder'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(150);
  await evalJs(`${root}.querySelector('[data-bt="run"]').click()`);
  await sleep(700);
  const ladderSummary = await evalJs(`${root}.querySelector('.bt-sum')?.innerText || ''`);
  const ladderWarn = await evalJs(`[...${root}.querySelectorAll('.bt-warn')].map((e) => e.innerText).join(' | ')`);
  rec('回放支持阶梯并显示打爆概率', ladderSummary.includes('阶梯') && ladderWarn.includes('理论打爆'), { ladderWarn });
  await evalJs(`${root}.querySelector('.body').scrollTop = 99999`);
  await sleep(120);
  const f1b = await shot('replay-ladder.png');

  // 回到 A 组，确认明细切换
  await evalJs(`${root}.querySelector('[data-bt="group"][data-g="A"]').click()`);
  await sleep(150);
  await evalJs(`${root}.querySelector('.body').scrollTop = 99999`);
  await sleep(100);
  const f2 = await shot('replay-groupA.png');

  // 参数持久化：改 A 组起始资金后重载，读回 localStorage
  await evalJs(`(() => { const i = ${root}.querySelector('[data-btcfg="startBank"]'); i.value = '20000'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(100);
  const saved = await evalJs(`JSON.parse(localStorage.getItem('dsh.sky-journal.backtest.v1')).groups.A.startBank`);
  rec('A 组参数已存 localStorage', saved === 20000, saved);


  // ---- 第二轮：5 班（样本不足）+ 导入 JSON ----
  await send('Page.navigate', { url: URL_ + '?n=5' });
  await sleep(400);
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    const ready = await evalJs('document.readyState').catch(() => '');
    const has = await evalJs(`!!${root}`).catch(() => false);
    if (ready === 'complete' && has) break;
  }
  await sleep(400);
  await evalJs(`${root}.querySelector('[data-tab="strategy"]').click()`);
  await sleep(150);
  await evalJs(`${root}.querySelector('[data-bt="run"]').click()`);
  await sleep(250);
  const lowWarn = await evalJs(`${root}.querySelector('.bt-warn')?.innerText || ''`);
  rec('5 班样本不足提示', lowWarn.includes('样本不足'), lowWarn);

  await evalJs(`(() => { const body = ${root}.querySelector('.body'); const b = ${root}.querySelector('.bt'); body.scrollTop += b.getBoundingClientRect().top - body.getBoundingClientRect().top - 6; })()`);
  await sleep(150);
  const f3 = await shot('replay-form-low-sample.png');

  // 导入：点按钮生成 file input，再用 DataTransfer 塞 JSON 并触发 change
  await evalJs(`${root}.querySelector('[data-bt="import"]').click()`);
  await sleep(200);
  const imported = await evalJs(`(async () => {
    const inp = document.querySelector('input[type=file]');
    if (!inp) return { ok: false, why: '没有 file input' };
    const payload = { v: 1, rounds: [
      { id: 'imp1', n: 1, at: 1, safe: 2 },
      { id: 'imp2', n: 2, at: 2, safe: 1.5 },
      { id: 'imp3', n: 3, at: 3, exploded: true },
    ] };
    const dt = new DataTransfer();
    dt.items.add(new File([JSON.stringify(payload)], 'rounds.json', { type: 'application/json' }));
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  })()`);
  await sleep(700);
  const stored = await evalJs(`JSON.parse(localStorage.getItem('dsh.sky-journal.v1')).rounds.length`);
  const impMsg = await evalJs(`${root}.querySelector('.bt-msg')?.innerText || ''`);
  rec('导入 JSON 后 5+3=8 班', stored === 8 && impMsg.includes('导入完成'), { stored, imported, impMsg });

  await evalJs(`${root}.querySelector('[data-bt="run"]').click()`);
  await sleep(250);
  const roundsCell = await evalJs(`${root}.querySelector('.bt-sum tbody tr td:nth-child(3)')?.innerText || ''`);
  rec('导入后回放用上新数据', roundsCell.startsWith('8'), roundsCell);

  await evalJs(`(() => { const body = ${root}.querySelector('.body'); const b = ${root}.querySelector('.bt'); body.scrollTop += b.getBoundingClientRect().top - body.getBoundingClientRect().top - 6; })()`);
  await sleep(150);
  const f4 = await shot('replay-after-import.png');

  console.log('SHOTS ' + [f1, f1b, f2, f3, f4].join(' '));
  console.log('RESULT ' + (steps.every((s) => s.ok) ? 'ALL_PASS' : 'HAS_FAIL'));
  ws.close();
  process.exit(steps.every((s) => s.ok) ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
