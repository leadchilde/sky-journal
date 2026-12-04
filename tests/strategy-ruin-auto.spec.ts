import { test, expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'

/**
 * W13-B：阶梯参数一改就自动重算资金亏光概率；点运行会补算，不再要求先手动点。
 * W13-C：回测结果表用通俗术语，长文案放在 tooltip。
 * 只开本地自测页（file://），不连站点。
 */
const BASE = 'file://' + resolve(__dirname, '../devtest/replay-harness.html')
const HARNESS = BASE + '?board=1'
const PANEL = '#dsh-sky-journal'

async function openLive(page: Page) {
  await page.goto(HARNESS)
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()
  await page.evaluate(() => (window as any).__connectFakeSky())
  await root.locator('input[data-cfg="backtestMode"]').uncheck()
  return root
}

test('B. 改阶梯参数自动重算（计算中 → 结果），点运行会补算', async ({ page }) => {
  const root = await openLive(page)
  page.on('dialog', (d) => d.accept())

  // 切到阶梯：不用点按钮，自己开始算
  await root.locator('select[data-risk="betMode"]').selectOption('ladder')
  await expect(root.locator('[data-ruin-box]')).toContainText('正在计算资金亏光概率')
  await expect(root.locator('[data-ruin-box]')).toContainText('历史重抽', { timeout: 4000 })
  await expect(root.locator('[data-ruin-box]')).toContainText('平均撑到第')

  // 改单注上限：先进入「计算中」，随后自动出结果
  await root.locator('input[data-risk="maxBet"]').fill('3000')
  expect(await root.locator('[data-ruin-box]').innerText()).toContain('正在计算')
  await expect(root.locator('[data-ruin-box]')).toContainText('历史重抽', { timeout: 4000 })

  // 参数真错误：没设上限 → 按钮禁用并写明原因（不是概率问题）
  await root.locator('input[data-risk="maxBet"]').fill('0')
  await expect(root.locator('[data-ruin-box]')).toContainText('单注上限')
  await expect(root.locator('button[data-act="strat-run"]')).toBeDisabled()
  const reason = root.locator('[data-run-reason]')
  await expect(reason).toBeVisible()
  await expect(reason).toContainText('单注上限')

  // 补上上限：不用算概率按钮，运行按钮立刻可用
  await root.locator('input[data-risk="maxBet"]').fill('5000')
  await expect(root.locator('button[data-act="strat-run"]')).toBeEnabled()

  // 改完立即启动（概率可能还没算完）→ 启动时自动补算，不拒绝
  await root.locator('input[data-cfg="bet"]').fill('700')
  await root.locator('button[data-act="strat-run"]').click()
  await expect(root.locator('.status')).toContainText('运行中')
  await expect(root.locator('[data-strat-log]')).toContainText('资金亏光概率')
  // 运行中参数锁定，改动下次启动生效
  await expect(root.locator('input[data-cfg="bet"]')).toBeDisabled()
  await expect(root.locator('.strat')).toContainText('参数已锁定')

  await root.locator('button[data-act="strat-stop"]').click()
  await expect(root.locator('input[data-cfg="bet"]')).toBeEnabled()
})

test('C. 回测结果表用通俗术语，长文案在 tooltip', async ({ page }) => {
  await page.goto(BASE)
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()
  await root.locator('.bt').scrollIntoViewIfNeeded()
  await root.locator('button[data-bt="run"]').click()
  await expect(root.locator('.bt-msg')).toContainText('回测完成')

  const heads = root.locator('.bt-sum thead th')
  await expect(heads).toHaveText(['净额', '最多亏了多少', '最长连输', '资金亏光', '返还率'])
  await expect(heads.nth(1)).toHaveAttribute('title', /最多亏了多少/)
  await expect(heads.nth(2)).toHaveAttribute('title', /最长连续输掉几班/)
  await expect(heads.nth(3)).toHaveAttribute('title', /资金亏光/)

  // 整页不再出现旧术语
  const html = await root.locator('.body').innerText()
  expect(html).not.toContain('破产')
  expect(html).not.toContain('打爆')
  expect(html).not.toContain('回撤')
})

test('N. 回测应用风控：冷却班不下注、单日上限写明第几班停止', async ({ page }) => {
  await page.goto(BASE)
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()

  // 单日上限 1000：第一班就输 1000 → 结果写明「第 N 班触发单日亏损上限」
  await root.locator('input[data-risk="dailyLossLimit"]').fill('1000')
  await root.locator('.bt').scrollIntoViewIfNeeded()
  await root.locator('button[data-bt="run"]').click()
  await expect(root.locator('[data-bt-stop]')).toContainText('触发单日亏损上限 1,000')
  await expect(root.locator('[data-bt-stop]')).toContainText('第 ')
  await expect(root.locator('[data-bt-risk-notice]')).toHaveCount(0)

  // 连输 2 班冷却 1 班：结果出现「冷却 N 班未下注」，明细里冷却班标「冷却」
  await root.locator('input[data-risk="dailyLossLimit"]').fill('0')
  await root.locator('input[data-risk="cooldownAfter"]').fill('2')
  await root.locator('input[data-risk="cooldownRounds"]').fill('1')
  await root.locator('input[data-cfg="maxRounds"]').fill('30')
  await page.waitForTimeout(120)
  await root.locator('button[data-bt="run"]').click()
  await expect(root.locator('.chartbar')).toContainText('冷却 2 班未下注')
  await expect(root.locator('[data-bt-stop]')).toContainText('跑满 30 班')
  // 明细在折叠的 <details> 里：直接读内容断言「冷却」标注存在（逐班明细最近 24 班）
  const detailText = await root.locator('.bt-detail').evaluate((el) => el.textContent || '')
  expect(detailText).toContain('冷却')
  // 冷却班押注为 0（不下注）
  const coolingRows = await root.locator('.bt-detail tbody tr').evaluateAll((rows) =>
    rows.filter((r) => r.textContent!.includes('冷却')).map((r) => r.children[1].textContent)
  )
  expect(coolingRows.length).toBeGreaterThan(0)
  expect(coolingRows.every((t) => t === '0' || t === '0.00')).toBe(true)
})

test('O. 连输 3 停 2：回测最长连输=3、冷却 8 班，不会刷成连输 8', async ({ page }) => {
  // ?n=20&crash=1 → 确定性 20 班全机毁（全输），冷却节奏可精确断言
  await page.goto(BASE + '?n=20&crash=1')
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()

  // 本金放大，20 班全输也不触发资金亏光，能跑满 20 班看清冷却节奏
  await root.locator('input[data-risk="startBank"]').fill('100000')
  await root.locator('input[data-cfg="bet"]').fill('1000')
  await root.locator('input[data-cfg="maxRounds"]').fill('20')
  // 默认止损 5000 会在第 5 班停下，测冷却节奏要关掉
  await root.locator('input[data-cfg="stopLoss"]').fill('0')
  await root.locator('input[data-risk="cooldownAfter"]').fill('3')
  await root.locator('input[data-risk="cooldownRounds"]').fill('2')
  await page.waitForTimeout(150)

  await root.locator('.bt').scrollIntoViewIfNeeded()
  await root.locator('button[data-bt="run"]').click()
  await expect(root.locator('.bt-msg')).toContainText('回测完成')

  // 「最多亏了多少 / 最长连输」表头下第 3 格是续输
  await expect(root.locator('.bt-sum tbody tr td').nth(2)).toHaveText('3')
  await expect(root.locator('.chartbar')).toContainText('冷却 8 班未下注')
  // 没有出现 streak>=4 的连输
  await expect(root.locator('.bt-sum tbody tr td').nth(2)).not.toHaveText('8')
})
