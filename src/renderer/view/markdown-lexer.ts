// The renderer has no bundler. The build copies this file-based dependency.
// @ts-expect-error the module's declarations live at the package entry
import { Lexer as UntypedLexer } from '../../../node_modules/marked/lib/marked.esm.js'
import type { Lexer as MarkedLexer } from 'marked'

const Lexer: typeof MarkedLexer = UntypedLexer
export const lexMarkdown = (text: string) => new Lexer({ gfm: true }).lex(text)

/** GFM expands short rows to the width of the header before we can count DOM nodes. */
export function withinTableBudget(text: string) {
  let width = 0, cells = 0
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) { width = 0; continue }
    const pipes = line.split('|', 103).length - 1
    if (pipes > 101) return false
    width = Math.max(width, pipes)
    if ((cells += width) > 5000) return false
  }
  return true
}
