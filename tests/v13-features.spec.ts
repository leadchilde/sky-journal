import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * 1.3.0 四条验收的浏览器用例：
 * A 策略页输入不被刷新打断；B 停靠/浮窗切换与两侧缩放；
 * C 概览窗口 + 悬停 tooltip；D 玩家/班次精简视图。
 *
 * 只开本地 devtest 自测页（file://），不连 casino、不点真实下注按钮。
 */
const HARNESS = 'file://' + resolve(__dirname, '../devtest/replay-harness.html')
const PANEL = '#dsh-sky-journal'
const OVERVIEW = '#dsh-sky-journal-overview'
const SHOTS = resolve(__dirname, 'screenshots')
mkdirSync(SHOTS, { recursive: true })

async function openStrategy(page: Page) {
  await page.goto(HARNESS)
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="strategy"]').click()
  await expect(root.locator('.bt')).toBeVisible()
  return root
}

async function drag(page: Page, locator: ReturnType<Page['locator']>, dx: number, dy = 0) {
  const b = await locator.boundingBox()
  if (!b) throw new Error('找不到可拖动区域')
  const x = b.x + b.width / 2
  const y = b.y + b.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (let i = 1; i <= 6; i++) {
    await page.mouse.move(x + (dx * i) / 6, y + (dy * i) / 6)
    await page.waitForTimeout(20)
  }
  await page.mouse.up()
  await page.waitForTimeout(250)
}

test('A. 策略页连续输入 20 字符不丢焦点，参数保存并生效', async ({ page }) => {
  const root = await openStrategy(page)
  await page.evaluate(() => (window as any).__connectFakeSky())
  // 每 80ms 推一帧状态，模拟策略页被周期性刷新
  await page.evaluate(() => {
    const w = window as any
    w.__typingTimer = setInterval(() => {
      w.__pushSky({
        phase: 'betting',
        roundId: 'typing',
        roundNumber: 1,
        phaseEndsAt: Date.now() + 60000,
        serverNow: Date.now(),
        players: [],
      })
    }, 80)
  })

  const bet = root.locator('input[data-cfg="bet"]')
  await bet.click()
  await bet.fill('')
  const text = '1234567890.123456789'
  await page.keyboard.type(text, { delay: 45 })

  await expect(bet).toHaveValue(text)
  expect(await bet.evaluate((el) => el.getRootNode().activeElement === el)).toBe(true)

  await page.evaluate(() => clearInterval((window as any).__typingTimer))
  await bet.fill('1500')
  // 切到实盘：需要手动勾自动登机，并确认一次真实下注
  await root.locator('input[data-cfg="backtestMode"]').uncheck()
  await root.locator('input[data-cfg="autoBoard"]').check()
  page.once('dialog', (d) => d.accept())
  await root.locator('button[data-act="strat-run"]').click()
  await expect(root.locator('.status')).toContainText('运行中')
  const savedBet = await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.sky-journal.strategy.v1') as string).bet)
  expect(savedBet).toBe(1500)
  await root.locator('button[data-act="strat-stop"]').click()
})

test('B. 停靠/浮窗来回切 3 次后左右独立缩放，尺寸持久化', async ({ page }) => {
  await page.goto(HARNESS + '?dock=1')
  const root = page.locator(PANEL)
  const left = page.locator(OVERVIEW)
  await expect(left.locator('.panel')).toBeVisible()
  await page.waitForTimeout(300)

  const widths = () =>
    page.evaluate(() => {
      const r = document.getElementById('dsh-sky-journal')!.shadowRoot!.querySelector('.wrap')!.getBoundingClientRect()
      const l = document
        .getElementById('dsh-sky-journal-overview')!
        .shadowRoot!.querySelector('.wrap')!
        .getBoundingClientRect()
      return {
        l: Math.round(l.width),
        r: Math.round(r.width),
        dockw: localStorage.getItem('dsh.sky-journal.dockw.v1'),
        mode: localStorage.getItem('dsh.sky-journal.mode.v1'),
      }
    })

  // 浮窗里拖动面板，再切回停靠：右侧面板必须仍在侧栏里
  await root.locator('[data-act="mode"]').click()
  await page.waitForTimeout(300)
  await drag(page, root.locator('.hd'), 90, 40)
  await root.locator('[data-act="mode"]').click()
  await page.waitForTimeout(350)
  const rw = await root.locator('.wrap').boundingBox()
  const rp = await root.locator('.panel').boundingBox()
  expect(rw && rp).toBeTruthy()
  expect(Math.abs(rp!.x - rw!.x)).toBeLessThan(2)
  expect(Math.abs(rp!.width - rw!.width)).toBeLessThan(2)
  expect(await widths().then((w) => w.mode)).toBe('dock')

  // 再来回切 3 次
  for (let i = 0; i < 3; i++) {
    await root.locator('[data-act="mode"]').click()
    await page.waitForTimeout(250)
    await root.locator('[data-act="mode"]').click()
    await page.waitForTimeout(250)
  }

  const before = await widths()
  await drag(page, root.locator('.grip'), -60, 0)
  const afterRight = await widths()
  expect(afterRight.r).toBeLessThan(before.r)
  expect(afterRight.l).toBe(before.l)

  await drag(page, left.locator('.grip'), -8, 0)
  const afterLeft = await widths()
  expect(afterLeft.l).toBeLessThan(afterRight.l)
  expect(afterLeft.r).toBe(afterRight.r)
  expect(afterLeft.dockw).not.toBeNull()

  await page.reload()
  await expect(page.locator(OVERVIEW).locator('.panel')).toBeVisible()
  await page.waitForTimeout(500)
  const reloaded = await widths()
  expect(reloaded.l).toBe(afterLeft.l)
  expect(reloaded.r).toBe(afterLeft.r)

  // 浮窗尺寸也要跨切换 + 重启保持
  await root.locator('[data-act="mode"]').click()
  await page.waitForTimeout(300)
  await drag(page, root.locator('.grip'), 40, 30)
  const floatSize = await root.locator('.panel').boundingBox()
  expect(await page.evaluate(() => localStorage.getItem('dsh.sky-journal.size.v1'))).not.toBeNull()
  await root.locator('[data-act="mode"]').click()
  await page.waitForTimeout(300)
  await root.locator('[data-act="mode"]').click()
  await page.waitForTimeout(300)
  const floatAgain = await root.locator('.panel').boundingBox()
  expect(Math.abs(floatAgain!.width - floatSize!.width)).toBeLessThan(2)
  expect(Math.abs(floatAgain!.height - floatSize!.height)).toBeLessThan(2)

  await page.reload()
  await page.waitForTimeout(500)
  const floatReload = await root.locator('.panel').boundingBox()
  expect(Math.abs(floatReload!.width - floatSize!.width)).toBeLessThan(2)
  expect(Math.abs(floatReload!.height - floatSize!.height)).toBeLessThan(2)
  await page.screenshot({ path: resolve(SHOTS, 'v13-float-size.png') })
})

test('C. 概览窗口 30/240 切换并存档，悬停显示班次/米/倍/机毁', async ({ page }) => {
  await page.goto(HARNESS + '?dock=1')
  const left = page.locator(OVERVIEW)
  await expect(left.locator('.panel')).toBeVisible()
  await page.waitForTimeout(300)
  const canvas = left.locator('canvas')
  const win = left.locator('select[data-chartwin]')

  await win.selectOption('30')
  await expect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => ((c as any).__pts || []).length)).toBe(30)
  expect(await page.evaluate(() => localStorage.getItem('dsh.sky-journal.chartw.v1'))).toBe('30')

  const box = await canvas.boundingBox()
  const pt = await canvas.evaluate((c: HTMLCanvasElement) => {
    const p = ((c as any).__pts || []).find((q: any) => !q.r.exploded)
    return p ? { x: p.x, y: p.y } : null
  })
  expect(pt).not.toBeNull()
  await page.mouse.move(box!.x + pt!.x, box!.y + pt!.y)
  const tip = left.locator('.tip')
  await expect(tip).toBeVisible()
  await expect(tip).toContainText('安全线 ×')
  await expect(tip).toContainText('状态：')
  await page.screenshot({ path: resolve(SHOTS, 'v13-chart-tooltip.png') })

  const exploded = await canvas.evaluate((c: HTMLCanvasElement) => {
    const p = ((c as any).__pts || []).find((q: any) => q.r.exploded)
    return p ? { x: p.x, y: p.y } : null
  })
  expect(exploded).not.toBeNull()
  await page.mouse.move(box!.x + exploded!.x, box!.y + exploded!.y)
  await expect(tip).toContainText('机毁')

  await win.selectOption('240')
  await expect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => ((c as any).__pts || []).length)).toBe(80)
  expect(await page.evaluate(() => localStorage.getItem('dsh.sky-journal.chartw.v1'))).toBe('240')

  await page.reload()
  await expect(page.locator(OVERVIEW).locator('.panel')).toBeVisible()
  await page.waitForTimeout(400)
  await expect(page.locator(OVERVIEW).locator('select[data-chartwin]')).toHaveValue('240')
})

test('D. 玩家默认前 5、班次默认最近 20，展开/排序/状态持久化', async ({ page }) => {
  await page.goto(HARNESS + '?players=1')
  const root = page.locator(PANEL)
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="players"]').click()

  await expect(root.locator('.cards .card')).toHaveCount(6)
  await expect(root.locator('.body table tbody tr')).toHaveCount(5)
  const firstBefore = await root.locator('.body table tbody tr').first().innerText()

  await root.locator('button[data-act="players-more"]').click()
  await expect(root.locator('.body table tbody tr')).toHaveCount(8)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.sky-journal.lists.v1') as string).players)).toBe(true)

  await root.locator('th[data-sort="name"]').click()
  const firstAfter = await root.locator('.body table tbody tr').first().innerText()
  expect(firstAfter).not.toBe(firstBefore)

  await root.locator('nav button[data-tab="rounds"]').click()
  await expect(root.locator('.body table tbody tr')).toHaveCount(20)
  await root.locator('button[data-act="rounds-more"]').click()
  await expect(root.locator('.body table tbody tr')).toHaveCount(80)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.sky-journal.lists.v1') as string).rounds)).toBe(true)

  await page.reload()
  await expect(root.locator('.panel')).toBeVisible()
  await root.locator('nav button[data-tab="rounds"]').click()
  await expect(root.locator('.body table tbody tr')).toHaveCount(80)
  await page.screenshot({ path: resolve(SHOTS, 'v13-lists.png') })
})
