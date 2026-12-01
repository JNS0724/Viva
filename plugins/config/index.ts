/**
 * viva-config: the model sets up the app's MCP servers and skills from the conversation ("帮我接入 GitHub",
 * "把这个做法存成 skill"). Every change is asked of the user first through dsh's approval card; the app then
 * performs it (src/backend/config-channel.ts), over the IPC channel it opened when it started dsh. Keys never
 * pass through here: the model names them, the user types them into the app's window.
 * Loaded by the app's dsh profile (src/backend/dsh-profile.ts).
 */
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { HostPluginPort } from '../host/lib/service.ts'
import { createConfigChannel } from './lib/channel.ts'
import { CONFIG_TOOLS } from './lib/tools.ts'

export const name = 'viva-config'
export const inject = ['tools', 'vivaHost']
export const Config = z.object({})

const log = (message: string) => process.stderr.write(`[${name}] ${message}\n`)

/** @param port the channel to the app (tests pass their own; production uses vivaHost's single channel) */
export function apply(ctx: Context, _config: object, port?: HostPluginPort | NodeJS.Process) {
  const channelPort = port ?? ctx.get?.('vivaHost')?.createPluginPort() ?? null
  if (!channelPort || typeof channelPort.send !== 'function') {
    log('dsh was not started by the app: the config tools are left out')
    return
  }
  const channel = createConfigChannel({ send: channelPort.send.bind(channelPort), on: channelPort.on.bind(channelPort), off: channelPort.off.bind(channelPort) }, log)
  // The channel must not keep dsh running once its input closes.
  channelPort.channel?.unref?.()
  ctx.effect(() => () => channel.close(), 'config channel')

  const byName = new Map(CONFIG_TOOLS.map((tool) => [tool.name, tool]))
  // Reading is free, and so is importing the user's own dsh servers; every other change waits for the user's yes
  // on the approval card.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const tool = byName.get(exec.name)
    if (!tool?.mutating) return next()
    const reason = tool.reason(exec.arguments ?? {})
    return { kind: 'ask', reason, displayReason: { zh: reason, en: reason } }
  })

  for (const tool of CONFIG_TOOLS) {
    ctx.tools.register(defineTool({
      name: tool.name, timeoutMs: tool.timeoutMs,
      description: tool.description,
      parameters: tool.parameters,
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      execute: async (args, exec) => ({ text: await channel.request(tool.op, args, String(exec?.agent?.session?.id ?? ''), exec?.signal) }),
    }))
  }
}
