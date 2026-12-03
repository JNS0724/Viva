import { localeRevision, onLocaleChange } from '../../shared/i18n/locale.ts'
import { t } from '../../shared/i18n/translate.ts'
import { h } from './dom.ts'
import { queueLayout, reconcileChildren } from './reconcile.ts'
import { takeReaderControl } from './scroll-follow.ts'

/**
 * 按轮次跳转: down the left edge of the main area, a line per question of the topic on screen and, above them,
 * a dot per earlier topic read back (folded, view/earlier.ts). The place being read is lit, a mark shows its question
 * (or the topic's day and name) on hover or focus, and a click (or Enter) scrolls to it; ↑/↓ move between marks. It
 * reads the page itself, so it follows whatever the thread and the earlier part draw, and stays away until there
 * is enough to need it.
 */
const MIN_TURNS = 3
const PREVIEW_CHARS = 60
/** Questions only (a reply to the assistant's own question is part of its turn), and the folded earlier topics. */
const PLACES = '.topic-old, .msg-user:not(.msg-answer)'
const FOLDED = '.topic-old'
/** The turn being read is the one whose question has passed this far down the visible part. */
const READING_LINE = 1 / 3
/** Farther than this many screens away, a jump is instant rather than a long smooth scroll. */
const SMOOTH_SCREENS = 3

/**
 * Index of the last of `count` places at or above the reading line; the first turn above them all. Tops are read
 * only as the search needs them (a handful per frame, however long the conversation).
 */
export function activeTurn(count: number, topOf: (index: number) => number, line: number): number {
  if (!count) return -1
  let low = 0
  let high = count - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (topOf(middle) <= line) low = middle
    else high = middle - 1
  }
  return low
}

/** The question on one line, cut to fit a tooltip. */
export function turnPreview(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  if (!line) return t("topic.attachment.only")
  return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS)}…` : line
}

/** What was typed: the bubble's own text, not the names of the pictures and files above it. */
const questionText = (bubble: Element) => bubble.querySelector('.msg-user-text')?.textContent ?? [...bubble.childNodes]
  .filter((node) => node.nodeType === Node.TEXT_NODE)
  .map((node) => node.textContent ?? '')
  .join(' ')

export function attachTurnRail(scroll: HTMLElement, rail: HTMLElement) {
  let places: HTMLElement[] = []
  let earlierPlaces: HTMLElement[] = []
  let threadPlaces: HTMLElement[] = []
  let marks: HTMLButtonElement[] = []
  let active = -1
  let earlierDirty = true
  let threadDirty = true

  const markFor = new WeakMap<HTMLElement, HTMLButtonElement>()
  const jump = (place: HTMLElement) => {
    const target = place?.matches(FOLDED) ? place : place?.closest<HTMLElement>('.msg-user-row') ?? place
    if (!target) return
    takeReaderControl(scroll)
    const far = Math.abs(target.getBoundingClientRect().top - scroll.getBoundingClientRect().top) > scroll.clientHeight * SMOOTH_SCREENS
    target.scrollIntoView({ block: 'start', behavior: far ? 'instant' : 'smooth' })
  }

  const light = (index: number) => {
    if (index === active) return
    marks[active]?.removeAttribute('aria-current')
    marks[active]?.setAttribute('tabindex', '-1')
    active = index
    marks[active]?.setAttribute('aria-current', 'step')
    marks[active]?.setAttribute('tabindex', '0')
  }

  const rebuild = () => {
    let turn = 0
    const selected = marks[active]
    marks = places.map(place => {
      const folded = place.matches(FOLDED)
      const tip = folded ? t("rail.topic", { p0: place.dataset.title ?? '' }) : t("rail.turn", { p0: turn += 1, p1: turnPreview(questionText(place)) })
      let mark = markFor.get(place)
      if (!mark) {
        mark = h('button', { class: folded ? 'turn-mark turn-topic' : 'turn-mark', type: 'button', tabindex: '-1', onclick: () => jump(place) })
        markFor.set(place, mark)
      }
      if (mark.dataset.tip !== tip) {
        mark.dataset.tip = tip
        mark.setAttribute('aria-label', tip)
      }
      return mark
    })
    active = selected ? marks.indexOf(selected) : -1
    if (selected && active < 0) {
      selected.removeAttribute('aria-current')
      selected.tabIndex = -1
    }
    reconcileChildren(rail, marks)
    rail.hidden = places.length < MIN_TURNS
  }

  const scanRegion = (root: ParentNode | null) => root
    ? [...root.querySelectorAll<HTMLElement>(PLACES)].filter((place) => place.matches(FOLDED) || !place.closest(FOLDED))
    : []

  let shownLocale = -1
  const schedule = () => queueLayout(rail, () => {
    // A question inside a folded topic is that topic's dot, not a line of its own.
    const anyDirty = earlierDirty || threadDirty
    const earlierEl = scroll.querySelector('#earlier')
    const threadEl = scroll.querySelector('#thread')
    let found: HTMLElement[]
    if (!earlierEl && !threadEl) {
      found = anyDirty ? scanRegion(scroll) : places
    } else {
      if (earlierDirty) earlierPlaces = scanRegion(earlierEl)
      if (threadDirty) threadPlaces = scanRegion(threadEl)
      found = anyDirty ? [...earlierPlaces, ...threadPlaces] : places
    }
    const changed = anyDirty || shownLocale !== localeRevision()
    earlierDirty = false
    threadDirty = false
    const box = scroll.getBoundingClientRect()
    const index = activeTurn(found.length, index => found[index].getBoundingClientRect().top, box.top + box.height * READING_LINE)
    return () => {
      if (changed) {
        shownLocale = localeRevision()
        places = found
        rebuild()
      }
      if (!rail.hidden) light(index)
    }
  })

  rail.addEventListener('keydown', (event) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    const from = marks.indexOf(document.activeElement as HTMLButtonElement)
    if (!step || from < 0) return
    event.preventDefault()
    marks[Math.min(marks.length - 1, Math.max(0, from + step))].focus()
  })
  const touchesPlaces = (record: MutationRecord) => record.target instanceof Element && Boolean(record.target.closest('.msg-user'))
    || [...record.addedNodes, ...record.removedNodes].some(node => node instanceof Element && (node.matches(PLACES) || Boolean(node.querySelector(PLACES))))
  new MutationObserver(records => {
    for (const record of records) {
      if (!touchesPlaces(record)) continue
      const target = record.target instanceof Element ? record.target : null
      if (target?.closest('#earlier')) earlierDirty = true
      else if (target?.closest('#thread')) threadDirty = true
      else { earlierDirty = true; threadDirty = true }
    }
    schedule()
  }).observe(scroll, { childList: true, subtree: true })
  scroll.addEventListener('scroll', schedule, { passive: true })
  onLocaleChange(schedule)
  schedule()
}
