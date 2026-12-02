import { test, expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'

/**
 * 执行器：连续启动/停止、风控拒绝、面板遮挡、回测/实盘切换、首次实盘确认、点击延迟。
 * 用 devtest/replay-harness.html 的假站点按钮，不连站点。
 */
const BASE = 'file://' + resolve(__dirname, '../devtest/replay-harness.html')
const HARNESS = BASE + '?board=1'
const PANEL = '#dsh-sky-journal'

async function openExecutor(page: Page, url = HARNESS) {
  await page.goto(url)
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()
  await expect(root.locator('button[data-act="strat-run"]')).toBeVisible()
  await page.evaluate(() => (window as any).__connectFakeSky())
  return root
}

async function enterLive(
  page: Page,
  root: ReturnType<Page['locator']>,
  opts: { autoBoard?: boolean; autoDeploy?: boolean } = {}
) {
  const { autoBoard = true, autoDeploy = true } = opts
  await root.locator('input[data-cfg="backtestMode"]').uncheck()
  if (autoBoard) await root.locator('input[data-cfg="autoBoard"]').check()
  if (autoDeploy) await root.locator('input[data-cfg="autoDeploy"]').check()
  await page.waitForTimeout(80)
}

async function pushRound(page: Page, id: string, safe: number) {
  const t = Date.now()
  await page.evaluate(
    (s) => (window as any).__pushSky(s),
    { phase: 'betting', roundId: id, roundNumber: 1, phaseEndsAt: t + 60000, serverNow: t, players: [] }
  )
  // 登机固定等 2s 才点；不同 fixture 的计数器不同，直接等过窗口
  await page.waitForTimeout(2250)
  await page.evaluate(
    (s) => (window as any).__pushSky(s),
    { phase: 'falling', roundId: id, roundNumber: 1, currentMultiplier: 1.3, players: [] }
  )
  await page.waitForTimeout(170)
  await page.evaluate(
    (s) => (window as any).__pushSky(s),
    { phase: 'settled', roundId: id, roundNumber: 1, safeMultiplier: safe, planeExploded: false, players: [] }
  )
  await page.waitForTimeout(220)
}

const clicks = (page: Page) =>
  page.evaluate(() => ({ board: (window as any).__boardClicks, deploy: (window as any).__deployClicks }))

test('E. 执行器连续启动/停止 3 次，每次都能重新登机', async ({ page }) => {
  const root = await openExecutor(page)
  page.on('dialog', (d) => d.accept())
  await enterLive(page, root)

  for (let i = 1; i <= 3; i++) {
    await root.locator('button[data-act="strat-run"]').click()
    await expect(root.locator('.status')).toContainText('运行中')

    const t = Date.now()
    await page.evaluate(
      (s) => (window as any).__pushSky(s),
      { phase: 'betting', roundId: 's' + i, roundNumber: i, phaseEndsAt: t + 60000, serverNow: t, players: [] }
    )
    await expect.poll(async () => (await clicks(page)).board).toBe(i)
    await page.evaluate(
      (s) => (window as any).__pushSky(s),
      { phase: 'falling', roundId: 's' + i, roundNumber: i, currentMultiplier: 1.3, players: [] }
    )
    await expect.poll(async () => (await clicks(page)).deploy).toBe(i)
    await page.evaluate(
      (s) => (window as any).__pushSky(s),
      { phase: 'settled', roundId: 's' + i, roundNumber: i, safeMultiplier: 1.5, planeExploded: false, players: [] }
    )
    await page.waitForTimeout(180)
    await root.locator('button[data-act="strat-stop"]').click()
    await expect(root.locator('.status')).toContainText('已停止')
  }

  expect(await clicks(page)).toEqual({ board: 3, deploy: 3 })
})

test('F. 实盘单日上限触线后，再次启动被明确拒绝', async ({ page }) => {
  const root = await openExecutor(page)
  page.on('dialog', (d) => d.accept())
  await enterLive(page, root)

  const limit = root.locator('input[data-risk="dailyLossLimit"]')
  await limit.fill('1000')
  await limit.press('Tab')
  await page.waitForTimeout(120)

  await root.locator('button[data-act="strat-run"]').click()
  await pushRound(page, 'real1', 1.1)
  await expect(root.locator('.status')).toContainText('触发单日止损')

  const before = await clicks(page)
  await root.locator('button[data-act="strat-run"]').click()
  const notice = root.locator('[data-start-block]')
  await expect(notice).toBeVisible()
  await expect(notice).toContainText('无法启动')
  await expect(notice).toContainText('单日上限')
  await expect(root.locator('.status')).toContainText('无法启动')
  expect(await clicks(page)).toEqual(before)
})

test('G. 运行两次后停止，站点登机按钮不再被脚本面板遮挡', async ({ page }) => {
  await page.goto(BASE + '?dock=1&console=1&float=1')
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()
  await page.evaluate(() => (window as any).__connectFakeSky())
  page.on('dialog', (d) => d.accept())
  await enterLive(page, root)

  for (let i = 1; i <= 2; i++) {
    await root.locator('button[data-act="strat-run"]').click()
    await pushRound(page, 'g' + i, 1.5)
    await root.locator('button[data-act="strat-stop"]').click()
    await page.waitForTimeout(250)
  }

  const hit = await page.evaluate(() => {
    const b = document.getElementById('console-board')!.getBoundingClientRect()
    const el = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) as HTMLElement | null
    return el ? el.id || el.tagName : null
  })
  expect(hit).toBe('console-board')
  await expect(root.locator('.panel')).toBeVisible()
})

test('H. 回测/实盘切换参数保持，自动开关默认打开且只有一套参数', async ({ page }) => {
  const root = await openExecutor(page)
  await expect(root.locator('input[data-cfg="backtestMode"]')).toBeChecked()
  await expect(root.locator('input[data-cfg="target"]')).toHaveCount(1)
  // 新建配置默认打开自动登机/开伞；真下注仍由首次确认把关
  await expect(root.locator('input[data-cfg="autoBoard"]')).toBeChecked()
  await expect(root.locator('input[data-cfg="autoDeploy"]')).toBeChecked()

  await root.locator('input[data-cfg="target"]').fill('1.75')
  await root.locator('input[data-cfg="bet"]').fill('1200')
  await root.locator('input[data-cfg="backtestMode"]').uncheck()

  await expect(root.locator('input[data-cfg="target"]')).toHaveValue('1.75')
  await expect(root.locator('input[data-cfg="bet"]')).toHaveValue('1200')
  await expect(root.locator('input[data-cfg="autoBoard"]')).toBeChecked()
  await expect(root.locator('input[data-cfg="autoDeploy"]')).toBeChecked()

  // 关掉后切回测再切实盘，选择保持（回测模式不会把子开关清掉）
  await root.locator('input[data-cfg="autoBoard"]').uncheck()
  await root.locator('input[data-cfg="backtestMode"]').check()
  await expect(root.locator('input[data-cfg="target"]')).toHaveValue('1.75')
  await expect(root.locator('input[data-cfg="target"]')).toHaveCount(1)
  await root.locator('input[data-cfg="backtestMode"]').uncheck()
  await expect(root.locator('input[data-cfg="autoBoard"]')).not.toBeChecked()
})

test('K. 回测改成 1000 后切实盘再改 100：登机写入的是 100', async ({ page }) => {
  const root = await openExecutor(page)
  page.on('dialog', (d) => d.accept())

  // 回测模式里把基础注额设成 1000 并跑一次
  await root.locator('input[data-cfg="bet"]').fill('1000')
  await root.locator('.bt').scrollIntoViewIfNeeded()
  await root.locator('button[data-bt="run"]').click()
  await expect(root.locator('.bt-msg')).toContainText('回测完成')

  // 切实盘后改成 100，启动时执行器必须用 100（曾经错用旧的 risk.bet = 1000）
  await root.locator('input[data-cfg="backtestMode"]').uncheck()
  await root.locator('input[data-cfg="bet"]').fill('100')
  await expect(root.locator('input[data-cfg="bet"]')).toHaveValue('100')

  await root.locator('button[data-act="strat-run"]').click()
  await expect(root.locator('.status')).toContainText('运行中')
  // 运行中参数锁定
  await expect(root.locator('input[data-cfg="bet"]')).toBeDisabled()

  const t = Date.now()
  await page.evaluate(
    (s) => (window as any).__pushSky(s),
    { phase: 'betting', roundId: 'k1', roundNumber: 1, phaseEndsAt: t + 60000, serverNow: t, players: [] }
  )
  await expect.poll(async () => (await clicks(page)).board, { timeout: 6000 }).toBe(1)

  const written = await page.evaluate(
    () => (document.querySelector('.sky-pass input') as HTMLInputElement).value
  )
  expect(written).toBe('100')
  await root.locator('button[data-act="strat-stop"]').click()
})

test('I. 首次实盘运行确认一次；切回回测后重新确认', async ({ page }) => {
  const root = await openExecutor(page)
  const dialogs: string[] = []
  let action: 'accept' | 'dismiss' = 'dismiss'
  page.on('dialog', async (d) => {
    dialogs.push(d.message())
    if (action === 'accept') await d.accept()
    else await d.dismiss()
  })

  await root.locator('input[data-cfg="backtestMode"]').uncheck()
  await root.locator('button[data-act="strat-run"]').click()
  await expect(root.locator('.status')).toContainText('无法启动')
  expect(dialogs.length).toBe(1)
  expect(dialogs[0]).toContain('这是真实下注')
  await expect(root.locator('button[data-act="strat-stop"]')).toBeDisabled()

  action = 'accept'
  await root.locator('button[data-act="strat-run"]').click()
  await expect(root.locator('.status')).toContainText('运行中')
  await root.locator('button[data-act="strat-stop"]').click()
  await expect(root.locator('.status')).toContainText('已停止')

  // 同一会话内再次运行不再确认
  await root.locator('button[data-act="strat-run"]').click()
  await expect(root.locator('.status')).toContainText('运行中')
  expect(dialogs.length).toBe(2)
  await root.locator('button[data-act="strat-stop"]').click()

  // 切回回测再切实盘 → 重新确认
  await root.locator('input[data-cfg="backtestMode"]').check()
  await root.locator('input[data-cfg="backtestMode"]').uncheck()
  await root.locator('button[data-act="strat-run"]').click()
  await expect(root.locator('.status')).toContainText('运行中')
  expect(dialogs.length).toBe(3)
  await root.locator('button[data-act="strat-stop"]').click()
})

test('J. 登机固定等 2s；开伞不加延迟，仍按外推时机触发', async ({ page }) => {
  const root = await openExecutor(page)
  page.on('dialog', (d) => d.accept())
  await enterLive(page, root, { autoBoard: true, autoDeploy: true })
  await root.locator('input[data-cfg="target"]').fill('1.4')
  await page.waitForTimeout(80)

  await root.locator('button[data-act="strat-run"]').click()
  const t0 = Date.now()
  await page.evaluate(
    (s) => (window as any).__pushSky(s),
    { phase: 'betting', roundId: 'wait1', roundNumber: 1, phaseEndsAt: t0 + 60000, serverNow: t0, players: [] }
  )
  await expect.poll(async () => (await clicks(page)).board, { timeout: 5000 }).toBe(1)
  const boardAt = await page.evaluate(() => (window as any).__lastBoardAt)
  expect(boardAt - t0).toBeGreaterThanOrEqual(1950)

  // 开伞：1.3 → 1.4 约需 606ms（13%/秒），不应再叠加 2s
  const t1 = Date.now()
  await page.evaluate(
    (s) => (window as any).__pushSky(s),
    { phase: 'falling', roundId: 'wait1', roundNumber: 1, currentMultiplier: 1.3, players: [] }
  )
  await expect.poll(async () => (await clicks(page)).deploy, { timeout: 5000 }).toBe(1)
  const deployAt = await page.evaluate(() => (window as any).__lastDeployAt)
  expect(deployAt - t1).toBeGreaterThanOrEqual(350)
  expect(deployAt - t1).toBeLessThanOrEqual(1200)
  await root.locator('button[data-act="strat-stop"]').click()
})
