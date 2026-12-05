import { objectOf } from '../shared/unknown-value.ts'
import { onLocaleChange } from '../shared/i18n/locale.ts'
import { t } from '../shared/i18n/translate.ts'
/**
 * dsh asks for approval with the tool call's id only (dsh-acp sends `toolCall: { toolCallId }` and English
 * option names): what is to be approved comes from the tool call it announced just before, which carries the
 * tool's name and arguments.
 */
const COMMAND_TOOLS = new Set(['bash', 'pwsh'])
const WRITE_TOOLS = new Set(['write'])
const EDIT_TOOLS = new Set(['edit', 'str_replace_editor'])
const COMMAND_LIMIT = 60

/** A tool call's arguments, as the agent announced them. */
type ToolInput = Record<string, unknown> | null | undefined

/** The app's own configuration tools (viva-config plugin), said plainly. */
const CONFIG_TITLES: Readonly<Record<string, (input: ToolInput) => string>> = {
  viva_mcp_add: (input) => t("approval.connect.mcp.server", { value1: String(input?.name ?? '') }),
  viva_mcp_remove: (input) => t("approval.remove.mcp.server", { value1: String(input?.name ?? '') }),
  viva_skill_create: (input) => t("approval.create.skill", { value1: String(input?.name ?? '') }),
  viva_skill_install: (input) => t("approval.install.skill", { value1: String(input?.path ?? '') }),
  viva_skill_remove: (input) => t("approval.delete.skill", { value1: String(input?.id ?? '') }),
}

/** Background-task browser tools (viva-browser plugin), localized in the window's active language. */
const BROWSER_TITLES: Readonly<Record<string, (input: ToolInput) => string | null>> = {
  browser_login: (input) => t('main.browser.approve.login', { url: String(input?.url ?? ''), account: String(input?.account ?? '') }),
  browser_open: (input) => typeof input?.account === 'string' && input.account.trim()
    ? t('main.browser.approve.account', { url: String(input?.url ?? ''), account: input.account.trim() })
    : null,
  browser_click: () => t('main.browser.approve.click'),
  browser_type: () => t('main.browser.approve.edit'),
  browser_fill_form: () => t('main.browser.approve.edit'),
  browser_select_option: () => t('main.browser.approve.edit'),
  browser_press_key: (input) => typeof input?.key === 'string' && input.key.trim()
    ? t('main.browser.approve.key', { key: input.key.trim() })
    : null,
  browser_handle_dialog: (input) => input?.accept === true ? t('main.browser.approve.dialog') : null,
}

/** What each kind of answer is called on the card, whatever dsh names it. */
let OPTION_NAMES: Readonly<Record<string, string>> = { allow_once: t("approval.allow"), allow_always: t("approval.always.allow"), reject_once: t("approval.deny"), reject_always: t("approval.always.deny") }

const fileName = (input: ToolInput) => String(input?.path ?? String(input?.file_path ?? '')).split(/[\\/]/).filter(Boolean).pop() ?? ''

function oneLine(text: string) {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > COMMAND_LIMIT ? `${line.slice(0, COMMAND_LIMIT - 1)}…` : line
}

/**
 * A short title for the card: the command to run, the file to write or change, else the tool's name.
 * @param tool the announced tool call
 */
export function approvalTitle(tool: { title: string, rawInput?: unknown } | null | undefined): string | null {
  if (!tool) return null
  const input = objectOf(tool.rawInput)
  if (CONFIG_TITLES[tool.title]) return CONFIG_TITLES[tool.title](input)
  if (BROWSER_TITLES[tool.title]) return BROWSER_TITLES[tool.title](input) ?? tool.title
  if (COMMAND_TOOLS.has(tool.title) && typeof input?.command === 'string') return t("approval.run.command", { value1: oneLine(input.command) })
  const file = fileName(input)
  if (WRITE_TOOLS.has(tool.title) && file) return t("approval.write", { file: file })
  if (EDIT_TOOLS.has(tool.title) && file) return t("approval.edit", { file: file })
  return tool.title
}

export const optionName = (option: { name: string, kind?: string }): string => OPTION_NAMES[option.kind ?? ''] ?? option.name

onLocaleChange(() => {
  OPTION_NAMES = { allow_once: t("approval.allow"), allow_always: t("approval.always.allow"), reject_once: t("approval.deny"), reject_always: t("approval.always.deny") }
})
