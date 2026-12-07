import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initialState, reduce } from '../src/renderer/state.ts'
import { renderSettings } from '../src/renderer/view/settings.ts'
import { renderModelPicker } from '../src/renderer/view/model-picker.ts'
import { h, keepingInput } from '../src/renderer/view/dom.ts'

interface FakeAttrMap {
  [key: string]: string | undefined
}

class FakeNode {}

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
  selectionStart: number | null = null
  selectionEnd: number | null = null
  readonly dataset: FakeAttrMap = {}
  readonly attributes = new Map<string, string>()
  readonly listeners = new Map<string, Function[]>()
  children: FakeNode[] = []
  parentElement: FakeElement | null = null
  isConnected = true
  private focusedRef: { current: FakeElement | null }

  constructor(tag: string, focusedRef: { current: FakeElement | null }) {
    super()
    this.tagName = tag.toUpperCase()
    this.focusedRef = focusedRef
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null
  }

  get childNodes(): readonly FakeNode[] {
    return this.children
  }

  get elements() {
    return {
      namedItem: (name: string) => this.querySelector(`[name="${name}"]`),
    }
  }

  get textContent(): string {
    return this.children
      .map(child => (child instanceof FakeText ? child.textContent : (child as FakeElement).textContent))
      .join('')
  }

  set textContent(text: string) {
    this.children = text ? [new FakeText(text)] : []
  }

  setAttribute(key: string, val: string) {
    this.attributes.set(key, val)
    if (key === 'id') this.id = val
    if (key === 'name') this.name = val
    if (key === 'type') this.type = val
    if (key === 'value') this.value = val
    if (key === 'checked') this.checked = true
    if (key === 'disabled') this.disabled = true
    if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = val
    }
  }

  getAttribute(key: string): string | null {
    return this.attributes.get(key) ?? null
  }

  addEventListener(event: string, fn: Function) {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
  }

  dispatchEvent(_event: unknown) {
    return true
  }

  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      if (node instanceof FakeElement) node.parentElement = this
      this.children.push(node)
    }
  }

  insertBefore(node: FakeNode, ref: FakeNode | null) {
    if (node instanceof FakeElement) node.parentElement = this
    const idx = this.children.indexOf(node)
    if (idx !== -1) this.children.splice(idx, 1)
    if (!ref) {
      this.children.push(node)
      return node
    }
    const targetIdx = this.children.indexOf(ref)
    if (targetIdx === -1) this.children.push(node)
    else this.children.splice(targetIdx, 0, node)
    return node
  }

  removeChild(node: FakeNode) {
    const idx = this.children.indexOf(node)
    if (idx !== -1) this.children.splice(idx, 1)
    if (node instanceof FakeElement) node.parentElement = null
    return node
  }

  replaceChildren(...nodes: FakeNode[]) {
    for (const prev of this.children) {
      if (prev instanceof FakeElement) prev.parentElement = null
    }
    this.children = []
    this.append(...nodes)
  }

  contains(target: FakeNode | null): boolean {
    if (!target) return false
    if (target === this) return true
    return this.children.some(child => child instanceof FakeElement && child.contains(target))
  }

  focus() {
    this.focusedRef.current = this
  }

  setSelectionRange(start: number | null, end: number | null) {
    this.selectionStart = start
    this.selectionEnd = end
  }

  private matchesSimple(selector: string): boolean {
    if (selector.startsWith('#')) return this.id === selector.slice(1)
    if (selector.startsWith('.')) return this.className.split(/\s+/).includes(selector.slice(1))
    const attrMatch = /^([a-z0-9]*)?\[([a-z-]+)(?:="([^"]*)")?\]$/i.exec(selector)
    if (attrMatch) {
      const [, tag, attr, expected] = attrMatch
      if (tag && this.tagName !== tag.toUpperCase()) return false
      const actual = attr === 'name' ? (this.name || this.getAttribute('name')) : this.getAttribute(attr!)
      if (actual === null || actual === undefined || actual === '') return false
      return expected === undefined ? true : actual === expected
    }
    return this.tagName === selector.toUpperCase()
  }

  querySelectorAll(selectorGroup: string): FakeElement[] {
    const selectors = selectorGroup.split(',').map(s => s.trim()).filter(Boolean)
    const found: FakeElement[] = []
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (!(child instanceof FakeElement)) continue
        if (selectors.some(sel => child.matchesSimple(sel))) found.push(child)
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

function withFakeDom(fn: (helpers: { createContainer: () => HTMLElement, focused: () => FakeElement | null }) => void) {
  const prevDoc = (globalThis as Record<string, unknown>).document
  const prevNode = (globalThis as Record<string, unknown>).Node
  const prevHtmlInput = (globalThis as Record<string, unknown>).HTMLInputElement
  const prevCss = (globalThis as Record<string, unknown>).CSS
  const focusedRef: { current: FakeElement | null } = { current: null }

  const doc = {
    documentElement: { dataset: { platform: 'darwin' } },
    get activeElement() { return focusedRef.current },
    createElement: (tag: string) => new FakeElement(tag, focusedRef),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag, focusedRef),
    createTextNode: (text: string) => new FakeText(text),
  }
  ;(globalThis as Record<string, unknown>).document = doc
  ;(globalThis as Record<string, unknown>).Node = FakeNode
  ;(globalThis as Record<string, unknown>).HTMLInputElement = FakeElement
  ;(globalThis as Record<string, unknown>).CSS = { escape: (s: string) => s }

  try {
    fn({
      createContainer: () => new FakeElement('div', focusedRef) as unknown as HTMLElement,
      focused: () => focusedRef.current,
    })
  } finally {
    ;(globalThis as Record<string, unknown>).document = prevDoc
    ;(globalThis as Record<string, unknown>).Node = prevNode
    ;(globalThis as Record<string, unknown>).HTMLInputElement = prevHtmlInput
    ;(globalThis as Record<string, unknown>).CSS = prevCss
  }
}

test('settings renders side-by-side custom provider & DeepSeek status cards, preserves smoke selectors, and avoids stealing focus when providers exist', () => {
  withFakeDom(({ createContainer, focused }) => {
    const handlers = new Proxy({}, { get: () => () => {} }) as unknown as Handlers

    // 1. Configured custom provider + no DeepSeek key: custom provider status card lights up, focus stays at top.
    let state = reduce(initialState as State, { type: 'settings_open' })
    state = reduce(state, {
      type: 'settings_loaded',
      view: { hasKey: false, keyHint: '', source: null, encryptionAvailable: true },
    })
    state = reduce(state, {
      type: 'models_loaded',
      view: {
        providers: [{
          id: 'custom-a',
          name: '主力网关',
          api: 'openai-completions',
          baseURL: 'https://gw.example/v1',
          keyHint: '••••9876',
          models: [{ id: 'qwen-coder' }, { id: 'glm-4.6v', image: true }],
        }],
        protocols: { 'openai-completions': 'OpenAI 兼容' },
        defaults: { contextWindow: 262144, maxTokens: 32768 },
      },
    })

    const container = createContainer() as unknown as FakeElement
    renderSettings(container as unknown as HTMLElement, state.settings, state.models, handlers)

    const statusCards = container.querySelectorAll('.key-status')
    assert.equal(statusCards.length, 2, 'renders peer status cards for Custom Providers and DeepSeek API')
    assert.equal(statusCards[0]!.getAttribute('data-has-key'), 'true')
    assert.equal(statusCards[1]!.getAttribute('data-has-key'), 'false')
    assert.match(statusCards[0]!.textContent, /自定义提供方|Custom providers/)
    assert.match(statusCards[0]!.textContent, /••••9876/)

    const modelSection = container.querySelector('[aria-label="模型"]') ?? container.querySelector('[aria-label="Model"]')
    assert.ok(modelSection, 'keeps [aria-label="模型"] contract for smoke tests')
    assert.ok(modelSection.querySelector('#add-model'), 'keeps #add-model button inside custom providers section')
    assert.equal(modelSection.querySelectorAll('[role="status"]').length, 0, 'no static role="status" shadows save feedback')
    assert.match(modelSection.textContent, /glm-4\.6v \(读图\)|glm-4\.6v \(Images\)/)

    assert.ok(container.querySelector('#settings-key'), 'keeps #settings-key input for DeepSeek API')
    assert.equal(focused(), null, 'does not jump focus down to #settings-key when custom providers are already configured')

    // 2. Unconfigured setup state: #settings-key receives initial convenience focus.
    let emptyState = reduce(initialState as State, { type: 'settings_open' })
    emptyState = reduce(emptyState, {
      type: 'settings_loaded',
      view: { hasKey: false, keyHint: '', source: null, encryptionAvailable: true },
    })
    emptyState = reduce(emptyState, {
      type: 'models_loaded',
      view: { providers: [], protocols: {}, defaults: { contextWindow: 262144, maxTokens: 32768 } },
    })
    const setupContainer = createContainer()
    renderSettings(setupContainer, emptyState.settings, emptyState.models, handlers)
    assert.equal(focused()?.id, 'settings-key')
  })
})

test('model picker renders vision tag beside .model-option-name without polluting exact model name textContent', () => {
  withFakeDom(({ createContainer }) => {
    const handlers = new Proxy({}, { get: () => () => {} }) as unknown as Handlers
    let state = reduce(initialState as State, {
      type: 'ready',
      info: {
        mode: 'live',
        cwd: '/w',
        model: 'glm-4.6v',
        modelValue: '["custom-a","glm-4.6v"]',
        models: [
          { value: '["custom-a","glm-4.6v"]', name: 'glm-4.6v', group: '主力网关', image: true },
          { value: '["custom-a","qwen-coder"]', name: 'qwen-coder', group: '主力网关' },
        ],
        efforts: [],
      },
    })
    state = { ...state, picker: true }
    const modelArea = createContainer()
    const modelBtn = createContainer() as unknown as HTMLButtonElement
    const modelMenu = createContainer() as unknown as FakeElement

    renderModelPicker({ modelArea, modelBtn, modelMenu: modelMenu as unknown as HTMLElement }, state, handlers)

    const options = modelMenu.querySelectorAll('.model-option')
    assert.equal(options.length, 2)
    assert.equal(options[0]!.querySelector('.model-option-name')?.textContent, 'glm-4.6v', 'exact model name preserved for smoke tests')
    assert.equal(options[0]!.querySelector('.model-option-name')?.getAttribute('title'), 'glm-4.6v')
    assert.equal(options[0]!.querySelector('.model-option-group')?.getAttribute('title'), '主力网关')
    assert.ok(options[0]!.querySelector('.model-option-tag'), 'vision model carries separate .model-option-tag badge')
    assert.equal(options[1]!.querySelector('.model-option-tag'), null, 'text-only model carries no vision badge')
  })
})

test('provider form exposes accessible decimal maxRequestMb field, preserves input across redraws, and excludes it from discovery', () => {
  withFakeDom(({ createContainer, focused }) => {
    const savedForms: unknown[] = []
    const discoveredRequests: unknown[] = []
    const handlers = new Proxy({}, {
      get: (_target, prop) => {
        if (prop === 'saveProvider') return (form: unknown) => savedForms.push(form)
        if (prop === 'discoverModels') return (endpoint: unknown) => discoveredRequests.push(endpoint)
        return () => {}
      },
    }) as unknown as Handlers

    const provider = {
      id: 'custom-gw',
      name: '内网网关',
      api: 'openai-completions',
      baseURL: 'https://gw.internal/v1',
      keyHint: '••••1234',
      maxRequestMb: 6.5,
      models: [{ id: 'kimi-1m', contextWindow: 1_000_000, image: true }],
    }

    let state = reduce(initialState as State, { type: 'settings_open' })
    state = reduce(state, {
      type: 'settings_loaded',
      view: { hasKey: false, keyHint: '', source: null, encryptionAvailable: true },
    })
    state = reduce(state, {
      type: 'models_loaded',
      view: {
        providers: [provider],
        protocols: { 'openai-completions': 'OpenAI 兼容' },
        defaults: { contextWindow: 262144, maxTokens: 32768 },
      },
    })

    const container = createContainer()
    renderSettings(container, state.settings, state.models, handlers)
    assert.match(container.textContent, /请求体上限：6\.5 MB|Max request body: 6\.5 MB/)

    state = reduce(state, { type: 'models_draft_open', provider })
    renderSettings(container, state.settings, state.models, handlers)

    const limitInput = container.querySelector('[name="model-max-request-mb"]') as unknown as FakeElement | null
    assert.ok(limitInput, 'renders maxRequestMb input')
    assert.equal(limitInput.getAttribute('inputmode'), 'decimal')
    assert.equal(limitInput.getAttribute('placeholder'), '4')
    assert.equal(limitInput.value, '6.5')
    const describedBy = limitInput.getAttribute('aria-describedby')
    assert.ok(describedBy, 'links help text via aria-describedby')
    const helpEl = container.querySelector(`#${describedBy}`)
    assert.ok(helpEl, 'help element exists')
    assert.match(helpEl.textContent, /4 MB/)

    // Simulate user typing a new value and adding a model row: keepingInput keeps value, focus, and caret.
    limitInput.value = '12.5'
    limitInput.selectionStart = 2
    limitInput.selectionEnd = 2
    limitInput.focus()

    state = reduce(state, { type: 'models_row_add' })
    renderSettings(container, state.settings, state.models, handlers)

    const keptInput = container.querySelector('[name="model-max-request-mb"]') as unknown as FakeElement | null
    assert.ok(keptInput)
    assert.equal(keptInput.value, '12.5')
    assert.equal(focused(), keptInput)
    assert.equal(keptInput.selectionStart, 2)

    // Discovery does NOT carry maxRequestMb:
    const buttons = [...container.querySelectorAll('button')] as unknown as FakeElement[]
    const discoverBtn = buttons.find(btn => /获取可用模型|Fetch available models/.test(btn.textContent))
    assert.ok(discoverBtn)
    for (const fn of discoverBtn.listeners.get('click') ?? []) fn({})
    assert.equal(discoveredRequests.length, 1)
    assert.equal(Object.hasOwn(discoveredRequests[0] as object, 'maxRequestMb'), false)

    // Form submit sends maxRequestMb:
    const formEl = container.querySelector('.ext-edit') as unknown as FakeElement | null
    assert.ok(formEl)
    for (const fn of formEl.listeners.get('submit') ?? []) fn({ preventDefault() {} })
    assert.equal(savedForms.length, 1)
    assert.equal((savedForms[0] as { maxRequestMb?: string }).maxRequestMb, '12.5')
  })
})

test('provider form reorders model priority up/down, preserves typed fields, and retains or transfers keyboard focus at boundaries', () => {
  withFakeDom(({ createContainer, focused }) => {
    const savedForms: unknown[] = []
    let state = reduce(initialState as State, { type: 'settings_open' })
    const provider = {
      id: 'custom-prio',
      name: '多模型池',
      api: 'openai-completions',
      baseURL: 'https://pool.example/v1',
      keyHint: '••••5678',
      models: [
        { id: 'm-first' },
        { id: 'm-second', contextWindow: 131072 },
        { id: 'm-third', image: true },
      ],
    }
    state = reduce(state, {
      type: 'settings_loaded',
      view: { hasKey: false, keyHint: '', source: null, encryptionAvailable: true },
    })
    state = reduce(state, {
      type: 'models_loaded',
      view: {
        providers: [provider],
        protocols: { 'openai-completions': 'OpenAI 兼容' },
        defaults: { contextWindow: 262144, maxTokens: 32768 },
      },
    })

    const handlers = new Proxy({}, {
      get: (_target, prop) => {
        if (prop === 'moveModelRow') {
          return (key: number, delta: -1 | 1, rows?: readonly import('../src/renderer/model-state.ts').ModelRow[]) => {
            state = reduce(state, { type: 'models_row_move', key, delta, rows })
          }
        }
        if (prop === 'saveProvider') return (form: unknown) => savedForms.push(form)
        return () => {}
      },
    }) as unknown as Handlers

    const container = createContainer() as unknown as FakeElement
    renderSettings(container as unknown as HTMLElement, state.settings, state.models, handlers)
    assert.match(container.textContent, /m-first → m-second → m-third/, 'provider card summarizes model priority order')

    state = reduce(state, { type: 'models_draft_open', provider })
    renderSettings(container as unknown as HTMLElement, state.settings, state.models, handlers)

    // Edit m-third's model ID input before moving it up.
    const thirdIdInput = container.querySelector('[name="model-id-2"]') as unknown as FakeElement | null
    assert.ok(thirdIdInput)
    thirdIdInput.value = 'm-flagship'

    // Focus "Move up" on row key=2 (index 2 -> index 1): focus stays on model-up-2 since it can still move up again.
    const up2 = container.querySelector('[data-focus-key="model-up-2"]') as unknown as FakeElement | null
    const up0 = container.querySelector('[data-focus-key="model-up-0"]') as unknown as FakeElement | null
    const down2 = container.querySelector('[data-focus-key="model-down-2"]') as unknown as FakeElement | null
    assert.ok(up2 && up0 && down2)
    assert.equal(up0.disabled, true, 'first row Move Up is disabled')
    assert.equal(down2.disabled, true, 'last row Move Down is disabled')

    up2.focus()
    for (const fn of up2.listeners.get('click') ?? []) fn({})
    renderSettings(container as unknown as HTMLElement, state.settings, state.models, handlers)

    const up2AfterFirstMove = container.querySelector('[data-focus-key="model-up-2"]') as unknown as FakeElement | null
    assert.ok(up2AfterFirstMove)
    assert.equal(up2AfterFirstMove.disabled, false)
    assert.equal(focused(), up2AfterFirstMove, 'retains focus on Move Up while row is at middle index')
    assert.match(up2AfterFirstMove.getAttribute('aria-label') ?? '', /第 2 位|#2/, 'accessible name reflects updated priority rank')

    // Move row key=2 up once more (index 1 -> index 0): model-up-2 becomes disabled, so focus falls back to model-down-2!
    for (const fn of up2AfterFirstMove.listeners.get('click') ?? []) fn({})
    renderSettings(container as unknown as HTMLElement, state.settings, state.models, handlers)

    const down2AtTop = container.querySelector('[data-focus-key="model-down-2"]') as unknown as FakeElement | null
    const up2AtTop = container.querySelector('[data-focus-key="model-up-2"]') as unknown as FakeElement | null
    assert.ok(down2AtTop && up2AtTop)
    assert.equal(up2AtTop.disabled, true)
    assert.equal(focused(), down2AtTop, 'falls back focus to Move Down when row reaches top boundary')

    // Submit form and verify models are submitted in the new priority order with typed value preserved!
    const formEl = container.querySelector('.ext-edit') as unknown as FakeElement | null
    assert.ok(formEl)
    for (const fn of formEl.listeners.get('submit') ?? []) fn({ preventDefault() {} })
    assert.equal(savedForms.length, 1)
    const submittedModels = (savedForms[0] as { models: Array<{ id: string, image: boolean }> }).models
    assert.deepEqual(
      submittedModels.map(m => [m.id, m.image]),
      [['m-flagship', true], ['m-first', false], ['m-second', false]],
    )

    // Named <button name="..."> controls (e.g. memory-files-panel Back button) also keep focus across keepingInput rebuilds.
    const host = createContainer()
    keepingInput(host, () => host.replaceChildren(h('button', { type: 'button', name: 'memory-file-back', text: 'Back' })))
    const backBtn = (host as unknown as FakeElement).querySelector('[name="memory-file-back"]')
    assert.ok(backBtn)
    backBtn.focus()
    keepingInput(host, () => host.replaceChildren(h('button', { type: 'button', name: 'memory-file-back', text: 'Back' })))
    const rebuiltBackBtn = (host as unknown as FakeElement).querySelector('[name="memory-file-back"]')
    assert.equal(focused(), rebuiltBackBtn, 'retains focus on named buttons across keepingInput rebuilds')
  })
})
