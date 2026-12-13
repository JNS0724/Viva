import { onLocaleChange } from '../../shared/i18n/locale.ts'
import { t } from '../../shared/i18n/translate.ts'
import { formatSize } from '../selectors.ts'
import { h } from './dom.ts'
import { picture } from './pictures.ts'
import { icon } from './icons.ts'
import { topicHint } from '../topics.ts'

/**
 * The desktop island's input (desk.js): what the user asks from any app, with the shortcut or by dropping
 * files on the island. The text field is made once and kept, so what is typed survives the island's
 * changes of shape; the rest is drawn from the view:
 *   { form: 'input', steering?: boolean, files: { path, name, size }[], images?: { id, size }[], error?: string }
 * steering: the agent is working, so what is asked goes into its turn (app.js steer); images: pictures pasted,
 * shown like the files, with the picture for an icon.
 * and, while files are dragged over the island, { form: 'drop', count }.
 */
export const INPUT_FORMS = new Set(['input', 'drop'])
let PLACEHOLDER = t("island-input.ask.viva")
let PLACEHOLDER_FILES = t("island-input.what.should.i.do.you.can.also")
let PLACEHOLDER_STEER = t("island-input.add.or.change.instructions")
let PLACEHOLDER_IMAGES = t("island-input.what.would.you.like.to.know.about")
let TARGET = t("island-input.send.to.current.conversation")
let TARGET_STEER = t("island-input.the.assistant.is.working.and.will.read")

export function createIslandInput({ send, dismiss, removeFile, removeQuote, removeImage = () => {}, paste = null }: {
  send: (text: string) => void, dismiss: () => void, removeFile: (path: string) => void,
  removeQuote?: () => void, removeImage?: (id: string) => void, paste?: ((event: ClipboardEvent) => void) | null,
}) {
  const field = h('textarea', { class: 'isl-field', name: 'island-draft', rows: '1', 'aria-label': PLACEHOLDER, spellcheck: 'false' })
  const enter = h('button', { class: 'isl-send', type: 'button', disabled: true, 'aria-label': t('render.send'),
    onClick: () => { if (!enter.disabled) send(field.value.trim()) } }, icon('send', 17))
  const entry = h('div', { class: 'isl-entry' }, field)

  const ready = () => { enter.disabled = field.disabled || sending || (!field.value.trim() && !attachments) }
  field.addEventListener('input', ready)
  if (paste) field.addEventListener('paste', paste)
  field.addEventListener('keydown', (event) => {
    // While an input method is composing, Enter picks the characters; it does not send.
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      dismiss()
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      ready()
      enter.click()
    }
  })
  /** Pictures waiting to go: with them the words may be left out. */
  let attachments = 0
  let sending = false

  /** The field as the view wants it: open for typing, or showing why it is not. */
  function sync(view: IslandShown) {
    field.setAttribute('aria-label', PLACEHOLDER)
    field.title = t('island-input.shift.enter.for.a.new.line.esc')
    enter.setAttribute('aria-label', t('render.send'))
    const pictures = view.images?.length ?? 0
    attachments = view.files.length + pictures
    sending = Boolean(view.sending)
    field.placeholder = view.steering ? PLACEHOLDER_STEER : view.files.length ? PLACEHOLDER_FILES : pictures ? PLACEHOLDER_IMAGES : PLACEHOLDER
    ready()
  }

  const hint = (...parts: View[]) => h('div', { class: 'isl-hint' }, ...parts)
  const fileChip = (file: { path: string, name: string, size: number }) => h('span', { class: 'isl-file', title: file.path },
    h('span', { class: 'doc-ico', 'aria-hidden': 'true' }),
    h('span', { class: 'isl-file-name', text: file.name }),
    h('small', { text: formatSize(file.size) }),
    h('button', { type: 'button', class: 'isl-file-x', 'aria-label': t("island-input.remove", { name: file.name }), text: '×', onClick: () => removeFile(file.path) }))
  const imageChip = (image: { id: string, size: number }, i: number) => h('span', { class: 'isl-file isl-image' },
    picture(image.id, { cls: 'isl-file-thumb' }),
    h('span', { class: 'isl-file-name', text: t("island-input.image", { value1: i + 1 }) }),
    h('small', { text: formatSize(image.size) }),
    h('button', { type: 'button', class: 'isl-file-x', 'aria-label': t("island-input.remove.image", { value1: i + 1 }), text: '×', onClick: () => removeImage(image.id) }))

  /** What unfolds below the field. */
  function panel(view: IslandShown): View[] {
    if (view.form === 'drop') {
      return [h('div', { class: 'isl-body' }, h('div', { class: 'isl-drop' },
        h('b', { text: t("island-input.drop.to.give.to.viva") }),
        h('span', { text: t("island-input.only.file.paths.are.shared.with.the", { value1: view.count > 1 ? t("island-input.files", { count: view.count }) : t("drawer.files") }) }))) ]
    }
    const error = view.error ? h('div', { class: 'isl-error', role: 'alert', text: view.error }) : null
    // The topic is named only when its title says which one it is: never a greeting like 你好.
    const topic = view.steering ? null : topicHint(view.targetLabel ?? '')
    const target = view.steering ? TARGET_STEER : topic ? t('island-input.send.to.topic', { title: topic }) : TARGET
    const images = view.images ?? []
    const quote = view.fileQuote ? h('span', { class: 'isl-file', title: view.fileQuote.text },
      h('span', { class: 'isl-file-name', text: view.fileQuote.name + ' · ' + view.fileQuote.text.slice(0, 60) }),
      h('button', { type: 'button', class: 'isl-file-x', 'aria-label': t('composer.quote.remove'), text: '×', onClick: removeQuote })) : null
    if (view.files.length || images.length || quote) {
      return [
        h('div', { class: 'isl-body', tabindex: '0', 'aria-label': t('island-input.attachments', { count: images.length + view.files.length + (quote ? 1 : 0) }) },
          h('div', { class: 'isl-files' }, quote, images.map(imageChip), view.files.map(fileChip)), error),
        h('div', { class: 'isl-footer' },
          hint(target), enter),
      ]
    }
    return [error ? h('div', { class: 'isl-body' }, error) : null, h('div', { class: 'isl-footer' }, hint(target), enter)]
  }

  return {
    entry,
    field,
    ready,
    sync,
    panel,
    clear() {
      field.value = ''
      ready()
    },
  }
}

onLocaleChange(() => {
  PLACEHOLDER = t("island-input.ask.viva")
  PLACEHOLDER_FILES = t("island-input.what.should.i.do.you.can.also")
  PLACEHOLDER_STEER = t("island-input.add.or.change.instructions")
  PLACEHOLDER_IMAGES = t("island-input.what.would.you.like.to.know.about")
  TARGET = t("island-input.send.to.current.conversation")
  TARGET_STEER = t("island-input.the.assistant.is.working.and.will.read")
})
