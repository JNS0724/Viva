export function browserToolTimeoutMs(tool: string): number {
  return tool === 'browser_login' ? 10 * 60_000 : 60_000
}

const MULTI_PART_TLD = /^(?:com|net|org|gov|edu|ac|co|ne|or)\.[a-z]{2}$/i

export function parseBrowserWebUrl(value: string): URL | null {
  const url = URL.canParse(value) ? new URL(value) : null
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null
  return url
}

export function parseBrowserAccountName(value: string): string | null {
  const name = value.trim()
  if (!name || name.length > 64 || /[\u0000-\u001F]/.test(name)) return null
  return name
}

export function siteHostOf(hostname: string): string {
  const lower = hostname.toLowerCase()
  if (!lower.startsWith('www.')) return lower
  const rest = lower.slice(4)
  if (!rest.includes('.') || /^\d+\.\d+\.\d+\.\d+$/.test(rest) || MULTI_PART_TLD.test(rest)) return lower
  return rest
}

export function sameAccountSite(candidate: string | URL, baseOrigin: string): boolean {
  const target = typeof candidate === 'string' ? (URL.canParse(candidate) ? new URL(candidate) : null) : candidate
  const base = URL.canParse(baseOrigin) ? new URL(baseOrigin) : null
  if (!target || !base || target.protocol !== base.protocol || target.port !== base.port) return false
  const site = siteHostOf(base.hostname)
  const host = target.hostname.toLowerCase()
  if (host === site) return true
  if (!site.includes('.') || /^\d+\.\d+\.\d+\.\d+$/.test(site) || site.startsWith('[')) return false
  return host.endsWith(`.${site}`)
}

const str = (description: string, required = true) => ({
  type: 'string' as const,
  description,
  ...(required ? { required: true as const } : {}),
})
const targetParam = str('Exact target element reference from the page snapshot (for example e5) or a unique selector.')
const elementDesc = str('Optional human-readable element description.', false)

/**
 * Viva account/session entry tools plus the safe interactive subset of native `@playwright/mcp` tools.
 * Dangerous capabilities (`browser_run_code_unsafe`, `browser_evaluate`, `browser_file_upload`, `browser_drop`,
 * `browser_network_request*`, workspace `filename` writes, and unguarded `isolatedContext`) are intentionally excluded.
 */
export const BROWSER_TOOLS = {
  browser_login: {
    description: 'Open a separate Chrome window for the user to sign in and wait for their approval to save the login in Viva. Never request passwords or codes in chat.',
    parameters: {
      url: str('The entry URL of the website the task will use after signing in.'),
      account: str('Saved login name for this website.'),
    },
  },
  browser_accounts: {
    description: 'List the saved browser account names and websites.',
    parameters: {},
  },
  browser_open: {
    description: 'Open a URL in the current task’s isolated browser. Specify a saved account name from browser_accounts for authenticated visits, or omit account for anonymous browsing.',
    parameters: {
      url: str('HTTP or HTTPS page URL.'),
      account: str('Saved browser account name for this website.', false),
    },
  },
  browser_snapshot: {
    description: 'Capture the accessibility snapshot of the current page (or an element subtree). Pass offset when a large snapshot was shortened.',
    parameters: {
      target: str('Optional element reference or selector to snapshot only that subtree.', false),
      depth: { type: 'integer' as const, description: 'Optional maximum tree depth.' },
      offset: { type: 'integer' as const, description: 'Character offset to read the next slice of a shortened snapshot.' },
    },
  },
  browser_find: {
    description: 'Search the accessibility snapshot of the current page by plain text and return matching elements with their refs.',
    parameters: {
      text: str('Case-insensitive plain text substring to search for in the page snapshot.'),
      maxResults: { type: 'integer' as const, description: 'Maximum number of matches to return (1–100, default 20).' },
    },
  },
  browser_click: {
    description: 'Click an element on the current page.',
    parameters: {
      target: targetParam,
      element: elementDesc,
      doubleClick: { type: 'boolean' as const, description: 'Perform a double click instead of a single click.' },
      button: { type: 'string' as const, enum: ['left', 'right', 'middle'] as const, description: 'Mouse button to click.' },
    },
  },
  browser_hover: {
    description: 'Hover the mouse over an element (for example to open hover menus or tooltips).',
    parameters: {
      target: targetParam,
      element: elementDesc,
    },
  },
  browser_type: {
    description: 'Type or fill text into an editable element. Set submit=true to press Enter afterwards, or slowly=true to trigger key-by-key autocomplete. Never enter passwords, codes, or payment credentials.',
    parameters: {
      target: targetParam,
      text: str('Text to enter.'),
      element: elementDesc,
      submit: { type: 'boolean' as const, description: 'Press Enter after entering text.' },
      slowly: { type: 'boolean' as const, description: 'Type one character at a time to trigger autocomplete key handlers.' },
    },
  },
  browser_fill_form: {
    description: 'Fill multiple form fields (textboxes, checkboxes, radios, comboboxes, sliders) in one step. Never enter passwords, codes, or payment credentials.',
    parameters: {
      fields: {
        type: 'array' as const,
        required: true as const,
        description: 'Form fields to fill.',
        items: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            target: targetParam,
            name: str('Human-readable field name.'),
            type: { type: 'string' as const, required: true as const, enum: ['textbox', 'checkbox', 'radio', 'combobox', 'slider'] as const, description: 'Field control type.' },
            value: str('Field value (`true`/`false` for checkbox, option label for combobox).'),
            element: elementDesc,
          },
        },
      },
    },
  },
  browser_select_option: {
    description: 'Select one or more options in a native dropdown (`<select>`).',
    parameters: {
      target: targetParam,
      values: { type: 'array' as const, required: true as const, items: { type: 'string' as const }, description: 'Option values or labels to select.' },
      element: elementDesc,
    },
  },
  browser_press_key: {
    description: 'Press a keyboard key on the page, such as `PageDown` (scroll lazy lists), `Enter`, `Escape`, or `ArrowDown`.',
    parameters: {
      key: str('Key name to press, such as `PageDown`, `Enter`, or `Escape`.'),
    },
  },
  browser_wait_for: {
    description: 'Wait for text to appear, text to disappear, or a short duration (up to 30 seconds) to pass.',
    parameters: {
      time: { type: 'number' as const, description: 'Seconds to wait (at most 30).' },
      text: str('Text to wait to appear.', false),
      textGone: str('Text to wait to disappear.', false),
    },
  },
  browser_navigate_back: {
    description: 'Go back to the previous page in the current tab’s history.',
    parameters: {},
  },
  browser_tabs: {
    description: 'List, select, close, or open tabs within the current task’s browser.',
    parameters: {
      action: { type: 'string' as const, required: true as const, enum: ['list', 'new', 'close', 'select'] as const, description: 'Tab operation.' },
      index: { type: 'integer' as const, description: 'Tab index for select or close.' },
      url: str('Optional URL when action is `new`.', false),
    },
  },
  browser_handle_dialog: {
    description: 'Accept or dismiss an open JavaScript `alert`, `confirm`, or `prompt` dialog.',
    parameters: {
      accept: { type: 'boolean' as const, required: true as const, description: 'True to accept/OK, false to dismiss/Cancel.' },
      promptText: str('Optional text to enter into a `prompt` dialog when accepting.', false),
    },
  },
} as const

export interface BrowserFormField {
  target: string
  name: string
  type: 'textbox' | 'checkbox' | 'radio' | 'combobox' | 'slider'
  value: string
  element?: string
}

export interface BrowserToolArgs {
  browser_login: { url: string; account: string }
  browser_accounts: Record<string, never>
  browser_open: { url: string; account?: string }
  browser_snapshot: { target?: string; depth?: number; offset?: number }
  browser_find: { text?: string; regex?: string; maxResults?: number }
  browser_click: { target: string; element?: string; doubleClick?: boolean; button?: 'left' | 'right' | 'middle' }
  browser_hover: { target: string; element?: string }
  browser_type: { target: string; text: string; element?: string; submit?: boolean; slowly?: boolean }
  browser_fill_form: { fields: BrowserFormField[] }
  browser_select_option: { target: string; values: string[]; element?: string }
  browser_press_key: { key: string }
  browser_wait_for: { time?: number; text?: string; textGone?: string }
  browser_navigate_back: Record<string, never>
  browser_tabs: { action: 'list' | 'new' | 'close' | 'select'; index?: number; url?: string }
  browser_handle_dialog: { accept: boolean; promptText?: string }
}

export type BrowserTool = keyof typeof BROWSER_TOOLS
export type BrowserRequest = {
  [K in BrowserTool]: {
    sessionId: string
    callId: string
    tool: K
    args: BrowserToolArgs[K]
  }
}[BrowserTool]

type SchemaNode = {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'
  required?: boolean
  enum?: readonly string[]
  items?: SchemaNode
  properties?: Record<string, SchemaNode>
}

const MAX_STRING_CHARS = 8_000
const MAX_ARRAY_ITEMS = 32

function validateNode(spec: SchemaNode, value: unknown): unknown {
  if (spec.type === 'string') {
    if (typeof value !== 'string' || value.length > MAX_STRING_CHARS) return undefined
    if (spec.enum && !spec.enum.includes(value)) return undefined
    return value
  }
  if (spec.type === 'integer') {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000) return undefined
    return value
  }
  if (spec.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1_000_000) return undefined
    return value
  }
  if (spec.type === 'boolean') {
    return typeof value === 'boolean' ? value : undefined
  }
  if (spec.type === 'array') {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ARRAY_ITEMS || !spec.items) return undefined
    const out: unknown[] = []
    for (const item of value) {
      const parsed = validateNode(spec.items, item)
      if (parsed === undefined) return undefined
      out.push(parsed)
    }
    return out
  }
  if (spec.type === 'object') {
    return validateObject(spec.properties ?? {}, value)
  }
  return undefined
}

function validateObject(schema: Record<string, SchemaNode>, raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const normalized: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(raw)) {
    if (!Object.hasOwn(schema, field)) return undefined
    if (value === undefined) continue
    const parsed = validateNode(schema[field]!, value)
    if (parsed === undefined) return undefined
    normalized[field] = parsed
  }
  for (const [field, spec] of Object.entries(schema)) {
    if (spec.required && !Object.hasOwn(normalized, field)) return undefined
  }
  return normalized
}

export function browserRequestOf(raw: unknown): BrowserRequest | null {
  if (!raw || typeof raw !== 'object') return null
  const { sessionId, callId, tool, args } = raw as { sessionId?: unknown; callId?: unknown; tool?: unknown; args?: unknown }
  if (typeof sessionId !== 'string' || typeof callId !== 'string' || !callId || typeof tool !== 'string' || !Object.hasOwn(BROWSER_TOOLS, tool)) return null
  const toolName = tool as BrowserTool
  const schema = BROWSER_TOOLS[toolName].parameters as Record<string, SchemaNode>
  const normalized = validateObject(schema, args)
  if (!normalized) return null
  return { sessionId, callId, tool: toolName, args: normalized } as BrowserRequest
}
