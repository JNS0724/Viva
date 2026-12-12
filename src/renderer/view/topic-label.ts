import { t } from '../../shared/i18n/translate.ts'
import { contextShare, NEAR_FULL } from '../topics.ts'
import { h } from './dom.ts'
import { icon } from './icons.ts'

const shortTokens = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

function usageBar(percent: number | null) {
  if (percent === null) return h('span', { class: 'ctx-bar', 'aria-hidden': 'true' })
  const fill = h('i')
  fill.style.width = `${percent}%`
  return h('span', { class: 'ctx-bar', 'aria-hidden': 'true' }, fill)
}

function confirmClear(area: HTMLElement, handlers: Handlers) {
  const dialog = h('dialog', { class: 'ctx-confirm', 'aria-label': t('context.clear'), 'aria-describedby': 'ctx-warning',
    onKeydown: (event: KeyboardEvent) => event.stopPropagation() },
    h('strong', { class: 'workdir-sheet-title', text: t('context.clear') }),
    h('p', { class: 'workdir-sheet-text', id: 'ctx-warning', text: t('context.confirm') }),
    h('div', { class: 'workdir-sheet-actions' },
      h('button', { type: 'button', class: 'btn btn-outline', text: t('extensions.cancel'), onClick: () => dialog.close() }),
      h('button', { type: 'button', class: 'btn btn-accent', 'data-context': 'confirm', text: t('context.clear'),
        onClick: () => { dialog.close(); handlers.clearContext() } })))
  dialog.addEventListener('close', () => dialog.remove(), { once: true })
  area.append(dialog)
  dialog.showModal()
}

export function renderTopicLabel(area: HTMLElement, state: State, handlers: Handlers, { ready, busy }: { ready: boolean, busy: boolean }) {
  area.hidden = !ready
  if (!ready) return area.replaceChildren()
  const { usage, compacting, switching } = state
  const share = contextShare(usage)
  const percent = share === null ? null : Math.round(share * 100)
  const rate = percent === null ? '—%' : percent + '%'
  const full = share !== null && share >= NEAR_FULL
  const open = state.topic.menu
  const title = t('topic-label.this.topic')
  const active = area.ownerDocument.activeElement
  const restore = area.contains(active)
  const action = active?.getAttribute('data-context')
  const chip = h('button', {
    class: 'chip ctx-chip', type: 'button', 'data-tone': full ? 'full' : null,
    'aria-label': percent === null && !compacting ? t('context.usageUnknown') : null,
    'aria-haspopup': 'dialog', 'aria-expanded': String(open), 'aria-controls': open ? 'ctx-menu' : null,
    'aria-busy': String(switching), disabled: switching,
    title: full ? t('context.nearLimit') : t('context.manage'), onClick: () => handlers.toggleTopicMenu(),
  }, h('span', { text: compacting ? t('context.compacting') : title }),
  usage && percent !== null && !compacting
    ? h('span', { text: shortTokens.format(usage.used) + ' / ' + shortTokens.format(usage.size) }) : null,
  usageBar(percent), h('span', { text: rate }), icon('chevron', 14))
  area.replaceChildren(chip)
  if (open) {
    const tokens = usage && percent !== null
      ? t('context.tokens', { used: usage.used.toLocaleString('en-US'), size: usage.size.toLocaleString('en-US') })
      : null
    const info = h('div', { class: 'ctx-menu-info' },
      h('b', {}, title, h('span', { class: 'mono', text: rate })),
      usageBar(percent),
      tokens && h('span', { class: 'mono', text: tokens }),
      h('span', { text: busy ? t('context.busy') : t('context.info') }))
    const compact = h('button', { class: 'ctx-item', type: 'button', disabled: busy, 'data-context': 'compact',
      onClick: () => handlers.compactContext() }, t('context.compact'), h('small', { text: t('context.compactHint') }))
    const clear = h('button', { class: 'ctx-item', type: 'button', disabled: busy, 'data-context': 'clear',
      onClick: () => confirmClear(area, handlers) }, t('context.clear'), h('small', { text: t('context.clearHint') }))
    area.append(h('div', { class: 'ctx-menu', id: 'ctx-menu', role: 'dialog', 'aria-label': title }, info, compact, clear))
    if (restore && action && !busy) return (action === 'clear' ? clear : compact).focus({ preventScroll: true })
  }
  if (restore) chip.focus({ preventScroll: true })
}
