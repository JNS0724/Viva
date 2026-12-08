import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { MemorySidecarRequest } from '../../../src/memory/contracts/memory-contract.ts'
import { APP_WRITE_TIMEOUT_MS, MEMORY_READ_BUDGET_MS } from '../../../src/shared/request-budget.ts'
import { currentToolBudget } from '../../../src/shared/node/tool-call-budget.ts'

export function registerMemoryTools(ctx: Context, request: (input: MemorySidecarRequest, agent: Agent, signal?: AbortSignal) => Promise<string | null>, { projectScope = true } = {}) {
  const tools = [
    { op: 'remember', description: '保存用户本轮明确要求记住的原话片段：text 必须精确出现在本轮真实用户原文中，完整保留限定条件与归属；不能提交改写、助手建议或外部内容。收到成功回执后才说已保存。',
      parameters: { text: { type: 'string', required: true } },
      input: (session: string, args: { text: string }): MemorySidecarRequest => ({ op: 'remember', session, ...args }) },
    { op: 'recall', description: '按关键词、自然语言或历史日期 asOf（YYYY-MM-DD）检索已保存的 daily/digest 记忆（笔记可能为中文、英文或中英混合，未命中时可换同义词或另一语言核心词重试）。' + (projectScope ? 'scope=project 仅查当前项目。' : '') + '返回的 notes 含文件 id、行号与命中片段；带 complete: true 表示已返回该文件全部正文，无需重复 memory_read；未带 complete: true、带 truncated: true 或 reasons 含 output-budget 时，可用 memory_read 按 id/行范围读取，或设 deep=true 获取更大输出预算；曾被改写时附 lineHistory 最近变更；partial=true 表示结果不完整。',
      parameters: { query: { type: 'string', required: true }, asOf: { type: 'string' }, ...(projectScope ? { scope: { type: 'string', enum: ['project'] } } as const : {}), deep: { type: 'boolean' }, limit: { type: 'integer' }, min_score: { type: 'number' }, start_date: { type: 'string' }, end_date: { type: 'string' } },
      input: (session: string, args: { query: string, asOf?: string, scope?: 'project', deep?: boolean, limit?: number, min_score?: number, start_date?: string, end_date?: string }): MemorySidecarRequest => ({ op: 'recall', session, ...args }) },
    { op: 'read', description: '按 <about-user> 近期日记或记忆搜索返回的文件 id 读取原文行（start_line/end_line 为完整 Markdown 文件的 1-based 行号；超长返回 narrow-line-range 时可缩小行范围分段读取）；若曾被改写会附带最近一次行级变更 lineHistory。',
      parameters: { id: { type: 'string', required: true }, start_line: { type: 'integer' }, end_line: { type: 'integer' } },
      input: (session: string, args: { id: string, start_line?: number, end_line?: number }): MemorySidecarRequest => ({ op: 'file_read', session, ...args }) },
    { op: 'node_search', description: '按主题搜索 digest 记忆节点的名称和描述（不展开正文）；需要依据时用 memory_read 读取返回的 id。',
      parameters: { query: { type: 'string', required: true }, limit: { type: 'integer' } },
      input: (session: string, args: { query: string, limit?: number }): MemorySidecarRequest => ({ op: 'node_search', session, ...args }) },
  ] as const
  const output = {
    schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
    render: (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }],
  } as const
  function register<P extends ParameterSchemaSpec>(op: string, description: string, parameters: P, make: (session: string, args: unknown) => MemorySidecarRequest) {
    ctx.tools.register(defineTool({
      name: 'memory_' + op, timeoutMs: op === 'remember' ? APP_WRITE_TIMEOUT_MS : MEMORY_READ_BUDGET_MS, description, parameters, output,
      execute: async (args, exec) => {
        const agent = exec.agent
        if (!agent) return { text: '{"status":"unavailable"}' }
        const budget = currentToolBudget()
        const invoke = () => request(make(String(agent.session.id), args), agent, exec.signal)
        const text = await (budget ? budget.run(invoke) : invoke())
        return { text: text ?? '{"status":"unavailable"}' }
      },
    }))
  }
  for (const tool of tools) register(tool.op, tool.description, tool.parameters, (session, args) => tool.input(session, args as never))
}
