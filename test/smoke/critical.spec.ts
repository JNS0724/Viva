import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { test, expect } from './fixtures.ts'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ElectronApplication, JSHandle } from '@playwright/test'
import { checkDeskSignals, checkIslandLayouts } from './island-layout.ts'
import { checkDesktopDragRelease, checkDesktopHost } from './desktop-host.ts'
import { checkDesktopRedesign } from './desktop-states.ts'
import { checkStreamingDrawer } from './drawer-interaction.ts'
import { checkStreamingNavigation } from './ui-retention.ts'
import { checkUiPolish } from './ui-polish.ts'

type MaidModule = typeof import('../../src/renderer/view/maid.ts')
type DeskDraftFocusEvent = { at: number, event: string, focused: boolean, open: string | null, active: string | null }
declare global { interface Window { vivaDraftAudit?: Array<{ key: string, version: number, sequence: number, epoch: number, owner: string, chars: number, files: number, images: number }> } }

test('MCP import menu stays inside its sidebar and cancelling an edit restores the saved server', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'setup', bridge: 'real' })
  const serverFile = path.join(run.profile.userData, 'mcp-servers.json')
  const saved = JSON.stringify({ version: 1, servers: [{ name: 'cancel-demo', type: 'stdio', command: 'node', args: ['original'], secrets: null, missing: [] }] })
  fs.writeFileSync(serverFile, saved)
  const session = await run.start('mcp-controls')
  const { page } = session
  await page.locator('#open-profile').click()
  await page.locator('.hub-nav[data-page="capabilities"]').click()
  await page.locator('.cap-tabs [data-tab="mcp"]').click()
  await expect(page.locator('.cap-row[data-name="cancel-demo"]')).toBeVisible()
  const mainWindow = await session.application.browserWindow(page)
  const bounds = []
  for (const width of [1360, 880, 720]) {
    await mainWindow.evaluate((window, width) => window.setSize(width, 860), width)
    const tabs = await page.locator('.cap-tabs').evaluate(group => {
      const sidebar = group.closest('.cap-side')!
      const bounds = sidebar.getBoundingClientRect()
      return [...group.querySelectorAll('button')].every(button => {
        const rect = button.getBoundingClientRect()
        return rect.left >= bounds.left && rect.right <= bounds.left + sidebar.clientWidth
          && button.scrollWidth <= button.clientWidth
          && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
      })
    })
    expect(tabs, `all capability tabs visible and reachable at ${width}px`).toBe(true)
    if (width === 880) await page.screenshot({ path: info.outputPath('capability-tabs-880.png') })
    await page.locator('.import-btn').click()
    await expect(page.locator('.import-menu')).toBeVisible()
    const metrics = await page.locator('.import-menu').evaluate(menu => {
      const sidebar = menu.closest('.cap-side')!
      const box = menu.getBoundingClientRect(), side = sidebar.getBoundingClientRect()
      const location = menu.querySelector('.workdir-item-name')!
      return { viewport: innerWidth, menuLeft: box.left, menuRight: box.right,
        sideLeft: side.left, sideRight: side.left + sidebar.clientLeft + sidebar.clientWidth,
        leftVisible: Boolean(document.elementFromPoint(box.left + 2, box.top + 12)?.closest('.import-menu')),
        locationSingleLine: location.getBoundingClientRect().height < parseFloat(getComputedStyle(location).fontSize) * 1.8 }
    })
    bounds.push(metrics)
    await page.screenshot({ path: info.outputPath(`mcp-import-menu-${width}.png`) })
    expect.soft(metrics.menuLeft, `left edge at ${width}px`).toBeGreaterThanOrEqual(metrics.sideLeft)
    expect.soft(metrics.menuRight, `right edge at ${width}px`).toBeLessThanOrEqual(metrics.sideRight)
    expect.soft(metrics.leftVisible, `menu is hit-testable at ${width}px`).toBe(true)
    expect.soft(metrics.locationSingleLine, `location label at ${width}px`).toBe(true)
    await page.locator('.import-scrim').click({ position: { x: 8, y: 400 } })
    await expect(page.locator('.import-menu')).toHaveCount(0)
  }
  await info.attach('mcp-menu-bounds', { body: JSON.stringify(bounds, null, 2), contentType: 'application/json' })
  await mainWindow.evaluate(window => window.setSize(1360, 860))
  const details = page.locator('.cap-card[data-name="cancel-demo"]')
  await details.locator('.ext-actions button').first().click()
  const form = page.locator('.ext-edit')
  await expect(form).toBeVisible()
  await form.locator('[name="mcp-command"]').fill('discard-this-command')
  await form.getByRole('button', { name: '取消', exact: true }).click()
  await expect(form).toHaveCount(0)
  await expect(details).toContainText('node original')
  expect(fs.readFileSync(serverFile, 'utf8')).toBe(saved)
  await details.locator('.ext-actions button').first().click()
  await expect(form.locator('[name="mcp-command"]')).toHaveValue('node')
  await form.getByRole('button', { name: '取消', exact: true }).click()
  await expect(form).toHaveCount(0)
  expect(fs.readFileSync(serverFile, 'utf8')).toBe(saved)
  await page.screenshot({ path: info.outputPath('mcp-edit-cancelled.png') })
})

function auditNativeWindows(application: ElectronApplication) {
  return application.evaluateHandle(({ app, BrowserWindow }) => {
    const entries: Array<{ at: number, event: string, windowId: number, visible: boolean, focusedWindowId: number | null, inputOpen: boolean | null }> = []
    const remove: Array<() => void> = []
    const watch = (window: ReturnType<typeof BrowserWindow.getAllWindows>[number]) => {
      const id = window.id
      const record = (event: string) => entries.push({ at: Date.now(), event, windowId: id, visible: !window.isDestroyed() && window.isVisible(),
        focusedWindowId: BrowserWindow.getFocusedWindow()?.id ?? null,
        inputOpen: globalThis.vivaAutomation?.desk()?.inputOpen() ?? null })
      const focus = () => record('focus'), blur = () => record('blur'), show = () => record('show'), hide = () => record('hide')
      record('observed')
      const closed = () => record('closed')
      const activate = () => record('app-activate')
      app.on('activate', activate)
      window.once('closed', closed)
      window.on('focus', focus); window.on('blur', blur); window.on('show', show); window.on('hide', hide)
      remove.push(() => {
        app.removeListener('activate', activate)
        window.removeListener('closed', closed)
        window.removeListener('focus', focus); window.removeListener('blur', blur)
        window.removeListener('show', show); window.removeListener('hide', hide)
      })
    }
    for (const window of BrowserWindow.getAllWindows()) watch(window)
    const created = (_event: Electron.Event, window: ReturnType<typeof BrowserWindow.getAllWindows>[number]) => watch(window)
    app.on('browser-window-created', created)
    return { entries, dispose() { app.removeListener('browser-window-created', created); for (const stop of remove) stop() } }
  })
}

test('desktop drafts retain text, real images and files through collapse and window recreation, then return editing to the main window', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'memory', bridge: 'real' })
  const session = await run.start('shared-draft')
  const { page } = session, desk = session.hooks.desk()
  const nativeAudit = await auditNativeWindows(session.application)
  let rendererAudit: JSHandle<{ entries: DeskDraftFocusEvent[], dispose(): void }> | undefined
  await page.evaluate(() => {
    window.vivaDraftAudit = []
    window.agent.onDraft(draft => window.vivaDraftAudit!.push({ key: draft.key, version: draft.version, sequence: draft.sequence, epoch: draft.epoch, owner: draft.owner, chars: draft.text.length, files: draft.files.length, images: draft.images.length }))
  })
  const text = '保留这份跨窗口草稿'
  const file = { path: path.join(run.profile.workspace, 'draft-note.txt'), name: 'draft-note.txt', size: 4 }
  fs.writeFileSync(file.path, 'demo')
  await page.locator('#composer-input').fill(text)
  await expect.poll(() => page.evaluate(async () => (await window.agent.getDraft()).text)).toBe(text)
  await desk.force(true)
  try {
    await desk.openInput()
    await expect.poll(() => session.application.windows().some(window => window.url().endsWith('/desk.html'))).toBe(true)
    let desktop = session.application.windows().find(window => window.url().endsWith('/desk.html'))!
    rendererAudit = await desktop.evaluateHandle(() => {
      const entries: DeskDraftFocusEvent[] = []
      const record = (event: string) => entries.push({ at: Date.now(), event, focused: document.hasFocus(),
        open: document.querySelector('.isl')?.getAttribute('data-open') ?? null,
        active: document.activeElement?.getAttribute('class') ?? null })
      const focus = () => record('focus'), blur = () => record('blur')
      window.addEventListener('focus', focus); window.addEventListener('blur', blur)
      const observer = new MutationObserver(() => record('data-open'))
      const island = document.querySelector('.isl')
      if (island) observer.observe(island, { attributes: true, attributeFilter: ['data-open'] })
      record('installed')
      return { entries, dispose() { observer.disconnect(); window.removeEventListener('focus', focus); window.removeEventListener('blur', blur) } }
    })
    await expect(desktop.locator('.isl-field')).toHaveValue(text)
    const before = await desktop.locator('.isl-anchor').boundingBox()
    const surface = desktop.locator('.isl-surface')
    const textOnlyHeight = await surface.evaluate(el => el.getBoundingClientRect().height)
    await desktop.evaluate(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 16; canvas.height = 16
      canvas.getContext('2d')!.fillRect(0, 0, 16, 16)
      const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), 'image/png'))
      const data = new DataTransfer(); data.items.add(new File([blob], 'draft.png', { type: 'image/png' }))
      document.querySelector('.isl-field')!.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
    })
    await expect(desktop.locator('.isl-image')).toHaveCount(1)
    expect(await surface.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThan(textOnlyHeight)
    await desktop.evaluate(async file => {
      const draft = await window.desk.getDraft()
      window.desk.updateDraft({ ...draft, sequence: draft.sequence + 1, files: [file] })
    }, file)
    await expect(desktop.locator('.isl-file')).toHaveCount(2)
    expect(await surface.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThan(textOnlyHeight)
    await desktop.locator('.isl-field').press('Escape')
    await expect(desktop.locator('.isl')).toHaveAttribute('data-open', 'false')
    const folded = await desktop.locator('.isl-anchor').boundingBox()
    expect(Math.abs(before!.x - folded!.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(before!.y - folded!.y)).toBeLessThanOrEqual(1)
    await desktop.locator('.isl-anchor').click()
    await expect(desktop.locator('.isl')).toHaveAttribute('data-open', 'true')
    await expect(surface).toBeVisible()
    await expect(desktop.locator('.isl-field')).toBeVisible()
    await expect(desktop.locator('.isl-field')).toHaveValue(text)
    await expect(desktop.locator('.isl-file')).toHaveCount(2)
    await desktop.screenshot({ path: info.outputPath('shared-desktop-draft.png') })
    await expect(desktop.locator('.isl'), 'capturing the draft should leave its panel open').toHaveAttribute('data-open', 'true')
    await expect(surface).toBeVisible()
    await desktop.getByRole('button', { name: '打开 Viva', exact: true }).click()
    await expect(page.locator('#composer-input')).toHaveValue(text)
    await expect(page.locator('.composer-shared-files .isl-file')).toHaveCount(1)
    await expect(page.locator('.draft-pic')).toHaveCount(1)
    await page.screenshot({ path: info.outputPath('shared-main-draft.png') })
    await desk.force(true); await desk.openInput()
    await expect.poll(() => session.application.windows().some(window => window.url().endsWith('/desk.html'))).toBe(true)
    desktop = session.application.windows().find(window => window.url().endsWith('/desk.html'))!
    await expect(desktop.locator('.isl-field')).toHaveValue(text)
    await expect(desktop.locator('.isl-file')).toHaveCount(2)
    await desktop.locator('.isl-image .isl-file-x').click()
    await expect(desktop.locator('.isl-file')).toHaveCount(1)
    await desktop.locator('.isl-field').fill('')
    await desktop.locator('.isl-field').press('Enter')
    await expect(page.locator('.msg-user').last()).toContainText(file.name)
    await expect(desktop.locator('.isl')).toHaveAttribute('data-open', 'false')
    await expect.poll(() => page.evaluate(async () => (await window.agent.getDraft()).text)).toBe('')
  } finally {
    await info.attach('shared-draft-native-focus', { body: JSON.stringify(await nativeAudit.evaluate(audit => audit.entries), null, 2), contentType: 'application/json' })
    await nativeAudit.evaluate(audit => audit.dispose()); await nativeAudit.dispose()
    if (rendererAudit) {
      const entries = await rendererAudit.evaluate(audit => { audit.dispose(); return audit.entries }).catch(error => ({ unavailable: String(error) }))
      await info.attach('shared-draft-renderer-focus', { body: JSON.stringify(entries, null, 2), contentType: 'application/json' })
      await rendererAudit.dispose()
    }
    await info.attach('shared-draft-events', { body: JSON.stringify(await page.evaluate(() => window.vivaDraftAudit), null, 2), contentType: 'application/json' })
    await desk.force(false)
  }
  await page.locator('#composer-input').fill('主窗口继续发送')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('.msg-user').last()).toContainText('主窗口继续发送')
  await expect(page.locator('#send-btn')).toHaveAttribute('data-busy', 'false')
  const usage = page.locator('.ctx-chip')
  await expect(usage).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('[data-context="compact"]')).toHaveCount(0)
  await usage.screenshot({ path: info.outputPath('context-usage.png') })
  await usage.focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('.ctx-menu .ctx-item')).toHaveCount(2)
  await expect(page.locator('[data-context="compact"]')).toBeEnabled()
  await page.locator('.ctx-menu').screenshot({ path: info.outputPath('context-menu.png') })
  await page.keyboard.press('Escape')
  await expect(usage).toBeFocused()
  await usage.click()
  const beforeClear = await page.evaluate(async () => (await window.agent.getDraft()).key)
  await page.locator('[data-context="clear"]').click()
  const confirmClear = page.getByRole('dialog', { name: '清空上下文' })
  await expect(confirmClear).toContainText('历史记录、长期记忆和后台任务将保留')
  await info.attach('clear-context-confirmation', { body: await page.screenshot(), contentType: 'image/png' })
  await page.keyboard.press('Escape')
  await expect(confirmClear).toHaveCount(0)
  await expect(usage).toHaveAttribute('aria-expanded', 'true')
  await expect.poll(() => page.evaluate(async () => (await window.agent.getDraft()).key)).toBe(beforeClear)
  await page.locator('[data-context="clear"]').click()
  await page.locator('[data-context="confirm"]').click()
  await expect.poll(() => page.evaluate(async () => (await window.agent.getDraft()).key)).not.toBe(beforeClear)
  await expect(page.locator('#earlier .topic-back')).toHaveCount(0)
  const originalKey = await page.evaluate(async () => (await window.agent.getDraft()).key)
  const topicDraft = '清空后输入的草稿'
  await page.locator('#composer-input').fill(topicDraft)
  await expect.poll(() => page.evaluate(async () => (await window.agent.getDraft()).text)).toBe(topicDraft)
  await page.reload()
  await expect(page.locator('#composer-input')).toHaveValue(topicDraft)
  await expect.poll(() => page.evaluate(async () => (await window.agent.getDraft()).key)).toBe(originalKey)
  // Use the normal close-to-tray lifecycle so Open Viva really retires the reading renderer.
  await session.application.evaluate(() => globalThis.vivaAutomation!.desk()!.setEnabled(true))
  try {
    const mainWindow = await session.application.browserWindow(page)
    await mainWindow.evaluate(window => window.close())
    await expect.poll(() => mainWindow.evaluate(window => window.isVisible())).toBe(false)
    await desk.openInput()
    await expect.poll(() => session.application.windows().some(window => window.url().endsWith('/desk.html'))).toBe(true)
    const readingDesktop = session.application.windows().find(window => window.url().endsWith('/desk.html'))!
    await expect(readingDesktop.locator('.isl-field')).toHaveValue(topicDraft)
    await readingDesktop.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 16; canvas.height = 16
      canvas.getContext('2d')!.fillRect(0, 0, 16, 16)
      const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), 'image/png'))
      const png = new Uint8Array(await blob.arrayBuffer())
      const data = new DataTransfer()
      for (const size of [20 * 1024 * 1024 - 1, 20 * 1024 * 1024]) {
        const bytes = new Uint8Array(size)
        bytes.set(png)
        data.items.add(new File([bytes], `large-${size}.png`, { type: 'image/png' }))
      }
      const open = document.querySelector<HTMLButtonElement>('.isl-surface button[aria-label="打开 Viva"]')!
      document.querySelector('.isl-field')!.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
      setTimeout(() => open.click(), 0)
    })
    await expect.poll(() => page.evaluate(async () => (await window.agent.getDraft()).images.map(image => image.size))).toEqual([20 * 1024 * 1024 - 1, 20 * 1024 * 1024])
    await expect(page.locator('#composer-input')).toHaveValue(topicDraft)
    await expect(page.locator('.draft-pic')).toHaveCount(2)
    await expect.poll(() => mainWindow.evaluate(window => window.isVisible())).toBe(true)
    await expect.poll(() => readingDesktop.isClosed()).toBe(true)
    const draft = await page.evaluate(() => window.agent.getDraft())
    expect(draft.key).toBe(originalKey)
    expect(draft.owner).toBe('main')
    expect(draft.error).toBeNull()
    await info.attach('large-image-handoff-draft', { body: JSON.stringify(draft, null, 2), contentType: 'application/json' })
  } finally {
    await session.application.evaluate(() => globalThis.vivaAutomation!.desk()!.setEnabled(false))
  }
})

test('fresh app opens usable settings without a model', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'setup', bridge: 'real' })
  const session = await run.start('startup')
  const { page } = session
  await expect(page.locator('#composer-input')).toBeDisabled()
  await page.getByRole('button', { name: '回顾、后台、定时任务、关于你、能力和设置', exact: true }).click()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await expect(page.locator('#settings-root')).toBeVisible()
  for (const name of ['theme', 'language']) {
    const picker = page.locator(`select[name="${name}"]`)
    await picker.click()
    await expect(picker.locator('option:checked')).toBeVisible()
    await page.screenshot({ path: info.outputPath(`settings-${name}-menu.png`) })
    await page.keyboard.press('Escape')
    await expect(picker).toBeFocused()
  }
  await checkIslandLayouts(page, info)
  await checkUiPolish(page)
  await checkDeskSignals(page, info)
  const desk = session.hooks.desk()
  await desk.force(true)
  try {
    await desk.openInput()
    await expect.poll(() => session.application.windows().some(window => window.url().endsWith('/desk.html'))).toBe(true)
    const desktop = session.application.windows().find(window => window.url().endsWith('/desk.html'))!
    await checkDesktopHost(session.application, desktop, info)
    await desk.openInput()
    await desktop.getByRole('button', { name: '去设置', exact: true }).click()
    await expect(page.locator('#settings-root')).toBeVisible()
    await expect.poll(() => desk.inputOpen()).toBe(false)
  } finally { await desk.force(false) }
})

test('closing the reopened main window restores a usable desktop island with bundled local fonts', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'memory', bridge: 'real' })
  const { application, page } = await run.start('desktop-reopen')
  const main = await application.browserWindow(page)
  await expect.poll(() => main.evaluate(window => window.isVisible())).toBe(true)
  await application.evaluate(() => globalThis.vivaAutomation!.desk()!.setEnabled(true))
  const audit = await auditNativeWindows(application)
  let externalFontRequested = false
  await application.context().route(/https?:\/\/fonts\.(?:googleapis|gstatic)\.com\//, async route => {
    externalFontRequested = true
    await route.abort()
  })
  try {
    for (let cycle = 0; cycle < 2; cycle++) {
      await main.evaluate((window, cycle) => {
        window.close()
        // Replay a queued native show notification after the second close.
        if (cycle === 1 && !window.isVisible()) window.emit('show')
      }, cycle)
      await expect.poll(() => main.evaluate(window => window.isVisible()), { message: `main window hidden on close ${cycle + 1}` }).toBe(false)
      await expect.poll(() => application.windows().some(window => window.url().endsWith('/desk.html')), { message: `desktop island created on close ${cycle + 1}` }).toBe(true)
      const desktop = application.windows().find(window => window.url().endsWith('/desk.html'))!
      await expect.poll(() => desktop.evaluate(async () => {
        await document.fonts.ready
        return document.fonts.check('500 14px "Space Grotesk"') && document.fonts.check('400 14px "Noto Sans SC"')
      })).toBe(true)
      const avatar = desktop.locator('.isl-anchor')
      await expect(avatar).toHaveAttribute('aria-expanded', 'false')
      await avatar.click()
      await expect(avatar).toHaveAttribute('aria-expanded', 'true')
      expect(externalFontRequested).toBe(false)
      await desktop.getByRole('button', { name: '打开 Viva', exact: true }).click()
      await expect.poll(() => main.evaluate(window => window.isVisible())).toBe(true)
      await expect.poll(() => desktop.isClosed()).toBe(true)
    }
  } finally {
    await info.attach('reopen-window-events', { body: JSON.stringify(await audit.evaluate(audit => audit.entries)), contentType: 'application/json' })
    await audit.evaluate(audit => audit.dispose())
    await audit.dispose()
  }
})

test('desktop island preserves draft and focus while showing requests and compact states', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'setup', bridge: 'real' })
  const session = await run.start('desktop-redesign')
  const file = { path: path.join(run.profile.workspace, '会议纪要.txt'), name: '会议纪要.txt', size: 4 }
  fs.writeFileSync(file.path, 'demo')
  await checkDesktopRedesign(session, info, file)
})

test('desktop portrait releases without undoing the drag or opening the panel', async ({ scenario }, info) => {
  test.skip(process.platform !== 'darwin' && process.platform !== 'win32', 'Uses the fixed desktop host')
  const run = await scenario({ phase: 'setup', bridge: 'real' })
  const session = await run.start('desktop-gesture')
  const desk = session.hooks.desk()
  await desk.force(true)
  try {
    await expect.poll(() => session.application.windows().some(window => window.url().endsWith('/desk.html'))).toBe(true)
    const desktop = session.application.windows().find(window => window.url().endsWith('/desk.html'))!
    await checkDesktopDragRelease(session.application, desktop, info)
  } finally { await desk.force(false) }
})

test('a real embedded agent answers and history survives a restart', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'memory', bridge: 'real' })
  let session = await run.start('send')
  await session.page.locator('#composer-input').fill('你好，外部冒烟验证')
  await session.page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(session.page.locator('.msg-agent .msg-text').last()).toContainText('外部冒烟验证')
  await expect(session.page.locator('#send-btn')).toHaveAttribute('data-busy', 'false')
  const receipt = session.page.locator('#thread button.receipt').last()
  await receipt.click()
  await expect(session.page.locator('#execution')).toContainText('本轮执行记录')
  await session.page.locator('#hub-back').click()
  await expect(receipt).toBeFocused()
  // A desktop-island reply must finish while the ordinary conversation window remains closed to the tray.
  await session.application.evaluate(() => globalThis.vivaAutomation!.desk()!.setEnabled(true))
  const mainWindow = await session.application.browserWindow(session.page)
  try {
    await mainWindow.evaluate(window => window.close())
    await session.hooks.desk().openInput()
    await expect.poll(() => session.application.windows().some(window => window.url().endsWith('/desk.html'))).toBe(true)
    const desktop = session.application.windows().find(window => window.url().endsWith('/desk.html'))!
    const longIslandTask = '桌面岛隐藏窗口回复验证\n\n' + Array.from({ length: 60 }, (_, index) => `第 ${index + 1} 项：逐步核对合成数据，最后给出完整总结。`).join('\n\n')
    await desktop.locator('.isl-field').fill(longIslandTask)
    await desktop.evaluate(async () => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      await Promise.all(document.getAnimations().filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {})))
    })
    await desktop.locator('.isl-send').click()
    await expect(session.page.locator('.msg-user').last()).toContainText('桌面岛隐藏窗口回复验证')
    await expect(desktop.locator('.isl')).toHaveAttribute('data-form', 'done')
    expect(await mainWindow.evaluate(window => window.isVisible())).toBe(false)
    await mainWindow.evaluate(window => window.show())
    await expect(session.page.locator('.msg-agent .msg-text').last()).toContainText('桌面岛隐藏窗口回复验证')
    await expect.poll(() => session.page.locator('#scroll').evaluate(scroll => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight), {
      message: 'opening a desktop-island reply reveals the latest output',
    }).toBeLessThanOrEqual(32)
    await expect(session.page.locator('#send-btn')).toHaveAttribute('data-busy', 'false')
  } finally {
    await mainWindow.evaluate(window => window.show())
    await session.application.evaluate(() => globalThis.vivaAutomation!.desk()!.setEnabled(false))
  }
  session = await run.start('restart')
  await expect(session.page.locator('.msg-user').last()).toContainText('桌面岛隐藏窗口回复验证')
  await expect(session.page.locator('.msg-agent .msg-text').last()).toContainText('桌面岛隐藏窗口回复验证')
  await session.page.locator('#thread button.receipt').last().click()
  await expect(session.page.locator('#execution')).toContainText('当前会话执行记录')
  await session.page.locator('#hub-back').click()
  await checkStreamingDrawer(session, info)
  await checkStreamingNavigation(session, info)
})

test('centred chat avatars and the folded desktop island animate without restarting on refresh', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'memory', bridge: 'real' })
  const session = await run.start('animated-portraits')
  const { page } = session
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.locator('#composer-input').fill('你好，头像动图验证')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('#send-btn')).toHaveAttribute('data-busy', 'false')
  const portrait = page.locator('#island .isl-face .maid')
  const avatar = page.locator('#island .isl-face .maid-image')
  await expect(avatar).toBeVisible()
  await expect(avatar).toHaveAttribute('src', /\/maid\/avatars\/\w+-motion\.webp$/)
  await expect(portrait).toHaveCSS('width', '46px')
  await expect(portrait).toHaveCSS('height', '46px')
  await expect(avatar).toHaveCSS('width', '54px')
  await expect(avatar).toHaveCSS('left', '-4px')
  await expect(avatar).toHaveCSS('top', '-4px')
  const frames = new Set<string>()
  await expect.poll(async () => {
    frames.add(createHash('sha256').update(await avatar.screenshot({ animations: 'allow' })).digest('hex'))
    return frames.size
  }, { message: 'the rendered chat avatar advances beyond its first frame' }).toBeGreaterThan(1)
  await page.screenshot({ path: info.outputPath('animated-chat.png') })

  const desk = session.hooks.desk()
  await desk.force(true)
  try {
    await expect.poll(() => session.application.windows().some(window => window.url().endsWith('/desk.html'))).toBe(true)
    const desktop = session.application.windows().find(window => window.url().endsWith('/desk.html'))!
    await desktop.emulateMedia({ reducedMotion: 'no-preference' })
    await expect(desktop.locator('.isl-anchor .maid-image')).toBeVisible()
    const coach = desktop.locator('.isl[data-form="coach"] .isl-btn-blue')
    if (await coach.isVisible()) await coach.click()
    await expect(desktop.locator('.isl')).toHaveAttribute('data-open', 'false')
    await expect.poll(() => desktop.locator('.isl').evaluate(element => {
      const portrait = element.querySelector<HTMLElement>('.maid')!
      const image = portrait.querySelector<HTMLImageElement>('img')!
      return portrait.dataset.framing === 'whole' && /-motion\.webp$/.test(image.src)
    })).toBe(true)
    await desktop.screenshot({ path: info.outputPath('animated-desktop.png') })
    await desktop.emulateMedia({ reducedMotion: 'reduce' })
    await expect.poll(() => desktop.locator('.isl-anchor .maid-image').evaluate((image: HTMLImageElement) => image.currentSrc)).toMatch(/\/[a-z]+\.webp$/)
    await desktop.emulateMedia({ reducedMotion: 'no-preference' })
    await expect.poll(() => desktop.locator('.isl-anchor .maid-image').evaluate((image: HTMLImageElement) => image.currentSrc)).toMatch(/-motion\.webp$/)
  } finally { await desk.force(false) }

  // Use the production renderer for all states, including a hover redraw with the same portrait.
  const stateGallery = await page.evaluate(async () => {
    const { maidFor, MAID_MOODS } = await import(new URL('./view/maid.js', location.href).href) as MaidModule
    const { createIsland } = await import(new URL('./view/island-dom.js', location.href).href) as typeof import('../../src/renderer/view/island-dom.ts')
    const gallery = document.createElement('section')
    gallery.id = 'portrait-gallery'
    gallery.style.cssText = 'position:fixed;inset:60px 16px 16px;z-index:100;background:var(--bg);padding:20px;display:flex;gap:16px;flex-wrap:wrap;align-content:start;overflow:auto'
    const cache: Parameters<MaidModule['maidFor']>[0] = new Map()
    for (const mood of MAID_MOODS.filter(mood => mood !== 'listening')) {
      const cell = document.createElement('div')
      cell.style.cssText = 'display:flex;flex-direction:column;gap:8px;align-items:center'
      cell.append(maidFor(cache, `whole-${mood}`, mood, { size: 72, moving: true }), maidFor(cache, `face-${mood}`, mood, { size: 48, framing: 'face', moving: true }))
      const caption = document.createElement('span')
      caption.textContent = mood
      cell.append(caption)
      gallery.append(cell)
    }
    const island = createIsland('desk', () => {})
    island.update({ form: 'mini', mood: 'idle', tone: 'quiet', label: '', recent: [] })
    gallery.append(island.el)
    document.body.append(gallery)
    await Promise.all([...gallery.querySelectorAll('img')].map(image => image.decode()))
    const face = island.el.querySelector('.isl-anchor')!
    let replacements = 0
    const observer = new MutationObserver(records => { replacements += records.length })
    observer.observe(face, { childList: true })
    island.setPointer(true)
    await new Promise(resolve => setTimeout(resolve, 450))
    const hovered = face.firstChild
    island.update({ form: 'mini', mood: 'idle', tone: 'quiet', label: '', recent: [] }, { now: Date.now() + 1000 })
    observer.disconnect()
    return { loaded: [...gallery.querySelectorAll('img')].every(image => image.naturalWidth > 0), count: gallery.querySelectorAll('img').length,
      replacements, retained: face.firstChild === hovered, folded: island.el.dataset.open, hovered: island.el.dataset.hover === 'true' }
  })
  expect(stateGallery).toEqual({ loaded: true, count: 21, replacements: 0, retained: true, folded: 'false', hovered: true })
  // Wait beyond the old one-shot greeting, then check the actual compressed
  // half-body artwork still advances in the production renderer.
  await page.waitForTimeout(2100)
  for (const mood of ['greeting', 'done']) {
    const image = page.locator(`#portrait-gallery .maid[data-mood="${mood}"][data-framing="whole"] .maid-image`)
    const samples = new Set<string>()
    await expect.poll(async () => {
      samples.add(createHash('sha256').update(await image.screenshot({ animations: 'allow' })).digest('hex'))
      return samples.size
    }, { message: `${mood} keeps animating after the original greeting would have stopped` }).toBeGreaterThan(1)
  }
  await page.screenshot({ path: info.outputPath('all-animated-states.png') })
  await page.locator('#portrait-gallery').evaluate(gallery => gallery.remove())

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(() => avatar.evaluate((image: HTMLImageElement) => image.currentSrc)).toMatch(/\/avatars\/[a-z]+\.webp$/)
  const stills = await page.evaluate(async () => {
    const { maidFor, MAID_MOODS } = await import(new URL('./view/maid.js', location.href).href) as MaidModule
    const cache: Parameters<MaidModule['maidFor']>[0] = new Map()
    const gallery = document.createElement('div')
    const images = MAID_MOODS.flatMap(mood => (['whole', 'face'] as const).map(framing => {
      const el = maidFor(cache, `${framing}-${mood}`, mood, { size: 48, framing, moving: true })
      gallery.append(el)
      return el.querySelector('img')!
    }))
    document.body.append(gallery)
    await Promise.all(images.map(image => image.decode()))
    const sources = images.map(image => image.currentSrc)
    gallery.remove()
    return sources
  })
  expect(stills).toHaveLength(22)
  expect(stills.every(source => /\/[a-z]+\.webp$/.test(source))).toBe(true)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect.poll(() => avatar.evaluate((image: HTMLImageElement) => image.currentSrc)).toMatch(/-motion\.webp$/)
})

test('task progress stays compact and opens the selected worker', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'memory', bridge: 'real' })
  const { page, application } = await run.start('progress')
  const mainWindow = await application.browserWindow(page)
  await page.locator('#open-profile').click()
  await page.locator('.hub-nav[data-page="settings"]').click()
  const summary = page.locator('#model-summary')
  await expect(summary).toHaveValue('main')
  for (const index of [2, 1, 0]) {
    const value = await summary.locator('option').nth(index).getAttribute('value')
    await summary.selectOption({ index })
    await expect.poll(() => page.evaluate(async () => (await window.agent.getModels()).summaryModel)).toBe(value)
    await expect(summary).toHaveValue(value!)
    await expect(summary).toBeEnabled()
  }
  await summary.locator('..').locator('..').screenshot({ path: info.outputPath('global-summary.png') })
  await page.locator('#hub-back').click()
  await expect(page.locator('#composer')).toBeVisible()
  for (const count of [1, 5]) {
    await mainWindow.evaluate(win => win.setSize(1480, 860))
    const metrics = await page.evaluate(async count => {
      const { initialState, reduce } = await import(new URL('./state.js', location.href).href) as typeof import('../../src/renderer/state.ts')
      const { renderTaskProgress } = await import(new URL('./view/task-progress.js', location.href).href) as typeof import('../../src/renderer/view/task-progress.ts')
      document.querySelector('#progress-fixture')?.remove()
      const original = document.querySelector<HTMLElement>('#task-progress')!
      const area = original.cloneNode(false) as HTMLElement
      area.id = 'progress-fixture'
      original.before(area)
      const handlers = { openTaskFiles: (task: BackgroundTask) => { area.dataset.files = task.id }, openTasks: (id: string) => { area.dataset.opened = id } } as Handlers
      const now = Date.now()
      let state: State = initialState
      const bench = () => {
        const start = performance.now()
        for (let i = 0; i < 100; i++) renderTaskProgress(area, state, handlers, now)
        return performance.now() - start
      }
      const empty = bench()
      const titles = ['排查同步超时', '整理周报', '对比模型配置与网关支持的上下文长度', '检查构建日志', '核对依赖版本']
      const lines = ['重试间隔为 30 秒', '已读取 3 份文件', '网关未返回上下文长度', '缓存目录权限不足', '发现两处版本差异']
      for (let i = 0; i < count; i++) {
        const id = String(i)
        state = reduce(state, { type: 'task_snapshot', snapshot: {
          taskId: id, title: titles[i], runId: id, revision: 1, taskSeq: 0, progress: lines[i], artifactCount: i + 1, artifactVersion: i + 1,
          status: i === 3 ? 'waiting' : 'running', currentAction: null, waitingFor: null,
          updatedAt: now, startedAt: now, endedAt: null, resultPreview: '',
          opening: { words: 'read', task: { id, title: titles[i], segmentId: 's'+id, words: 'read' } },
        } })
      }
      const { renderThread } = await import(new URL('./view/thread.js', location.href).href) as typeof import('../../src/renderer/view/thread.ts')
      const thread = document.createElement('div')
      const hosted = { ...state, taskCards: state.tasks.list.map(task => task.id) }
      renderThread(thread, hosted, handlers, now)
      const group = thread.querySelector('details.task-group')
      if (group instanceof HTMLDetailsElement) group.open = true
      renderThread(thread, hosted, handlers, now + 1000)
      const grouped = thread.querySelectorAll('details.task-group[open] .task-card').length
      const rows = bench()
      area.addEventListener('rerender', () => renderTaskProgress(area, state, handlers, now))
      area.addEventListener('finish', () => renderTaskProgress(area, initialState, handlers, now))
      return { empty, rows, grouped }
    }, count)
    expect(metrics.grouped).toBe(count === 5 ? 5 : 0)
    const area = page.locator('#progress-fixture')
    const toggle = area.locator('.progress-toggle')
    const panel = area.locator('.progress-panel')
    await expect(area.locator('[data-task-id]')).toHaveCount(count)
    await expect(toggle).toHaveText(String(count))
    await expect(panel.locator('.progress-files')).toHaveCount(count)
    await panel.locator('.progress-files').last().click()
    await expect(area).toHaveAttribute('data-files', String(count - 1))
    await expect(panel).toBeVisible()
    if (count === 5) await expect(panel.locator('[data-task-id]').first()).toHaveAttribute('data-status', 'waiting')
    await page.screenshot({ path: info.outputPath('progress-wide-' + count + '.png') })
    await panel.screenshot({ path: info.outputPath('progress-' + count + '.png') })
    await mainWindow.evaluate(win => win.setSize(1360, 860))
    await expect.poll(() => panel.evaluate(node =>
      node.getBoundingClientRect().left - document.querySelector('#composer')!.getBoundingClientRect().right
    )).toBeGreaterThanOrEqual(15)
    await expect(panel).toBeVisible()
    await page.screenshot({ path: info.outputPath('progress-default-' + count + '.png') })
    await toggle.click()
    await area.dispatchEvent('rerender')
    await expect(panel).toBeHidden()
    await toggle.click()
    await page.locator('#composer-input').click()
    await expect(panel).toBeVisible()
    await mainWindow.evaluate(win => win.setSize(900, 820))
    await expect(panel).toBeHidden()
    const platform = await page.evaluate(() => document.documentElement.dataset.platform!)
    for (const os of ['darwin', 'win32']) {
      const clear = await page.evaluate(os => {
        document.documentElement.dataset.platform = os
        return document.querySelector('#island')!.getBoundingClientRect().right <= document.querySelector('.titlebar-right')!.getBoundingClientRect().left
      }, os)
      expect(clear).toBe(true)
    }
    await page.evaluate(os => { document.documentElement.dataset.platform = os }, platform)
    await toggle.click()
    await expect(panel).toBeVisible()
    await page.screenshot({ path: info.outputPath('progress-narrow-' + count + '.png') })
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await toggle.click()
    await page.locator('#composer-input').click()
    await expect(panel).toBeHidden()
    await toggle.click()
    await area.locator('button[data-task-id="0"]').click()
    await expect(area).toHaveAttribute('data-opened', '0')
    await area.dispatchEvent('finish')
    await expect(area).toBeHidden()
    console.log('Progress render, 100 iterations', count, metrics)
  }
  // At high zoom a narrow window no longer has room for either resize grip.
  const grips = page.locator('.col-grip:visible')
  await mainWindow.evaluate(win => win.webContents.setZoomFactor(1.5))
  await expect(grips).toHaveCount(0)
  await mainWindow.evaluate(win => win.webContents.setZoomFactor(1))
  await expect(grips).toHaveCount(2)

  // The task detail's Artifacts button opens a list of files and sources in the drawer.
  await page.evaluate(async () => {
    const { initialState, reduce } = await import(new URL('./state.js', location.href).href) as typeof import('../../src/renderer/state.ts')
    const { renderDrawer } = await import(new URL('./view/drawer.js', location.href).href) as typeof import('../../src/renderer/view/drawer.ts')
    const drawer = document.createElement('aside')
    drawer.className = 'drawer'
    drawer.id = 'artifacts-fixture'
    drawer.dataset.overHub = 'true'
    document.body.append(drawer)
    const key = { taskId: 'task', runId: 'run', segmentId: 'segment' }
    const row = { ...key, title: '对比不同环境的依赖版本并生成项目构建报告', at: Date.now() }
    const rows = [
      { ...row, path: 'report.md', historical: false },
      { ...row, href: 'https://example.org/' + 'a'.repeat(100) },
      ...Array.from({ length: 20 }, (_, i) => ({ ...row, title: row.title.repeat(3),
        path: '项目/构建产物/' + 'a'.repeat(96) + i + '.log', historical: false })),
    ]
    const state = reduce(initialState, { type: 'files_task_list', key, list: { rows, epoch: 1, limited: false, historical: false } })
    const handlers = { openTaskFile: file => { drawer.dataset.opened = file.path } } as Handlers
    renderDrawer(drawer, { ...state, drawer: 'browse' }, handlers)
  })
  const drawer = page.locator('#artifacts-fixture')
  for (const width of [360, 560]) {
    await drawer.evaluate((el, width) => el.style.setProperty('--drawer-width', width + 'px'), width)
    await expect(drawer).toHaveCSS('width', width + 'px')
    const list = drawer.locator('[data-file-list]')
    await list.screenshot({ path: info.outputPath('task-artifacts-' + width + '.png') })
    await expect(list.locator('[data-file-row]')).toHaveCount(22)
    expect(await list.evaluate(el => ({
      fits: el.scrollWidth <= el.clientWidth + 1,
      scrolls: el.scrollHeight > el.clientHeight,
      overflow: [...el.querySelectorAll<HTMLElement>('[data-file-row]')].filter(row =>
        row.scrollHeight > row.clientHeight + 1 || row.scrollWidth > row.clientWidth + 1).length,
    }))).toEqual({ fits: true, scrolls: true, overflow: 0 })
  }
  await drawer.locator('button[data-file-row]').last().click()
  await expect(drawer).toHaveAttribute('data-opened', '项目/构建产物/' + 'a'.repeat(96) + '19.log')
  await drawer.evaluate(el => el.remove())
})

test('sidebar terminal runs a real shell, keeps its session across tabs and restarts after exit', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'setup', bridge: 'real' })
  const { page, application } = await run.start('terminal')
  const windowHandle = await application.browserWindow(page)
  await windowHandle.evaluate(win => win.setSize(1420, 850))
  const problems: string[] = []
  page.on('console', message => {
    if (message.type() === 'error' && !message.text().includes('/history-search-frame.html')) problems.push(message.text())
  })
  page.on('pageerror', error => problems.push(error.message))
  const drawer = page.locator('#drawer')
  const toggle = page.locator('#toggle-drawer')
  await toggle.click()
  await drawer.screenshot({ path: info.outputPath('terminal-home.png') })
  const launch = drawer.getByRole('button', { name: '终端', exact: true })
  await launch.click()
  const screen = drawer.locator('.xterm-rows')
  const input = drawer.locator('.xterm-helper-textarea')
  await expect(input).toBeFocused()
  const command = async (text: string) => {
    // The PTY can focus xterm before the shell starts reading interactive input.
    await expect(screen).toContainText(/\S/)
    await page.keyboard.type(text)
    await expect(screen).toContainText(text)
    await page.keyboard.press('Enter')
  }
  const { cwd } = await page.evaluate(() => window.agent.getInfo())
  fs.writeFileSync(path.join(cwd, 'viva-check.txt'), 'WORKSPACE_OK')
  const readFile = process.platform === 'win32' ? '[IO.File]::ReadAllText("$PWD/viva-check.txt")' : 'cat viva-check.txt'
  await command(readFile)
  await expect(screen).toContainText('WORKSPACE_OK')
  await drawer.screenshot({ path: info.outputPath('terminal-running.png') })
  if (process.platform === 'win32') {
    // The test runner launches Viva directly. The shell should retain the same integrity level.
    const level = execFileSync('whoami.exe', ['/groups'], { encoding: 'utf8' }).match(/S-1-16-\d+/)?.[0]
    expect(level).toBeTruthy()
    await command("whoami.exe /groups | ForEach-Object { if ($_ -match 'S-1-16-\\d+') { $matches[0] } }")
    await expect(screen).toContainText(level!)
    console.log('[smoke] terminal integrity matches launcher', level)
  }
  const width = await screen.evaluate(el => el.clientWidth)
  await drawer.locator('.drawer-head [data-enlarged]').click()
  await expect.poll(() => screen.evaluate(el => el.clientWidth)).toBeGreaterThan(width)
  await drawer.locator('.drawer-head [data-enlarged]').click()
  await page.evaluate(() => window.agent.setTheme('light'))
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await drawer.screenshot({ path: info.outputPath('terminal-light.png') })
  await drawer.getByRole('button', { name: '新标签页', exact: true }).click()
  await launch.click()
  await expect(input).toBeFocused()
  await expect(screen).not.toContainText('WORKSPACE_OK')
  await drawer.getByRole('tab', { name: '终端 1' }).click()
  await expect(screen).toContainText('WORKSPACE_OK')
  await drawer.getByRole('button', { name: '收起抽屉' }).click()
  await toggle.click()
  await expect(screen).toContainText('WORKSPACE_OK')
  await expect(input).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveAttribute('data-open', 'true')
  await page.keyboard.press('Control+c')
  await command('exit 7')
  await expect(drawer.getByRole('status')).toContainText('退出码 7')
  await drawer.getByRole('button', { name: '重新启动' }).click()
  await expect(input).toBeFocused()
  await command(readFile)
  await expect(screen).toContainText('WORKSPACE_OK')
  await drawer.getByRole('button', { name: '关闭标签页 终端 2' }).click()
  await drawer.getByRole('button', { name: '关闭标签页 终端 3' }).click()
  await expect(drawer).toHaveAttribute('data-open', 'false')
  expect(problems).toEqual([])
})

test('sidebar report opens from a reply and retains reading position', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'memory', bridge: 'real' })
  const session = await run.start('sidebar')
  const { page } = session
  const mainWindow = await session.application.browserWindow(page)
  await mainWindow.evaluate(win => win.setSize(1470, 923))
  const drawer = page.locator('#drawer')
  const toggle = page.locator('#toggle-drawer')
  await toggle.press('Enter')
  await expect(drawer.getByRole('tab')).toBeFocused()
  await expect(toggle).toBeHidden()
  await drawer.getByRole('button', { name: /^关闭标签页 / }).click()
  await expect(drawer).toHaveAttribute('data-open', 'false')
  await expect(toggle).toBeFocused()
  await toggle.press('Enter')
  await expect(drawer.getByRole('tab')).toBeFocused()
  await expect(drawer.getByRole('tab')).toHaveCSS('font-size', '13px')
  await expect(drawer.locator('.start-query input')).toHaveCSS('font-size', '14px')
  await expect(drawer.locator('.start-actions button').first()).toHaveCSS('font-size', '13px')
  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate(theme => window.agent.setTheme(theme), theme)
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    const windowColor = await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
    await expect(drawer.locator('.drawer-head')).toHaveCSS('background-color', windowColor)
    const clip = await page.locator('.titlebar').evaluate(el => ({ x: 0, y: 0, width: innerWidth, height: el.clientHeight }))
    await page.screenshot({ path: info.outputPath('titlebar-' + theme + '.png'), clip })
  }
  await expect.poll(() => page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
    const chat = rect('#main')
    const reader = rect('#drawer')
    const badge = rect('#island')
    return reader.top === 0 && reader.width === Math.min(560, innerWidth - 692) &&
      rect('.titlebar').right === chat.right && Math.abs(badge.left + badge.width / 2 - chat.width / 2) <= 1 &&
      rect('#composer').width === Math.min(940, chat.width - 72)
  })).toBe(true)
  const platform = await page.evaluate(() => document.documentElement.dataset.platform!)
  await page.evaluate(() => { document.documentElement.dataset.platform = 'win32' })
  await expect.poll(() => drawer.locator('.drawer-head > button').last().evaluate(el =>
    innerWidth - el.getBoundingClientRect().right)).toBeGreaterThanOrEqual(130)
  await page.screenshot({ path: info.outputPath('windows-layout.png') })
  await page.evaluate(os => { document.documentElement.dataset.platform = os }, platform)
  const separator = drawer.getByRole('separator')
  const width = await drawer.evaluate(el => el.clientWidth)
  const grip = await separator.boundingBox()
  if (!grip) throw new Error('Missing reader separator')
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await page.mouse.down()
  await page.mouse.move(grip.x + 60, grip.y + grip.height / 2, { steps: 4 })
  await page.mouse.up()
  await expect.poll(() => drawer.evaluate(el => el.clientWidth)).toBeLessThan(width - 40)
  await separator.press('Home')
  await separator.press('ArrowRight')
  await expect.poll(() => drawer.evaluate(el => el.clientWidth)).toBeLessThan(width)
  await separator.press('Home')
  await expect.poll(() => drawer.evaluate(el => el.clientWidth)).toBe(width)
  await mainWindow.evaluate(win => win.setSize(900, 820))
  await expect(separator).toBeHidden()
  await expect.poll(() => drawer.evaluate(el => el.getBoundingClientRect().top)).toBe(72)
  await drawer.getByRole('button', { name: '收起抽屉' }).click()
  await expect(toggle).toBeVisible()
  await mainWindow.evaluate(win => win.setSize(1470, 923))
  const { cwd } = await page.evaluate(() => window.agent.getInfo())
  const report = path.join(cwd, 'research.md')
  const section = path.join(cwd, 'sections')
  fs.mkdirSync(section, { recursive: true })
  fs.writeFileSync(path.join(section, 'chapter.md'), '# Chapter')
  const chapter = 'sections/章节 一.md'
  fs.writeFileSync(path.join(cwd, chapter), '# 第一章')
  fs.writeFileSync(report, [
    '# 研究报告', '## 1. 知识库的目录结构',
    '团队共用知识库时，建议把原始材料和整理后的文档分开保存。这样可以从结论追溯到原始来源，也方便复查每次更新。',
    '~~~\nworkspace/\n├── raw/       原始资料与附件\n├── wiki/      经过整理的主题、概念与参考资料\n└── schema/    分类、访问权限和维护规则的定义，供导入和校验流程共同使用\n~~~',
    '- **数据源** 支持本地文件、网页与共享文档。\n- **索引** 每次编译后更新目录，保留来源和版本。', '[附录](appendix.md#来源)',
    '## 2. 从导入到检索', '报告正文。'.repeat(4900),
  ].join('\n\n') +
    '\n\n## 第三章\n\n' + Array.from({ length: 19 }, (_, i) => '[参考' + i + '](https://example.org/' + i + ')').join('\n\n'))
  fs.writeFileSync(path.join(cwd, 'appendix.md'), '# 附录\n\n## 来源')
  // The fixture echoes the prompt as Markdown in the assistant's reply.
  await page.locator('#composer-input').fill([
    '请查看 `research.md` `research.md`', '`' + chapter + '`', '[章节](sections/章节%20一.md)',
    '`missing.md` `../research.md`', '`' + report + '`',
  ].join(' '))
  await page.locator('#send-btn').click()
  const reply = page.locator('#thread .msg-agent .msg-text').last()
  const refs = reply.locator('button.browse-ref')
  await expect(refs).toHaveText(['research.md', 'research.md', chapter, '章节', report])
  await expect(reply).toContainText('missing.md ../research.md')
  const pane = page.locator('.file-preview[data-path="research.md"]')
  await refs.last().click()
  await expect(pane).toBeVisible()
  await reply.getByRole('button', { name: '章节', exact: true }).click()
  await expect(drawer.locator('.file-preview .md-h1')).toHaveText('第一章')
  await refs.first().click()
  await expect(pane.locator('.md-h1')).toHaveText('研究报告')
  await expect(pane.locator('.file-doc p').first()).toHaveCSS('font-size', '14px')
  await expect(pane.locator('.file-doc li').first()).toHaveCSS('font-size', '14px')
  await expect(page.locator('#thread .msg-text').last()).toHaveCSS('font-size', '16px')
  const code = pane.locator('.md-code code')
  await expect(code).toHaveCSS('font-size', '13px')
  await expect(code).toHaveCSS('white-space', 'pre-wrap')
  await expect(drawer.locator('[data-file-nav]')).toHaveCSS('height', '44px')
  const tools = drawer.getByRole('button', { name: '更多文件操作' })
  const find = drawer.getByRole('button', { name: '在已加载的内容中查找' })
  const start = await pane.evaluate(el => el.getBoundingClientRect().top)
  await tools.click()
  await expect(drawer.locator('.file-tools')).toBeVisible()
  expect(await pane.evaluate(el => el.getBoundingClientRect().top)).toBe(start)
  await expect(drawer.locator('.open-pending')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('options.png') })
  const wrap = drawer.getByRole('button', { name: '代码自动换行' })
  await wrap.click()
  await expect(code).toHaveCSS('white-space', 'pre')
  await tools.click()
  await wrap.click()
  await expect(code).toHaveCSS('white-space', 'pre-wrap')
  await expect(tools).toHaveAttribute('aria-expanded', 'false')
  await page.mouse.move(100, 100)
  await page.screenshot({ path: info.outputPath('report.png') })
  await drawer.screenshot({ path: info.outputPath('sidebar-report.png') })
  await find.click()
  const field = drawer.locator('.file-find input')
  await expect(field).toBeFocused()
  await field.fill('知识库')
  await field.press('Enter')
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('知识库')
  await page.screenshot({ path: info.outputPath('find.png') })
  await page.mouse.move(grip.x + 3, grip.y + grip.height / 2)
  await page.mouse.down()
  await page.mouse.move(grip.x + 250, grip.y + grip.height / 2, { steps: 4 })
  await page.mouse.up()
  await expect(drawer).toHaveCSS('width', '360px')
  for (const row of ['[data-file-nav]', '.file-find', '.md-code']) {
    expect(await drawer.locator(row).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  }
  await page.screenshot({ path: info.outputPath('narrow.png') })
  await separator.press('Home')
  await field.press('Escape')
  await expect(find).toBeFocused()
  await expect(field).toBeHidden()
  await expect(drawer).toHaveAttribute('data-open', 'true')
  await page.evaluate(() => getSelection()?.removeAllRanges())
  await tools.click()
  await page.keyboard.press('Escape')
  await expect(tools).toBeFocused()
  await expect(drawer.locator('.file-tools')).toBeHidden()
  await pane.locator('.browse-ref').click()
  await expect(page.locator('.file-preview .md-h1')).toHaveText('附录')
  await page.locator('#drawer [aria-label="后退"]').click()
  await expect(pane).toBeVisible()
  await expect(tools).toHaveAttribute('aria-expanded', 'false')
  const outline = page.locator('.browse-outline')
  await outline.click()
  await page.screenshot({ path: info.outputPath('sidebar-outline-menu.png') })
  await outline.getByRole('option', { name: '第三章', exact: true }).click()
  await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBeGreaterThan(500)
  const position = await pane.evaluate(el => el.scrollTop)
  await page.getByRole('tab', { name: 'appendix.md' }).click()
  await expect(page.locator('.file-preview .md-h1')).toHaveText('附录')
  await page.getByRole('tab', { name: 'research.md' }).click()
  await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBe(position)
  await page.getByRole('button', { name: '文件树', exact: true }).click()
  const appendixRow = await drawer.locator('.file-row[title="appendix.md"]').elementHandle()
  const folder = drawer.locator('.file-row[title="sections"]')
  await folder.press('Enter')
  await expect(drawer.locator('.file-row[title="sections/chapter.md"]')).toBeVisible()
  await expect(folder).toBeFocused()
  expect(await appendixRow!.evaluate(row => row.isConnected)).toBe(true)
  await folder.press('Enter')
  await expect(drawer.locator('.file-row[title="sections/chapter.md"]')).toHaveCount(0)
  await page.getByRole('searchbox', { name: '筛选文件' }).fill('appendix')
  await expect(page.locator('.file-tree .file-row:visible')).toHaveCount(1)
  await page.screenshot({ path: info.outputPath('tree.png') })
  await page.keyboard.press('Escape')
  await expect(page.locator('.file-tree')).toHaveCount(0)
  await page.getByRole('button', { name: '新标签页', exact: true }).click()
  const query = page.getByRole('searchbox', { name: '搜索文件或输入网址' })
  await expect(query).toBeVisible()
  await page.screenshot({ path: info.outputPath('home.png') })
  await drawer.screenshot({ path: info.outputPath('sidebar-home.png') })
  await query.fill('appendix.md')
  await expect(page.locator('.start-row').first()).toContainText('https://appendix.md/')
  await query.press('Enter')
  await expect(page.locator('.web-surface')).toHaveCount(0)
  await page.locator('.start-row').filter({ hasText: '打开文件' }).first().click()
  await expect(page.locator('.file-preview .md-h1')).toHaveText('附录')
  await page.getByRole('tab', { name: 'research.md' }).click()
  await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBe(position)
  await drawer.getByRole('button', { name: '查看来源 · 19' }).click()
  await expect(page.locator('.file-preview .md-link')).toHaveCount(19)
  await page.locator('#drawer [aria-label="后退"]').click()
  await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBe(position)
  await pane.focus()
  await pane.evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents([...el.querySelectorAll('.md-h2')].find(node => node.textContent === '第三章')!)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
  })
  fs.writeFileSync(report + '.tmp', '# 前言\n\n' + fs.readFileSync(report, 'utf8'))
  fs.renameSync(report + '.tmp', report)
  await expect(page.getByText('文件已变化，请刷新后继续。')).toBeVisible()
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('第三章')
  await page.getByRole('button', { name: '引用选区' }).click()
  await expect(page.locator('#draft-quote')).toContainText('research.md')
  await expect(page.locator('#draft-quote')).toContainText('文件已更新')
  await page.getByText('文件已变化，请刷新后继续。').click()
  await expect(pane.locator('.md-h1').first()).toHaveText('前言')
  await pane.focus()
  await page.keyboard.press('ControlOrMeta+f')
  await expect(field).toBeFocused()
  await field.press('Escape')
  await expect(field).toBeHidden()
  await page.locator('[aria-label="放大阅读"]').click()
  await page.keyboard.press('Escape')
  await expect(page.locator('#drawer')).toHaveAttribute('data-enlarged', 'false')
  await page.screenshot({ path: info.outputPath('reading.png') })
  const beforeReview = await pane.evaluate(el => el.scrollTop)
  await page.locator('#thread button.receipt').last().click()
  await expect(page.locator('#execution')).toContainText('本轮执行记录')
  await page.screenshot({ path: info.outputPath('review.png') })
  await page.locator('#hub-back').click()
  await expect(pane).toBeVisible()
  await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBe(beforeReview)
  await expect(page.locator('#draft-quote')).toContainText('research.md')
  await page.locator('[aria-label="放大阅读"]').click()
  await pane.evaluate(el => window.getSelection()!.selectAllChildren([...el.querySelectorAll('.md-h2')].find(node => node.textContent === '第三章')!))
  fs.appendFileSync(report, '\n追加')
  await expect(page.getByText('文件已变化，请刷新后继续。')).toBeVisible()
  await page.getByRole('button', { name: '引用选区' }).click()
  await expect(page.locator('#draft-quote')).toContainText('文件已更新')
  await expect(page.locator('#drawer')).toHaveAttribute('data-open', 'false')
  const desk = session.hooks.desk()
  await desk.force(true)
  try {
    await desk.openInput()
    await expect.poll(() => session.application.windows().some(window => window.url().endsWith('/desk.html'))).toBe(true)
    const desktop = session.application.windows().find(window => window.url().endsWith('/desk.html'))!
    await expect(desktop.locator('.isl-file')).toContainText('research.md')
    await desktop.locator('.isl-field').fill('请核实选中章节')
    await desktop.locator('.isl-field').press('Enter')
    await expect.poll(() => page.evaluate(async () => (await window.agent.getDraft()).fileQuote ?? null)).toBeNull()
  } finally {
    await session.application.evaluate(() => globalThis.vivaAutomation!.desk()!.setEnabled(false))
  }
  await expect(page.locator('.msg-user .msg-quote').last()).toContainText('第三章')
  await expect(page.locator('#draft-quote')).toBeHidden()
  await expect(page.locator('.msg-agent .msg-text').last()).toContainText('请核实选中章节')
  await expect(page.locator('#send-btn')).toHaveAttribute('data-busy', 'false')
  const restored = await run.start('restored-quote')
  await expect(restored.page.locator('.msg-user .msg-quote').last()).toContainText('第三章')
  await expect(restored.page.locator('.msg-user .msg-quote').last()).toContainText('research.md')
  const original = restored.page.locator('#thread .msg-agent .msg-text').first()
  await original.scrollIntoViewIfNeeded()
  await expect(original.locator('.browse-ref')).toHaveText(['research.md', 'research.md', chapter, '章节', report])
})

test('isolated web reader respects navigation, permissions and lifecycle', async ({ scenario }, info) => {
  const run = await scenario({ phase: 'memory', bridge: 'real' })
  const { application, page } = await run.start('web-reader')
  // This scenario clicks the composer while the reader is open. Narrow windows overlay it.
  const readerWindow = await application.browserWindow(page)
  await readerWindow.evaluate(win => win.setSize(1360, 860))
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeGreaterThan(1132)
  await application.evaluate(({ session }) => {
    const guest = session.fromPartition('persist:viva-reader', { cache: false })
    guest.protocol.handle('https', request => {
      const url = new URL(request.url)
      if (url.pathname === '/empty') return new Response(null, { status: 204 })
      return new Response('<title>Report</title><p>Chapter one</p><input><a target="_blank" href="https://other.invalid/doc">New</a>' +
        '<script>document.title = typeof window.agent + "/" + typeof require</script>', { headers: { 'Content-Type': 'text/html' } })
    })
  })
  const guestInfo = () => application.evaluate(({ session, webContents }) => {
    const guest = webContents.getAllWebContents().find(item => item.session === session.fromPartition('persist:viva-reader'))
    if (!guest) return null
    return { title: guest.getTitle(), url: guest.getURL(), persistent: guest.session.isPersistent() }
  })
  const server = createServer((request, response) => {
    if (request.url === '/app.js') {
      response.writeHead(200, { 'Content-Type': 'application/javascript' })
      response.end("document.title = 'Local app'")
    } else if (request.url === '/next') {
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end('<title>Next</title>')
    } else {
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end('<script src="/app.js"></script><a href="/next">Next</a>')
    }
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    const endpoint = server.address()
    if (!endpoint || typeof endpoint === 'string') throw new Error('Missing local server address')
    const href = 'http://127.0.0.1:' + endpoint.port + '/'
    expect(await page.evaluate(url => window.agent.browserCommand(69, { action: 'open', href: url }), href)).toBe(true)
    await expect.poll(guestInfo).toEqual({ title: 'Local app', url: href, persistent: true })
    await application.evaluate(({ session, webContents }) => webContents.getAllWebContents()
      .find(item => item.session === session.fromPartition('persist:viva-reader'))!.executeJavaScript("document.querySelector('a').click()"))
    await expect.poll(guestInfo).toEqual({ title: 'Next', url: href + 'next', persistent: true })
    await page.evaluate(() => window.agent.browserCommand(69, { action: 'close' }))
  } finally {
    server.close()
    server.closeAllConnections()
  }
  const ok = await page.evaluate(async () => {
    const api = window.agent
    if (await api.browserCommand(70, { action: 'open', href: 'file:///tmp/x' })) return false
    return api.browserCommand(71, { action: 'open', href: 'https://reader.invalid/doc' })
  })
  expect(ok).toBe(true)
  await expect.poll(guestInfo).toEqual({ title: 'undefined/undefined', url: 'https://reader.invalid/doc', persistent: true })
  await page.evaluate(() => window.agent.browserCommand(71, { action: 'layout', rect: { x: 700, y: 120, width: 300, height: 300 } }))
  await application.evaluate(({ session, webContents }) => {
    const guest = webContents.getAllWebContents().find(item => item.session === session.fromPartition('persist:viva-reader'))!
    return guest.executeJavaScript("document.cookie='reader=ok; Max-Age=3600; Path=/; Secure'; localStorage.setItem('reader','ok'); document.querySelector('a').click()")
  })
  expect((await guestInfo())?.url).toBe('https://reader.invalid/doc')
  expect(await page.evaluate(() => window.agent.browserCommand(71, { action: 'close' }))).toBe(true)
  await expect.poll(guestInfo).toBeNull()

  const { cwd } = await page.evaluate(() => window.agent.getInfo())
  const report = path.join(cwd, 'sources.md')
  fs.writeFileSync(report, '# 文档\n\n' + '第一段内容。'.repeat(2500) + '\n\n[来源](https://reader.invalid/doc)')
  await page.locator('#composer-input').fill('请查看 `' + report + '`')
  await page.locator('#send-btn').click()
  await page.locator('.msg-agent .browse-ref').last().click({ timeout: 12000 })
  const pane = page.locator('.file-preview[data-path="sources.md"]')
  const link = pane.locator('a.md-link')
  await link.scrollIntoViewIfNeeded()
  const top = await pane.evaluate(el => el.scrollTop)
  expect(top).toBeGreaterThan(300)
  await link.click()
  const shown = () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(win =>
    win.contentView.children.some(view => view.getVisible() && view.getBounds().width > 100)))
  await expect.poll(shown).toBe(true)
  await expect(page.locator('.web-surface')).toBeVisible()
  await page.locator('#perm-area .perm-chip').click()
  await expect.poll(shown).toBe(false)
  await page.keyboard.press('Escape')
  await expect.poll(shown).toBe(true)
  await application.evaluate(({ session, webContents }) => webContents.getAllWebContents()
    .find(item => item.session === session.fromPartition('persist:viva-reader'))!.executeJavaScript("location.href='https://other.invalid/empty'"))
  await expect.poll(async () => (await guestInfo())?.url).toBe('https://reader.invalid/doc')
  await expect(page.locator('#drawer .web-address')).toHaveValue('reader.invalid')
  const siteState = (app: ElectronApplication) => app.evaluate(({ session, webContents }) => {
    const guest = webContents.getAllWebContents().find(item => item.session === session.fromPartition('persist:viva-reader'))
    return guest?.executeJavaScript("[document.cookie, localStorage.getItem('reader')]")
  })
  expect(await siteState(application)).toEqual(['reader=ok', 'ok'])
  expect(await application.evaluate(({ session }) => session.defaultSession.cookies.get({ name: 'reader' }))).toEqual([])
  await page.getByRole('button', { name: '更多网页操作' }).click()
  await page.locator('#drawer [aria-label="放大网页"]').click()
  await expect(page.locator('#drawer button[title="重置缩放"]')).toHaveText('110%')
  await application.evaluate(({ session, webContents }) => webContents.getAllWebContents()
    .find(item => item.session === session.fromPartition('persist:viva-reader'))!.executeJavaScript("document.querySelector('a').click()"))
  await page.getByText('在当前页打开', { exact: true }).click()
  await expect.poll(async () => (await guestInfo())?.url).toBe('https://other.invalid/doc')
  await page.locator('#drawer [aria-label="后退"]').click()
  await expect.poll(async () => (await guestInfo())?.url).toBe('https://reader.invalid/doc')
  await page.locator('#drawer [aria-label="后退"]').click()
  await expect.poll(shown).toBe(false)
  await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBe(top)
  const siteTab = page.locator('.reader-tab button[title="https://reader.invalid/doc"]')
  await application.evaluate(({ session, webContents }) => webContents.getAllWebContents()
    .find(item => item.session === session.fromPartition('persist:viva-reader'))!.executeJavaScript(
      "document.title = 'Background update'"))
  await expect.poll(async () => (await guestInfo())?.title).toBe('Background update')
  await expect(siteTab).not.toHaveText('Background update')
  await page.locator('#drawer [aria-label="前进"]').click()
  await expect.poll(shown).toBe(true)
  await expect(siteTab).toHaveText('Background update')
  const cite = page.locator('#drawer button', { hasText: /^引用$/ })
  await cite.click()
  await expect(page.locator('#draft-quote')).toContainText('https://reader.invalid/doc')
  await application.evaluate(({ session, webContents }) => webContents.getAllWebContents()
    .find(item => item.session === session.fromPartition('persist:viva-reader'))!.executeJavaScript(
      "history.replaceState(null, '', '/doc?token=redacted#section'); window.getSelection().selectAllChildren(document.querySelector('p'))"))
  await cite.click()
  await expect(page.locator('#draft-quote')).toContainText('Chapter one')
  await expect.poll(() => page.evaluate(async () => (await window.agent.getDraft()).fileQuote?.text)).toBe('Chapter one')
  expect(JSON.stringify(await page.evaluate(() => window.agent.getDraft()))).not.toContain('redacted')
  await expect.poll(shown).toBe(true)
  await page.screenshot({ path: info.outputPath('web-quote.png') })
  const windowHandle = await application.browserWindow(page)
  const frame = await windowHandle.evaluate(async win => (await win.capturePage()).toPNG().toString('base64'))
  fs.writeFileSync(info.outputPath('web.png'), Buffer.from(frame, 'base64'))
  const guestImage = await application.evaluate(async ({ session, webContents }) => {
    const guest = webContents.getAllWebContents().find(item => item.session === session.fromPartition('persist:viva-reader'))!
    return (await guest.capturePage()).toPNG().toString('base64')
  })
  expect(guestImage.length).toBeGreaterThan(100)
  fs.writeFileSync(info.outputPath('web-content.png'), Buffer.from(guestImage, 'base64'))
  await page.keyboard.press('Escape')
  await expect.poll(shown).toBe(false)
  await page.locator('#composer-input').fill('核实这段话')
  await page.locator('#send-btn').click()
  await expect(page.locator('.msg-user .msg-quote').last()).toContainText('Chapter one')
  await expect(page.locator('#send-btn')).toHaveAttribute('data-busy', 'false')
  await page.locator('.msg-user .msg-quote').last().click()
  await expect.poll(async () => (await guestInfo())?.url).toBe('https://reader.invalid/doc')

  const reader = page.locator('#drawer .web-address')
  await expect(reader).toHaveValue('reader.invalid')
  await expect.poll(shown).toBe(true)
  const openNew = async (url: string) => {
    await page.getByRole('button', { name: '新标签页', exact: true }).click()
    const field = page.getByRole('searchbox', { name: '搜索文件或输入网址' })
    await field.fill(url)
    await field.press('Enter')
  }
  const guestCount = () => application.evaluate(({ session, webContents }) => webContents.getAllWebContents()
    .filter(item => item.session === session.fromPartition('persist:viva-reader')).length)
  // The citation reopens the sanitized URL alongside the still-live original.
  await expect.poll(guestCount).toBe(2)
  const readForm = (init: boolean) => application.evaluate(({ session, webContents }, init) => {
    const guest = webContents.getAllWebContents().find(item => item.session === session.fromPartition('persist:viva-reader') &&
      item.getURL() === 'https://reader.invalid/doc')!
    return guest.executeJavaScript(init ? "document.querySelector('input').focus(); document.querySelector('input').value = 'saved'" :
      "document.querySelector('input').value")
  }, init)
  await readForm(true)
  await page.getByRole('button', { name: '新标签页', exact: true }).click()
  const field = page.getByRole('searchbox', { name: '搜索文件或输入网址' })
  await field.focus()
  await page.keyboard.type('host')
  await expect(field).toHaveValue('host')
  expect(await readForm(false)).toBe('saved')
  await openNew('https://third.invalid/')
  await page.locator('.web-choose').getByText('取消').click()
  await expect.poll(guestCount).toBe(2)
  await openNew('https://third.invalid/')
  await page.locator('.web-choose button[title*="token"]').click()
  await expect(reader).toHaveValue('third.invalid')
  await expect.poll(guestCount).toBe(2)
  await page.locator('.reader-tab button[title="https://reader.invalid/doc"]').click()
  await expect.poll(shown).toBe(true)
  expect(await readForm(false)).toBe('saved')
  await page.locator('.reader-tab button[title*="token"]').click()
  await expect(page.locator('#drawer')).toContainText('网页已休眠')
  await expect.poll(shown).toBe(false)
  await expect.poll(guestCount).toBe(2)

  const restored = await run.start('restored-browser')
  await restored.application.evaluate(({ session }) => {
    session.fromPartition('persist:viva-reader', { cache: false }).protocol.handle('https', () =>
      new Response('<title>Restored</title>', { headers: { 'Content-Type': 'text/html' } }))
  })
  const citation = restored.page.locator('.msg-user .msg-quote').last()
  await citation.click()
  await expect.poll(() => siteState(restored.application)).toEqual(['reader=ok', 'ok'])
  await restored.page.locator('#open-profile').click()
  await restored.page.locator('.hub-nav[data-page="settings"]').click()
  const clear = restored.page.getByRole('button', { name: '清除网站数据', exact: true })
  await clear.click()
  const storage = restored.page.getByRole('region', { name: '侧栏浏览器' })
  await storage.getByRole('button', { name: '取消', exact: true }).click()
  expect(await siteState(restored.application)).toEqual(['reader=ok', 'ok'])
  await clear.click()
  await storage.getByRole('button', { name: '确认清除', exact: true }).click()
  await expect(storage).toContainText('已清除侧栏网站数据')
  await restored.page.keyboard.press('Escape')
  await citation.click()
  await expect.poll(() => siteState(restored.application)).toEqual(['', null])
})
