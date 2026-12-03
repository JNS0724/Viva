import { t } from '../../shared/i18n/translate.ts'
import { formatMaxRequestMb } from '../../shared/provider-request-limits.ts'
import type { ModelDraft, ModelEntry } from '../model-state.ts'
import { h, label } from './dom.ts'
import { providerForm } from './model-form.ts'

/** The 模型 part of the state (state.ts). */
type Models = State['models']
/** A provider the user added (model-providers.ts), its key known only by its end. */
type Provider = { id: string, name: string, api: string, baseURL: string, models: readonly ModelEntry[], keyHint?: string, maxRequestMb?: number }

function formatProviderModel(model: ModelEntry): string {
  return model.image ? `${model.id} (${t('models.reads.images')})` : model.id
}

/** Peer status card for custom providers beside DeepSeek API in settings (view/settings.ts). */
export function customProviderStatus(models: Models) {
  const providers = models.providers as readonly Provider[]
  const connected = models.loaded && providers.length > 0
  const modelCount = providers.reduce((sum, provider) => sum + provider.models.length, 0)
  const keyed = providers.filter(provider => Boolean(provider.keyHint))
  const hint = !connected ? '----' : keyed.length === 1 ? keyed[0]!.keyHint! : keyed.length > 1 ? '••••' : '----'
  const statusText = !models.loaded
    ? t('extensions.loading')
    : connected
      ? t('models.status.connected', { providers: providers.length, models: modelCount })
      : t('models.status.empty')
  return h('div', { class: 'key-status', 'data-has-key': String(connected) },
    h('div', { class: 'key-status-copy' },
      label(t('models.custom.providers')),
      h('span', { class: 'key-status-text', text: statusText })),
    h('span', { class: 'key-hint', text: hint }))
}

function providerItem(provider: Provider, models: Models, handlers: Handlers) {
  return h('li', { class: 'ext-item', 'data-name': provider.name },
    h('div', { class: 'ext-copy' },
      h('div', { class: 'ext-title' },
        h('span', { class: 'ext-name', text: provider.name }),
        h('span', { class: 'badge', text: models.protocols[provider.api] ?? provider.api })),
      h('span', { class: 'ext-detail mono ellipsis', title: provider.baseURL, text: provider.baseURL }),
      h('span', { class: 'ext-detail', text: t('models.models', { value1: provider.models.map(formatProviderModel).join(' → ') }) }),
      h('span', { class: 'ext-detail', text: t('models.request.limit.summary', { mb: formatMaxRequestMb(provider.maxRequestMb) }) }),
      h('span', { class: 'ext-detail', text: provider.keyHint ? t('models.key.encrypted.and.saved', { keyHint: provider.keyHint }) : t('models.no.key') })),
    h('div', { class: 'ext-actions' },
      h('button', {
        class: 'btn btn-outline btn-small', type: 'button', disabled: models.busy || Boolean(models.draft), text: t('extensions.edit'),
        'aria-label': t('models.edit.provider', { name: provider.name }), onClick: () => handlers.openProviderForm(provider),
      }),
      h('button', {
        class: 'btn btn-outline btn-small', type: 'button', disabled: models.busy, text: t('extensions.delete'),
        'aria-label': t('models.delete.model.provider', { name: provider.name }), onClick: () => handlers.removeProvider(provider),
      })))
}

/** A provider being changed, as its form in place. */
const editedItem = (provider: Provider, models: Models, draft: ModelDraft, handlers: Handlers) =>
  h('li', { class: 'ext-item', 'data-name': provider.name, 'data-editing': 'true' }, providerForm(models, draft, provider, handlers))

/** Custom model providers panel, presented side by side in visual weight with DeepSeek API. */
export function modelsSection(models: Models, handlers: Handlers) {
  const { draft } = models
  if (!models.loaded) {
    return h('section', { class: 'ext model-access-card', 'aria-label': t('models.model') },
      h('h3', { class: 'profile-heading', text: t('models.custom.providers') }),
      h('p', { class: 'help', text: t('extensions.loading') }))
  }
  const hasProviders = models.providers.length > 0
  return h('section', { class: 'ext model-access-card', 'aria-label': t('models.model') },
    h('div', { class: 'ext-group' },
      h('div', { class: 'row-between' },
        h('h3', { class: 'profile-heading', text: t('models.custom.providers') }),
        draft ? null : h('button', {
          class: hasProviders ? 'btn btn-outline btn-small' : 'btn btn-accent btn-small',
          type: 'button', id: 'add-model', text: t('models.add'), onClick: () => handlers.openProviderForm(),
        })),
      h('p', { class: 'help', text: hasProviders ? t('models.pool.help') : t('models.connect.openai.compatible.or.anthropic.compatible.models') }),
      hasProviders
        ? h('ul', { class: 'ext-list' }, models.providers.map((provider: Provider) => (draft?.editing === provider.id
          ? editedItem(provider, models, draft, handlers)
          : providerItem(provider, models, handlers))))
        : null,
      draft && !draft.editing ? providerForm(models, draft, null, handlers) : null),
    models.error ? h('p', { class: 'form-error', role: 'alert', text: models.error }) : null,
    models.notice ? h('p', { class: 'form-notice', role: 'status', text: models.notice }) : null)
}
