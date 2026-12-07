import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openIndependentHistory } from './fixtures/independent-history.ts'
import { createTaskRuntime, type TaskPush } from '../src/backend/task-runtime.ts'
import { type StoredTask } from '../src/backend/task-store.ts'
import { recordedNote, type ReportPayload } from '../src/backend/task-reports.ts'
import { createUnattendedRuns } from '../src/backend/unattended-runs.ts'
import { openScheduleStore } from '../src/backend/schedule-store.ts'
import { createScheduleRuns, type DeliveredScheduleRun } from '../src/backend/schedule-runs.ts'
import { createSchedules } from '../src/backend/schedules.ts'
import { reportRecordOf } from '../src/shared/task-report.ts'
import { modelValue } from '../src/shared/model-value.ts'
import { setLocale } from '../src/shared/i18n/locale.ts'
import { transaction } from '../src/backend/app-db.ts'
import { decodeAgentEvent } from '../src/renderer/agent-event-decoder.ts'
import { initialState, reduce } from '../src/renderer/state.ts'
import { keepingInput } from '../src/renderer/view/dom.ts'
import { renderTasksPage } from '../src/renderer/view/tasks-page.ts'
import { taskCard, taskCardInputs } from '../src/renderer/view/task-card.ts'
import { renderSchedulesPage } from '../src/renderer/view/schedules-page.ts'
import { reportRecord } from '../src/renderer/view/report-record.ts'
import { displayModelName, expectedBackgroundModel } from '../src/renderer/view/session-model.ts'
import { providerForm } from '../src/renderer/view/model-form.ts'
import { initialModels } from '../src/renderer/model-state.ts'

class FakeNode {
  parentElement: FakeElement | null = null
  get nextSibling(): FakeNode | null {
    if (!this.parentElement) return null
    const idx = this.parentElement.children.indexOf(this)
    return idx >= 0 ? this.parentElement.children[idx + 1] ?? null : null
  }
  remove() {
    this.parentElement?.removeChild(this)
  }
}

class FakeText extends FakeNode {
  data: string
  constructor(text: string) {
    super()
    this.data = text
  }
  get textContent() { return this.data }
  set textContent(value: string) { this.data = value }
}

class FakeElement extends FakeNode {
  readonly tagName: string
  className = ''
  id = ''
  name = ''
  type = ''
  value = ''
  checked = false
  disabled = false
  hidden = false
  title = ''
  tabIndex = 0
  scrollTop = 0
  scrollHeight = 400
  clientHeight = 200
  readonly style: Record<string, string> = {}
  readonly dataset: Record<string, string | undefined> = {}
  readonly attributes = new Map<string, string>()
  readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  children: FakeNode[] = []
  private focusedRef: { current: FakeElement | null }

  readonly classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      for (const item of names) set.add(item)
      this.className = [...set].join(' ')
    },
    remove: (...names: string[]) => {
      const drop = new Set(names)
      this.className = this.className.split(/\s+/).filter((item) => item && !drop.has(item)).join(' ')
    },
    toggle: (token: string, force?: boolean) => {
      const has = this.className.split(/\s+/).filter(Boolean).includes(token)
      const next = force ?? !has
      if (next) this.classList.add(token)
      else this.classList.remove(token)
      return next
    },
    contains: (cls: string) => this.className.split(/\s+/).filter(Boolean).includes(cls),
  }

  constructor(tag: string, focusedRef: { current: FakeElement | null }) {
    super()
    this.tagName = tag.toUpperCase()
    this.focusedRef = focusedRef
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null
  }

  get isConnected(): boolean {
    return true
  }

  contains(target: FakeNode | null): boolean {
    let cur: FakeNode | null = target
    while (cur) {
      if (cur === this) return true
      cur = cur.parentElement
    }
    return false
  }

  get elements() {
    return {
      namedItem: (target: string): FakeElement | null => {
        const walk = (el: FakeElement): FakeElement | null => {
          for (const child of el.children) {
            if (!(child instanceof FakeElement)) continue
            if (child.name === target || child.id === target) return child
            const nested = walk(child)
            if (nested) return nested
          }
          return null
        }
        return walk(this)
      },
    }
  }

  get textContent(): string {
    return this.children.map((child) => (child instanceof FakeText ? child.data : (child as FakeElement).textContent)).join('')
  }

  set textContent(text: string) {
    this.replaceChildren(...(text ? [new FakeText(text)] : []))
  }

  setAttribute(attr: string, val: string) {
    const str = String(val)
    this.attributes.set(attr, str)
    if (attr === 'class') this.className = str
    else if (attr === 'id') this.id = str
    else if (attr === 'name') this.name = str
    else if (attr === 'type') this.type = str
    else if (attr === 'title') this.title = str
    else if (attr === 'value') this.value = str
    else if (attr.startsWith('data-')) {
      const camel = attr.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = str
    }
  }

  getAttribute(attr: string): string | null {
    if (attr === 'class') return this.className || null
    if (attr === 'id') return this.id || null
    if (attr === 'name') return this.name || null
    if (attr.startsWith('data-')) {
      const camel = attr.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      if (this.dataset[camel] !== undefined) return this.dataset[camel]!
    }
    return this.attributes.get(attr) ?? null
  }

  removeAttribute(attr: string) {
    this.attributes.delete(attr)
    if (attr.startsWith('data-')) {
      const camel = attr.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      delete this.dataset[camel]
    }
  }

  addEventListener(event: string, fn: (...args: unknown[]) => void) {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
  }

  dispatchEvent(event: string, payload: unknown = {}) {
    for (const fn of this.listeners.get(event) ?? []) fn(payload)
  }

  focus() {
    if (!this.disabled) this.focusedRef.current = this
  }

  private detachFromCurrentParent(node: FakeNode) {
    if (node.parentElement) node.parentElement.removeChild(node)
    node.parentElement = this
  }

  private coerce(node: FakeNode | string): FakeNode {
    const n = typeof node === 'string' ? new FakeText(node) : node
    this.detachFromCurrentParent(n)
    return n
  }

  append(...nodes: Array<FakeNode | string>) {
    for (const raw of nodes) this.children.push(this.coerce(raw))
  }

  appendChild(node: FakeNode) {
    this.append(node)
    return node
  }

  insertBefore(node: FakeNode, ref: FakeNode | null) {
    const coerced = this.coerce(node)
    if (!ref) {
      this.children.push(coerced)
      return coerced
    }
    const idx = this.children.indexOf(ref)
    if (idx < 0) this.children.push(coerced)
    else this.children.splice(idx, 0, coerced)
    return coerced
  }

  before(...nodes: Array<FakeNode | string>) {
    if (!this.parentElement) return
    for (const raw of nodes) this.parentElement.insertBefore(typeof raw === 'string' ? new FakeText(raw) : raw, this)
  }

  after(...nodes: Array<FakeNode | string>) {
    if (!this.parentElement) return
    const idx = this.parentElement.children.indexOf(this)
    const ref = idx >= 0 ? this.parentElement.children[idx + 1] ?? null : null
    for (const raw of nodes) this.parentElement.insertBefore(typeof raw === 'string' ? new FakeText(raw) : raw, ref)
  }

  replaceWith(...nodes: Array<FakeNode | string>) {
    if (!this.parentElement) return
    const parent = this.parentElement
    for (const raw of nodes) parent.insertBefore(typeof raw === 'string' ? new FakeText(raw) : raw, this)
    parent.removeChild(this)
  }

  removeChild(node: FakeNode) {
    const idx = this.children.indexOf(node)
    if (idx >= 0) {
      this.children.splice(idx, 1)
      node.parentElement = null
    }
    return node
  }

  replaceChildren(...nodes: Array<FakeNode | string>) {
    for (const child of this.children) child.parentElement = null
    this.children = []
    this.append(...nodes)
  }

  private matchesSimple(selector: string): boolean {
    let rest = selector.trim()
    const tagMatch = rest.match(/^[a-zA-Z0-9-]+/)
    if (tagMatch) {
      if (this.tagName !== tagMatch[0]!.toUpperCase()) return false
      rest = rest.slice(tagMatch[0]!.length)
    }
    for (const idMatch of rest.matchAll(/#([a-zA-Z0-9_-]+)/g)) {
      if (this.id !== idMatch[1]) return false
    }
    for (const clsMatch of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
      if (!this.classList.contains(clsMatch[1]!)) return false
    }
    for (const attrMatch of rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)) {
      const actual = this.getAttribute(attrMatch[1]!)
      if (attrMatch[2] !== undefined ? actual !== attrMatch[2] : actual === null) return false
    }
    return true
  }

  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
    const found: FakeElement[] = []
    const matchesChain = (el: FakeElement, chain: string[]): boolean => {
      if (!el.matchesSimple(chain[chain.length - 1]!)) return false
      let current: FakeElement | null = el.parentElement
      for (let i = chain.length - 2; i >= 0; i -= 1) {
        while (current && !current.matchesSimple(chain[i]!)) current = current.parentElement
        if (!current) return false
        current = current.parentElement
      }
      return true
    }
    const chains = parts.map((p) => p.split(/\s+/).filter(Boolean))
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (!(child instanceof FakeElement)) continue
        if (chains.some((chain) => matchesChain(child, chain))) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function withFakeDom<T>(fn: (helpers: { createContainer: () => FakeElement }) => T): T {
  const prevDoc = (globalThis as Record<string, unknown>).document
  const prevNode = (globalThis as Record<string, unknown>).Node
  const prevEl = (globalThis as Record<string, unknown>).Element
  const prevHtmlEl = (globalThis as Record<string, unknown>).HTMLElement
  const prevHtmlInput = (globalThis as Record<string, unknown>).HTMLInputElement
  const prevHtmlBtn = (globalThis as Record<string, unknown>).HTMLButtonElement
  const prevImage = (globalThis as Record<string, unknown>).Image
  const prevCss = (globalThis as Record<string, unknown>).CSS
  ;(globalThis as Record<string, unknown>).requestAnimationFrame ??= () => 1
  ;(globalThis as Record<string, unknown>).cancelAnimationFrame ??= () => {}
  const focusedRef: { current: FakeElement | null } = { current: null }
  ;(globalThis as Record<string, unknown>).document = {
    documentElement: { dataset: { platform: 'darwin' } },
    get activeElement() { return focusedRef.current },
    createElement: (tag: string) => new FakeElement(tag, focusedRef),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag, focusedRef),
    createTextNode: (text: string) => new FakeText(text),
  }
  ;(globalThis as Record<string, unknown>).Node = FakeNode
  ;(globalThis as Record<string, unknown>).Element = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLElement = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLInputElement = FakeElement
  ;(globalThis as Record<string, unknown>).HTMLButtonElement = FakeElement
  ;(globalThis as Record<string, unknown>).Image = class FakeImage { src = '' }
  ;(globalThis as Record<string, unknown>).CSS = { escape: (s: string) => s }
  try {
    return fn({ createContainer: () => new FakeElement('div', focusedRef) })
  } finally {
    ;(globalThis as Record<string, unknown>).document = prevDoc
    ;(globalThis as Record<string, unknown>).Node = prevNode
    ;(globalThis as Record<string, unknown>).Element = prevEl
    ;(globalThis as Record<string, unknown>).HTMLElement = prevHtmlEl
    ;(globalThis as Record<string, unknown>).HTMLInputElement = prevHtmlInput
    ;(globalThis as Record<string, unknown>).HTMLButtonElement = prevHtmlBtn
    ;(globalThis as Record<string, unknown>).Image = prevImage
    ;(globalThis as Record<string, unknown>).CSS = prevCss
  }
}

test('background task captures assigned and upgraded models, persists across restart, and updates tasks-page & task-card badges in place', async (t) => {
  setLocale('zh-CN')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-model-task-'))
  const db = openIndependentHistory({ file: path.join(dir, 'history.db') })
  t.after(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const main = db.save(db.create({ sessionId: 'fg-1', cwd: '/work' }), [{ role: 'user', text: '整理仓库架构' }])

  let stored: StoredTask[] = []
  const queuedReports: ReportPayload[] = []
  const pushes: TaskPush[] = []
  let seq = 0

  const makeRuntime = () => createTaskRuntime({
    db,
    store: {
      list: () => stored,
      add: (entry) => { stored = [...stored.filter((item) => item.id !== entry.id), entry] },
      remove: (id) => { stored = stored.filter((item) => item.id !== id) },
    },
    effects: {
      queue: (_kind, _key, payload) => { queuedReports.push(payload as ReportPayload) },
      cancel: () => {},
      cancelStarting: () => {},
    },
    current: () => main,
    agentInfo: () => ({ mode: 'live', model: 'kimi-k2.5' }),
    newRunId: () => `run-${++seq}`,
    publish: (push) => { pushes.push(push) },
    agent: {
      startTask: async () => ({ ok: true, taskId: 'task-1' }),
      promptTask: () => {},
      steerTask: async () => ({ ok: true }),
      resumeTask: async () => ({ ok: true }),
      cancelTask: async () => {},
      closeTask: async () => {},
    },
  })

  const runtime = makeRuntime()
  await runtime.agent.start('扫描依赖并生成架构报告')

  // Feed pushes through decodeAgentEvent -> reduce -> renderTasksPage to verify live fast-path updates.
  let state = {
    ...initialState,
    info: {
      ...initialState.info,
      sessionId: 'fg-1',
      model: 'kimi-k2.5',
      modelValue: modelValue({ provider: 'p1', model: 'kimi-k2.5' }),
      models: [
        { value: modelValue({ provider: 'p1', model: 'kimi-k2.5' }), name: 'kimi-k2.5', group: 'Gateway' },
        { value: modelValue({ provider: 'p1', model: 'glm-5' }), name: 'glm-5', group: 'Gateway' },
        { value: modelValue({ provider: 'p1', model: 'glm-4.6v' }), name: 'glm-4.6v', group: 'Gateway', image: true },
      ],
    },
  } as State
  const applyPushes = () => {
    while (pushes.length > 0) {
      const next = pushes.shift()!
      const decoded = decodeAgentEvent(next)
      assert.ok(decoded, `expected push ${next.type} to pass decodeAgentEvent`)
      if (decoded.type === 'task_snapshot') state = reduce(state, { type: 'task_snapshot', snapshot: decoded.snapshot })
      else if (decoded.type === 'task_update') state = reduce(state, { type: 'task_update', taskId: decoded.taskId, runId: decoded.runId, seq: decoded.taskSeq, update: decoded.update, at: 2000 })
      else if (decoded.type === 'task_end') state = reduce(state, { type: 'task_end', taskId: decoded.taskId, runId: decoded.runId, seq: decoded.taskSeq, stopReason: decoded.stopReason, message: decoded.message, at: 3000 })
    }
  }

  applyPushes()
  state = reduce(state, { type: 'tasks_page_open', taskId: 'task-1' })

  withFakeDom(({ createContainer }) => {
    const handlers = new Proxy({}, { get: () => () => {} }) as unknown as Handlers
    const pageContainer = createContainer()

    // Initial render before task_model arrives: no badge fabricated yet.
    renderTasksPage(pageContainer as unknown as HTMLElement, state, handlers, 1500)
    const initialMain = pageContainer.querySelector('.tp-main')
    assert.ok(initialMain)
    assert.equal(pageContainer.querySelector('.tp-head .session-model'), null)

    // 1. Background router assigns priority peer `glm-5` via task_model.
    runtime.dsh.receive({ type: 'task_model', taskId: 'task-1', model: 'glm-5', provider: 'p1' })
    applyPushes()
    assert.equal(state.tasks.list[0]?.model, 'glm-5')

    renderTasksPage(pageContainer as unknown as HTMLElement, state, handlers, 1600)
    assert.equal(pageContainer.querySelector('.tp-main'), initialMain, 'updates existing .tp-main via fast-path')
    const assignedBadge = pageContainer.querySelector('.tp-head .session-model')
    assert.ok(assignedBadge, 'prominent .session-model badge mounted on fast-path')
    assert.equal(assignedBadge.getAttribute('data-live'), 'true')
    assert.match(assignedBadge.textContent, /模型glm-5/)
    assert.equal(pageContainer.querySelector('.tp-row .session-model-tag')?.textContent, 'glm-5')

    // 2. Mid-run read_image auto-upgrades the session to `glm-4.6v` via viva_model_call.
    runtime.dsh.receive({
      type: 'task_update',
      taskId: 'task-1',
      update: {
        sessionUpdate: 'viva_model_call',
        call: {
          sessionId: '11111111-2222-3333-4444-555555555555',
          turn: 1,
          step: 2,
          at: 2000,
          status: 'completed',
          provider: 'p1',
          model: 'glm-4.6v',
          attempts: 1,
          inputTokens: 500,
          outputTokens: 120,
          durationMs: 300,
        },
      },
    })
    runtime.dsh.receive({
      type: 'task_update',
      taskId: 'task-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '架构报告已生成。' } },
    })
    applyPushes()
    assert.equal(state.tasks.list[0]?.model, 'glm-4.6v')

    renderTasksPage(pageContainer as unknown as HTMLElement, state, handlers, 2100)
    assert.match(pageContainer.querySelector('.tp-head .session-model')?.textContent ?? '', /模型glm-4\.6v/)
    assert.equal(pageContainer.querySelector('.tp-row .session-model-tag')?.textContent, 'glm-4.6v')

    // Inline conversation task card shows model tag without polluting .task-line-text.
    const cardBeforeInputs = taskCardInputs(state.tasks.list[0]!, 2100)
    const cardNode = taskCard(state.tasks.list[0]!, handlers, 2100) as unknown as FakeElement
    assert.equal(cardNode.querySelector('.session-model-tag')?.textContent, 'glm-4.6v')
    assert.notDeepEqual(cardBeforeInputs, taskCardInputs({ ...state.tasks.list[0]!, model: 'glm-5' }, 2100))

    // 3. Task finishes: model is persisted in StoredTask, ReportPayload, and reportRecord DOM.
    runtime.dsh.receive({ type: 'task_end', taskId: 'task-1', stopReason: 'end_turn' })
    applyPushes()
    renderTasksPage(pageContainer as unknown as HTMLElement, state, handlers, 3100)
    assert.equal(pageContainer.querySelector('.tp-head .session-model')?.getAttribute('data-live'), 'false')
    assert.equal(stored[0]?.model, 'glm-4.6v')
    assert.equal(queuedReports[0]?.model, 'glm-4.6v')

    const noteText = recordedNote(queuedReports[0]!)
    assert.match(noteText, /模型：glm-4\.6v/)
    const parsedRecord = reportRecordOf(noteText)
    assert.equal(parsedRecord?.tasks[0]?.model, 'glm-4.6v')
    const deliveredEl = reportRecord({ reportId: 'r-1', at: 3100, text: noteText, after: 1 }, handlers) as unknown as FakeElement
    assert.equal(deliveredEl.querySelector('.delivered-row .session-model-tag')?.textContent, 'glm-4.6v')
  })

  // 4. Relaunch restores persisted model; starting Run 2 on a newly assigned model is not overwritten by Run 1's timeline.
  pushes.length = 0
  const relaunched = makeRuntime()
  const finishedList = relaunched.window.finished()
  assert.equal(finishedList[0]?.task.model, 'glm-4.6v')
  state = reduce(initialState as State, { type: 'tasks_restored', list: finishedList })
  assert.equal(state.tasks.list[0]?.model, 'glm-4.6v')

  pushes.length = 0
  await relaunched.agent.message('task-1', '补充性能章节')
  relaunched.dsh.receive({ type: 'task_model', taskId: 'task-1', model: 'glm-5', provider: 'p1' })
  applyPushes()
  assert.equal(state.tasks.list[0]?.model, 'glm-5', 'new run snapshot model wins over previous run model')
})

test('scheduled sessions track live runningModel, persist lastModel across restarts, and display prominent badges on schedules-page & report-record', async () => {
  setLocale('zh-CN')
  const db = new DatabaseSync(':memory:')
  let now = Date.parse('2026-11-06T10:00:00+08:00')

  // 1. UnattendedRuns captures model from task_model and viva_model_call and streams onModel live.
  let runPromptHandler: ((taskId: string) => void) | null = null
  const mockUnattendedAgent = {
    startUnattendedTask: async () => ({ ok: true, taskId: 'unattended-1' }),
    promptTask: (taskId: string) => { runPromptHandler?.(taskId) },
    closeTask: () => {},
  }
  const unattended = createUnattendedRuns({
    agent: () => mockUnattendedAgent,
  })

  const liveModels: string[] = []
  runPromptHandler = (taskId) => {
    unattended.receive({ type: 'task_model', taskId, model: 'glm-5' })
    unattended.receive({
      type: 'task_update',
      taskId,
      update: {
        sessionUpdate: 'viva_model_call',
        call: { sessionId: taskId, turn: 1, step: 1, at: now, status: 'completed', provider: 'p1', model: 'qwen3-coder', attempts: 1, inputTokens: 100, outputTokens: 50, durationMs: 200 },
      },
    })
    unattended.receive({
      type: 'task_update',
      taskId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '早报整理完毕。' } },
    })
    unattended.receive({ type: 'task_end', taskId, stopReason: 'end_turn' })
  }
  const directResult = await unattended.run('生成早报', '/work', { onModel: (m) => liveModels.push(m) })
  assert.deepEqual(liveModels, ['glm-5', 'qwen3-coder'])
  assert.deepEqual(directResult, { ok: true, text: '早报整理完毕。', model: 'qwen3-coder' })

  // 2. ScheduleRuns + Schedules + renderSchedulesPage lifecycle: Pool model -> Running -> Last run (plus retry cleanup).
  let finishRun: ((res: { ok: true, text: string, model?: string }) => void) | null = null
  let notifyModel: ((model: string) => void) | null = null
  const delivered: DeliveredScheduleRun[] = []
  let runningModelLookup: (id: string) => string | null = () => null
  let changes = 0
  let failDeliveryOnce = true

  const schedules = createSchedules({
    db,
    emit: () => {},
    changed: () => { changes++ },
    runningModelOf: (id) => runningModelLookup(id),
    now: () => now,
    newId: () => 'p1',
  })
  const runner = createScheduleRuns({
    db,
    apply: (kind, _data, write) => {
      if (kind === 'schedule.ran' && failDeliveryOnce) {
        failDeliveryOnce = false
        throw new Error('database is locked')
      }
      return { value: transaction(db, write) }
    },
    store: schedules.store,
    run: (_prompt, _cwd, options) => new Promise((resolve) => {
      notifyModel = options?.onModel ?? null
      finishRun = resolve
    }),
    keep: (item) => { delivered.push(item) },
    delivered: () => {},
    changed: () => { changes++ },
    now: () => now,
    later: () => 0,
    cancel: () => {},
  })
  runningModelLookup = runner.runningModelOf

  schedules.act({
    op: 'schedule_create',
    title: '每日晨报',
    prompt: '汇总昨日提交',
    rule: { kind: 'daily', daily: { time: '11:00:00', time_zone: 'Asia/Shanghai' } },
  }, 'c1', '/work')
  const created = await schedules.accept('p1')
  assert.equal('lastModel' in created, false, 'omits lastModel before first execution for backward compatibility')

  withFakeDom(({ createContainer }) => {
    const handlers = new Proxy({}, { get: () => () => {} }) as unknown as Handlers
    const container = createContainer()
    const baseInfo = {
      ...initialState.info,
      model: 'kimi-k2.5',
      modelValue: modelValue({ provider: 'p1', model: 'kimi-k2.5' }),
      models: [
        { value: modelValue({ provider: 'p1', model: 'kimi-k2.5' }), name: 'kimi-k2.5', group: 'Gateway' },
        { value: modelValue({ provider: 'p1', model: 'glm-5' }), name: 'glm-5', group: 'Gateway' },
        { value: modelValue({ provider: 'p1', model: 'vendor-b/qwen3-coder' }), name: 'vendor-b/qwen3-coder', group: 'Gateway' },
      ],
    }
    assert.equal(expectedBackgroundModel(baseInfo), 'glm-5', 'decodes JSON [provider, model] picker values to select priority peer')
    assert.equal(displayModelName('vendor-a/qwen3-coder', baseInfo), 'vendor-a/qwen3-coder', 'preserves slash namespaces in raw model IDs')

    // Stage A: Before first run, displays highest-priority background pool peer (`glm-5`, avoiding foreground `kimi-k2.5`).
    let viewState = reduce(initialState as State, { type: 'schedules_open', id: created.id })
    viewState = { ...reduce(viewState, { type: 'schedules_loaded', schedules: schedules.list() }), info: baseInfo }
    renderSchedulesPage(container as unknown as HTMLElement, viewState, handlers, now)

    const initialRow = container.querySelector('.fu-row')
    assert.ok(initialRow)
    assert.equal(initialRow.querySelector('.tp-name')?.textContent, '每日晨报')
    assert.equal(initialRow.querySelector('.session-model-tag')?.textContent, 'glm-5')
    const scheduledBadge = container.querySelector('.tp-head .session-model')
    assert.ok(scheduledBadge)
    assert.equal(scheduledBadge.getAttribute('data-live'), 'false')
    assert.match(scheduledBadge.textContent, /调度模型glm-5/)

    // Stage B: Due & actively executing -> runningModel lights up live.
    now = Date.parse('2026-11-06T11:00:01+08:00')
    runner.wake()
    notifyModel?.('glm-5')
    viewState = { ...reduce(viewState, { type: 'schedules_loaded', schedules: schedules.list() }), info: baseInfo }
    renderSchedulesPage(container as unknown as HTMLElement, viewState, handlers, now)

    assert.equal(container.querySelector('.fu-row'), initialRow, 'retains sidebar row element in place')
    const runningBadge = container.querySelector('.tp-head .session-model')
    assert.equal(runningBadge?.getAttribute('data-live'), 'true')
    assert.match(runningBadge?.textContent ?? '', /正在运行glm-5/)

    return { container, handlers, baseInfo, viewState, initialRow }
  })

  // Stage C1: First delivery write throws (`database is locked`) -> runningModel is cleared and changed() fires immediately!
  const changesBeforeFail = changes
  finishRun!({ ok: true, text: '昨日共 6 个提交。', model: 'vendor-b/qwen3-coder' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(runner.runningModelOf(created.id), null, 'clears runningModel when schedule.ran save fails')
  assert.ok(changes > changesBeforeFail, 'notifies renderer when clearing runningModel on save failure')

  // Stage C2: Retry after hold window commits cached outcome -> persists namespaced lastModel in SQLite and delivers report.
  now += 60_000
  runner.wake()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(delivered[0]?.model, 'vendor-b/qwen3-coder')
  const reopenedStore = openScheduleStore({ db, now: () => now })
  assert.equal(reopenedStore.get(created.id)?.lastModel, 'vendor-b/qwen3-coder', 'persists last_model across store reopen')
  assert.equal(schedules.list()[0]?.lastModel, 'vendor-b/qwen3-coder')
  assert.equal(schedules.list()[0]?.runningModel, undefined)

  withFakeDom(({ createContainer }) => {
    const handlers = new Proxy({}, { get: () => () => {} }) as unknown as Handlers
    const container = createContainer()
    let viewState = reduce(initialState as State, { type: 'schedules_open', id: created.id })
    viewState = reduce(viewState, { type: 'schedules_loaded', schedules: schedules.list() })
    renderSchedulesPage(container as unknown as HTMLElement, viewState, handlers, now)

    const lastBadge = container.querySelector('.tp-head .session-model')
    assert.equal(lastBadge?.getAttribute('data-live'), 'false')
    assert.match(lastBadge?.textContent ?? '', /上次使用vendor-b\/qwen3-coder/)
    assert.equal(container.querySelector('.fu-row .session-model-tag')?.textContent, 'vendor-b/qwen3-coder')

    // Delivered schedule report record also shows the full namespaced model pill.
    const scheduleNote = recordedNote({
      taskId: `schedule:${created.id}`,
      runId: delivered[0]!.key,
      title: delivered[0]!.title,
      status: 'done',
      model: delivered[0]!.model,
      host: 'c1',
      output: delivered[0]!.body,
      token: 't'.repeat(32),
    })
    const scheduleRecordEl = reportRecord({ reportId: 'sr-1', at: now, text: scheduleNote, after: 0 }, handlers) as unknown as FakeElement
    assert.equal(scheduleRecordEl.querySelector('.delivered-row .session-model-tag')?.textContent, 'vendor-b/qwen3-coder')
  })

  runner.close()
  db.close()
})

test('providerForm renders stacked narrow field labels and syncs reorder button aria-labels on typing and keepingInput rebuilds', () => {
  setLocale('zh-CN')
  withFakeDom(({ createContainer }) => {
    const handlers = new Proxy({}, { get: () => () => {} }) as unknown as Handlers
    const modelsState = {
      ...initialModels,
      protocols: { 'openai-completions': 'OpenAI 兼容' },
      defaults: { contextWindow: 262144, maxTokens: 32768 },
    }
    const draft = {
      editing: null,
      version: 1,
      nextKey: 3,
      rows: [
        { key: 1, id: 'kimi-k2.5' },
        { key: 2, id: '' },
      ],
      discovery: { busy: false, error: '', found: null, query: '', picked: [] },
    }
    const container = createContainer()
    container.replaceChildren(providerForm(modelsState as unknown as State['models'], draft, null, handlers) as unknown as FakeElement)

    const fieldLabels = container.querySelectorAll('.model-field-label').map((el) => el.textContent)
    assert.deepEqual(fieldLabels, ['上下文长度', '最大输出', '上下文长度', '最大输出'])

    const secondIdInput = container.querySelector('form')!.elements.namedItem('model-id-2')!
    const upR2 = container.querySelector('[data-focus-key="model-up-2"]')!
    assert.match(upR2.getAttribute('aria-label') ?? '', /#2/)

    secondIdInput.value = 'qwen3-coder'
    secondIdInput.dispatchEvent('input')
    assert.match(upR2.getAttribute('aria-label') ?? '', /qwen3-coder/)

    // Simulate adding a third row (draft still has row 2's id as '' in state, restored by keepingInput).
    const draftWithAddedRow = {
      ...draft,
      nextKey: 4,
      rows: [...draft.rows, { key: 3, id: '' }],
    }
    keepingInput(container as unknown as HTMLElement, () => {
      container.replaceChildren(providerForm(modelsState as unknown as State['models'], draftWithAddedRow, null, handlers) as unknown as FakeElement)
    })
    assert.equal(container.querySelector('form')!.elements.namedItem('model-id-2')?.value, 'qwen3-coder')
    assert.match(container.querySelector('[data-focus-key="model-up-2"]')?.getAttribute('aria-label') ?? '', /qwen3-coder/,
      'rebuilds reorder button aria-label from keepingInput-restored value')
  })
})

test('long model IDs keep dedicated sidebar lines, stacked detail headers, and full tooltips across task and schedule views', () => {
  setLocale('zh-CN')
  const longModel = 'maas-deepseek-v4.1-flash-baidu-codeagent'
  withFakeDom(({ createContainer }) => {
    const handlers = new Proxy({}, { get: () => () => {} }) as unknown as Handlers
    const pageContainer = createContainer()
    const task: BackgroundTask = {
      id: 'task-long',
      segmentId: 'seg-long',
      title: '超长模型名称的后台调研任务',
      words: '调研代码',
      status: 'running',
      model: longModel,
      startedAt: 1000,
      updatedAt: 2000,
      endedAt: null,
      now: '读取文件',
      permission: null,
      question: null,
      view: {
        messages: [{ id: 'm1', role: 'user', text: '调研代码', shown: 4, open: false, receipt: null }],
        thoughts: [], tools: {}, modelCalls: {}, timeline: [],
        permission: null, question: null, secret: null,
        turn: { startedAt: 1000, tools: 0, thoughts: 0 },
        phase: 'working', usage: null, stopUnconfirmed: false, stoppedReplayLost: false,
        lastReceipt: null, doneNotice: 'fresh', completedTurn: null, error: null,
      },
    }
    let state: State = {
      ...(initialState as State),
      tasks: {
        ...initialState.tasks,
        list: [task],
        page: { open: true, selected: task.id, steps: false, allSteps: false },
      },
    }

    renderTasksPage(pageContainer as unknown as HTMLElement, state, handlers, 62_000)

    const taskRow = pageContainer.querySelector('.tp-row')!
    const taskRowMeta = taskRow.querySelector('.tp-meta')!
    const taskRowStanding = taskRowMeta.querySelector('.tp-standing')!
    const taskRowTag = taskRow.querySelector('.session-model-tag')!
    assert.equal(taskRowMeta.querySelector('.session-model-tag'), null, 'sidebar model tag sits on its own row outside .tp-meta')
    assert.equal(taskRowTag.parentElement, taskRow)
    assert.equal(taskRowTag.textContent, longModel)
    assert.equal(taskRowTag.title, `模型: ${longModel}`)
    assert.equal(taskRowStanding.textContent, '在后台 · 1 分钟')
    assert.doesNotMatch(taskRowStanding.textContent, /读取文件/, 'sidebar task row omits volatile current step')

    // Inline conversation task card omits volatile current step so model tag and elapsed time stay readable.
    const inlineCard = taskCard(task, handlers, 62_000) as unknown as FakeElement
    assert.equal(inlineCard.querySelector('.task-line-text')?.textContent, '已 1 分钟')
    assert.deepEqual(
      taskCardInputs(task, 62_000),
      taskCardInputs({ ...task, now: '运行测试' }, 62_000),
      'tool-step churn does not invalidate inline task card node',
    )

    const head = pageContainer.querySelector('.tp-head')!
    assert.ok(head.classList.contains('tp-head-stacked'))
    assert.ok(head.querySelector('.tp-head-top .tp-title'))
    assert.ok(head.querySelector('.tp-head-top .tp-acts'))
    const headMeta = head.querySelector('.tp-head-meta')!
    const headBadge = headMeta.querySelector('.session-model')!
    assert.equal(headBadge.title, `模型 · ${longModel}`)
    assert.equal(headBadge.querySelector('.session-model-name')?.textContent, longModel)
    assert.match(headMeta.querySelector('.tp-status .tp-status-text')?.textContent ?? '', /读取文件/)

    // Fast-path status + model update preserves the stacked header structure.
    const upgradedModel = 'maas-deepseek-v4.1-pro-baidu-codeagent'
    state = {
      ...state,
      tasks: {
        ...state.tasks,
        list: [{ ...task, status: 'done', endedAt: 120_000, model: upgradedModel, now: null }],
      },
    }
    renderTasksPage(pageContainer as unknown as HTMLElement, state, handlers, 125_000)
    assert.equal(pageContainer.querySelector('.tp-head .tp-head-meta .session-model-name')?.textContent, upgradedModel)
    assert.equal(pageContainer.querySelector('.tp-head .tp-head-meta .session-model')?.getAttribute('data-live'), 'false')
    assert.ok(pageContainer.querySelector('.tp-head .tp-head-meta .tp-status .tp-status-text'))

    // Scheduled sessions follow the same dedicated sidebar tag row and stacked copy header.
    const scheduleContainer = createContainer()
    const scheduleState = reduce(
      reduce(initialState as State, { type: 'schedules_open', id: 'sched-long' }),
      {
        type: 'schedules_loaded',
        schedules: [{
          id: 'sched-long',
          title: '每日巡检任务',
          prompt: '巡检状态',
          kind: 'daily',
          status: 'active',
          nextAt: '2026-11-07T09:00:00.000Z',
          runningModel: longModel,
        }],
      },
    )
    renderSchedulesPage(scheduleContainer as unknown as HTMLElement, scheduleState, handlers, Date.parse('2026-11-06T10:00:00Z'))
    const fuRow = scheduleContainer.querySelector('.fu-row')!
    const fuMeta = fuRow.querySelector('.tp-meta')!
    assert.equal(fuMeta.querySelector('.session-model-tag'), null, 'schedule sidebar tag sits outside .tp-meta')
    assert.ok(fuMeta.querySelector('.tp-standing'))
    assert.equal(fuRow.querySelector('.session-model-tag')?.parentElement, fuRow)
    assert.equal(fuRow.querySelector('.session-model-tag')?.title, `正在运行: ${longModel}`)
    assert.ok(scheduleContainer.querySelector('.tp-head.fu-head .tp-head-copy .tp-title'))
    assert.equal(scheduleContainer.querySelector('.tp-head.fu-head .tp-head-meta .session-model-name')?.textContent, longModel)
    assert.ok(scheduleContainer.querySelector('.tp-head.fu-head .tp-head-meta .tp-status .tp-status-text'))
  })
})
