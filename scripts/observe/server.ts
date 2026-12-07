import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createObserverStore, defaultVivaDataDir } from './data.ts'

const UI_DIR = path.join(import.meta.dirname, 'ui')
const STATIC_FILES: Readonly<Record<string, { file: string, contentType: string }>> = Object.freeze({
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', contentType: 'text/javascript; charset=utf-8' },
})

const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'none'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function parseIntParam(raw: string | null): number | undefined {
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isSafeInteger(n) ? n : undefined
}

export interface ObserveServerHandle {
  url: string
  port: number
  dataDir: string
  close: () => Promise<void>
}

export async function startObserveServer(options: {
  dataDir?: string
  port?: number
} = {}): Promise<ObserveServerHandle> {
  const dataDir = path.resolve(options.dataDir ?? defaultVivaDataDir())
  const requestedPort = options.port ?? 4789
  const store = createObserverStore(dataDir)

  const server = http.createServer((req, res) => {
    const host = req.headers.host ?? ''
    if (host && !LOOPBACK_HOST_RE.test(host)) {
      sendJson(res, 403, { error: 'Forbidden host' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Read-only observer: only GET is allowed' })
      return
    }

    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { error: 'Invalid URL' })
      return
    }

    const pathname = url.pathname
    const staticEntry = STATIC_FILES[pathname]
    if (staticEntry) {
      try {
        const body = fs.readFileSync(path.join(UI_DIR, staticEntry.file))
        res.writeHead(200, {
          'Content-Type': staticEntry.contentType,
          'Content-Length': String(body.length),
          'Cache-Control': 'no-store',
          'Content-Security-Policy': CSP,
          'X-Content-Type-Options': 'nosniff',
        })
        if (req.method === 'HEAD') res.end()
        else res.end(body)
      } catch {
        sendJson(res, 500, { error: 'Failed to load UI asset' })
      }
      return
    }

    try {
      const q = url.searchParams
      if (pathname === '/api/overview') {
        sendJson(res, 200, store.overview())
        return
      }
      if (pathname === '/api/problems') {
        sendJson(res, 200, store.problems({
          slowCallMs: parseIntParam(q.get('slowMs')),
          limit: parseIntParam(q.get('limit')),
        }))
        return
      }
      if (pathname === '/api/sessions') {
        sendJson(res, 200, {
          items: store.sessions({
            filter: q.get('filter') ?? undefined,
            query: q.get('q') ?? undefined,
            limit: parseIntParam(q.get('limit')),
          }),
        })
        return
      }
      if (pathname === '/api/session') {
        const id = q.get('id')?.trim()
        if (!id || id.length > 256) { sendJson(res, 400, { error: 'Missing or invalid session id' }); return }
        sendJson(res, 200, store.sessionTimeline(id, {
          limit: parseIntParam(q.get('limit')),
          cursor: q.get('cursor')?.trim() || undefined,
        }))
        return
      }
      if (pathname === '/api/call') {
        const sessionId = q.get('sessionId')?.trim()
        const turn = parseIntParam(q.get('turn'))
        const step = parseIntParam(q.get('step'))
        if (!sessionId || sessionId.length > 256 || turn === undefined || turn < 1 || step === undefined || step < 1) {
          sendJson(res, 400, { error: 'Invalid sessionId, turn, or step' })
          return
        }
        const result = store.callDetail(sessionId, turn, step)
        if (!result) { sendJson(res, 404, { error: 'Model call not found' }); return }
        sendJson(res, 200, result)
        return
      }
      if (pathname === '/api/step') {
        const sessionId = q.get('sessionId')?.trim()
        const seq = parseIntParam(q.get('seq'))
        if (!sessionId || sessionId.length > 256 || seq === undefined || seq < 0) {
          sendJson(res, 400, { error: 'Invalid sessionId or seq' })
          return
        }
        const result = store.stepDetail(sessionId, seq)
        if (!result) { sendJson(res, 404, { error: 'Step not found' }); return }
        sendJson(res, 200, result)
        return
      }
      if (pathname === '/api/diagnostics') {
        sendJson(res, 200, store.diagnostics({
          component: q.get('component')?.trim() || undefined,
          operation: q.get('operation')?.trim() || undefined,
          onlyProblems: q.get('onlyProblems') === '1' || q.get('onlyProblems') === 'true',
          traceId: q.get('traceId')?.trim() || undefined,
          query: q.get('q')?.trim() || undefined,
          limit: parseIntParam(q.get('limit')),
        }))
        return
      }
      if (pathname === '/api/trace') {
        const traceId = q.get('traceId')?.trim()
        if (!traceId || !/^[a-f0-9]{32}$/i.test(traceId)) {
          sendJson(res, 400, { error: 'Invalid traceId (expected 32 hex chars)' })
          return
        }
        const tree = store.traceTree(traceId)
        if (!tree) { sendJson(res, 404, { error: 'Trace not found in loaded diagnostic window' }); return }
        sendJson(res, 200, tree)
        return
      }
      if (pathname === '/api/jump') {
        const query = q.get('q') ?? ''
        sendJson(res, 200, store.jump(query))
        return
      }
      sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal observer error' })
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(requestedPort, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort
  const url = `http://127.0.0.1:${actualPort}`
  return {
    url,
    port: actualPort,
    dataDir,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  }
}

function openBrowser(url: string) {
  if (process.platform === 'darwin') execFile('open', [url], () => {})
  else if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', url], () => {})
  else execFile('xdg-open', [url], () => {})
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string' },
      port: { type: 'string', default: '4789' },
      open: { type: 'boolean', default: false },
    },
  })
  const port = Number(values.port ?? '4789')
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write(`[observe] Invalid port: ${String(values.port)}\n`)
    process.exit(1)
  }
  const handle = await startObserveServer({ dataDir: values['data-dir'], port })
  process.stdout.write(`Viva Observe (read-only) listening at ${handle.url}\n`)
  process.stdout.write(`Data directory: ${handle.dataDir}\n`)
  process.stdout.write('Press Ctrl+C to stop.\n')
  if (values.open) openBrowser(handle.url)
  const shutdown = () => { void handle.close().finally(() => process.exit(0)) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
