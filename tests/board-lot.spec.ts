import { test, expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'

/**
 * W14：站点只接受 100 的倍数注额。
 * - 脚本所有注额模型都要对齐整百，不能写出 150 让站点禁用「登机」
 * - 按钮存在但被禁用时，日志要写站点给的原因，不能误报「找不到」
 * 用 devtest/replay-harness.html 的 ?strictbet=1 模拟站点行为，不连真实站点。
 */
const BASE = 'file://' + resolve(__dirname, '../devtest/replay-harness.html')
const HARNESS = BASE + '?board=1&strictbet=1'
const PANEL = '#dsh-sky-journal'

async function openLive(page: Page) {
  await page.goto(HARNESS)
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()
  await page.evaluate(() => (window as any).__connectFakeSky())
  await root.locator('input[data-cfg="backtestMode"]').uncheck()
  page.on('dialog', (d) => d.accept())
  return root
}

async function pushBetting(page: Page, id: string) {
  const t = Date.now()
  await page.evaluate(
    (s) => (window as any).__pushSky(s),
    { phase: 'betting', roundId: id, roundNumber: 1, phaseEndsAt: t + 60000, serverNow: t, players: [] }
  )
}

const boardClicks = (page: Page) => page.evaluate(() => (window as any).__boardClicks as number)
const siteBet = (page: Page) => page.locator('.sky-pass input').inputValue()

test('L. 百分比算出 150 → 对齐 100 再登机，站点按钮保持可点', async ({ page }) => {
  const root = await openLive(page)

  // 预算 10000 × 1.5% = 150 → 必须落到 100
  await root.locator('select[data-risk="betMode"]').selectOption('percent')
  await root.locator('input[data-risk="percent"]').fill('1.5')
  await root.locator('input[data-risk="startBank"]').fill('10000')

  await root.locator('button[data-act="strat-run"]').click()
  await expect(root.locator('.status')).toContainText('运行中')

  await pushBetting(page, 'lot1')
  await expect.poll(() => boardClicks(page), { timeout: 6000 }).toBe(1)

  expect(await siteBet(page)).toBe('100')
  // 日志写明实际下注，并只在发生对齐时提示
  await expect(root.locator('[data-strat-log]')).toContainText('实际下注 100（已按 100 对齐，原算 150）')
  // 参数区的静态提示
  await expect(root.locator('[data-lot-hint]')).toContainText('注额必须是 100 的倍数')
  await expect(root.locator('[data-lot-hint]')).toContainText('100 × 倍率 1.5')
  // 全流程没有出现「找不到押注框/登机按钮」
  await expect(root.locator('[data-strat-log]')).not.toContainText('找不到押注框')
  await expect(root.locator('[data-strat-log]')).not.toContainText('找不到登机按钮')
  await root.locator('button[data-act="strat-stop"]').click()
})

test('M. 站点禁用登机按钮：日志写原因，不误报「找不到」', async ({ page }) => {
  const root = await openLive(page)

  // 站点押注框里是 150（非整百）→ 站点自己把「登机」禁掉并显示红字
  const input = page.locator('.sky-pass input')
  await input.fill('150')
  await expect(page.locator('#fake-board')).toBeDisabled()
  await expect(page.locator('.sky-bet-hint')).toHaveText('须为 100 的倍数')

  await root.locator('button[data-act="strat-run"]').click()
  await expect(root.locator('.status')).toContainText('运行中')

  await pushBetting(page, 'dis1')
  // 禁用态要如实记录站点给的原因
  await expect(root.locator('[data-strat-log]')).toContainText('登机按钮被禁用：须为 100 的倍数')
  await expect(root.locator('[data-strat-log]')).not.toContainText('找不到押注框')
  await expect(root.locator('[data-strat-log]')).not.toContainText('找不到登机按钮')

  // 脚本把整百注额写进去后，按钮恢复、正常登机
  await expect.poll(() => boardClicks(page), { timeout: 7000 }).toBe(1)
  expect(await siteBet(page)).toBe('1000')
  await expect(page.locator('#fake-board')).toBeEnabled()
  // 1000 本来就是整百：正常记录，不刷「已对齐」
  await expect(root.locator('[data-strat-log]')).toContainText('实际下注 1,000')
  await expect(root.locator('[data-strat-log]')).not.toContainText('已按 100 对齐')
  await root.locator('button[data-act="strat-stop"]').click()
})
