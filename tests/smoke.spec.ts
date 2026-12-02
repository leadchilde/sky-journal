import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const fixture = 'file://' + resolve(__dirname, 'fixtures/sandbox.html')

test('框架可用：打开页面、注入脚本、断言、截图', async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
  page.on('pageerror', (e) => errors.push(String(e)))

  // 注入一段「脚本式」的初始化代码：模拟用户的 doc，挂在 window 上
  await page.addInitScript(() => {
    ;(window as any).__US_LOADED__ = true
  })

  await page.goto(fixture)
  await expect(page.locator('#out')).toHaveText('未点击')
  await page.click('#go')

  expect(await page.evaluate(() => (window as any).__US_LOADED__)).toBe(true)
  expect(errors).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('smoke.png'), fullPage: true })
})

test('可以注入真实的油猴脚本文件（空文本域，不依赖站点）', async ({ page }) => {
  const script = readFileSync(resolve(__dirname, '../sky-journal.user.js'), 'utf8')
  expect(script).toContain('==UserScript==')
  await page.addInitScript({ content: script })
  await page.goto(fixture)
  // 站点不在，脚本应安静地不崩
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  expect(errors).toEqual([])
})
