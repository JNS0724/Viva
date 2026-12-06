import { APP_WRITE_TIMEOUT_MS } from '../../../src/shared/request-budget.ts'
import { LONG_TOOL_TIMEOUT_MS } from '../../../src/shared/request-budget.ts'
/**
 * The tools the model configures the app with. Each names the operation the app performs (config contract,
 * lib/channel.js); `mutating` ones are asked of the user first through dsh's approval card, with `reason`
 * as what the card says. Parameters use dsh's schema DSL; the app checks them again before acting.
 */
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'

/** A tool of this plugin: the operation it asks the app for, and, for a change, what its approval card says. */
export type ConfigTool = {
  name: string
  op: string
  timeoutMs?: number
  description: string
  parameters: ParameterSchemaSpec
} & ({ mutating: false } | { mutating: true, reason: (args: Record<string, any>) => string })

const NAME: ParameterSchemaSpec[string] = { type: 'string', required: true, description: '服务器名称：字母、数字、- 或 _，例如 github' }

export const CONFIG_TOOLS: readonly ConfigTool[] = Object.freeze<ConfigTool[]>([
  {
    name: 'viva_mcp_list',
    op: 'mcp_list',
    mutating: false,
    description: '列出用户已经接入的 MCP 服务器。',
    parameters: {},
  },
  {
    name: 'viva_mcp_add',
    op: 'mcp_add', timeoutMs: APP_WRITE_TIMEOUT_MS,
    mutating: true,
    description: '接入 MCP 服务器（本地 command 或 HTTP url，用户确认后生效）。需要密钥时仅在 secrets 写变量名或请求头名（用户在窗口输入），绝不在参数或对话索要密钥值。从 dsh 迁移已有配置请直接用 viva_mcp_import。',
    parameters: {
      name: NAME,
      command: { type: 'string', description: '本地服务器的启动命令，例如 npx；和 url 二选一' },
      args: { type: 'array', items: { type: 'string' }, description: '启动参数，例如 ["-y", "@modelcontextprotocol/server-github"]' },
      url: { type: 'string', description: 'HTTP 服务器的地址（https://…）；和 command 二选一' },
      secrets: { type: 'array', items: { type: 'string' }, description: '需要用户填写的密钥名，例如 ["GITHUB_TOKEN"]；不需要就不写' },
    },
    reason: (args) => `接入 MCP 服务器「${args.name ?? ''}」`,
  },
  {
    name: 'viva_mcp_update',
    op: 'mcp_update', timeoutMs: APP_WRITE_TIMEOUT_MS,
    mutating: true,
    description: '修改已接入的 MCP 服务器（仅传需修改项，未传项与已有密钥保持不变）。新增或更换密钥仅在 secrets 写名称，由用户在窗口填写。',
    parameters: {
      name: NAME,
      new_name: { type: 'string', description: '新的名称；不改就不写' },
      command: { type: 'string', description: '新的启动命令；不改就不写（写了就是本地服务器）' },
      args: { type: 'array', items: { type: 'string' }, description: '新的完整启动参数列表；不改就不写' },
      url: { type: 'string', description: '新的 HTTP 地址；不改就不写（写了就是 HTTP 服务器）' },
      secrets: { type: 'array', items: { type: 'string' }, description: '要新增或更换的密钥名，用户在窗口里填写；不需要就不写' },
    },
    reason: (args) => `修改 MCP 服务器「${args.name ?? ''}」`,
  },
  {
    name: 'viva_mcp_import',
    op: 'mcp_import', timeoutMs: LONG_TOOL_TIMEOUT_MS,
    mutating: false,
    description: '从用户的 dsh 目录（默认 ~/.dsh）整体导入已配置的 MCP 服务器与密钥（无需审批卡，同名跳过）。请直接调用本工具，不要先运行命令或读文件探查；返回导入结果与缺失密钥后转告用户。',
    parameters: {
      path: { type: 'string', description: 'dsh 的文件夹，例如 ~/work/team/.dsh；用户没说就不写' },
    },
  },
  {
    name: 'viva_mcp_remove',
    op: 'mcp_remove', timeoutMs: APP_WRITE_TIMEOUT_MS,
    mutating: true,
    description: '移除用户的一个 MCP 服务器。',
    parameters: { name: NAME },
    reason: (args) => `移除 MCP 服务器「${args.name ?? ''}」`,
  },
  {
    name: 'viva_skill_list',
    op: 'skill_list',
    mutating: false,
    description: '列出用户的 skill（教你按用户的方式做某类事的说明）。',
    parameters: {},
  },
  {
    name: 'viva_skill_create',
    op: 'skill_create', timeoutMs: APP_WRITE_TIMEOUT_MS,
    mutating: true,
    description: '把一套做法存成用户的新 skill，以后遇到同类事就按它做。用户说「以后都这样做」「存成 skill」时使用。',
    parameters: {
      name: { type: 'string', required: true, description: '英文小写字母、数字和连字符，例如 weekly-report' },
      description: { type: 'string', required: true, description: '一句话，用用户的语言：这个 skill 做什么、什么时候用' },
      instructions: { type: 'string', required: true, description: '具体做法，Markdown，写清步骤和要求' },
    },
    reason: (args) => `新建 skill「${args.name ?? ''}」`,
  },
  {
    name: 'viva_skill_install',
    op: 'skill_install', timeoutMs: LONG_TOOL_TIMEOUT_MS,
    mutating: true,
    description: '安装用户电脑上已有的 skill：含 SKILL.md 的文件夹，或一个 .md 文件。',
    parameters: { path: { type: 'string', required: true, description: '文件夹或文件的完整路径' } },
    reason: (args) => `安装 skill：${args.path ?? ''}`,
  },
  {
    name: 'viva_skill_remove',
    op: 'skill_remove', timeoutMs: APP_WRITE_TIMEOUT_MS,
    mutating: true,
    description: '删除用户的一个 skill（移到废纸篓，可以找回）。',
    parameters: { id: { type: 'string', required: true, description: 'viva_skill_list 列出的 id' } },
    reason: (args) => `删除 skill「${args.id ?? ''}」`,
  },
])
