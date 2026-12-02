import { test, expect, type Page, type TestInfo } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * 「回放回测」UI 用例。
 *
 * 只打开本地 devtest 自测页（file://），不连 casino、不登录、不点任何真实下注按钮。
 * 自测页会把 80 班确定性样例写进 localStorage，并用假 WebSocket 顶掉真实连接。
 */
const HARNESS = 'file://' + resolve(__dirname, '../devtest/replay-harness.html')
const SHOTS = resolve(__dirname, 'screenshots')
mkdirSync(SHOTS, { recursive: true })

const PANEL = '#dsh-sky-journal'

/** 收集 console error / 未捕获异常，去重后逐条挂到测试报告里（失败时即证据）。 */
function watchErrors(page: Page, testInfo: TestInfo) {
  const seen = new Set<string>()
  const push = (line: string) => {
    if (seen.has(line)) return
    seen.add(line)
    void testInfo.attach(`console-error-${seen.size}`, { body: line, contentType: 'text/plain' })
  }
  page.on('pageerror', (e) => push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') push(`console: ${m.text()}`)
  })
  return seen
}

async function openStrategy(page: Page) {
  await page.goto(HARNESS)
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()
  await expect(root.locator('.bt')).toBeVisible()
  return root
}

test('1. 面板挂载：航班记录仪出现，记录 80 班', async ({ page }, testInfo) => {
  const errors = watchErrors(page, testInfo)
  await page.goto(HARNESS)
  const root = page.locator(PANEL)

  await expect(root.locator('.panel')).toBeVisible()
  await expect(root.locator('.hd b')).toHaveText('航班记录仪')
  await expect(root.locator('[data-sub]')).toContainText('80 班')

  // 落盘的样例确实是 80 班，再切到「班次」逐行数一遍
  const stored = await page.evaluate(() => {
    const raw = localStorage.getItem('dsh.sky-journal.v1')
    return raw ? (JSON.parse(raw).rounds as unknown[]).length : -1
  })
  expect(stored).toBe(80)

  await root.locator('nav button[data-tab="rounds"]').click()
  // 班次页默认只显示最近 20 班，展开后才看全量
  await expect(root.locator('.body table tbody tr')).toHaveCount(20)
  await root.locator('button[data-act="rounds-more"]').click()
  await expect(root.locator('.body table tbody tr')).toHaveCount(80)

  // file:// 页面上脚本的兜底轮询会报 "URL scheme file is not supported"，
  // 属测试环境噪音，不算脚本异常；这里只要求没有未捕获异常。
  expect([...errors].filter((e) => e.startsWith('pageerror'))).toEqual([])

  await page.screenshot({ path: resolve(SHOTS, 'replay-panel-80.png') })
})

test('2. 回测模式跑一套参数：汇总行 + 净额曲线有非透明像素', async ({ page }, testInfo) => {
  watchErrors(page, testInfo)
  const root = await openStrategy(page)

  const run = root.locator('button[data-bt="run"]')
  await expect(run).toHaveText('跑回测')

  await root.locator('.bt').scrollIntoViewIfNeeded()
  await run.click()
  await expect(root.locator('.bt-msg')).toContainText('回测完成：80 班')

  await expect(root.locator('.bt-sum tbody tr')).toHaveCount(1)

  const canvas = root.locator('canvas[data-bt-chart]')
  const px = await canvas.evaluate((c: HTMLCanvasElement) => {
    const ctx = c.getContext('2d')
    if (!ctx || !c.width || !c.height) return { width: c.width, height: c.height, nonzero: 0 }
    const d = ctx.getImageData(0, 0, c.width, c.height).data
    let nonzero = 0
    for (let i = 3; i < d.length; i += 4) if (d[i] !== 0) nonzero++
    return { width: c.width, height: c.height, nonzero }
  })
  expect(px.width).toBeGreaterThan(0)
  expect(px.height).toBeGreaterThan(0)
  expect(px.nonzero).toBeGreaterThan(0)

  await root.locator('.bt-sum').scrollIntoViewIfNeeded()
  await page.screenshot({ path: resolve(SHOTS, 'replay-1group.png') })
})

test('3. 资金亏光判定：2500 起始 / 固定 1000 / 止损 0 → 资金亏光列「第 N 班」', async ({ page }, testInfo) => {
  watchErrors(page, testInfo)
  const root = await openStrategy(page)

  await root.locator('input[data-risk="startBank"]').fill('2500')
  await root.locator('input[data-cfg="bet"]').fill('1000')
  await root.locator('input[data-cfg="stopLoss"]').fill('0')
  await expect(root.locator('input[data-risk="startBank"]')).toHaveValue('2500')
  await expect(root.locator('input[data-cfg="bet"]')).toHaveValue('1000')

  await root.locator('.bt').scrollIntoViewIfNeeded()
  await root.locator('button[data-bt="run"]').click()
  await expect(root.locator('.bt-msg')).toContainText('回测完成')

  const ruinCell = root.locator('.bt-sum tbody tr').first().locator('td.bt-ruin')
  await expect(ruinCell).toHaveText(/第 \d+ 班/)
  await expect(ruinCell).not.toHaveText('—')

  await root.locator('.bt-sum').scrollIntoViewIfNeeded()
  await page.screenshot({ path: resolve(SHOTS, 'replay-ruin-2500.png') })
})

test('4. 样本不足：localStorage 只有 5 班 → 出现「样本不足」提示', async ({ page }, testInfo) => {
  watchErrors(page, testInfo)
  // 自测页支持 ?n=：它把 n 班样例写进 localStorage，这里就是 5 班
  await page.goto(HARNESS + '?n=5')
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()

  const stored = await page.evaluate(() => {
    const raw = localStorage.getItem('dsh.sky-journal.v1')
    return raw ? (JSON.parse(raw).rounds as unknown[]).length : -1
  })
  expect(stored).toBe(5)
  await expect(root.locator('[data-sub]')).toContainText('5 班')

  await root.locator('nav button[data-tab="strategy"]').click()
  await root.locator('.bt').scrollIntoViewIfNeeded()
  await root.locator('button[data-bt="run"]').click()

  await expect(root.locator('.bt-msg')).toContainText('回测完成：5 班')
  const warn = root.locator('.bt-warn', { hasText: '样本不足' })
  await expect(warn).toBeVisible()
  await expect(warn).toContainText('只回放了 5 班')

  await warn.scrollIntoViewIfNeeded()
  await page.screenshot({ path: resolve(SHOTS, 'replay-low-sample.png') })
})


test('5. 回测按钮永不灰：改阶梯参数仍可点，非法参数给人话提示', async ({ page }, testInfo) => {
  watchErrors(page, testInfo)
  const root = await openStrategy(page)

  await root.locator('select[data-risk="betMode"]').selectOption('ladder')
  await page.waitForTimeout(120)
  await root.locator('input[data-risk="maxBet"]').fill('0')
  await root.locator('input[data-risk="maxBet"]').press('Tab')
  await page.waitForTimeout(120)

  const run = root.locator('button[data-bt="run"]')
  await expect(run).toBeEnabled()
  await root.locator('.bt').scrollIntoViewIfNeeded()
  await run.click()
  await expect(root.locator('.bt-msg')).toContainText('单注上限')

  // 补上上限后直接能出结果，全程按钮不灰
  await root.locator('input[data-risk="maxBet"]').fill('5000')
  await root.locator('input[data-risk="maxBet"]').press('Tab')
  await page.waitForTimeout(120)
  await expect(run).toBeEnabled()
  await run.click()
  await expect(root.locator('.bt-msg')).toContainText('回测完成：80 班')
  await expect(root.locator('.bt-sum tbody tr')).toHaveCount(1)
})
