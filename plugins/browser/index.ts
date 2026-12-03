import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { BROWSER_TOOLS, BROWSER_TOOL_TIMEOUT_MS, browserRequestOf } from '../../src/shared/browser-tool.ts'
import { t } from '../../src/shared/i18n/translate.ts'
import type {} from '../host/lib/service.ts'

export const name = 'viva-browser'
export const inject = ['tools', 'vivaHost']

export function apply(ctx: Context) {
  ctx.on('tools/pre-execute', (execution, next) => {
    const request = browserRequestOf({ sessionId: '', callId: String(execution.callId), tool: execution.name, args: execution.arguments })
    if (!request) return next()
    const { tool, args } = request
    const reason = tool === 'browser_login' ? t('main.browser.approve.login', { url: args.url, account: args.account })
      : tool === 'browser_save_login' ? t('main.browser.approve.save')
      : tool === 'browser_open' && args.account ? t('main.browser.approve.account', { url: args.url, account: args.account })
      : tool === 'browser_click' ? t('main.browser.approve.click')
      : tool === 'browser_fill' || tool === 'browser_select' ? t('main.browser.approve.edit')
      : null
    return reason ? Promise.resolve({ kind: 'ask' as const, reason }) : next()
  })

  for (const [tool, spec] of Object.entries(BROWSER_TOOLS)) {
    ctx.tools.register(defineTool({
      name: tool,
      description: spec.description,
      parameters: spec.parameters,
      timeoutMs: BROWSER_TOOL_TIMEOUT_MS,
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
        render: (_args, result) => [{ type: 'text', text: result.text }],
      },
      async execute(args, execution) {
        if (!execution?.agent) throw new Error(t('main.browser.task.only'))
        const request = browserRequestOf({ sessionId: String(execution.agent.session.id), callId: String(execution.callId), tool, args })
        if (!request) throw new Error(t('main.browser.invalid'))
        return { text: await ctx.vivaHost.executeBrowser(request, execution.signal) }
      },
    }))
  }
}
