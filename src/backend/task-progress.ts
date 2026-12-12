import { t } from '../shared/i18n/translate.ts'
import { PROGRESS_CHARS, PROGRESS_EVENTS, PROGRESS_LIMIT, PROGRESS_TIMEOUT, type ProgressEvent, type ProgressRequest } from '../shared/task-progress.ts'

export type SummarizeProgress = (request: ProgressRequest, signal: AbortSignal) => Promise<string | null>
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const secret = /(?:bearer\s+|\bsk-[\w-]{8}|(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|密码|密钥)\s*["']?\s*[:=]|BEGIN .*PRIVATE KEY|[\w+.-]+@[\w.-]+\.|[\w+/=-]{36,})/i
const privateFile = /(?:^|[\\/])(?:\.env(?:\.|$)|\.ssh|\.aws|credentials|id_rsa|secrets?\.)|\.(?:pem|key|p12)$/i
const supported = new Set(['read', 'edit', 'write', 'grep', 'glob', 'bash', 'shell', 'web_search', 'web_fetch'])
const pathPattern = /(?:[a-z]:[\\/]|\/(?:Users|home|private|var|tmp)\/)[^\s"']+/gi

/** Keep complete, short lines. No raw arguments, tool credentials, images or whole command transcripts. */
export function excerpt(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const lines: string[] = []
  for (const part of content.slice(0, 3)) {
    const block = object(object(part).content)
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const numbered = block.text.startsWith('<path>') && block.text.slice(0, 2048).includes('<type>file</type>')
    const sample = block.text.length <= 4096 ? block.text : block.text.slice(0, 2048) + '\n' + block.text.slice(-2048)
    const text = sample.replace(/<path>[^\n]*<\/path>|<type>file<\/type>|<\/?content>/g, '').replace(pathPattern, '[path]')
    if (secret.test(text.slice(0, 4096))) return ''
    const selected = text.length <= 2048 ? text.split('\n') : [...text.slice(0, 1024).split('\n').slice(0, -1), ...text.slice(-1024).split('\n').slice(1)]
    for (const source of selected) {
      // Only remove line numbers inside DSH's read envelope, never from ordinary tool output.
      if (numbered && !/^\d+: /.test(source)) continue
      const line = (numbered ? source.replace(/^\d+: /, '') : source).trim()
      if (!line || line.length > 240 || secret.test(line) || /[\u0000-\u0008\u202a-\u202e\u2066-\u2069]/u.test(line)) continue
      lines.push(line.replace(/https?:\/\/\S+/gi, '[url]'))
    }
  }
  const unique = [...new Set(lines)]
  const tail = unique.pop()
  if (!tail) return ''
  const prefix: string[] = []
  let left = PROGRESS_CHARS - tail.length
  for (const line of unique) {
    if (line.length + 1 > left) break
    prefix.push(line)
    left -= line.length + 1
  }
  return [...prefix, tail].join('\n').slice(0, PROGRESS_CHARS)
}

// A citation is necessary but does not prove a separate assertion about tests, delivery or success.
const outcome = /通过|送达|成功|完成|已修复|已解决|已发送|已发布|已部署|失败|百分之|\d+\s*%|\b(?:pass(?:ed)?|fixed|resolved|delivered|sent|rolled out|succeeded|completed|failed|deployed)\b/i
export function validatedProgress(raw: unknown, events: ProgressEvent[]): string | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null
  let value
  try { value = object(JSON.parse(raw)) } catch { return null }
  const { summary, refs } = value
  if (Object.keys(value).length !== 2 || typeof summary !== 'string' || !Array.isArray(refs) || refs.length !== 1) return null
  const line = summary.trim()
  if (line.length < 4 || line.length > PROGRESS_LIMIT || secret.test(line) || outcome.test(line) ||
      /[\u0000-\u001f\u202a-\u202e\u2066-\u2069{}<>\x60]|https?:\/\/|\[path\]|\[url\]|[。！？!?].+|(?:^|\s)(?:system|assistant|user):/iu.test(line)) return null
  // A matching fragment cannot prove a paraphrase or preserve the surrounding negation.
  // Select a whole line from the latest observation and render the host's copy.
  const latest = events.at(-1)
  if (!latest) return null
  const ref = object(refs[0])
  if (Object.keys(ref).length !== 2 || ref.seq !== latest.seq || ref.quote !== line) return null
  return latest.text.split('\n').find(source => source === line) ?? null
}

interface Run {
  id: string
  calls: Map<string, { tool: string, file?: string }>
  files: Set<string>
  turn?: string
  events: ProgressEvent[]
  timer?: ReturnType<typeof setTimeout>
  flight?: AbortController
  sent: number
  next: number
  semantic?: boolean
  text?: string
}

export function createTaskProgress(summarize: SummarizeProgress | undefined, changed: (id: string, runId: string) => void,
  { coalesce = 350, interval = 6000, timeout = PROGRESS_TIMEOUT, enabled = (): boolean => true } = {}) {
  const runs = new Map<string, Run>()
  function drop(id: string) {
    const run = runs.get(id)
    runs.delete(id)
    if (run?.timer) clearTimeout(run.timer)
    run?.flight?.abort()
  }
  function show(id: string, run: Run, text: string) {
    if (runs.get(id) !== run || run.text === text) return
    run.text = text
    changed(id, run.id)
  }
  function schedule(id: string, run: Run) {
    if (!summarize || run.timer || run.flight || !run.turn || run.sent === run.events.at(-1)?.seq || runs.get(id) !== run) return
    const turn = run.turn
    run.timer = setTimeout(async () => {
      run.timer = undefined
      if (!enabled() || runs.get(id) !== run) return
      const events = run.events.slice()
      run.sent = events.at(-1)!.seq
      run.next = Date.now() + interval
      const flight = run.flight = new AbortController()
      const signal = AbortSignal.any([flight.signal, AbortSignal.timeout(timeout)])
      try {
        const raw = await summarize({ sessionId: id, turn, events }, signal)
        if (signal.aborted || runs.get(id) !== run || run.events.at(-1)?.seq !== run.sent) return
        const line = validatedProgress(raw, events)
        if (line) { run.semantic = true; show(id, run, line) }
      } catch { /* Optional display only. Retry only after new evidence. */ }
      finally {
        run.flight = undefined
        schedule(id, run)
      }
    }, Math.max(coalesce, run.next - Date.now()))
    run.timer.unref()
  }
  function accept(id: string, runId: string, seq: number, raw: unknown) {
    const update = object(raw)
    if (update.sessionUpdate === 'config_option_update') {
      const visible = runs.get(id)?.text
      drop(id)
      if (visible) changed(id, runId)
      return
    }
    const call = update.toolCallId
    if (typeof call !== 'string' || !call || call.length > 256) return
    let run = runs.get(id)
    if (run?.id !== runId) { drop(id); run = undefined }
    if (update.sessionUpdate === 'tool_call') {
      const tool = update.title
      if (typeof tool !== 'string' || !supported.has(tool)) return
      const file = object(update.rawInput).file_path
      if (typeof file === 'string' && (file.length > 1024 || privateFile.test(file))) return
      if (!run) {
        run = { id: runId, calls: new Map(), files: new Set(), events: [], next: 0, sent: 0 }
        runs.set(id, run)
      }
      if (run.calls.size < 32) run.calls.set(call, { tool, file: typeof file === 'string' ? file : undefined })
      return
    }
    if (!run || update.sessionUpdate !== 'tool_call_update') return
    const start = run.calls.get(call)
    run.calls.delete(call)
    if (!start || update.status !== 'completed') return
    const turn = update.progressTurn
    if (run.turn && run.turn !== turn) { drop(id); changed(id, runId); return }
    if (start.tool === 'read' && start.file) {
      if (run.files.size < 128 && !run.files.has(start.file)) {
        run.files.add(start.file)
        if (!run.semantic) show(id, run, t('task.progress.read', { count: run.files.size }))
      }
    } else run.files.clear()
    if (!summarize || !enabled() || typeof turn !== 'string' || !turn) return
    const text = excerpt(update.content)
    if (!text || run.events.at(-1)?.text === text) return
    run.turn = turn
    run.events = [...run.events, { seq, tool: start.tool, text }].slice(-PROGRESS_EVENTS)
    schedule(id, run)
  }
  // A new destination starts with fresh evidence, even when switching off and back within one turn.
  function reset() {
    for (const [id, run] of [...runs]) {
      drop(id)
      if (run.files.size) {
        runs.set(id, { id: run.id, files: run.files, calls: new Map(), events: [], next: 0, sent: 0,
          text: t('task.progress.read', { count: run.files.size }) })
      }
      if (run.semantic) changed(id, run.id)
    }
  }
  return { accept, drop, reset, clear: () => { for (const id of runs.keys()) drop(id) },
    text: (id: string, runId: string) => runs.get(id)?.id === runId ? runs.get(id)?.text : undefined }
}
