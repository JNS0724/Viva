import { t } from '../../shared/i18n/translate.ts'
import { h } from './dom.ts'

type ModelInfoSource = Pick<AgentInfo, 'models'>
type PoolInfoSource = Pick<AgentInfo, 'model' | 'modelValue' | 'models'>

/** Resolves a model ID or provider/model value to its unambiguous UI display name when available. */
export function displayModelName(rawModel: string | null | undefined, info?: ModelInfoSource): string | null {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim() : ''
  if (!trimmed) return null
  const matches = info?.models?.filter((item) => item.value === trimmed || item.value.endsWith(`/${trimmed}`)) ?? []
  if (matches.length > 0) {
    const names = new Set(matches.map((item) => item.name.trim()).filter(Boolean))
    if (names.size === 1) return [...names][0]!
  }
  const slash = trimmed.indexOf('/')
  return slash > 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed
}

/**
 * Estimates which model the background pool prefers when idle: the highest-priority peer model in the
 * foreground provider (avoiding the foreground conversation's model), falling back to the foreground model.
 */
export function expectedBackgroundModel(info: PoolInfoSource): string | null {
  const modelValue = typeof info.modelValue === 'string' ? info.modelValue.trim() : ''
  const slash = modelValue.indexOf('/')
  if (slash > 0 && info.models?.length) {
    const provider = modelValue.slice(0, slash)
    const inProvider = info.models.filter((item) => item.value.startsWith(`${provider}/`))
    if (inProvider.length > 0) {
      const chosen = inProvider.find((item) => item.value !== modelValue) ?? inProvider[0]!
      return chosen.name.trim() || chosen.value.slice(provider.length + 1)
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
