import { parseProvenanceHeader, readLiftedProvenance } from './provenance.ts'
import { REPORT_HEAD } from '../task-report.ts'

export type MainUserMessageKind = 'human' | 'report' | 'other'

/**
 * Classify a `user/message` in a main session so `viva-routing` registers request headers only from
 * human messages (`'human'`) and keeps the turn open to speak background task reports (`'report'`),
 * ignoring plugin notes and non-main messages (`'other'`).
 */
export function classifyMainUserMessage(source: unknown, wireText: string): MainUserMessageKind {
  if (!source || typeof source !== 'object') return 'other'
  const src = source as Readonly<Record<string, unknown>>
  const kind = src.kind
  if (kind === 'viva-report' || kind === 'viva-report-batch') return 'report'
  if (kind === 'viva-main-human-steer') return 'human'
  if (kind !== 'user') return 'other'
  if ('vivaProvenance' in src) {
    const provenance = readLiftedProvenance(src, Number.MAX_SAFE_INTEGER)
    if (!provenance) return 'other'
    if (provenance.sourceKind === 'viva-report' || provenance.sourceKind === 'viva-report-batch') return 'report'
    return provenance.origin === 'human' && provenance.sessionKind === 'main' ? 'human' : 'other'
  }
  const parsed = parseProvenanceHeader(wireText)
  if (parsed) {
    const { provenance } = parsed
    if (provenance.sourceKind === 'viva-report' || provenance.sourceKind === 'viva-report-batch') return 'report'
    return provenance.origin === 'human' && provenance.sessionKind === 'main' ? 'human' : 'other'
  }
  return wireText.startsWith(REPORT_HEAD) ? 'report' : 'human'
}
