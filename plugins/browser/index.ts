import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-permission-presets'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  BROWSER_TOOLS,
  browserRequestOf,
  browserToolTimeoutMs,
  parseBrowserAccountName,
  parseBrowserWebUrl,
} from '../../src/shared/browser-tool.ts'
import { t } from '../../src/shared/i18n/translate.ts'
import type {} from '../host/lib/service.ts'

export const name = 'viva-browser'
export const inject = ['tools', 'vivaHost']

export function apply(ctx: Context) {
  ctx.on('tools/pre-execute', (execution, next) => {
    const request = browserRequestOf({ sessionId: '', callId: String(execution.callId), tool: execution.name, args: execution.arguments })
    if (!request) return next()
    const preset = execution.agent ? ctx.get('permissionPresets')?.current(execution.agent.session) : undefined
    // Full access sets DSH approval policy to 'never'; asking here would auto-reject instead of prompting.
    if (preset === 'danger-full-access') return next()
    const { tool, args } = request
    if (tool === 'browser_login') {
      if (!parseBrowserWebUrl(args.url) || !parseBrowserAccountName(args.account)) return next()
      return Promise.resolve({ kind: 'ask' as const, reason: t('main.browser.approve.login', { url: args.url, account: args.account }) })
    }
    if (tool === 'browser_open' && args.account !== undefined) {
      if (!parseBrowserWebUrl(args.url) || !parseBrowserAccountName(args.account)) return next()
      return Promise.resolve({ kind: 'ask' as const, reason: t('main.browser.approve.account', { url: args.url, account: args.account }) })
    }
    // Under Auto, experimental-auto-review evaluates page interactions by risk and escalates only risky actions.
    if (preset === 'auto') return next()
    const reason = tool === 'browser_click' ? t('main.browser.approve.click')
      : tool === 'browser_type' || tool === 'browser_fill_form' || tool === 'browser_select_option' ? t('main.browser.approve.edit')
      : tool === 'browser_press_key' ? t('main.browser.approve.key', { key: args.key })
      : tool === 'browser_handle_dialog' && args.accept ? t('main.browser.approve.dialog')
      : null
    return reason ? Promise.resolve({ kind: 'ask' as const, reason }) : next()
  })

  for (const [tool, spec] of Object.entries(BROWSER_TOOLS)) {
    ctx.tools.register(defineTool({
      name: tool,
      description: spec.description,
      parameters: spec.parameters,
      timeoutMs: browserToolTimeoutMs(tool),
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
