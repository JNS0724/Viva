import { t } from '../../shared/i18n/translate.ts'
import { parseModelValue } from '../../shared/model-value.ts'
import { h } from './dom.ts'

type ModelInfoSource = Pick<AgentInfo, 'models'>
type PoolInfoSource = Pick<AgentInfo, 'model' | 'modelValue' | 'models'>

/**
 * Resolves a raw model ID (which may contain `/` namespaces like `vendor/model`) or a JSON-encoded
 * `[provider, model]` picker value to its unambiguous UI display name, preserving raw namespaces intact.
 */
export function displayModelName(rawModel: string | null | undefined, info?: ModelInfoSource): string | null {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim() : ''
  if (!trimmed) return null
  const encoded = parseModelValue(trimmed)
  if (encoded) {
    const exact = info?.models?.find((item) => item.value === trimmed)
    return exact?.name.trim() || encoded.model
  }
  const matches = info?.models?.filter((item) => item.value === trimmed || parseModelValue(item.value)?.model === trimmed) ?? []
  if (matches.length > 0) {
    const names = new Set(matches.map((item) => item.name.trim()).filter(Boolean))
    if (names.size === 1) return [...names][0]!
  }
  return trimmed
}

/**
 * Estimates which model the background pool prefers when idle: the highest-priority peer model in the
 * foreground provider (avoiding the foreground conversation's model), falling back to the foreground model.
 */
export function expectedBackgroundModel(info: PoolInfoSource): string | null {
  const fg = typeof info.modelValue === 'string' ? parseModelValue(info.modelValue.trim()) : null
  if (fg && info.models?.length) {
    const inProvider = info.models.flatMap((item) => {
      const parsed = parseModelValue(item.value)
      return parsed?.provider === fg.provider ? [{ item, parsed }] : []
    })
    if (inProvider.length > 0) {
      const chosen = inProvider.find(({ parsed }) => parsed.model !== fg.model) ?? inProvider[0]!
      return chosen.item.name.trim() || chosen.parsed.model
    }
  }
  const current = typeof info.model === 'string' ? info.model.trim() : ''
  return current || null
}

/** Prominent header badge for a background task or scheduled session's detail pane. */
export function sessionModelBadge(prefix: string, model: string, { live = false }: { live?: boolean } = {}): HTMLSpanElement {
  const full = `${prefix} · ${model}`
  return h('span', {
    class: 'session-model',
    'data-live': String(live),
    title: full,
    'aria-label': full,
  },
  h('span', { class: 'session-model-dot', 'aria-hidden': 'true' }),
  h('span', { class: 'session-model-label', text: prefix }),
  h('span', { class: 'session-model-name', text: model }))
}

/** Compact inline model pill for sidebar rows, inline task cards, and delivered report records. */
export function sessionModelTag(model: string, labelPrefix = t('tasks-page.model.label')): HTMLSpanElement {
  const full = `${labelPrefix}: ${model}`
  return h('span', {
    class: 'session-model-tag',
    title: full,
    'aria-label': full,
    text: model,
  })
}
