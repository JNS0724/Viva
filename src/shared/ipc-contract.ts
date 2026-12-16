import { operationId } from '../memory/contracts/memory-contract.ts'
import { MAX_REPLY_FILE_CHECKS } from './file-preview.ts'
import { memoryFileIdentity, memoryFileListRequest, memoryFileSetEnabledRequest, memoryFileUndoRequest, memoryFileCreateRequest, memoryFileEditRequest, memoryFileForgetRequest } from '../memory/contracts/file-management.ts'
import { MAX_QUOTE_ID_CHARS, MAX_QUOTE_TASK_TITLE_CHARS, MAX_QUOTE_TASKS, MAX_QUOTE_TEXT_CHARS, TIMELINE_LINK_RE } from './message-quote.ts'
import { z } from 'zod'

/**
 * What the window (preload.cjs) and the desktop island (desk-preload.cjs) may send the main process, channel
 * by channel: the outline of the arguments, with bounds loose enough for every real use. It is the first gate:
 * a page that sends anything else is refused here, in one place, before a handler runs. The handlers still
 * check what the values mean (an id that exists, a path inside the workspace, words within their limit).
 * test/ipc-contract.test.ts keeps this table, the preload scripts and the handlers in step.
 */
const MAX_TEXT_CHARS = 200_000
const MAX_ID_CHARS = 1_000
const MAX_PATH_CHARS = 4_096
const MAX_LIST = 5_000
const MAX_IMAGES = 50

const text = z.string().max(MAX_TEXT_CHARS)
const id = z.string().max(MAX_ID_CHARS)
const fileOwner = z.object({ taskId: id, runId: id, segmentId: id }).strict()
const path = z.string().max(MAX_PATH_CHARS)
const count = z.number().int().nonnegative()
const terminalSize = { cols: z.int().min(2).max(1000), rows: z.int().min(1).max(500) }
const record = z.looseObject({})
const images = z.array(z.looseObject({ id })).max(MAX_IMAGES)
const quotedTask = z.strictObject({
  id: z.string().min(1).max(MAX_QUOTE_ID_CHARS),
  title: z.string().min(1).max(MAX_QUOTE_TASK_TITLE_CHARS),
})
const messageQuote = z.strictObject({
  messageId: z.string().min(1).max(MAX_QUOTE_ID_CHARS).optional(),
  link: z.string().regex(TIMELINE_LINK_RE).optional(),
  text: z.string().min(1).max(MAX_QUOTE_TEXT_CHARS),
  truncated: z.boolean().optional(),
  tasks: z.array(quotedTask).max(MAX_QUOTE_TASKS).readonly().optional(),
})
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const fileQuote = z.strictObject({
  kind: z.literal('file'), name: z.string().min(1).max(255), heading: z.string().max(120),
  text: z.string().min(1).max(MAX_QUOTE_TEXT_CHARS), truncated: z.boolean(), scope: hash, documentId: hash, version: hash,
})
const resourceQuote = z.union([fileQuote, z.strictObject({
  kind: z.literal('web'), name: z.string().min(1).max(255), href: path,
  text: z.string().max(MAX_QUOTE_TEXT_CHARS), truncated: z.boolean(),
})])
const conversationQuote = z.union([messageQuote, resourceQuote])
const bytes = z.union([z.instanceof(Uint8Array), z.instanceof(ArrayBuffer)])
const none = z.tuple([])
const memoryReadOptions = z.strictObject({ budgetMs: z.number().positive().max(10_000) }).optional()
const QUERY = 'query'
/** A channel that only reads (QUERY_CHANNELS below): said here, where the channel is defined, not in a list apart. */
const read = <T extends z.ZodType>(schema: T): T => schema.describe(QUERY) as T

/** Each channel's arguments after the event, as a tuple; a trailing `.optional()` may be left out. */
export const IPC_ARGS = Object.freeze({
  'diagnostics:invoke': z.tuple([z.object({ channel: z.string().max(128), args: z.array(z.unknown()).max(16), diagnostics: z.unknown().optional() })]),
  'diagnostics:event': z.tuple([z.unknown()]),
  'diagnostics:export': none,
  'diagnostics:open-folder': none,
  'diagnostics:status': read(none),
  'diagnostics:binding': read(none),
  'diagnostics:health': read(z.tuple([z.unknown()])),
  'diagnostics:clear': none,
  'diagnostics:debug': z.tuple([z.boolean()]),
  'language:get': read(none),
  'language:set': z.tuple([z.enum(['system', 'zh-CN', 'en'])]),
  'terminal:command': z.tuple([count, z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('open'), cwd: path.min(1), ...terminalSize }),
    z.strictObject({ action: z.literal('resize'), ...terminalSize }),
    z.strictObject({ action: z.literal('write'), data: z.string().min(1).max(65536) }),
    z.strictObject({ action: z.literal('ack'), length: z.int().positive() }),
    z.strictObject({ action: z.literal('close') }),
  ])]),
  'browser:clear': none,
  'browser:excerpt': z.tuple([count, path]),
  'browser:command': z.tuple([count, z.union([
    z.strictObject({ action: z.enum(['open', 'accept', 'navigate']), href: path }),
    z.strictObject({ action: z.literal('layout'), rect: z.strictObject({
      x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive(),
    }).nullable() }),
    z.strictObject({ action: z.literal('find'), text: z.string().max(512), next: z.boolean() }),
    z.strictObject({ action: z.enum(['back', 'forward', 'reload', 'stop', 'close', 'in', 'out', 'reset', 'dismiss']) }),
  ])]),
  'theme:get': read(none),
  'theme:set': z.tuple([z.enum(['system', 'dark', 'light'])]),
  'agent:info': read(none),
  'agent:snapshot': read(z.tuple([z.strictObject({ budgetMs: z.number().positive().max(30_000) }).optional()])),
  'agent:waits': read(none),
  'agent:prompt': z.tuple([text, images.optional(), z.union([operationId, z.array(operationId).max(24)]).optional(), operationId.optional(), conversationQuote.optional()]),
  'agent:steer': z.tuple([text, operationId.optional(), conversationQuote.optional()]),
  'agent:cancel': z.tuple([z.strictObject({ conversationId: id.nullable(), sessionId: id.min(1), turnId: operationId })]),
  'agent:recover': none,
  'agent:compact': none,
  'agent:new-session': none,
  'agent:set-config': z.tuple([id, id]),
  'agent:permission': z.tuple([id, id.nullable()]),
  'agent:answer': z.tuple([id, z.array(record).max(MAX_LIST), operationId.optional()]),
  'agent:secrets': z.tuple([id, z.record(z.string(), z.unknown()).nullable()]),

  'shell:open-link': z.tuple([path]),
  'settings:get': read(none),
  'settings:save-key': z.tuple([id]),
  'settings:clear-key': none,
  'settings:set-desk-island': z.tuple([z.boolean()]),
  'settings:set-web-search': z.tuple([z.boolean()]),
  'settings:set-permission': z.tuple([id]),
  'settings:set-open-at-login': z.tuple([z.boolean()]),

  'images:keep': z.tuple([bytes]),
  'images:usage': read(none),
  'images:open-folder': none,
  'images:clear': none,
  'images:move': none,

  'models:get': read(none),
  'models:summary': z.tuple([id]),
  'models:add': z.tuple([record]),
  'models:update': z.tuple([id, record]),
  'models:remove': z.tuple([id]),
  'models:discover': read(z.tuple([record, id.optional()])),

  'history:load': read(none),
  'history:list': read(z.tuple([count.optional()])),
  'history:search': read(z.tuple([text])),
  'history:trace': read(z.tuple([id, z.number().optional()])),
  'history:model-request': read(z.tuple([id, id, count, count])),
  'history:pin': z.tuple([id, z.boolean()]),
  'history:delete': z.tuple([id]),
  'history:restore': z.tuple([id]),
  'history:export': z.tuple([id]),
  'history:segments-before': read(z.tuple([id, count.optional()])),
  'history:search-messages': read(z.tuple([text])),
  'history:review': read(z.tuple([z.object({ lastAt: z.number(), topicId: id }).nullable().optional(), z.enum(['all', 'tasks', 'files']).optional()])),
  'history:read': read(z.tuple([id, z.object({
    from: count.optional(), around: z.object({ segmentId: id, seq: count }).optional(), count: count.optional(), whole: z.boolean().optional(),
  }).optional()])),
  'history:locate': read(z.tuple([z.object({ segmentId: id, seq: count, messageId: count.optional() })])),

  'timeline:rewind': z.tuple([record]),
  'timeline:rewind-effects': read(z.tuple([record])),
  'timeline:folded': read(z.tuple([id])),
  'timeline:switch-path': z.tuple([id]),

  'task:files': read(z.tuple([path, fileOwner.nullable()])),
  'task:resolveFile': read(z.tuple([path, fileOwner, path, count])),
  'task:finished': read(none),
  'task:close': z.tuple([id]),
  'task:stop': z.tuple([id]),
  'task:resume': z.tuple([id]),
  'task:message': z.tuple([id, text]),

  'workdir:get': read(none),
  'workdir:choose': none,
  'workdir:switch': z.tuple([path, record.optional()]),
  'workdir:forget': z.tuple([path]),
  'workdir:reveal': none,

  'memory:get': read(z.tuple([memoryReadOptions])),
  'memory:dream-status': read(z.tuple([operationId.optional()])),
  'memory:run-dream': z.tuple([operationId]),
  'memory:list-files': read(z.tuple([memoryFileListRequest, memoryReadOptions])),
  'memory:read-file': read(z.tuple([memoryFileIdentity, memoryReadOptions])),
  'memory:set-file-enabled': z.tuple([memoryFileSetEnabledRequest]),
  'memory:undo-file': z.tuple([memoryFileUndoRequest]),
  'memory:create-file': z.tuple([memoryFileCreateRequest]),
  'memory:edit-file': z.tuple([memoryFileEditRequest]),
  'memory:forget-file': z.tuple([memoryFileForgetRequest]),
  'memory:rebuild-indexes': none,
  'memory:add-docs': none,

  'files:resolve': read(z.tuple([path, path])),
  'files:check': read(z.tuple([z.array(path).min(1).max(MAX_REPLY_FILE_CHECKS), path])),
  'files:list': read(z.tuple([path, path.optional()])),
  'files:preview': read(z.tuple([path, count.optional(), path.optional()])),
  'files:reveal': z.tuple([path, path.optional()]),
  'files:apps': read(z.tuple([path, path.optional()])),
  'files:open': z.tuple([path, path.nullable().optional(), path.optional()]),
  'files:image': read(z.tuple([path, path.optional()])),
  'files:watch': z.tuple([path.nullable(), path.optional()]),

  'ext:get': read(none),
  'ext:remove-mcp': z.tuple([id]),
  'ext:restart-mcp': z.tuple([id]),
  'ext:update-mcp': z.tuple([id, record]),
  'ext:import-dsh': z.tuple([z.enum(['default', 'last', 'choose'])]),
  'ext:remove-skill': z.tuple([id]),
  'ext:reveal-skill': z.tuple([id]),
  'ext:skill-sources': read(none),
  'ext:scan-skills': z.tuple([id]),
  'ext:import-skills': z.tuple([id, z.array(id).max(MAX_LIST)]),
  'ext:mcp-sources': read(none),
  'ext:scan-mcp': z.tuple([id]),
  'ext:import-mcp': z.tuple([id, z.array(id).max(MAX_LIST)]),

  'plugins:get': read(none),
  'plugins:inspect': read(z.tuple([path])),
  /** Words to search the company source with; '' lists by the default word (plugin-catalog.ts). */
  'plugins:catalog': read(z.tuple([z.string().max(200)])),
  'plugins:install': z.tuple([path, z.array(id).max(50).optional(), id.optional()]),
  'plugins:remove': z.tuple([id]),
  'plugins:set-enabled': z.tuple([id, z.boolean()]),
  'plugins:source': read(none),
  /** A registry (null for none) and its token: left out keeps the one kept, '' clears it. */
  'plugins:set-source': z.tuple([z.string().max(2048).nullable(), z.string().max(4096).optional()]),

  'schedules:list': read(none),
  /** A proposal's id, and what the user changed on its card (left out: as proposed). */
  'schedules:accept': z.tuple([id, record.optional()]),
  'schedules:decline': z.tuple([id]),
  'schedules:pause': z.tuple([id, z.boolean()]),
  'schedules:delete': z.tuple([id]),

  'island:view': read(z.tuple([record])),
  'island:act': z.tuple([record]),
  'island:files': read(z.tuple([z.array(path).max(MAX_LIST)])),
  'island:ask': z.tuple([record]),
  'island:ask-result': z.tuple([id, z.object({ ok: z.boolean(), error: text.optional() })]),
  'draft:get': read(none),
  'draft:update': z.tuple([z.object({ key: id, version: count, epoch: count, sequence: count, baseImages: z.array(id).max(10).optional(), baseFiles: z.array(path).max(10).optional(), owner: z.enum(['main', 'desk']), text, fileQuote: resourceQuote.nullable().optional(),
    files: z.array(z.object({ path, name: id, size: count })).max(10),
    images: z.array(z.object({ id, size: count.optional() })).max(10), error: text.nullable(), baseError: text.nullable().optional() })]),
  'draft:append-image': z.tuple([id, z.object({ id, size: count.optional() })]),
  'draft:keep-images': z.tuple([id, z.array(bytes).max(MAX_IMAGES), id.optional(), text.nullable().optional()]),
  'draft:append-files': z.tuple([id, z.array(path).max(10)]),
  'island:keep-image': z.tuple([bytes]),
  'island:begin-image-import': z.tuple([id]),
  'island:end-image-import': z.tuple([id, text.nullable().optional()]),
})

export type Channel = keyof typeof IPC_ARGS

/**
 * The channels that only read, marked `read(...)` in IPC_ARGS: no state of the backend changes when a page asks them,
 * so they are no signal of the event core (src/backend/commands.ts). Every other channel is something the user did,
 * recorded as a signal first.
 */
export const QUERY_CHANNELS: ReadonlySet<Channel> = new Set(
  (Object.entries(IPC_ARGS) as Array<[Channel, z.ZodType]>).filter(([, schema]) => schema.description === QUERY).map(([channel]) => channel),
)
/** What a page sends on a channel, as the handler receives it. */
export type ChannelArgs<C extends Channel> = z.input<(typeof IPC_ARGS)[C]>

/**
 * Why `args` do not fit `channel`, or null when they do. A trailing argument the page left undefined counts as
 * left out (ipcRenderer.invoke('history:list', undefined) arrives as [undefined]).
 */
export function argsProblem(channel: string, args: readonly unknown[]): string | null {
  const schema: z.ZodType | undefined = (IPC_ARGS as Readonly<Record<string, z.ZodType>>)[channel]
  if (!schema) return `unknown channel ${channel}`
  let given = args
  while (given.length > 0 && given[given.length - 1] === undefined) given = given.slice(0, -1)
  const result = schema.safeParse(given)
  if (result.success) return null
  const issue = result.error.issues[0]
  return `invalid ${channel} arguments: ${issue.path.length ? `#${issue.path.join('.')} ` : ''}${issue.message}`
}

type Listener = (event: any, ...args: any[]) => unknown
/** A listener on `channel`: the event, then what the page sent, as the table says it is once checked. */
type ChannelListener<C extends Channel> = (event: any, ...args: ChannelArgs<C>) => unknown

/** What of Electron's ipcMain the gate wraps. */
export interface RawIpc {
  handle: (channel: string, listener: Listener) => void
  on: (channel: string, listener: Listener) => void
}

/** What every register*Ipc is given: only channels in the table, each listener taking that channel's arguments. */
export interface IpcRegistry {
  handle: <C extends Channel>(channel: C, listener: ChannelListener<C>) => void
  on: <C extends Channel>(channel: C, listener: ChannelListener<C>) => void
}

/**
 * `ipcMain` with every message checked against IPC_ARGS before its listener runs, given to every register*Ipc.
 * A channel missing from the table is refused when it is registered, so none can go unchecked. What fits goes
 * on unchanged: the gate never rewrites what the page sent.
 */
export function checkedIpc(ipcMain: RawIpc, { onRefused = () => {} }: { onRefused?: (channel: string, problem: string) => void } = {}): IpcRegistry {
  const known = (channel: string) => {
    if (!Object.hasOwn(IPC_ARGS, channel)) throw new Error(`IPC channel ${channel} has no entry in ipc-contract.ts`)
  }
  return {
    handle(channel, listener) {
      known(channel)
      ipcMain.handle(channel, (event, ...args) => {
        const problem = argsProblem(channel, args)
        if (problem) {
          onRefused(channel, problem)
          throw new Error(problem)
        }
        return (listener as Listener)(event, ...args)
      })
    },
    /** One-way messages have no one to answer; what does not fit is dropped. */
    on(channel, listener) {
      known(channel)
      ipcMain.on(channel, (event, ...args) => {
        const problem = argsProblem(channel, args)
        if (problem) return onRefused(channel, problem)
        return (listener as Listener)(event, ...args)
      })
    },
  }
}

/** handle without the event, for the modules whose handlers only read what the page sent. */
export function handlerOf(ipcMain: Pick<IpcRegistry, 'handle'>) {
  return <C extends Channel>(channel: C, listener: (...args: ChannelArgs<C>) => unknown) =>
    ipcMain.handle(channel, (_event, ...args) => listener(...args))
}
