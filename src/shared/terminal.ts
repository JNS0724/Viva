/** Local terminal traffic never enters chat, history or the agent's tool registry. */
export type TerminalEvent = { id: number, data: string } | { id: number, exitCode: number }
