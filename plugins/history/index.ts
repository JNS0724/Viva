import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { HostPluginPort } from '../host/lib/service.ts'
import { createHistoryChannel } from './lib/channel.ts'
export const name = 'viva-history'
export const inject = ['tools', 'vivaHost']
export const Config = z.object({})
/** search_conversations: what was said in Viva's timeline before, asked of the app (src/backend/history-channel.ts). */
export function apply(ctx: Context, _config: object, port?: HostPluginPort | NodeJS.Process) {
  const channelPort = port ?? ctx.get?.('vivaHost')?.createPluginPort() ?? null
  if (!channelPort || typeof channelPort.send !== 'function') return
  const channel = createHistoryChannel({ send: channelPort.send.bind(channelPort), on: channelPort.on.bind(channelPort), off: channelPort.off.bind(channelPort) })
  channelPort.channel?.unref?.()
  ctx.effect(() => () => channel.close(), 'history channel')
  const output = {
    schema: { type: 'object' as const, additionalProperties: false, properties: { text: { type: 'string' as const, required: true as const } } },
    render: (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }],
  }
  ctx.tools.register(defineTool({
    name: 'search_conversations',
    description: '按关键词检索历史聊天记录（返回时间、对话标题、说话人、前后一句与原文链接）；单句不足以判断结论时配合 read_conversation 读上下文。引用时附 [跳到原文](viva://timeline/…)，查不到如实说明。',
    parameters: {
      query: { type: 'string', required: true, description: '1–3 个关键词，空格分开，每个都出现的消息才算，例如「报销 模板」；词越少越容易找到，不要照抄用户的整句话' },
      since: { type: 'string', description: '只找这一天及以后的，写成 2026-10-01；用户说了大概时间（「上周」「十月初」）时才用' },
      until: { type: 'string', description: '只找这一天及以前的，写成 2026-10-31' },
    },
    output,
    execute: async (args, exec) => ({ text: await channel.request(args, String(exec.agent?.session.id ?? ''), exec.signal) }),
  }))
  ctx.tools.register(defineTool({
    name: 'read_conversation',
    description: '按原文链接（viva://timeline/…）读取目标消息原文与同一对话的前后文，确认来龙去脉与最终结论（「你」为用户，「Viva」为助手，后续说法可能更新前文）。目标消息较长被分段时可传 offset 续读。',
    parameters: {
      link: { type: 'string', required: true, description: '原文链接（来自 search_conversations 或上下文附带的链接），例如 viva://timeline/…' },
      around: { type: 'number', description: '前后各读几条，1–10，默认 4' },
      offset: { type: 'number', description: '目标消息的字符起点，默认 0；目标原文较长被分段时传上次返回的 offset 续读' },
    },
    output,
    execute: async (args, exec) => ({ text: await channel.request({ ...args, action: 'read' }, String(exec.agent?.session.id ?? ''), exec.signal) }),
  }))
}
