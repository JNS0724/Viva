// Viva Observe V1: zero-dependency native DOM UI (100% textContent-safe, manual refresh, zero background polling).

const COMPONENTS = ['', 'shell', 'renderer', 'backend', 'dsh', 'memory', 'worker']
const MSG_PREVIEW_LIMIT = 1800

const state = {
  view: 'problems',
  theme: localStorage.getItem('viva-observe-theme') || 'dark',
  overview: null,
  problems: null,
  slowCallMs: 10000,
  sessions: [],
  sessionFilter: 'all',
  sessionQuery: '',
  selectedSessionId: null,
  timeline: null,
  diagFilter: { component: '', onlyProblems: false, traceId: '', query: '' },
  diagnostics: null,
  inspectorOpen: false,
}
let viewGen = 0
let timelinePageGen = 0
let inspectorGen = 0
let loadedSessionsKey = null
let timelineLoading = false
let timelineError = null
let inspectorLoading = false

const currentSessionsKey = () => `${state.sessionFilter}\0${state.sessionQuery}`

function h(tag, props = null, ...children) {
  const el = document.createElement(tag)
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'className') el.className = v
      else if (k === 'dataset') Object.assign(el.dataset, v)
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v)
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v)
      else el.setAttribute(k, v === true ? '' : String(v))
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue
    el.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  return el
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(2)} MB`
  return `${(bytes / 1073741824).toFixed(2)} GB`
}

function fmtMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '-'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

function fmtTime(at) {
  if (!at) return '-'
  const d = new Date(at)
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fmtTokens(n) {
  if (n === null || n === undefined) return '-'
  if (n >= 1000000) return `${(n / 1000000).toFixed(2)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

async function api(url) {
  const res = await fetch(url, { cache: 'no-store' })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
    throw new Error(err.error || `HTTP ${res.status}`)
  }
  return res.json()
}

function applyTheme() {
  if (state.theme === 'light') document.documentElement.dataset.theme = 'light'
  else delete document.documentElement.dataset.theme
  const btn = document.getElementById('btn-theme')
  if (btn) btn.textContent = state.theme === 'light' ? '深色' : '浅色'
}

function setView(nextView, opts = {}) {
  timelinePageGen += 1
  if (!opts.keepInspector && inspectorLoading) closeInspector()
  state.view = nextView
  for (const tab of document.querySelectorAll('.nav-tab')) {
    tab.setAttribute('aria-selected', tab.dataset.view === nextView ? 'true' : 'false')
  }
  // Immediately detach old tab DOM while the new view loads so stale items cannot trigger old inspectors.
  document.getElementById('main-content').replaceChildren(h('div', { className: 'empty-state' }, '加载中…'))
  void refreshCurrentView()
}

function closeInspector() {
  inspectorGen += 1
  inspectorLoading = false
  state.inspectorOpen = false
  document.getElementById('inspector').dataset.open = 'false'
}

function openInspector(title, actions, contentNodes) {
  state.inspectorOpen = true
  const panel = document.getElementById('inspector')
  panel.dataset.open = 'true'
  document.getElementById('inspector-title').textContent = title
  const actionsEl = document.getElementById('inspector-actions')
  actionsEl.replaceChildren(...actions)
  const bodyEl = document.getElementById('inspector-body')
  bodyEl.replaceChildren(...contentNodes)
}

function unsupportedTraceMessage(traceDb) {
  if (!traceDb?.unsupportedVersion) return null
  if (traceDb.unsupportedVersion === 'newer') {
    return `检测到更新版本的 trace.db（v${traceDb.contractVersion ?? '?'}），请更新本地 Observe 工具后再查看，请勿删除原文件。`
  }
  return `检测到旧版 trace.db（v${traceDb.contractVersion ?? '?'}），请退出并重启新版 Viva 自动安全重置（或手动删除 ${traceDb.filePath} 后重启）。`
}

function renderHealthStrip() {
  const el = document.getElementById('health-strip')
  const ov = state.overview
  if (!ov) {
    el.replaceChildren(h('span', { className: 'health-label' }, '加载中…'))
    return
  }
  const { traceDb, appDb, memoryDb, diagnostics } = ov.storage
  const payloadPct = Math.min(100, Math.round((traceDb.payloadLogicalBytes / Math.max(1, traceDb.payloadBudgetBytes)) * 100))
  const stepPct = Math.min(100, Math.round((traceDb.stepLogicalBytes / Math.max(1, traceDb.stepBudgetBytes)) * 100))
  const traceTone = traceDb.readError || traceDb.unsupportedVersion ? 'error' : (payloadPct >= 90 || stepPct >= 90 ? 'warn' : undefined)
  const appTone = appDb.readError ? 'error' : undefined
  const effTone = appDb.retryingEffectsCount > 0 ? 'error' : appDb.pendingEffectsCount > 0 ? 'warn' : undefined
  const unsupportedNotice = unsupportedTraceMessage(traceDb)

  const totalProblems = ov.problemCounts.failedOrSlowCalls + ov.problemCounts.failedSteps + ov.problemCounts.diagnosticProblems + ov.problemCounts.pendingEffects
  const countEl = document.getElementById('count-problems')
  countEl.textContent = String(totalProblems)
  if (totalProblems > 0) countEl.dataset.tone = 'error'
  else delete countEl.dataset.tone

  const meter = (pct) => h('span', { className: 'meter', title: `${pct}%` },
    h('span', { className: 'meter-fill', dataset: pct >= 90 ? { tone: 'warn' } : {}, style: { width: `${pct}%` } }),
  )

  el.replaceChildren(
    h('div', { className: 'health-chip', dataset: traceTone ? { tone: traceTone } : {} },
      h('span', { className: 'health-label' }, 'trace.db'),
      h('span', { className: 'health-val' }, `${fmtBytes(traceDb.totalBytes)}`),
      traceDb.contractVersion ? h('span', { className: `pill ${traceDb.unsupportedVersion ? 'pill-error' : 'pill-accent'}` }, `v${traceDb.contractVersion}`) : null,
      traceDb.readError ? h('span', { className: 'pill pill-error', title: traceDb.readError }, '读取失败') : null,
      traceDb.unsupportedVersion === 'legacy' ? h('span', { className: 'pill pill-error', title: unsupportedNotice }, '旧库请重启 Viva 或删除') : null,
      traceDb.unsupportedVersion === 'newer' ? h('span', { className: 'pill pill-error', title: unsupportedNotice }, '版本过新，请勿删除') : null,
      traceDb.walBytes > 0 ? h('span', { className: 'health-label mono' }, `WAL ${fmtBytes(traceDb.walBytes)}`) : null,
      !traceDb.unsupportedVersion ? h('span', { className: 'health-label' }, '正文') : null,
      !traceDb.unsupportedVersion ? meter(payloadPct) : null,
      !traceDb.unsupportedVersion ? h('span', { className: 'health-val' }, `${fmtBytes(traceDb.payloadLogicalBytes)}`) : null,
      !traceDb.unsupportedVersion ? h('span', { className: 'health-label' }, '步骤') : null,
      !traceDb.unsupportedVersion ? meter(stepPct) : null,
      !traceDb.unsupportedVersion ? h('span', { className: 'health-val' }, `${fmtBytes(traceDb.stepLogicalBytes)}`) : null,
    ),
    h('div', { className: 'health-chip', dataset: appTone ? { tone: appTone } : {} },
      h('span', { className: 'health-label' }, 'app.db'),
      appDb.readError ? h('span', { className: 'pill pill-error', title: appDb.readError }, '读取失败') : null,
      h('span', { className: 'health-val' }, `${fmtBytes(appDb.totalBytes)} · ${appDb.conversationCount} 对话 / ${appDb.taskCount} 任务`),
    ),
    h('div', { className: 'health-chip' },
      h('span', { className: 'health-label' }, 'memory.db'),
      h('span', { className: 'health-val' }, fmtBytes(memoryDb.totalBytes)),
    ),
    h('div', { className: 'health-chip' },
      h('span', { className: 'health-label' }, 'diagnostics'),
      h('span', { className: 'health-val' }, `${fmtBytes(diagnostics.totalBytes)} · ${diagnostics.fileCount} 文件${diagnostics.hasIdentity ? ' · HMAC 反查已就绪' : ''}`),
    ),
    h('div', { className: 'health-chip', dataset: effTone ? { tone: effTone } : {} },
      h('span', { className: 'health-label' }, 'effects'),
      h('span', { className: 'health-val' }, `${appDb.pendingEffectsCount} 待处理${appDb.retryingEffectsCount ? ` (${appDb.retryingEffectsCount} 重试中)` : ''}`),
    ),
    h('span', { className: 'health-path', title: ov.dataDir }, ov.dataDir),
  )
}

function entityPill(session) {
  if (session.kind === 'task') return h('span', { className: 'pill pill-warn' }, '后台任务')
  if (session.kind === 'main') return h('span', { className: 'pill pill-accent' }, '主对话')
  return h('span', { className: 'pill pill-muted' }, '会话')
}

async function openSessionAndMaybeInspect(sessionId, focus = null, opts = {}) {
  const gen = ++viewGen
  timelinePageGen += 1
  if (inspectorLoading) closeInspector()
  state.selectedSessionId = sessionId
  state.timeline = null
  timelineError = null
  timelineLoading = true
  if (state.view !== 'sessions') {
    state.view = 'sessions'
    for (const tab of document.querySelectorAll('.nav-tab')) {
      tab.setAttribute('aria-selected', tab.dataset.view === 'sessions' ? 'true' : 'false')
    }
  }
  // Immediately detach old session timeline DOM without rebuilding the left session list.
  const reqKey = currentSessionsKey()
  const reuseList = Boolean(opts.reuseList && loadedSessionsKey === reqKey)
  if (reuseList) updateTimelinePane()
  else renderMain()
  try {
    if (reuseList) {
      const timeline = await api(`/api/session?id=${encodeURIComponent(sessionId)}`)
      if (gen !== viewGen) return
      timelineLoading = false
      state.timeline = timeline
      updateTimelinePane()
    } else {
      const [sessionsRes, timeline] = await Promise.all([
        api(`/api/sessions?filter=${encodeURIComponent(state.sessionFilter)}&q=${encodeURIComponent(state.sessionQuery)}`),
        api(`/api/session?id=${encodeURIComponent(sessionId)}`),
      ])
      if (gen !== viewGen) return
      loadedSessionsKey = reqKey
      timelineLoading = false
      state.sessions = sessionsRes.items
      state.timeline = timeline
      renderMain()
    }
    if (focus?.type === 'call') void inspectCall(sessionId, focus.turn, focus.step)
    else if (focus?.type === 'step') void inspectStep(sessionId, focus.seq)
  } catch (err) {
    if (gen !== viewGen) return
    timelineLoading = false
    timelineError = String(err.message || err)
    updateTimelinePane()
  }
}

async function inspectCall(sessionId, turn, step) {
  const gen = ++inspectorGen
  inspectorLoading = true
  openInspector(`模型调用 ${turn}.${step} · 加载中…`, [], [h('div', { className: 'empty-state' }, '正在按需解压 zstd 请求正文…')])
  try {
    const data = await api(`/api/call?sessionId=${encodeURIComponent(sessionId)}&turn=${turn}&step=${step}`)
    if (gen !== inspectorGen) return
    inspectorLoading = false
    const { detail, rawChars, compressedBytes, previousStep, changedMessageIndices, unchangedPrefixCount, deltaTruncated } = data
    const call = detail.call
    const req = detail.request
    const changedSet = new Set(changedMessageIndices || [])
    let deltaOnly = Boolean(!deltaTruncated && previousStep && changedSet.size > 0 && req && req.messages.length > changedSet.size)

    const copyBtn = h('button', {
      className: 'btn btn-sm',
      type: 'button',
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(JSON.stringify(req ?? call, null, 2))
          copyBtn.textContent = '已复制'
          setTimeout(() => { copyBtn.textContent = '复制 JSON' }, 1500)
        } catch {}
      },
    }, '复制 JSON')

    const renderBody = () => {
      const nodes = []
      nodes.push(h('div', { className: 'row-meta' },
        h('span', { className: `pill ${call.status === 'failed' ? 'pill-error' : call.status === 'running' ? 'pill-warn' : 'pill-accent'}` }, call.status),
        h('span', null, `${call.provider} / ${call.model}`),
        h('span', null, `attempts=${call.attempts}`),
        h('span', null, `in=${fmtTokens(call.inputTokens)} out=${fmtTokens(call.outputTokens)}`),
        h('span', null, `耗时 ${fmtMs(call.durationMs)}`),
        rawChars !== null ? h('span', null, `原文 ${fmtTokens(rawChars)} chars`) : null,
        compressedBytes !== null ? h('span', null, `压缩 ${fmtBytes(compressedBytes)}`) : null,
      ))

      if (!req) {
        nodes.push(h('div', { className: 'empty-state' }, '该调用未保留正文（可能因超过容量上限已淘汰或超过解析阈值，仅保留摘要）。'))
        return nodes
      }

      if (deltaTruncated) {
        nodes.push(h('div', { className: 'filter-row' },
          h('span', { className: 'pill pill-warn' }, '请求已按展示预算折叠中间消息，已关闭逐条 Delta 对比以防误高亮'),
        ))
      } else if (previousStep) {
        const deltaRow = h('div', { className: 'filter-row' },
          h('span', { className: 'pill pill-accent' }, `相对上一步 ${previousStep.turn}.${previousStep.step}：复用前缀 ${unchangedPrefixCount} 条 · 新增/变化 ${changedSet.size} 条`),
          h('button', {
            className: 'btn btn-sm',
            type: 'button',
            'aria-pressed': deltaOnly ? 'true' : 'false',
            onClick: () => {
              deltaOnly = !deltaOnly
              document.getElementById('inspector-body').replaceChildren(...renderBody())
            },
          }, deltaOnly ? `查看全部消息 (${req.messages.length})` : `仅看本步新增 (${changedSet.size})`),
        )
        nodes.push(deltaRow)
      }

      // Config & Tools collapsible
      const toolsDetails = h('details', null,
        h('summary', { className: 'section-label summary-btn' }, `Config & Tools (${req.tools.length} 个工具)`),
        h('pre', { className: 'code-block' }, JSON.stringify({ config: req.config, tools: req.tools.map(t => (t && typeof t === 'object' ? (t.name ?? t.function?.name ?? t) : t)) }, null, 2)),
      )
      nodes.push(toolsDetails)

      nodes.push(h('div', { className: 'section-label' }, `Messages (${req.messages.length})`))
      req.messages.forEach((msg, idx) => {
        const isChanged = changedSet.has(idx)
        if (deltaOnly && !isChanged) return
        const role = (msg && typeof msg === 'object' && typeof msg.role === 'string') ? msg.role : 'unknown'
        const rawText = formatMessageBody(msg)
        const isLong = rawText.length > MSG_PREVIEW_LIMIT
        let expanded = false
        const pre = h('pre', { className: 'code-block' }, isLong ? `${rawText.slice(0, MSG_PREVIEW_LIMIT)}\n… (共 ${rawText.length} 字符)` : rawText)
        const toggleBtn = isLong ? h('button', {
          className: 'btn btn-sm',
          type: 'button',
          onClick: () => {
            expanded = !expanded
            pre.textContent = expanded ? rawText : `${rawText.slice(0, MSG_PREVIEW_LIMIT)}\n… (共 ${rawText.length} 字符)`
            toggleBtn.textContent = expanded ? '收起' : `展开全文 (${rawText.length} 字符)`
          },
        }, `展开全文 (${rawText.length} 字符)`) : null

        nodes.push(h('div', { className: 'msg-card', dataset: isChanged ? { delta: 'new' } : {} },
          h('div', { className: 'msg-head' },
            h('span', { className: 'mono health-label' }, `#${idx}`),
            h('span', { className: `pill ${role === 'user' ? 'pill-accent' : role === 'tool' ? 'pill-warn' : 'pill-muted'}` }, role),
            isChanged ? h('span', { className: 'pill pill-accent' }, 'NEW') : null,
            h('span', { className: 'mono health-label' }, `${rawText.length} chars`),
            h('span', { className: 'spacer' }),
            toggleBtn,
          ),
          pre,
        ))
      })
      return nodes
    }

    openInspector(`模型调用 ${call.turn}.${call.step} · ${call.model}`, [copyBtn], renderBody())
  } catch (err) {
    if (gen !== inspectorGen) return
    inspectorLoading = false
    openInspector('加载模型调用失败', [], [h('div', { className: 'empty-state' }, String(err.message || err))])
  }
}

function formatMessageBody(msg) {
  if (typeof msg === 'string') return msg
  if (!msg || typeof msg !== 'object') return JSON.stringify(msg)
  const content = msg.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object' && typeof part.text === 'string' && Object.keys(part).length <= 3) {
        return part.type && part.type !== 'text' ? `[${part.type}]\n${part.text}` : part.text
      }
      return JSON.stringify(part, null, 2)
    }).join('\n\n')
  }
  return JSON.stringify(msg, null, 2)
}

async function inspectStep(sessionId, seq) {
  const gen = ++inspectorGen
  inspectorLoading = true
  openInspector(`步骤 #${seq} · 加载中…`, [], [h('div', { className: 'empty-state' }, '加载步骤详情…')])
  try {
    const s = await api(`/api/step?sessionId=${encodeURIComponent(sessionId)}&seq=${seq}`)
    if (gen !== inspectorGen) return
    inspectorLoading = false
    const copyBtn = h('button', {
      className: 'btn btn-sm',
      type: 'button',
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(JSON.stringify(s, null, 2))
          copyBtn.textContent = '已复制'
          setTimeout(() => { copyBtn.textContent = '复制 JSON' }, 1500)
        } catch {}
      },
    }, '复制 JSON')

    const body = [
      h('div', { className: 'row-meta' },
        h('span', { className: `pill ${s.status && s.status !== 'completed' ? 'pill-error' : 'pill-accent'}` }, s.status || s.kind),
        s.name ? h('span', null, s.name) : null,
        h('span', null, fmtTime(s.at)),
        h('span', null, `存储 ${fmtBytes(s.bytes)}`),
        s.callId ? h('span', null, `callId=${s.callId}`) : null,
      ),
    ]
    if (s.text !== null) {
      body.push(h('div', { className: 'section-label' }, 'Thought'), h('pre', { className: 'code-block' }, s.text))
    }
    if (s.args !== null) {
      body.push(h('div', { className: 'section-label' }, 'Args'), h('pre', { className: 'code-block' }, typeof s.args === 'string' ? s.args : JSON.stringify(s.args, null, 2)))
    }
    if (s.result !== null) {
      body.push(h('div', { className: 'section-label' }, 'Result'), h('pre', { className: 'code-block' }, typeof s.result === 'string' ? s.result : JSON.stringify(s.result, null, 2)))
    }
    if (s.meta !== null) {
      body.push(h('div', { className: 'section-label' }, 'step_meta'), h('pre', { className: 'code-block' }, typeof s.meta === 'string' ? s.meta : JSON.stringify(s.meta, null, 2)))
    }
    openInspector(`步骤 #${s.seq} · ${s.name || s.kind}`, [copyBtn], body)
  } catch (err) {
    if (gen !== inspectorGen) return
    inspectorLoading = false
    openInspector('加载步骤失败', [], [h('div', { className: 'empty-state' }, String(err.message || err))])
  }
}

async function inspectTrace(traceId) {
  const gen = ++inspectorGen
  inspectorLoading = true
  openInspector(`Trace ${traceId.slice(0, 12)}…`, [], [h('div', { className: 'empty-state' }, '重建跨进程 Span 树…')])
  try {
    const tree = await api(`/api/trace?traceId=${encodeURIComponent(traceId)}`)
    if (gen !== inspectorGen) return
    inspectorLoading = false
    const filterBtn = h('button', {
      className: 'btn btn-sm',
      type: 'button',
      onClick: () => {
        state.diagFilter.traceId = tree.traceId
        setView('diagnostics', { keepInspector: true })
      },
    }, '在诊断流中筛选')

    const flatRows = []
    const walk = (node, depth) => {
      flatRows.push({ node, depth })
      for (const child of node.children) walk(child, depth + 1)
    }
    for (const root of tree.roots) walk(root, 0)

    const renderNode = ({ node, depth }) => {
      const leftPct = Math.min(98, (node.offsetMs / Math.max(1, tree.totalDurationMs)) * 100)
      const widthPct = Math.max(1.5, Math.min(100 - leftPct, (Math.max(1, node.durationMs) / Math.max(1, tree.totalDurationMs)) * 100))
      return h('div', { className: 'span-node', dataset: node.isProblem ? { problem: 'true' } : {} },
        h('div', { className: 'row-top', style: depth > 0 ? { paddingLeft: `${Math.min(depth, 8) * 16}px` } : undefined },
          depth > 0 ? h('span', { className: 'span-depth-mark' }, '↳') : null,
          h('span', { className: 'pill pill-accent' }, node.component),
          h('span', { className: 'row-title' }, node.operation),
          node.parentMissing ? h('span', { className: 'pill pill-warn', title: `parentSpanId=${node.parentSpanId}` }, '父 Span 未在当前窗口') : null,
          node.outcome ? h('span', { className: `pill ${node.outcome === 'completed' ? 'pill-muted' : 'pill-error'}` }, node.outcome) : null,
          node.reason ? h('span', { className: 'pill pill-warn' }, node.reason) : null,
          h('span', { className: 'spacer' }),
          h('span', { className: 'mono health-label' }, `+${fmtMs(node.offsetMs)} · ${fmtMs(node.durationMs)}`),
        ),
        node.stages.length ? h('div', { className: 'row-meta', style: depth > 0 ? { paddingLeft: `${Math.min(depth, 8) * 16}px` } : undefined }, `stages: ${node.stages.join(' → ')}`) : null,
        h('div', { className: 'waterfall-track' },
          h('div', { className: 'waterfall-seg', dataset: node.isProblem ? { problem: 'true' } : {}, style: { left: `${leftPct.toFixed(2)}%`, width: `${widthPct.toFixed(2)}%` } }),
        ),
        h('details', { className: 'span-details' },
          h('summary', { className: 'mono health-label span-summary' }, `${node.events.length} 条事件`),
          h('pre', { className: 'code-block' }, JSON.stringify(node.events.map(e => ({
            time: e.time, event: e.event, stage: e.stage, outcome: e.outcome, reason: e.reason, metrics: e.metrics,
          })), null, 2)),
        ),
      )
    }

    const headerMeta = h('div', { className: 'row-meta' },
      h('span', null, `traceId=${tree.traceId}`),
      h('span', null, `${tree.eventCount} 条事件`),
      h('span', null, `总跨度 ${fmtMs(tree.totalDurationMs)}`),
      h('span', null, fmtTime(tree.startAt)),
    )
    const linksRow = tree.linkedSessions.length
      ? h('div', { className: 'filter-row' },
          h('span', { className: 'health-label' }, '关联会话：'),
          ...tree.linkedSessions.map(target => h('button', {
            className: 'btn btn-sm btn-accent',
            type: 'button',
            onClick: () => { if (target.sessionId) void openSessionAndMaybeInspect(target.sessionId) },
          }, `${target.title} (${target.rawId.slice(0, 8)})`)),
        )
      : null

    openInspector(`Trace ${tree.traceId.slice(0, 12)} · ${fmtMs(tree.totalDurationMs)}`, [filterBtn], [
      headerMeta,
      linksRow,
      ...flatRows.map(renderNode),
    ])
  } catch (err) {
    if (gen !== inspectorGen) return
    inspectorLoading = false
    openInspector('加载 Trace 树失败', [], [h('div', { className: 'empty-state' }, String(err.message || err))])
  }
}

function renderProblemsView() {
  const p = state.problems
  if (!p) return h('div', { className: 'empty-state' }, '加载异常与慢操作…')
  const legacyMsg = unsupportedTraceMessage(state.overview?.storage.traceDb)

  const callsCard = h('section', { className: 'card' },
    h('div', { className: 'card-head' },
      h('div', { className: 'card-title' }, '失败 / 重试 / 慢模型调用', h('span', { className: `pill ${p.calls.length ? 'pill-error' : 'pill-muted'}` }, p.calls.length)),
      h('select', {
        className: 'select-field',
        'aria-label': '慢调用阈值',
        onChange: (e) => { state.slowCallMs = Number(e.target.value); void refreshCurrentView() },
      }, ...[3000, 5000, 10000, 20000].map(ms => h('option', { value: ms, selected: state.slowCallMs === ms }, `慢阈值 ≥ ${ms / 1000}s`))),
    ),
    h('div', { className: 'card-body' }, p.calls.length
      ? p.calls.map(item => h('button', {
          className: 'row-item',
          type: 'button',
          dataset: { tone: item.call.status === 'failed' ? 'error' : 'warn' },
          onClick: () => void openSessionAndMaybeInspect(item.call.sessionId, { type: 'call', turn: item.call.turn, step: item.call.step }),
        },
          h('div', { className: 'row-top' },
            entityPill(item.session),
            h('span', { className: 'row-title' }, item.session.title),
            ...item.reasons.map(r => h('span', { className: `pill ${r === 'failed' ? 'pill-error' : 'pill-warn'}` }, r)),
          ),
          h('div', { className: 'row-meta' },
            h('span', null, `T${item.call.turn}.S${item.call.step}`),
            h('span', null, item.call.model),
            h('span', null, `耗时 ${fmtMs(item.call.durationMs)}`),
            h('span', null, `in=${fmtTokens(item.call.inputTokens)} out=${fmtTokens(item.call.outputTokens)}`),
            h('span', { className: 'spacer' }),
            h('span', null, fmtTime(item.call.at)),
          ),
        ))
      : h('div', { className: 'empty-state' }, legacyMsg || '暂无失败、重试或慢模型调用')),
  )

  const stepsCard = h('section', { className: 'card' },
    h('div', { className: 'card-head' },
      h('div', { className: 'card-title' }, '失败 / 未完成工具步骤', h('span', { className: `pill ${p.steps.length ? 'pill-error' : 'pill-muted'}` }, p.steps.length)),
    ),
    h('div', { className: 'card-body' }, p.steps.length
      ? p.steps.map(item => h('button', {
          className: 'row-item',
          type: 'button',
          dataset: { tone: item.status === 'failed' ? 'error' : 'warn' },
          onClick: () => void openSessionAndMaybeInspect(item.sessionId, { type: 'step', seq: item.seq }),
        },
          h('div', { className: 'row-top' },
            h('span', { className: 'pill pill-error' }, item.name),
            h('span', { className: 'pill pill-warn' }, item.errorCode || item.status),
            h('span', { className: 'row-title' }, item.session.title),
          ),
          item.argsPreview ? h('div', { className: 'row-sub mono' }, item.argsPreview) : null,
          h('div', { className: 'row-meta' },
            h('span', null, `seq #${item.seq}`),
            h('span', null, item.sessionId.slice(0, 12)),
            h('span', { className: 'spacer' }),
            h('span', null, fmtTime(item.at)),
          ),
        ))
      : h('div', { className: 'empty-state' }, legacyMsg || '暂无失败或中止的工具步骤')),
  )

  const diagCard = h('section', { className: 'card' },
    h('div', { className: 'card-head' },
      h('div', { className: 'card-title' }, '诊断异常 / 慢操作 / 丢弃', h('span', { className: `pill ${p.diagnostics.length ? 'pill-error' : 'pill-muted'}` }, p.diagnostics.length)),
    ),
    h('div', { className: 'card-body' }, p.diagnostics.length
      ? p.diagnostics.map(rec => {
          const target = rec.primaryTarget
          return h('button', {
            className: 'row-item',
            type: 'button',
            dataset: { tone: rec.outcome === 'failed' ? 'error' : 'warn' },
            onClick: () => void inspectTrace(rec.traceId),
          },
            h('div', { className: 'row-top' },
              h('span', { className: 'pill pill-accent' }, rec.component),
              h('span', { className: 'row-title' }, `${rec.operation} · ${rec.event}`),
              rec.outcome ? h('span', { className: 'pill pill-error' }, rec.outcome) : null,
              rec.reason ? h('span', { className: 'pill pill-warn' }, rec.reason) : null,
            ),
            h('div', { className: 'row-meta' },
              target ? h('span', null, `关联：${target.title}`) : null,
              rec.stage ? h('span', null, `stage=${rec.stage}`) : null,
              typeof rec.metrics.durationMs === 'number' ? h('span', null, fmtMs(rec.metrics.durationMs)) : null,
              h('span', { className: 'spacer' }),
              h('span', null, fmtTime(rec.at)),
            ),
          )
        })
      : h('div', { className: 'empty-state' }, '最近诊断窗口内无异常事件')),
  )

  const effectsCard = h('section', { className: 'card' },
    h('div', { className: 'card-head' },
      h('div', { className: 'card-title' }, '待投递 / 重试中 Effects 队列', h('span', { className: `pill ${p.effects.length ? 'pill-warn' : 'pill-muted'}` }, p.effects.length)),
    ),
    h('div', { className: 'card-body' }, p.effects.length
      ? p.effects.map(eff => h('div', { className: 'row-item row-static', dataset: { tone: eff.attempts > 0 ? 'error' : 'warn' } },
          h('div', { className: 'row-top' },
            h('span', { className: 'pill pill-warn' }, eff.kind),
            h('span', { className: 'row-title mono' }, eff.key),
            h('span', { className: `pill ${eff.attempts > 0 ? 'pill-error' : 'pill-muted'}` }, `attempts=${eff.attempts}`),
          ),
          h('div', { className: 'row-sub mono' }, eff.payloadPreview),
          h('div', { className: 'row-meta' },
            h('span', null, `due ${fmtTime(eff.dueAt)}`),
            eff.overdueMs > 0 ? h('span', null, `已逾期 ${fmtMs(eff.overdueMs)}`) : null,
          ),
        ))
      : h('div', { className: 'empty-state' }, 'effects 队列为空，无积压')),
  )

  return h('div', { className: 'grid-2' }, callsCard, stepsCard, diagCard, effectsCard)
}

function renderSessionsView() {
  const filters = [
    ['all', '全部'],
    ['main', '主对话'],
    ['task', '后台任务'],
    ['errors', '仅异常'],
  ]
  const leftPane = h('section', { className: 'split-pane' },
    h('div', { className: 'pane-toolbar' },
      h('div', { className: 'filter-row' }, ...filters.map(([key, label]) => h('button', {
        className: 'btn btn-sm',
        type: 'button',
        'aria-pressed': state.sessionFilter === key ? 'true' : 'false',
        onClick: () => { state.sessionFilter = key; void refreshCurrentView({ resetUnmatchedSelection: true }) },
      }, label))),
      h('input', {
        className: 'field',
        type: 'search',
        value: state.sessionQuery,
        placeholder: '按标题 / sessionId / 目录筛选…',
        onInput: (e) => { state.sessionQuery = e.target.value },
        onKeydown: (e) => {
          if (e.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter') void refreshCurrentView({ resetUnmatchedSelection: true })
        },
      }),
    ),
    h('div', { className: 'pane-scroll' }, state.sessions.length
      ? state.sessions.map(item => h('button', {
          className: 'row-item',
          type: 'button',
          dataset: {
            sessionId: item.session.sessionId,
            selected: state.selectedSessionId === item.session.sessionId ? 'true' : 'false',
            ...(item.failedCalls > 0 || item.failedSteps > 0 ? { tone: 'error' } : item.retriedCalls > 0 || item.slowCalls > 0 ? { tone: 'warn' } : {}),
          },
          onClick: () => void openSessionAndMaybeInspect(item.session.sessionId, null, { reuseList: true }),
        },
          h('div', { className: 'row-top' },
            entityPill(item.session),
            h('span', { className: 'row-title' }, item.session.title),
          ),
          h('div', { className: 'row-meta' },
            h('span', null, `${item.callCount} 调用`),
            h('span', null, `${item.stepCount} 工具步骤`),
            item.failedCalls + item.failedSteps > 0 ? h('span', { className: 'pill pill-error' }, `${item.failedCalls + item.failedSteps} 异常`) : null,
            item.payloadBytes > 0 ? h('span', null, fmtBytes(item.payloadBytes)) : null,
            h('span', { className: 'spacer' }),
            h('span', null, fmtTime(item.lastAt)),
          ),
        ))
      : h('div', { className: 'empty-state' }, '未找到匹配的会话')),
  )

  return h('div', { className: 'split-view' }, leftPane, h('section', { id: 'timeline-pane', className: 'split-pane' }, ...renderTimelinePaneNodes()))
}

function renderTimelinePaneNodes() {
  const tl = state.timeline
  const unsupportedNotice = unsupportedTraceMessage(state.overview?.storage.traceDb)
  if (timelineLoading) {
    return [h('div', { className: 'empty-state' }, '加载会话时间线…')]
  }
  if (timelineError) {
    return [h('div', { className: 'empty-state' }, `加载会话失败：${timelineError}`)]
  }
  if (!tl) {
    return [h('div', { className: 'empty-state' }, unsupportedNotice || '在左侧选择一个会话以查看完整模型调用、工具步骤与关联诊断时间线')]
  }
  const maxCallDur = Math.max(1000, ...tl.items.filter(i => i.itemKind === 'call').map(i => i.call.durationMs || 0))
  return [
    h('div', { className: 'session-header' },
      h('div', { className: 'row-top' },
        entityPill(tl.session),
        h('span', { className: 'session-title' }, tl.session.title),
        tl.session.status ? h('span', { className: 'pill pill-muted' }, tl.session.status) : null,
      ),
      h('div', { className: 'row-meta' },
        h('span', null, `session=${tl.session.sessionId}`),
        tl.session.cwd ? h('span', null, `cwd=${tl.session.cwd}`) : null,
        h('span', null, `${tl.summary.callCount} 调用 (${tl.summary.failedCalls} 失败)`),
        h('span', null, `${tl.summary.stepCount} 步骤 (${tl.summary.failedSteps} 异常)`),
        h('span', null, `${tl.summary.diagCount} 关联诊断`),
        h('span', null, `tokens in=${fmtTokens(tl.summary.totalInputTokens)} out=${fmtTokens(tl.summary.totalOutputTokens)}`),
        h('span', null, `总模型耗时 ${fmtMs(tl.summary.totalDurationMs)}`),
        h('span', null, `正文占用 ${fmtBytes(tl.summary.payloadBytes)}`),
      ),
    ),
    h('div', { className: 'pane-scroll' },
      unsupportedNotice ? h('div', { className: 'empty-state' }, unsupportedNotice) : null,
      tl.hasMore && tl.nextCursor
        ? h('button', {
            className: 'btn btn-sm',
            type: 'button',
            onClick: () => void loadOlderTimeline(),
          }, `加载更早记录（已展示 ${tl.items.length} / 共 ${tl.summary.callCount + tl.summary.stepCount + tl.summary.diagCount} 条）`)
        : null,
      tl.items.length
        ? tl.items.map(item => {
            if (item.itemKind === 'call') {
              const c = item.call
              const dur = c.durationMs || 0
              const pct = Math.max(4, Math.min(100, Math.round((dur / maxCallDur) * 100)))
              const tone = c.status === 'failed' ? 'error' : dur >= state.slowCallMs ? 'warn' : undefined
              return h('button', {
                className: 'row-item',
                type: 'button',
                dataset: tone ? { tone } : {},
                onClick: () => void inspectCall(c.sessionId, c.turn, c.step),
              },
                h('div', { className: 'row-top' },
                  h('span', { className: 'pill pill-accent' }, `MODEL T${c.turn}.S${c.step}`),
                  h('span', { className: `pill ${c.status === 'failed' ? 'pill-error' : c.status === 'running' ? 'pill-warn' : 'pill-muted'}` }, c.status),
                  h('span', { className: 'row-title mono' }, c.model),
                  c.attempts > 1 ? h('span', { className: 'pill pill-warn' }, `retry×${c.attempts}`) : null,
                  !item.hasPayload ? h('span', { className: 'pill pill-muted' }, '仅摘要') : null,
                  h('span', { className: 'spacer' }),
                  h('span', { className: 'dur-bar-wrap' }, h('span', { className: 'dur-bar', dataset: tone ? { tone } : {}, style: { width: `${pct}%` } })),
                  h('span', { className: 'mono' }, fmtMs(c.durationMs)),
                ),
                h('div', { className: 'row-meta' },
                  h('span', null, `in=${fmtTokens(c.inputTokens)} out=${fmtTokens(c.outputTokens)}`),
                  item.rawChars !== null ? h('span', null, `prompt ${fmtTokens(item.rawChars)} chars`) : null,
                  h('span', { className: 'spacer' }),
                  h('span', null, fmtTime(c.at)),
                ),
              )
            }
            if (item.itemKind === 'step') {
              const isErr = item.kind === 'tool' && item.status && item.status !== 'completed'
              return h('button', {
                className: 'row-item',
                type: 'button',
                dataset: isErr ? { tone: 'error' } : {},
                onClick: () => void inspectStep(tl.session.sessionId, item.seq),
              },
                h('div', { className: 'row-top' },
                  h('span', { className: `pill ${item.kind === 'thought' ? 'pill-muted' : isErr ? 'pill-error' : 'pill-warn'}` }, item.kind === 'thought' ? 'THOUGHT' : `TOOL ${item.name || ''}`),
                  item.status ? h('span', { className: `pill ${isErr ? 'pill-error' : 'pill-muted'}` }, item.status) : null,
                  h('span', { className: 'row-sub mono' }, item.preview || '(empty)'),
                  h('span', { className: 'spacer' }),
                  h('span', { className: 'mono health-label' }, `${fmtBytes(item.bytes)} · ${fmtTime(item.at)}`),
                ),
              )
            }
            const r = item.record
            return h('button', {
              className: 'row-item',
              type: 'button',
              dataset: r.isProblem ? { tone: r.outcome === 'failed' ? 'error' : 'warn' } : {},
              onClick: () => void inspectTrace(r.traceId),
            },
              h('div', { className: 'row-top' },
                h('span', { className: 'pill pill-muted' }, `DIAG ${r.component}`),
                item.scope === 'conversation' ? h('span', { className: 'pill pill-muted' }, '对话级') : null,
                h('span', { className: 'mono' }, `${r.operation} · ${r.event}`),
                r.stage ? h('span', { className: 'pill pill-muted' }, r.stage) : null,
                r.outcome ? h('span', { className: `pill ${r.outcome === 'completed' ? 'pill-muted' : 'pill-error'}` }, r.outcome) : null,
                r.reason ? h('span', { className: 'pill pill-warn' }, r.reason) : null,
                h('span', { className: 'spacer' }),
                h('span', { className: 'mono health-label' }, fmtTime(r.at)),
              ),
            )
          })
        : h('div', { className: 'empty-state' }, '该会话暂无可展示的调用、步骤或诊断记录')),
  ]
}

function updateTimelinePane() {
  const pane = document.getElementById('timeline-pane')
  if (state.view !== 'sessions' || !pane) { renderMain(); return }
  for (const btn of document.querySelectorAll('.split-view .row-item[data-session-id]')) {
    btn.dataset.selected = btn.dataset.sessionId === state.selectedSessionId ? 'true' : 'false'
  }
  pane.replaceChildren(...renderTimelinePaneNodes())
}

function renderDiagnosticsView() {
  const f = state.diagFilter
  const toolbar = h('div', { className: 'diag-toolbar' },
    h('select', {
      className: 'select-field',
      'aria-label': '组件筛选',
      onChange: (e) => { f.component = e.target.value; void refreshCurrentView() },
    }, ...COMPONENTS.map(c => h('option', { value: c, selected: f.component === c }, c || '全部组件'))),
    h('button', {
      className: 'btn btn-sm',
      type: 'button',
      'aria-pressed': f.onlyProblems ? 'true' : 'false',
      onClick: () => { f.onlyProblems = !f.onlyProblems; void refreshCurrentView() },
    }, '仅看异常/慢操作'),
    h('input', {
      className: 'field field-compact',
      type: 'search',
      value: f.traceId,
      placeholder: '按 traceId 精确筛选',
      onInput: (e) => { f.traceId = e.target.value },
      onKeydown: (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === 'Enter') void refreshCurrentView() },
    }),
    h('input', {
      className: 'field field-med',
      type: 'search',
      value: f.query,
      placeholder: '搜 operation / reason / 对话标题…',
      onInput: (e) => { f.query = e.target.value },
      onKeydown: (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === 'Enter') void refreshCurrentView() },
    }),
    h('button', { className: 'btn btn-sm btn-accent', type: 'button', onClick: () => void refreshCurrentView() }, '筛选'),
    f.traceId ? h('button', { className: 'btn btn-sm', type: 'button', onClick: () => { f.traceId = ''; void refreshCurrentView() } }, '清除 traceId') : null,
    h('span', { className: 'spacer' }),
    state.diagnostics ? h('span', { className: 'mono health-label' }, `展示 ${state.diagnostics.items.length} / 窗口 ${state.diagnostics.totalLoaded} 条`) : null,
  )

  const items = state.diagnostics?.items || []
  const table = h('table', { className: 'diag-table' },
    h('thead', null, h('tr', null,
      h('th', null, '时间'),
      h('th', null, '组件'),
      h('th', null, 'Operation / Event'),
      h('th', null, 'Stage / Outcome / Reason'),
      h('th', null, 'Metrics'),
      h('th', null, '反查实体 / Trace'),
    )),
    h('tbody', null, items.length
      ? items.map(rec => {
          const target = rec.primaryTarget
          const metricStr = Object.entries(rec.metrics).map(([k, v]) => `${k}=${v}`).join(' ')
          return h('tr', {
            dataset: rec.isProblem ? { problem: 'true' } : {},
            onClick: () => void inspectTrace(rec.traceId),
          },
            h('td', { className: 'mono td-nowrap' }, fmtTime(rec.at)),
            h('td', null, h('span', { className: 'pill pill-accent' }, rec.component)),
            h('td', { className: 'mono' }, `${rec.operation} · ${rec.event}`),
            h('td', null,
              rec.stage ? h('span', { className: 'pill pill-muted pill-gap' }, rec.stage) : null,
              rec.outcome ? h('span', { className: `pill pill-gap ${rec.outcome === 'completed' ? 'pill-muted' : 'pill-error'}` }, rec.outcome) : null,
              rec.reason ? h('span', { className: 'pill pill-warn' }, rec.reason) : null,
            ),
            h('td', { className: 'mono health-label' }, metricStr || '-'),
            h('td', null,
              target?.sessionId
                ? h('button', {
                    className: 'link-btn',
                    type: 'button',
                    onClick: (e) => {
                      e.stopPropagation()
                      void openSessionAndMaybeInspect(target.sessionId)
                    },
                  }, target.title)
                : target
                  ? h('span', { className: 'health-label' }, target.title)
                  : h('span', { className: 'mono health-label' }, rec.traceId.slice(0, 12)),
            ),
          )
        })
      : h('tr', null, h('td', { colSpan: 6, className: 'empty-state' }, '当前条件下无诊断事件'))),
  )

  return h('div', { className: 'diag-layout' }, toolbar, h('div', { className: 'diag-table-wrap' }, table))
}

function renderMain() {
  const root = document.getElementById('main-content')
  if (state.view === 'problems') root.replaceChildren(renderProblemsView())
  else if (state.view === 'sessions') root.replaceChildren(renderSessionsView())
  else root.replaceChildren(renderDiagnosticsView())
}

async function refreshCurrentView(opts = {}) {
  const gen = ++viewGen
  timelinePageGen += 1
  const resetUnmatchedSelection = Boolean(opts.resetUnmatchedSelection)
  if (resetUnmatchedSelection && inspectorLoading) closeInspector()
  if (state.view === 'sessions' && resetUnmatchedSelection) {
    timelineLoading = true
    timelineError = null
    state.timeline = null
    renderMain()
  }
  try {
    const ovPromise = api('/api/overview')
    if (state.view === 'problems') {
      const [ov, problems] = await Promise.all([ovPromise, api(`/api/problems?slowMs=${state.slowCallMs}`)])
      if (gen !== viewGen) return
      state.overview = ov
      state.problems = problems
    } else if (state.view === 'sessions') {
      const reqKey = currentSessionsKey()
      const prevSelected = state.selectedSessionId
      const [ov, sessionsRes] = await Promise.all([
        ovPromise,
        api(`/api/sessions?filter=${encodeURIComponent(state.sessionFilter)}&q=${encodeURIComponent(state.sessionQuery)}`),
      ])
      if (gen !== viewGen) return
      state.overview = ov
      state.sessions = sessionsRes.items
      const hasActiveSelected = state.selectedSessionId && state.sessions.some(s => s.session.sessionId === state.selectedSessionId)
      if (!state.selectedSessionId || (resetUnmatchedSelection && !hasActiveSelected)) {
        state.selectedSessionId = state.sessions[0]?.session.sessionId ?? null
      }
      if (state.selectedSessionId !== prevSelected && inspectorLoading) closeInspector()
      if (state.selectedSessionId) {
        const tl = await api(`/api/session?id=${encodeURIComponent(state.selectedSessionId)}`)
        if (gen !== viewGen) return
        timelineLoading = false
        timelineError = null
        state.timeline = tl
      } else {
        timelineLoading = false
        timelineError = null
        state.timeline = null
      }
      loadedSessionsKey = reqKey
    } else {
      const f = state.diagFilter
      const params = new URLSearchParams()
      if (f.component) params.set('component', f.component)
      if (f.onlyProblems) params.set('onlyProblems', '1')
      if (f.traceId.trim()) params.set('traceId', f.traceId.trim())
      if (f.query.trim()) params.set('q', f.query.trim())
      const [ov, diag] = await Promise.all([ovPromise, api(`/api/diagnostics?${params.toString()}`)])
      if (gen !== viewGen) return
      state.overview = ov
      state.diagnostics = diag
    }
    renderHealthStrip()
    renderMain()
  } catch (err) {
    if (gen !== viewGen) return
    document.getElementById('main-content').replaceChildren(h('div', { className: 'empty-state' }, `加载失败：${err.message || err}`))
  }
}

async function loadOlderTimeline() {
  const tl = state.timeline
  if (!tl || !tl.hasMore || !tl.nextCursor) return
  const startViewGen = viewGen
  const pageGen = ++timelinePageGen
  const params = new URLSearchParams({ id: tl.session.sessionId, cursor: tl.nextCursor })
  try {
    const older = await api(`/api/session?${params.toString()}`)
    if (startViewGen !== viewGen || pageGen !== timelinePageGen || state.selectedSessionId !== tl.session.sessionId || state.timeline !== tl) return
    state.timeline = {
      ...older,
      items: [...older.items, ...state.timeline.items],
    }
    updateTimelinePane()
  } catch (err) {
    if (startViewGen !== viewGen || pageGen !== timelinePageGen || state.selectedSessionId !== tl.session.sessionId || state.timeline !== tl) return
    openInspector('加载更早记录失败', [], [h('div', { className: 'empty-state' }, String(err.message || err))])
  }
}

async function handleJump(raw) {
  const q = raw.trim()
  if (!q) return
  const gen = ++viewGen
  try {
    const res = await api(`/api/jump?q=${encodeURIComponent(q)}`)
    if (gen !== viewGen) return
    if (res.kind === 'session' && res.sessionId) {
      await openSessionAndMaybeInspect(res.sessionId)
    } else if (res.kind === 'trace' && res.traceId) {
      state.diagFilter.traceId = res.traceId
      setView('diagnostics')
      void inspectTrace(res.traceId)
    } else {
      state.sessionQuery = res.query || q
      state.sessionFilter = 'all'
      state.view = 'sessions'
      for (const tab of document.querySelectorAll('.nav-tab')) {
        tab.setAttribute('aria-selected', tab.dataset.view === 'sessions' ? 'true' : 'false')
      }
      void refreshCurrentView({ resetUnmatchedSelection: true })
    }
  } catch (err) {
    if (gen !== viewGen) return
    openInspector('定位失败', [], [h('div', { className: 'empty-state' }, String(err.message || err))])
  }
}

// Wire global UI controls & keyboard shortcuts
applyTheme()
for (const tab of document.querySelectorAll('.nav-tab')) {
  tab.addEventListener('click', () => setView(tab.dataset.view))
}
document.getElementById('btn-refresh').addEventListener('click', () => void refreshCurrentView())
document.getElementById('btn-theme').addEventListener('click', () => {
  state.theme = state.theme === 'light' ? 'dark' : 'light'
  localStorage.setItem('viva-observe-theme', state.theme)
  applyTheme()
})
document.getElementById('inspector-close').addEventListener('click', closeInspector)
document.getElementById('jump-form').addEventListener('submit', (e) => {
  e.preventDefault()
  void handleJump(document.getElementById('jump-input').value)
})
window.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'Escape' && state.inspectorOpen) { closeInspector(); return }
  const activeTag = document.activeElement?.tagName
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return
  if (e.key === '/') { e.preventDefault(); document.getElementById('jump-input').focus(); return }
  if (e.key === 'r' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); void refreshCurrentView(); return }
  if (e.key === '1') setView('problems')
  else if (e.key === '2') setView('sessions')
  else if (e.key === '3') setView('diagnostics')
})

void refreshCurrentView()
