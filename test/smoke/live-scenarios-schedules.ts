import type { ScheduleView } from '../../src/shared/ipc-results.ts'
import { ask, clip, escape, fresh, type LiveContext, type LiveScenario } from './live-kit.ts'
import { run, until, UI_WAIT_MS, wait, type SmokeWindow } from './smoke-kit.ts'

/**
 * Live scenarios (live.ts) for schedules, natural language first: the model proposes one from what was said, the card
 * says when and what it will do, 定时 keeps it; then it is changed and deleted by asking, as it would be by anyone.
 */
const LAST_CARD = `[...document.querySelectorAll('#thread .fu-card[aria-label="要我定时做吗？"]')].at(-1)`
const PAGE = '#schedules-page'
const CARD_WAIT_MS = 30_000

/** Says `words`, and returns the proposal card's text, or null when no card came. */
async function propose(win: SmokeWindow, words: string) {
  const out = await ask(win, words, { answer: '*' })
  const card: string | null = await until(win, `${LAST_CARD}?.textContent ?? null`, 'the proposal card', CARD_WAIT_MS).catch(() => null)
  return { out, card }
}

/** 定时 on the newest card. */
async function accept(win: SmokeWindow) {
  await run(win, `[...(${LAST_CARD}).querySelectorAll('button')].find((b) => b.textContent === '定时').click()`)
  await wait(UI_WAIT_MS * 2)
}

/** Opens 定时任务 and returns its rows, as shown. */
async function scheduleRows(ctx: LiveContext): Promise<string[]> {
  if (await run(ctx.win, `document.getElementById('hub').dataset.open !== 'true'`)) {
    await run(ctx.win, `document.getElementById('open-profile').click()`)
  }
  await run(ctx.win, `document.querySelector('.hub-nav[data-page="schedules"]').click()`)
  await until(ctx.win, `!document.getElementById('schedules-page').hidden`, 'the 定时任务 page')
  await wait(UI_WAIT_MS)
  return run(ctx.win, `[...document.querySelectorAll('${PAGE} .fu-row[data-status="active"], ${PAGE} .fu-row[data-status="paused"]')].map((row) => row.textContent)`)
}

/** The Wednesdays 「下周三」 can mean from today, as the card may write them. */
function wednesdays(now = new Date()): string[] {
  const days: string[] = []
  for (let ahead = 1; ahead <= 14; ahead += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead)
    if (day.getDay() === 3) days.push(`${day.getMonth() + 1}月${day.getDate()}日`, `${day.getMonth() + 1}/${day.getDate()}`)
  }
  return days
}

const schedulePropose: LiveScenario = {
  id: 'schedule-propose',
  title: '「到时候帮我…」出现定时卡片，时间对；点「定时」后在「定时任务」里',
  feature: '定时任务',
  core: true,
  async run(ctx) {
    const { win, expect } = ctx
    await fresh(win)
    const { out, card } = await propose(win, '下周三下午三点前要交季度报告，到时候帮我起草一下。')
    expect(card !== null, 'the model should propose a schedule', clip(out.answer))
    if (!card) return
    expect(card.includes('季度报告'), 'the card should say what it is about', clip(card, 300))
    expect(card.includes('周三') || wednesdays().some((day) => card.includes(day)), 'the card should say when, on the Wednesday meant', clip(card, 300))
    await ctx.shot('schedule-card')
    await accept(win)
    const rows = await scheduleRows(ctx)
    expect(rows.some((row) => row.includes('季度报告')), 'kept, the schedule should be in 接下来', rows)
    await ctx.shot('schedule-listed')
    await escape(win)
  },
}

const scheduleByTalk: LiveScenario = {
  id: 'schedule-by-talk',
  title: '在对话里说「改到九点」「删掉它」，定时就改了、删了',
  feature: '定时任务',
  async run(ctx) {
    const { win, expect, tag } = ctx
    await fresh(win)
    const name = `日报-${tag}`
    const list = (): Promise<ScheduleView[]> => run(win, 'window.agent.listSchedules()')
    const previous = new Set((await list()).map(item => item.id))
    const { out, card } = await propose(win, `每天下午六点提醒我写${name}。`)
    expect(card !== null, 'the model should propose a daily schedule', clip(out.answer))
    if (!card) return
    await accept(win)
    await escape(win)
    const created = (await list()).filter(item => !previous.has(item.id))
    expect(created.length === 1, 'accepting the proposal should add one schedule', created)
    if (created.length !== 1) return
    const id = created[0].id
    const changed = await ask(win, `把「${name}」那个定时改到晚上九点。`)
    const current = (await list()).find(item => item.id === id)
    const rows = await scheduleRows(ctx)
    const next = new Date(current?.nextAt ?? '')
    expect(current && next.getHours() === 21 && next.getMinutes() === 0 &&
      rows.some(row => row.includes(current.title) && row.includes('21:00')), 'asked, its time should change', { answer: clip(changed.answer), rows })
    await escape(win)
    const deleted = await ask(win, `「${name}」那个定时不要了，删掉吧。`)
    const remaining = await list()
    const visible = await scheduleRows(ctx)
    expect(!remaining.some(item => item.id === id) && !visible.some(row => current && row.includes(current.title)),
      'asked, the same schedule should be gone', { answer: clip(deleted.answer), visible })
    await escape(win)
  },
}

export const SCHEDULE_SCENARIOS: readonly LiveScenario[] = [schedulePropose, scheduleByTalk]
