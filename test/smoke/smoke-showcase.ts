import type { SmokeDesk } from './smoke-kit.ts'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { SmokeAppWindow } from './smoke-kit.ts'
import { capture, finishTurn, newTopic, report, run, UI_WAIT_MS, until, wait, type SmokeHooks, type SmokeWindow } from './smoke-kit.ts'
import { composeDesk, deskInput, deskWaiting } from './smoke-showcase-desk.ts'

/**
 * The README's pictures and demo (npm run showcase, scripts/showcase.ts), made by the app itself on the real dsh
 * with the fake model's showcase answers (test/fixtures/showcase-llm.ts), so they can be made again whenever the
 * look changes. Not a check: it stages each scene and captures it. The demo is a run of frames, taken while the
 * follow-up's whole way plays out: asked, proposed, followed up, prepared in the background, taken up.
 */
const WIDTH = 1440
const HEIGHT = 900
const FRAME_MS = 100
const TYPE_MS = 55
const PAUSE_MS = 1200
/** A toast stays a few seconds. */
const TOAST_TIMEOUT_MS = 15_000
const PROMPTS = Object.freeze({
  report: '把这周的进展整理成一页，用表格列出各模块',
  followup: '周五下班前要交周报，到时候帮我按上周的格式起草',
  cleanup: '把 drafts 里的临时文件清理掉',
})
const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const clickText = (scope: string, text: string) =>
  `[...document.querySelectorAll(${JSON.stringify(`${scope} button`)})].find((b) => b.textContent.trim() === ${JSON.stringify(text)})?.click()`
const setInput = (text: string) =>
  `(() => { const input = document.getElementById('composer-input'); input.value = ${JSON.stringify(text)}; input.dispatchEvent(new Event('input')) })()`

/** The demo's frames, taken one after another while `start` … `stop` lasts. */
function recorder(win: SmokeWindow, dir: string) {
  let on = false
  let count = 0
  let done: Promise<void> = Promise.resolve()
  return {
    start() {
      on = true
      done = (async () => {
        while (on) {
          const started = Date.now()
          const image = await win.webContents.capturePage()
          await fs.writeFile(path.join(dir, `frame-${String(count).padStart(5, '0')}.png`), image.toPNG())
          count += 1
          await wait(Math.max(0, FRAME_MS - (Date.now() - started)))
        }
      })()
    },
    async stop() {
      on = false
      await done
      report(`demo: ${count} frames`)
    },
  }
}

/** Types into the input a character at a time, as someone would. */
async function typeIn(win: SmokeWindow, text: string) {
  for (let i = 1; i <= text.length; i += 1) {
    await run(win, setInput(text.slice(0, i)))
    await wait(TYPE_MS)
  }
}

const send = (win: SmokeWindow) => run(win, `document.getElementById('send-btn').click()`)
const closeHub = (win: SmokeWindow) => run(win, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)

/** Switches the live interface theme through the real preload IPC and waits for the document root to settle. */
async function setTheme(win: SmokeWindow, theme: 'dark' | 'light') {
  await run(win, `window.agent.setTheme(${JSON.stringify(theme)})`)
  await until(win, `document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, `the ${theme} theme`)
  await wait(UI_WAIT_MS)
}

/** A workspace that reads like someone's: the week's notes, a template, drafts with temporary files beside them. */
async function seedWorkspace(cwd: string) {
  await fs.mkdir(path.join(cwd, 'drafts'), { recursive: true })
  await fs.writeFile(path.join(cwd, '本周进展.md'), [
    '# 本周进展', '', '## 对账系统重构', '', '- 数据迁移完成：1,284 万条，校验一致', '- 结算口径已与财务对齐', '- 退款链路回归测试：45%', '',
    '## 风险', '', '> 退款回归不足，灰度前要补到 90%。', '', '## 下周', '', '1. 周三前补齐回归测试', '2. 周五 18:00 前灰度上线', '',
  ].join('\n'))
  await fs.writeFile(path.join(cwd, '周报模板.md'), '# 周报\n\n## 本周进展\n\n## 风险\n\n## 下周计划\n')
  await fs.writeFile(path.join(cwd, '对账差异.csv'), '日期,笔数,金额\n10-21,12,"3,480.00"\n10-22,3,"920.50"\n10-23,0,0\n')
  for (const name of ['a.tmp', 'b.tmp', 'c.tmp']) await fs.writeFile(path.join(cwd, 'drafts', name), 'tmp')
  await fs.writeFile(path.join(cwd, 'drafts', '正式稿.md'), '# 正式稿\n')
}

/** A schedule's whole way, recorded: asked, proposed, kept; then listed on 后台 under 接下来. */
async function demo(win: SmokeWindow, outDir: string, hooks: SmokeHooks) {
  const frames = path.join(outDir, 'frames')
  await fs.rm(frames, { recursive: true, force: true })
  await fs.mkdir(frames, { recursive: true })
  const rec = recorder(win, frames)
  rec.start()
  await wait(PAUSE_MS)
  await typeIn(win, PROMPTS.followup)
  await wait(UI_WAIT_MS)
  await send(win)
  await finishTurn(win)
  await until(win, q('#thread .fu-card[aria-label="要我定时做吗？"]'), 'the proposal card')
  await run(win, `${q('#thread .fu-card')}.scrollIntoView({ block: 'center', behavior: 'smooth' })`)
  await wait(PAUSE_MS * 2)
  await capture(win, outDir, 'schedule-card')
  await run(win, clickText('#thread .fu-card', '定时'))
  await until(win, q('#thread .fu-card.fu-done'), 'kept')
  await wait(PAUSE_MS * 1.5)
  if (hooks.openSchedulesPage) await hooks.openSchedulesPage()
  else await run(win, `if (document.getElementById('hub').dataset.open !== 'true') document.getElementById('open-profile').click(); document.querySelector('.hub-nav[data-page="schedules"]').click()`)
  await until(win, `[...document.querySelectorAll('#schedules-page .fu-row[data-status="active"] .tp-name')].some((el) => el.textContent === '周报')`, 'the schedule on 定时任务, coming up')
  await run(win, `[...document.querySelectorAll('#schedules-page .fu-row[data-status="active"]')].find((el) => el.textContent.includes('周报')).click()`)
  await until(win, q('#schedules-page .tp-main[data-schedule]'), 'the schedule detail on 定时任务')
  await wait(PAUSE_MS)
  await capture(win, outDir, 'schedules-page')
  await wait(PAUSE_MS)
  await rec.stop()
}

async function chatScenes(win: SmokeWindow, outDir: string, desk: SmokeDesk) {
  await newTopic(win)
  await wait(UI_WAIT_MS)
  await run(win, setInput(PROMPTS.report))
  await send(win)
  await finishTurn(win)
  await wait(PAUSE_MS * 2)
  // Scroll to the latest turn bottom so the full answer and receipt stay unobstructed (no jump-to-latest button overlap).
  await run(win, `(() => { const jump = document.getElementById('jump-latest'); if (jump && !jump.hidden) jump.click(); const row = [...document.querySelectorAll('#thread .msg-user-row')].at(-1); const scroller = document.getElementById('thread')?.parentElement; if (row && scroller) { const maxTop = scroller.scrollHeight - scroller.clientHeight; scroller.scrollTop = maxTop; } })()`)
  await wait(UI_WAIT_MS)
  await capture(win, outDir, 'chat')
  await setTheme(win, 'light')
  await capture(win, outDir, 'chat-light')
  await setTheme(win, 'dark')

  // Open 查看过程 on the finished turn and inspect its read-only model call prompt detail.
  await run(win, `[...document.querySelectorAll('#thread button.receipt')].at(-1)?.click()`)
  await until(win, `[...document.querySelectorAll('.drawer .trace-node')].some((el) => el.dataset.traceKey?.startsWith('model-'))`, 'the trace model node')
  await run(win, `[...document.querySelectorAll('.drawer .trace-node')].filter((el) => el.dataset.traceKey?.startsWith('model-')).at(-1)?.click()`)
  await until(win, q('.drawer .trace-model-overview'), 'the read-only model prompt detail')
  await run(win, `(() => { const jump = document.getElementById('jump-latest'); if (jump && !jump.hidden) jump.click(); })()`)
  await wait(UI_WAIT_MS)
  await capture(win, outDir, 'agent-activity-detail')
  await run(win, `document.getElementById('toggle-drawer').click()`)
  await until(win, `document.getElementById('drawer').dataset.open !== 'true'`, 'the drawer closed')

  // 自动 lets ordinary steps through and asks before removing files, so the cleanup shows its permission card.
  await run(win, `${q('#perm-area .perm-chip')}.click()`)
  await run(win, `${q('#perm-area .perm-item[data-level="auto"]')}.click()`)
  await until(win, `${q('#perm-area .perm-chip[data-level="auto"]')} && !${q('#perm-area .perm-chip')}.disabled`, 'the 自动 level')
  // 「权限已换成」 is said in a toast; the pictures are taken once it has gone.
  await until(win, `!document.querySelector('.toast')`, 'the toast gone', TOAST_TIMEOUT_MS)
  const card = '#thread .confirm:not(.fu-card):not(.ask)'
  await run(win, setInput(PROMPTS.cleanup))
  // dsh restarts on the new level: sent once it is back.
  await until(win, `!document.getElementById('send-btn').disabled && document.getElementById('send-btn').dataset.busy === 'false'`, 'the agent back on the new level')
  await send(win)
  try {
    await until(win, q(card), 'the permission card')
  } catch (err) {
    await capture(win, outDir, 'approval-missing')
    throw err
  }
  await run(win, `${q(card)}.scrollIntoView({ block: 'center' })`)
  await wait(PAUSE_MS)
  await capture(win, outDir, 'approval')
  // The same step, asked on the desktop island.
  await deskWaiting(outDir, desk)
  await run(win, `${q(`${card} .btn-primary`)}.click()`)
  await until(win, `!${q(card)} && !document.querySelector('#thread .task-card[data-status="running"], #thread .task-card[data-status="waiting"]')`, 'the cleanup task finished')
  await finishTurn(win)
}

async function filesScene(win: SmokeWindow, outDir: string) {
  await run(win, `document.getElementById('drawer').dataset.open === 'true' || document.getElementById('toggle-drawer').click()`)
  await run(win, `[...document.querySelectorAll('.drawer .tab')].find((el) => el.textContent === '文件').click()`)
  await until(win, `[...document.querySelectorAll('.file-row .file-name')].some((el) => el.textContent === '本周进展.md')`, 'the workspace tree')
  await run(win, `[...document.querySelectorAll('.file-row')].find((el) => el.querySelector('.file-name')?.textContent === '本周进展.md').click()`)
  await until(win, q('.file-doc h1, .file-doc h2, .file-doc h3'), 'the Markdown preview')
  await wait(UI_WAIT_MS)
  await capture(win, outDir, 'files')
  await setTheme(win, 'light')
  await capture(win, outDir, 'files-light')
  await setTheme(win, 'dark')
}

/** Every scene, in an order where each leaves what the next needs. */
export async function runShowcase(win: SmokeAppWindow, outDir: string, hooks: SmokeHooks): Promise<string[]> {
  await win.setSize(WIDTH, HEIGHT)
  await win.center()
  await seedWorkspace(hooks.cwd)
  await wait(UI_WAIT_MS)
  await run(win, clickText('#home', '以后再说'))
  await wait(PAUSE_MS)
  await capture(win, outDir, 'home')
  await demo(win, outDir, hooks)
  await closeHub(win)
  await chatScenes(win, outDir, hooks.desk?.())
  await filesScene(win, outDir)
  await deskInput(outDir, hooks.desk?.())
  await composeDesk(outDir, hooks)
  return []
}
