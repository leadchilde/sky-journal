import { test, expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'

/**
 * W11：socket 帧稳定 + 数字输入框滚轮防误改。
 * 只开本地自测页（file://），假 WebSocket 手动推帧，不连站点。
 */
const HARNESS = 'file://' + resolve(__dirname, '../devtest/replay-harness.html')
const PANEL = '#dsh-sky-journal'

async function openStrategy(page: Page) {
  await page.goto(HARNESS)
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()
  await expect(root.locator('.bt')).toBeVisible()
  await page.evaluate(() => (window as any).__connectFakeSky())
  return root
}

test('A. 连推 50 帧：跑回测按钮不灰、DOM 不重建、点击出结果', async ({ page }) => {
  const root = await openStrategy(page)

  // 阶梯 + 单注上限 0：W10 之前这是最容易把按钮锁灰的组合
  await root.locator('select[data-risk="betMode"]').selectOption('ladder')
  await root.locator('input[data-risk="maxBet"]').fill('0')
  await root.locator('input[data-risk="maxBet"]').press('Tab')
  // 真实用户点完参数就失去焦点；有焦点时走的是「不重建表单」那条路，掩盖了 bug
  await page.evaluate(() => {
    const sh = document.getElementById('dsh-sky-journal')!.shadowRoot!
    const ae = sh.activeElement as HTMLElement | null
    if (ae) ae.blur()
  })
  await page.waitForTimeout(80)

  const run = root.locator('button[data-act="strat-run"]')
  await expect(run).toHaveText('跑回测')
  await expect(run).toBeEnabled()

  // 打标记：帧刷新只要重建 DOM，标记就会丢
  await run.evaluate((el) => el.setAttribute('data-probe', 'keep'))

  const pushFrame = (k: number) =>
    page.evaluate(
      (n) =>
        (window as any).__pushSky({
          phase: 'betting',
          roundId: 'w11',
          roundNumber: 1,
          phaseEndsAt: Date.now() + 60000,
          serverNow: Date.now(),
          currentMultiplier: 1 + (n % 5) * 0.1,
          players: [],
        }),
      k
    )

  // 逐帧断言：每一帧渲染完按钮都必须是 enabled（一次读取，不带重试）
  for (let i = 0; i < 50; i++) {
    await pushFrame(i)
    await page.waitForTimeout(20)
    expect(await run.isDisabled(), `第 ${i + 1} 帧后回测按钮被禁用`).toBe(false)
  }
  // 帧回调不许重建回测区的按钮，否则 disabled/class 会被重置、监听也会丢
  await expect(run).toHaveAttribute('data-probe', 'keep')

  // 再走一次「强制重渲染」（切页再切回），然后继续喂帧，仍不许变灰
  await root.locator('nav button[data-tab="players"]').click()
  await root.locator('nav button[data-tab="strategy"]').click()
  await expect(run).toHaveText('跑回测')
  expect(await run.isDisabled()).toBe(false)
  for (let i = 0; i < 20; i++) {
    await pushFrame(100 + i)
    await page.waitForTimeout(20)
    expect(await run.isDisabled(), `重渲染后第 ${i + 1} 帧按钮被禁用`).toBe(false)
  }

  // 参数非法也给结果提示（不灰按钮）
  await root.locator('.bt').scrollIntoViewIfNeeded()
  await run.click()
  await expect(root.locator('.bt-msg')).toContainText('单注上限')

  // 补上上限后直接出结果
  await root.locator('input[data-risk="maxBet"]').fill('5000')
  await root.locator('input[data-risk="maxBet"]').press('Tab')
  await page.waitForTimeout(80)
  const run2 = root.locator('button[data-act="strat-run"]')
  await expect(run2).toBeEnabled()
  await run2.click()
  await expect(root.locator('.bt-msg')).toContainText('回测完成：80 班')
  await expect(root.locator('.bt-sum tbody tr')).toHaveCount(1)
  // 出结果后（内部又整页重建了一次）按钮仍是可点的
  expect(await root.locator('button[data-act="strat-run"]').isDisabled()).toBe(false)
})

test('B. 滚轮划过数字输入框不改值，面板照常滚动', async ({ page }) => {
  const root = await openStrategy(page)
  const body = root.locator('.body')
  await body.evaluate((el) => (el.scrollTop = 0))

  const input = root.locator('input[data-cfg="target"]')
  await input.scrollIntoViewIfNeeded()
  await input.click()
  await expect(input).toBeFocused()
  const before = await input.inputValue()

  const s0 = await body.evaluate((el) => el.scrollTop)
  const box = (await input.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, 120)
  await page.waitForTimeout(150)

  expect(await input.inputValue()).toBe(before)
  await expect(input).not.toBeFocused()
  expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(s0)
})
