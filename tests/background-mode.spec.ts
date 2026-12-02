import { test, expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'

/**
 * W19 后台模式（Page Visibility API 自动切换）：
 * - 隐藏页面 → 状态栏/日志切到「后台模式：按帧判断」，开伞在帧到达时触发
 * - 回前台 → 恢复「前台模式：定时器外推」，同一班不重复点击
 *
 * 测试环境的 Chromium 没有 Emulation.setPageVisibilityOverride（实测报 wasn't found），
 * 因此直接覆盖脚本消费的 API（document.hidden / visibilityState）并派发 visibilitychange，
 * 与真实隐藏行为一致。
 */
const BASE = 'file://' + resolve(__dirname, '../devtest/replay-harness.html')
const HARNESS = BASE + '?board=1'
const PANEL = '#dsh-sky-journal'

async function setPageHidden(page: Page, hidden: boolean) {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { get: () => h, configurable: true })
    Object.defineProperty(document, 'visibilityState', {
      get: () => (h ? 'hidden' : 'visible'),
      configurable: true,
    })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
}

async function openLive(page: Page) {
  await page.goto(HARNESS)
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()
  await page.evaluate(() => (window as any).__connectFakeSky())
  await root.locator('input[data-cfg="backtestMode"]').uncheck()
  await root.locator('input[data-cfg="autoBoard"]').check()
  await root.locator('input[data-cfg="autoDeploy"]').check()
  page.on('dialog', (d) => d.accept())
  await root.locator('button[data-act="strat-run"]').click()
  await expect(root.locator('.status')).toContainText('运行中')
  return root
}

const push = (page: Page, state: Record<string, unknown>) =>
  page.evaluate((s) => (window as any).__pushSky(s), state)

const clicks = (page: Page) =>
  page.evaluate(() => ({ board: (window as any).__boardClicks, deploy: (window as any).__deployClicks }))

test('P. 后台模式：隐藏切帧判断、开伞随帧触发；回前台恢复且不重复点击', async ({ page }) => {
  const root = await openLive(page)

  // 前台：第一班正常登机
  const t1 = Date.now()
  await push(page, {
    phase: 'betting', roundId: 'bg1', roundNumber: 1, phaseEndsAt: t1 + 60000, serverNow: t1, players: [],
  })
  await expect.poll(() => clicks(page).then((c) => c.board), { timeout: 6000 }).toBe(1)
  await expect(root.locator('.status')).toContainText('前台模式：定时器外推')

  // 隐藏 → 自动切后台模式（状态栏 + 日志各一行，不刷屏）
  await setPageHidden(page, true)
  await expect(root.locator('.status')).toContainText('后台模式：按帧判断')
  await expect(root.locator('[data-strat-log]')).toContainText('已切到后台模式')

  // 开伞判定挂在帧回调上：帧一到就判定，不等 1s 兜底定时器
  const tf = Date.now()
  await push(page, { phase: 'falling', roundId: 'bg1', roundNumber: 1, currentMultiplier: 1.42, players: [] })
  await expect.poll(() => clicks(page).then((c) => c.deploy), { timeout: 3000 }).toBe(1)
  const deployDelay = Date.now() - tf
  expect(deployDelay).toBeLessThan(800) // 1s 兜底定时器来不及，只能是帧路径
  await expect(root.locator('[data-strat-log]')).toContainText('开伞 ×1.4')

  // 结算，隐藏状态下换班也正常推进
  await push(page, { phase: 'settled', roundId: 'bg1', roundNumber: 1, safeMultiplier: 1.5, planeExploded: false, players: [] })
  await page.waitForTimeout(300)

  // 回前台 → 恢复前台模式，日志一行；同一班不重复点击
  await setPageHidden(page, false)
  await expect(root.locator('.status')).toContainText('前台模式：定时器外推')
  await expect(root.locator('[data-strat-log]')).toContainText('已切回前台模式')
  expect(await clicks(page)).toEqual({ board: 1, deploy: 1 })

  // 第二班完整走一遍：登机 / 开伞各只多一次
  const t2 = Date.now()
  await push(page, {
    phase: 'betting', roundId: 'bg2', roundNumber: 2, phaseEndsAt: t2 + 60000, serverNow: t2, players: [],
  })
  await expect.poll(() => clicks(page).then((c) => c.board), { timeout: 6000 }).toBe(2)
  await push(page, { phase: 'falling', roundId: 'bg2', roundNumber: 2, currentMultiplier: 1.43, players: [] })
  await expect.poll(() => clicks(page).then((c) => c.deploy), { timeout: 3000 }).toBe(2)
  await push(page, { phase: 'settled', roundId: 'bg2', roundNumber: 2, safeMultiplier: 1.5, planeExploded: false, players: [] })
  await page.waitForTimeout(300)
  // 结算后不重复点击
  expect(await clicks(page)).toEqual({ board: 2, deploy: 2 })
})
