import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeUpdate } from '../src/renderer/agent-event-decoder.ts'
import { initialState, reduce, trimConversationWindow } from '../src/renderer/state.ts'
import { historyMessages, traceItemByKey, traceItems } from '../src/renderer/selectors.ts'
import { createTraceActions } from '../src/renderer/trace-actions.ts'
import { renderExecution } from '../src/renderer/view/execution.ts'
import { renderTasksPage } from '../src/renderer/view/tasks-page.ts'
import {
  contentText,
  renderTraceDetail,
  TRACE_MESSAGE_WINDOW,
  TRACE_RAW_PREVIEW_CHARS,
  TRACE_TEXT_PREVIEW_CHARS,
} from '../src/renderer/view/trace-detail.ts'
import { modelCallId, type ModelCallDetail, type ModelCallSummary } from '../src/shared/trace.ts'

const call: ModelCallSummary = {
  sessionId: '11111111-2222-3333-4444-555555555555', turn: 1, step: 1, at: 1000, status: 'running',
  provider: 'deepseek', model: 'deepseek-v4', attempts: 1, inputTokens: null, outputTokens: null, durationMs: null,
}
const update = { sessionUpdate: 'viva_model_call' as const, call }

test('model call events are validated and retries update one timeline node', () => {
  assert.deepEqual(decodeUpdate(update), update)
  assert.equal(decodeUpdate({ ...update, call: { ...call, attempts: -1 } }), null)
  let state = reduce(initialState, { type: 'acp_update', update, at: 1000 })
  state = reduce(state, { type: 'acp_update', at: 1400, update: { sessionUpdate: 'viva_model_call',
    call: { ...call, status: 'completed', attempts: 2, inputTokens: 1200, outputTokens: 90, durationMs: 400 } } })

  assert.deepEqual(state.timeline.map(item => item.kind), ['model'])
  assert.equal(state.modelCalls[modelCallId(call)].attempts, 2)
  assert.deepEqual(traceItems(state).map(item => [item.title, item.detail, item.tone]), [['模型调用', 'deepseek-v4 · 输入 1200 · 输出 90', 'done']])
})

test('opening a model detail loads its request once and keeps stale responses out of a newer detail', async () => {
  let state: State = { ...initialState, conversationId: 'conversation', modelCalls: { [modelCallId(call)]: call },
    timeline: [{ kind: 'model', ref: modelCallId(call), at: call.at }] }
  const detail: ModelCallDetail = { call: { ...call, status: 'completed' }, request: { provider: 'deepseek', model: 'v4', config: {}, messages: [], tools: [] } }
  let resolve: ((value: ModelCallDetail) => void) | undefined
  let reads = 0
  const actions = createTraceActions({
    api: { loadModelRequest: () => { reads++; return new Promise<ModelCallDetail>(done => { resolve = done }) } },
    getState: () => state,
    dispatch: action => { state = reduce(state, action) },
    errorMessage: String,
    showToast: () => {},
  })
  const item = traceItems(state)[0]
  const opening = actions.open(item)
  assert.equal(state.traceDetail?.loading, true)
  assert.equal(state.traceDetail?.key, item.key)
  resolve!(detail)
  await opening
  assert.equal(state.traceDetail?.request, detail)
  assert.equal(state.traceDetail?.loading, false)
  assert.equal(reads, 1)
  const previous = actions.open(item)
  state = reduce(state, { type: 'trace_invalidated', currentSession: true })
  assert.equal(state.traceDetail, null)
  // The same item can be reopened from a later restored session before the old IPC resolves.
  state = reduce(state, { type: 'trace_detail_open', key: item.key, conversationId: 'conversation', loading: true })
  resolve!(detail)
  await previous
  assert.equal(state.traceDetail?.loading, true)
  assert.equal(state.traceDetail?.request, null)
})

test('copy uses the complete detail text and reports success', async () => {
  let copied = '', notice = ''
  const actions = createTraceActions({
    api: { loadModelRequest: async () => null },
    getState: () => initialState,
    dispatch: () => {}, errorMessage: String, showToast: text => { notice = text },
    copyText: async text => { copied = text },
  })
  await actions.copy('完整提示词')
  assert.equal(copied, '完整提示词')
  assert.equal(notice, '已复制完整内容')
})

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
  textContent: string
  constructor(text: string) {
    super()
    this.textContent = text
  }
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
  scrollTop = 0
  scrollHeight = 400
  clientHeight = 200
  onclick: (() => void) | null = null
  readonly dataset: Record<string, string | undefined> = {}
  readonly attributes = new Map<string, string>()
  readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  children: FakeNode[] = []
  private readonly focusedRef: { current: FakeElement | null, count: number }

  readonly classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      for (const item of names) set.add(item)
      this.className = [...set].join(' ')
    },
    remove: (...names: string[]) => {
      const drop = new Set(names)
      this.className = this.className.split(/\s+/).filter(item => item && !drop.has(item)).join(' ')
    },
    contains: (token: string) => this.className.split(/\s+/).includes(token),
  }

  constructor(tag: string, focusedRef: { current: FakeElement | null, count: number }) {
    super()
    this.tagName = tag.toUpperCase()
    this.focusedRef = focusedRef
  }

  get isConnected(): boolean {
    return true
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null
  }

  get textContent(): string {
    return this.children
      .map(child => (child instanceof FakeText ? child.textContent : (child as FakeElement).textContent))
      .join('')
  }

  set textContent(text: string) {
    for (const child of this.children) child.parentElement = null
    this.children = text ? [Object.assign(new FakeText(text), { parentElement: this })] : []
  }

  setAttribute(key: string, val: string) {
    this.attributes.set(key, val)
    if (key === 'class') this.className = val
    if (key === 'id') this.id = val
    if (key === 'name') this.name = val
    if (key === 'type') this.type = val
    if (key === 'hidden') this.hidden = true
    if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = val
    }
  }

  getAttribute(key: string): string | null {
    return this.attributes.get(key) ?? null
  }

  addEventListener(event: string, fn: (...args: unknown[]) => void) {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
  }

  click() {
    this.onclick?.()
    for (const fn of this.listeners.get('click') ?? []) fn({ currentTarget: this })
  }

  focus() {
    this.focusedRef.current = this
    this.focusedRef.count += 1
  }

  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      node.remove()
      node.parentElement = this
      this.children.push(node)
    }
  }

  insertBefore(node: FakeNode, ref: FakeNode | null) {
    node.remove()
    node.parentElement = this
    if (!ref) {
      this.children.push(node)
      return node
    }
    const idx = this.children.indexOf(ref)
    if (idx === -1) this.children.push(node)
    else this.children.splice(idx, 0, node)
    return node
  }

  removeChild(node: FakeNode) {
    const idx = this.children.indexOf(node)
    if (idx !== -1) this.children.splice(idx, 1)
    node.parentElement = null
    return node
  }

  replaceChildren(...nodes: FakeNode[]) {
    for (const child of this.children) child.parentElement = null
    this.children = []
    this.append(...nodes)
  }

  replaceWith(...nodes: FakeNode[]) {
    const parent = this.parentElement
    if (!parent) return
    const idx = parent.children.indexOf(this)
    if (idx === -1) return
    this.parentElement = null
    for (const node of nodes) {
      node.remove()
      node.parentElement = parent
    }
    parent.children.splice(idx, 1, ...nodes)
  }

  after(...nodes: FakeNode[]) {
    const parent = this.parentElement
    if (!parent) return
    const idx = parent.children.indexOf(this)
    if (idx === -1) return
    for (const node of nodes) {
      node.remove()
      node.parentElement = parent
    }
    parent.children.splice(idx + 1, 0, ...nodes)
  }

  contains(target: FakeNode | null): boolean {
    if (!target) return false
    if (target === this) return true
    return this.children.some(child => child instanceof FakeElement && child.contains(target))
  }

  private matchesAtom(atom: string): boolean {
    let rest = atom.trim()
    if (!rest) return false
    const tagMatch = /^[a-z0-9]+/i.exec(rest)
    if (tagMatch) {
      if (this.tagName !== tagMatch[0].toUpperCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    while (rest.length > 0) {
      if (rest.startsWith('#')) {
        const m = /^#([a-z0-9_-]+)/i.exec(rest)
        if (!m || this.id !== m[1]) return false
        rest = rest.slice(m[0].length)
      } else if (rest.startsWith('.')) {
        const m = /^\.([a-z0-9_-]+)/i.exec(rest)
        if (!m || !this.classList.contains(m[1]!)) return false
        rest = rest.slice(m[0].length)
      } else if (rest.startsWith('[')) {
        const m = /^\[([a-z0-9_-]+)(?:(\^=|=)"([^"]*)")?\]/i.exec(rest)
        if (!m) return false
        const attr = m[1]!
        const op = m[2]
        const expected = m[3] ?? ''
        const actual = attr.startsWith('data-')
          ? (this.getAttribute(attr) ?? this.dataset[attr.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] ?? null)
          : this.getAttribute(attr)
        if (actual === null) return false
        if (op === '=' && actual !== expected) return false
        if (op === '^=' && !actual.startsWith(expected)) return false
        rest = rest.slice(m[0].length)
      } else {
        return false
      }
    }
    return true
  }

  private matchesChain(selector: string, scope: FakeElement): boolean {
    const normalized = selector.trim().replace(/^:scope\s*>\s*/, ':scope > ')
    if (normalized.startsWith(':scope > ')) {
      return this.parentElement === scope && this.matchesAtom(normalized.slice(':scope > '.length))
    }
    const directParts = normalized.split(/\s*>\s*/)
    if (directParts.length === 2) {
      return Boolean(this.parentElement && this.parentElement.matchesAtom(directParts[0]!) && this.matchesAtom(directParts[1]!))
    }
    return this.matchesAtom(normalized)
  }

  querySelectorAll(selectorGroup: string): FakeElement[] {
    const selectors = selectorGroup.split(',').map(s => s.trim()).filter(Boolean)
    const out: FakeElement[] = []
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (!(child instanceof FakeElement)) continue
        if (selectors.some(sel => child.matchesChain(sel, this))) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function withFakeDom<T>(run: (env: {
  createElement: (tag: string) => HTMLElement
  focused: () => { current: FakeElement | null, count: number }
  flushFrames: () => void
}) => T): T {
  const g = globalThis as Record<string, unknown>
  const prev = {
    document: g.document,
    Node: g.Node,
    HTMLInputElement: g.HTMLInputElement,
    CSS: g.CSS,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
  }
  const focusedRef: { current: FakeElement | null, count: number } = { current: null, count: 0 }
  let frames: Array<(now: number) => void> = []
  g.document = {
    documentElement: { dataset: { platform: 'darwin' } },
    get activeElement() { return focusedRef.current },
    createElement: (tag: string) => new FakeElement(tag, focusedRef),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag, focusedRef),
    createTextNode: (text: string) => new FakeText(text),
  }
  g.Node = FakeNode
  g.HTMLInputElement = FakeElement
  g.CSS = { escape: (s: string) => s }
  g.requestAnimationFrame = (cb: (now: number) => void) => { frames.push(cb); return frames.length }
  g.cancelAnimationFrame = () => {}
  const flushFrames = () => {
    while (frames.length) {
      const batch = frames
      frames = []
      for (const cb of batch) cb(16)
    }
  }
  try {
    return run({
      createElement: tag => new FakeElement(tag, focusedRef) as unknown as HTMLElement,
      focused: () => focusedRef,
      flushFrames,
    })
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete g[k]
      else g[k] = v
    }
  }
}

test('background task model details resolve from task modelCalls without opening the main drawer', async () => {
  const taskCall: ModelCallSummary = { ...call, sessionId: '22222222-3333-4444-5555-666666666666' }
  const taskCallKey = modelCallId(taskCall)
  const task: BackgroundTask = {
    id: taskCall.sessionId,
    segmentId: 'task-segment-1',
    title: '慢模型分析任务',
    words: '分析仓库',
    status: 'running',
    startedAt: 1000,
    endedAt: null,
    view: {
      ...initialState,
      phase: 'working',
      modelCalls: { [taskCallKey]: taskCall },
      timeline: [{ kind: 'model', ref: taskCallKey, at: 1000 }],
    },
  }
  let state: State = {
    ...initialState,
    conversationId: 'main-conversation',
    tasks: { ...initialState.tasks, list: [task], page: { open: true, selected: task.id, steps: true, allSteps: false } },
  }
  const loadedArgs: Array<[string, string, number, number]> = []
  let resolveRequest: ((detail: ModelCallDetail | null) => void) | undefined
  const actions = createTraceActions({
    api: {
      loadModelRequest: (cid, sid, turn, step) => {
        loadedArgs.push([cid, sid, turn, step])
        return new Promise(done => { resolveRequest = done })
      },
    },
    getState: () => state,
    dispatch: action => { state = reduce(state, action) },
    errorMessage: String,
    showToast: () => {},
  })

  const item = traceItems(task.view)[0]!
  const pending = actions.open(item, task.segmentId)
  assert.equal(state.drawer, null, 'opening a task detail must not open the foreground drawer')
  assert.equal(state.traceDetail?.conversationId, 'task-segment-1')
  assert.equal(state.traceDetail?.loading, true)
  assert.deepEqual(loadedArgs, [['task-segment-1', taskCall.sessionId, 1, 1]])

  actions.close()
  assert.equal(state.traceDetail, null)
  resolveRequest!({ call: taskCall, request: { provider: 'deepseek', model: 'v4', config: {}, messages: [], tools: [] } })
  await pending
  assert.equal(state.traceDetail, null, 'closing detail while slow model request is loading drops late response')

  // Closing the task itself while its detail is open clears traceDetail.
  const currentDetail = () => state.traceDetail
  void actions.open(item, task.segmentId)
  assert.equal(currentDetail()?.conversationId, 'task-segment-1')
  state = reduce(state, { type: 'task_closed', taskId: task.id })
  assert.equal(currentDetail(), null)
})

test('reopening the same model node ignores late first response, and retry updates refresh active request', async () => {
  const id = modelCallId(call)
  let state: State = {
    ...initialState,
    conversationId: 'conv-race',
    modelCalls: { [id]: call },
    timeline: [{ kind: 'model', ref: id, at: call.at }],
  }
  const resolvers: Array<(detail: ModelCallDetail | null) => void> = []
  const actions = createTraceActions({
    api: {
      loadModelRequest: () => new Promise(done => { resolvers.push(done) }),
    },
    getState: () => state,
    dispatch: action => { state = reduce(state, action) },
    errorMessage: String,
    showToast: () => {},
  })
  const item = traceItems(state)[0]!
  const firstDetail: ModelCallDetail = { call, request: { provider: 'deepseek', model: 'first', config: {}, messages: [], tools: [] } }
  const secondDetail: ModelCallDetail = { call, request: { provider: 'deepseek', model: 'second', config: {}, messages: [], tools: [] } }
  const retryDetail: ModelCallDetail = {
    call: { ...call, attempts: 2 },
    request: { provider: 'deepseek', model: 'retried-attempt-2', config: {}, messages: [{ role: 'user', content: '重试后' }], tools: [] },
  }

  const firstOpen = actions.open(item)
  actions.close()
  const secondOpen = actions.open(item)
  assert.equal(resolvers.length, 2)

  resolvers[1]!(secondDetail)
  await secondOpen
  assert.equal(state.traceDetail?.request?.request?.model, 'second')

  resolvers[0]!(firstDetail)
  await firstOpen
  assert.equal(state.traceDetail?.request?.request?.model, 'second', 'late response from closed open must not overwrite reopened detail')

  // Simulating a retry incrementing attempts while staying on the detail view clears stale request while refreshing.
  state = reduce(state, {
    type: 'acp_update',
    at: 1800,
    update: { sessionUpdate: 'viva_model_call', call: { ...call, attempts: 2 } },
  })
  actions.syncActiveRetry()
  assert.equal(state.traceDetail?.loading, true)
  assert.equal(state.traceDetail?.request, null, 'previous attempt request is invalidated immediately when retry begins')
  assert.equal(resolvers.length, 3)
  resolvers[2]!(retryDetail)
  await Promise.resolve()
  assert.equal(state.traceDetail?.request?.request?.model, 'retried-attempt-2')
})

test('model detail lazily formats raw JSON, summarizes inline base64 images, folds oversized text, and copies full content', () => {
  const base64Image = 'A'.repeat(80_000)
  assert.equal(
    contentText([
      { type: 'image', mimeType: 'image/png', data: base64Image },
      { type: 'image', mimeType: 'image/jpeg', omittedChars: 12_345 },
      { type: 'text', text: '看这张图' },
    ]),
    `[image · image/png · 已省略 ${base64Image.length} 字符内联数据]\n\n[image · image/jpeg · 已省略 12345 字符内联数据]\n\n看这张图`,
  )

  withFakeDom(({ createElement }) => {
    const hugePrompt = '慢模型长上下文。'.repeat(Math.ceil((TRACE_TEXT_PREVIEW_CHARS + 4000) / 8))
    const manyMessages = Array.from({ length: TRACE_MESSAGE_WINDOW + 5 }, (_, idx) => ({
      role: idx === 0 ? 'system' : 'user',
      content: [{ type: 'text', text: idx === 0 ? hugePrompt : `消息 ${idx}` }],
    }))
    const detail: ModelCallDetail = {
      call: { ...call, status: 'running' },
      request: { provider: 'deepseek', model: 'slow-reasoner', config: {}, messages: manyMessages, tools: [{ name: 'read' }] },
    }
    const id = modelCallId(call)
    const state: State = {
      ...initialState,
      conversationId: 'conv-1',
      modelCalls: { [id]: detail.call },
      timeline: [{ kind: 'model', ref: id, at: call.at }],
      traceDetail: { key: `model-${id}-0`, conversationId: 'conv-1', loading: false, request: detail, error: null },
    }
    let copied = ''
    const root = renderTraceDetail(state, traceItems(state)[0]!, {
      closeTraceDetail: () => {},
      openTraceDetail: () => {},
      copyTraceText: text => { copied = text },
      closeDrawer: () => {},
    }) as unknown as FakeElement
    const host = createElement('div') as unknown as FakeElement
    host.append(root)

    const rawPre = root.querySelector('.trace-raw')!
    assert.equal(rawPre.hidden, true)
    assert.equal(rawPre.textContent, '', 'raw JSON stays unserialized until Raw JSON tab is clicked')

    const firstPre = root.querySelector('.trace-message > .trace-longtext')!
    assert.equal(firstPre.textContent.length, TRACE_TEXT_PREVIEW_CHARS + 1)
    assert.ok(root.querySelector('.trace-expand-messages'), 'middle messages are folded when exceeding message window')

    root.querySelector('.trace-copy')!.click()
    assert.ok(copied.includes(hugePrompt), 'copy prompt copies complete un-truncated text without layout reflow')
    assert.ok(copied.includes('消息 10'), 'copy prompt includes folded middle messages')

    root.querySelector('.trace-message > .trace-expand')!.click()
    assert.equal(firstPre.textContent, hugePrompt)

    root.querySelector('.trace-expand-messages')!.click()
    assert.equal(root.querySelectorAll('.trace-message').length, manyMessages.length)

    root.querySelector('[data-detail-tab="json"]')!.click()
    assert.equal(rawPre.hidden, false)
    assert.ok(rawPre.textContent.length <= TRACE_RAW_PREVIEW_CHARS + 2)
    root.querySelector('.trace-copy')!.click()
    assert.equal(JSON.parse(copied).messages.length, manyMessages.length, 'copy JSON copies complete valid JSON even when DOM preview is folded')
  })
})

test('execution and tasks page retain detail nodes and controls across continuous slow-model streaming', () => {
  withFakeDom(({ createElement, focused, flushFrames }) => {
    const id = modelCallId(call)
    const detail: ModelCallDetail = {
      call,
      request: { provider: 'deepseek', model: 'slow-reasoner', config: {}, messages: [{ role: 'user', content: '你好' }], tools: [] },
    }
    const noopHandlers = new Proxy({}, { get: () => () => {} }) as unknown as Handlers

    // 1. Foreground drawer retains model detail across streaming thoughts, memory insertion, and call settlement.
    const drawer = createElement('aside')
    let fgState: State = {
      ...initialState,

      conversationId: 'fg',
      modelCalls: { [id]: call },
      timeline: [{ kind: 'model', ref: id, at: 1000 }],
    }
    const modelItem = traceItems(fgState)[0]!
    fgState = reduce(fgState, { type: 'trace_detail_open', key: modelItem.key, conversationId: 'fg', loading: false })
    fgState = reduce(fgState, { type: 'trace_detail_loaded', key: modelItem.key, conversationId: 'fg', request: detail })
    renderExecution(drawer, fgState, noopHandlers)
    flushFrames()

    const fgDetailView = (drawer as unknown as FakeElement).querySelector('.trace-detail-view')!
    const fgBack = (drawer as unknown as FakeElement).querySelector('.trace-back')!
    const fgStructured = (drawer as unknown as FakeElement).querySelector('.trace-structured')!

    fgState = reduce(fgState, { type: 'acp_update', at: 900, update: { sessionUpdate: 'tool_call', toolCallId: 'pre-tool-1', title: '搜索记忆', kind: 'search', status: 'completed' } })
    fgState = reduce(fgState, { type: 'acp_update', at: 1100, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在慢速推理…' } } })
    fgState = reduce(fgState, { type: 'acp_update', at: 2500, update: {
      sessionUpdate: 'viva_model_call',
      call: { ...call, status: 'completed', attempts: 2, durationMs: 1500, inputTokens: 100, outputTokens: 50 },
    } })
    assert.ok(traceItemByKey(fgState, modelItem.key), 'shifted timeline index still resolves the open trace item')
    renderExecution(drawer, fgState, noopHandlers)
    flushFrames()

    assert.equal((drawer as unknown as FakeElement).querySelector('.trace-detail-view'), fgDetailView)
    assert.equal((drawer as unknown as FakeElement).querySelector('.trace-back'), fgBack)
    assert.equal((drawer as unknown as FakeElement).querySelector('.trace-structured'), fgStructured)
    assert.ok((drawer as unknown as FakeElement).querySelector('.trace-detail-meta')!.textContent.includes('已完成'))
    assert.equal((drawer as unknown as FakeElement).querySelector('.trace-detail-meta')?.querySelector('.chip')?.getAttribute('title'), call.model)

    // Closing and reopening the same model node starts fresh on the structured tab rather than keeping detached tab state.
    ;(drawer as unknown as FakeElement).querySelector('[data-detail-tab="json"]')!.click()
    assert.equal(fgDetailView.dataset.view, 'json')
    fgState = reduce(fgState, { type: 'trace_detail_close' })
    renderExecution(drawer, fgState, noopHandlers)
    fgState = reduce(fgState, { type: 'trace_detail_open', key: modelItem.key, conversationId: 'fg', loading: false })
    fgState = reduce(fgState, { type: 'trace_detail_loaded', key: modelItem.key, conversationId: 'fg', request: detail })
    renderExecution(drawer, fgState, noopHandlers)
    assert.equal((drawer as unknown as FakeElement).querySelector('.trace-detail-view')!.dataset.view, 'structured')

    // 2. Foreground drawer retains thought detail controls while reasoning chunks stream.
    const thoughtItem = traceItems(fgState).find(row => row.entry.kind === 'thought')!
    fgState = reduce(fgState, { type: 'trace_detail_open', key: thoughtItem.key, conversationId: 'fg', loading: false })
    renderExecution(drawer, fgState, noopHandlers)
    const thoughtView = (drawer as unknown as FakeElement).querySelector('.trace-detail-view')!
    const thoughtRelated = (drawer as unknown as FakeElement).querySelector('.trace-related')!
    fgState = reduce(fgState, { type: 'acp_update', at: 2600, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '继续补充思考。' } } })
    renderExecution(drawer, fgState, noopHandlers)
    assert.equal((drawer as unknown as FakeElement).querySelector('.trace-detail-view'), thoughtView)
    assert.equal((drawer as unknown as FakeElement).querySelector('.trace-related'), thoughtRelated)
    assert.ok((drawer as unknown as FakeElement).querySelector('.trace-longtext')!.textContent.includes('继续补充思考。'))

    // 3. Tasks page scopes step clicks to task.segmentId and retains detail DOM + focus during streaming.
    const tasksContainer = createElement('section')
    const openedCalls: Array<[string, string | undefined]> = []
    const taskHandlers = new Proxy({
      openTraceDetail: (item: ReturnType<typeof traceItems>[number], ownerId?: string) => openedCalls.push([item.key, ownerId]),
    }, { get: (target, prop) => Reflect.get(target, prop) ?? (() => {}) }) as unknown as Handlers
    const runningTask: BackgroundTask = {
      id: call.sessionId,
      segmentId: 'task-seg-99',
      title: '后台慢模型',
      words: '执行分析',
      status: 'running',
      startedAt: 1000,
      endedAt: null,
      view: {
        ...initialState,
        phase: 'working',
        modelCalls: { [id]: call },
        timeline: [{ kind: 'model', ref: id, at: 1000 }],
      },
    }
    let pageState: State = {
      ...initialState,
      tasks: { ...initialState.tasks, list: [runningTask], page: { open: true, selected: runningTask.id, steps: true, allSteps: false } },
    }
    renderTasksPage(tasksContainer, pageState, taskHandlers, 2000)
    flushFrames()
    ;(tasksContainer as unknown as FakeElement).querySelector('.trace-node')!.click()
    assert.deepEqual(openedCalls, [[`model-${id}-0`, 'task-seg-99']])

    pageState = {
      ...pageState,
      traceDetail: { key: `model-${id}-0`, conversationId: 'task-seg-99', loading: false, request: detail, error: null },
    }
    renderTasksPage(tasksContainer, pageState, taskHandlers, 2000)
    flushFrames()
    const tpDetail = (tasksContainer as unknown as FakeElement).querySelector('.tp-detail')!
    const tpView = (tasksContainer as unknown as FakeElement).querySelector('.trace-detail-view')!
    const tpBack = (tasksContainer as unknown as FakeElement).querySelector('.trace-back')!
    assert.equal(focused().current, tpBack)
    const focusCountAfterOpen = focused().count

    for (let i = 0; i < 5; i++) {
      const updatedTask: BackgroundTask = {
        ...runningTask,
        view: reduce(runningTask.view as State, {
          type: 'acp_update',
          at: 2100 + i,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `第 ${i} 块推理` } },
        }),
      }
      pageState = { ...pageState, tasks: { ...pageState.tasks, list: [updatedTask] } }
      renderTasksPage(tasksContainer, pageState, taskHandlers, 2100 + i)
      flushFrames()
    }

    assert.equal((tasksContainer as unknown as FakeElement).querySelector('.tp-detail'), tpDetail)
    assert.equal((tasksContainer as unknown as FakeElement).querySelector('.trace-detail-view'), tpView)
    assert.equal((tasksContainer as unknown as FakeElement).querySelector('.trace-back'), tpBack)
    assert.equal(focused().count, focusCountAfterOpen, 'streaming frames must not repeatedly steal focus back to .trace-back')

    // Sliding-window trim releases traceDetail when the inspected item is evicted, while keeping it if still inside window.
    const manyEntries = Array.from({ length: 505 }, (_, idx) => ({ kind: 'thought' as const, ref: `th-${idx}`, at: 1000 + idx }))
    const manyThoughts = manyEntries.map(entry => ({ id: entry.ref, text: entry.ref }))
    const evicted = trimConversationWindow({
      ...initialState,
      conversationId: 'conv-trim',
      phase: 'idle',
      timeline: manyEntries,
      thoughts: manyThoughts,
      traceDetail: { key: 'thought-th-0-0', conversationId: 'conv-trim', loading: false, request: detail, error: null },
    })
    assert.equal(evicted.traceDetail, null, 'evicted trace item clears retained traceDetail payload')

    const retained = trimConversationWindow({
      ...initialState,
      conversationId: 'conv-trim',
      phase: 'idle',
      timeline: manyEntries,
      thoughts: manyThoughts,
      traceDetail: { key: 'thought-th-504-504', conversationId: 'conv-trim', loading: false, request: detail, error: null },
    })
    assert.ok(retained.traceDetail !== null, 'in-window trace item keeps traceDetail')
  })
})

test('live reply targets only its turn across prepended history, with no change to saved messages', () => {
  let state: State = { ...initialState, conversationId: 'live', drawer: 'browse' }
  for (const turnId of ['first', 'second']) {
    state = reduce(state, { type: 'user_prompt', turnId, at: 1, text: 'repeat' })
    state = reduce(state, { type: 'agent_turn_started', turnId, at: 1 })
    state = reduce(state, { type: 'acp_update', at: 2, update: {
      sessionUpdate: 'tool_call', title: turnId, toolCallId: turnId, status: 'completed', kind: 'read',
    } })
    state = reduce(state, { type: 'acp_update', at: 3, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'same' } } })
    state = reduce(state, { type: 'turn_end', stopReason: 'end_turn', at: 4 })
  }
  assert.deepEqual(state.messages.filter(m => m.receipt).map(m => m.traceTurn), ['first', 'second'])
  assert(!JSON.stringify(historyMessages(state, { keys: true })).includes('traceTurn'))
  state = reduce(state, { type: 'trace_restored', available: true, conversationId: 'live', trace: {
    timeline: [{ kind: 'tool', ref: 'old', at: 2 }], tools: { old: { title: 'old' } }, thoughts: [], modelCalls: {},
  } })
  state = reduce(state, { type: 'execution_open', turn: state.messages[1].traceTurn })
  assert.equal(state.drawer, 'browse')
  withFakeDom(({ createElement, flushFrames }) => {
    const panel = createElement('section')
    renderExecution(panel, state, {})
    assert.equal(panel.querySelectorAll('.trace-row').length, 1)
    assert.equal(panel.querySelector('.trace-title')?.textContent, 'first')
    state = reduce(state, { type: 'execution_open' })
    renderExecution(panel, state, {})
    assert.equal(panel.querySelectorAll('.trace-row').length, 3)
    flushFrames()
  })
  state = reduce(state, { type: 'trace_detail_open', key: 'tool-first-1', conversationId: 'live', loading: false })
  state = reduce(state, { type: 'close_drawer' })
  assert.equal(state.traceDetail?.key, 'tool-first-1')
  state = reduce(state, { type: 'history_open' })
  assert.equal(state.history.execution, null)
  assert.equal(state.traceDetail, null)
})
