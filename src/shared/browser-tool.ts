export const BROWSER_TOOL_TIMEOUT_MS = 60_000

const text = (description: string, required = true) => ({ type: 'string' as const, description, ...(required ? { required: true as const } : {}) })
const ref = text('Element reference from the latest browser snapshot, for example e3.')
const account = text('Saved login name for this website.')

export const BROWSER_TOOLS = {
  browser_login: { description: 'Open a separate Chrome window for the user to sign in. After the user confirms in this same task that they have signed in, call browser_save_login. Never request passwords or codes in chat.', parameters: { url: text('The entry URL of the website the task will use after signing in.'), account } },
  browser_save_login: { description: 'Save the login from this task’s Chrome window. Call after the user confirms they are signed in, and ask them to approve saving it.', parameters: {} },
  browser_accounts: { description: 'List the saved browser account names and websites.', parameters: {} },
  browser_open: { description: 'Open a page in the current task’s browser. For an authenticated visit, specify a saved account name from browser_accounts. Omit account for anonymous browsing.', parameters: { url: text('HTTP or HTTPS page URL.'), account: text('Saved browser account name for this website.', false) } },
  browser_snapshot: { description: 'Read the current task’s page and its latest element references.', parameters: {} },
  browser_click: { description: 'Click an element in the latest snapshot. Viva asks for approval before clicking.', parameters: { ref } },
  browser_fill: { description: 'Replace an input with the specified text. Never use this tool to enter passwords, codes, or payment credentials.', parameters: { ref, text: text('Text to enter.') } },
  browser_select: { description: 'Select an option in a dropdown from the latest snapshot.', parameters: { ref, value: text('Option value.') } },
} as const

export type BrowserTool = keyof typeof BROWSER_TOOLS
export interface BrowserRequest {
  sessionId: string
  callId: string
  tool: BrowserTool
  args: Record<string, string>
}

export function browserRequestOf(raw: unknown): BrowserRequest | null {
  if (!raw || typeof raw !== 'object') return null
  const { sessionId, callId, tool, args } = raw as Partial<BrowserRequest>
  if (typeof sessionId !== 'string' || typeof callId !== 'string' || !callId || typeof tool !== 'string' || !Object.hasOwn(BROWSER_TOOLS, tool)) return null
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  const schema = BROWSER_TOOLS[tool].parameters
  for (const [field, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema, field) || typeof value !== 'string' || value.length > 8_000) return null
  }
  if (Object.entries(schema).some(([field, spec]) => spec.required && !Object.hasOwn(args, field))) return null
  return { sessionId, callId, tool, args }
}
