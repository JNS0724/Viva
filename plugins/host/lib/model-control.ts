import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'

type ModelSelection = NonNullable<ReturnType<Agent['model']['current']>>
import {
  HOST_RPC_INVALID_PARAMS,
  HostRpcError,
  type HostConfigGroup,
  type HostConfigOption,
} from '../../../src/shared/dsh-host-protocol.ts'

const MODEL_CONFIG_ID = 'model'
const REASONING_CONFIG_ID = 'reasoning_effort'
const PROVIDER_DEFAULT_REASONING_VALUE = ''

function modelValue(provider: string, model: string): string {
  return JSON.stringify([provider, model])
}

/**
 * Projects and mutates one Agent's provider/model/reasoning selection into Viva's `HostConfigOption[]`.
 */
export class HostModelControl {
  private readonly llm: Context['llm']
  private readonly model: Agent['model']
  private tail: Promise<unknown> = Promise.resolve()
  private hasResolvedState = false

  constructor(llm: Context['llm'], model: Agent['model']) {
    this.llm = llm
    this.model = model
  }

  options(signal?: AbortSignal): Promise<HostConfigOption[]> {
    return this.serialize(async () => (await this.state(signal)).options)
  }

  set(configId: string, value: string | boolean, signal?: AbortSignal): Promise<HostConfigOption[]> {
    return this.serialize(async () => {
      if (typeof value !== 'string') {
        throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `${configId} requires a select value`)
      }
      const current = this.model.current()
      if (!current) {
        throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'this session has no model selection')
      }
      if (configId === MODEL_CONFIG_ID) {
        const selected = (await this.state(signal)).choices.get(value)
        if (!selected) {
          throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `unknown model option: ${value}`)
        }
        await this.resolveSelection(selected, signal)
        this.model.select(selected)
      } else if (configId === REASONING_CONFIG_ID) {
        const info = await this.llm.resolveModelInfo(current.provider, current.model, signal)
        const providerDefault = value === PROVIDER_DEFAULT_REASONING_VALUE && info.reasoning?.defaultEffort === undefined
        if (!info.reasoning || (!providerDefault && !info.reasoning.efforts.some(effort => effort.id === value))) {
          throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `unknown reasoning effort for ${current.provider}/${current.model}: ${value}`)
        }
        this.model.select(await this.resolveSelection({
          provider: current.provider,
          model: current.model,
          ...(providerDefault ? {} : { reasoningEffort: ReasoningEffortId(value) }),
        }, signal))
      } else {
        throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `unknown session config option: ${configId}`)
      }
      return (await this.state(signal)).options
    })
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  private async resolveSelection(selection: ModelSelection, signal?: AbortSignal): Promise<ModelSelection> {
    const resolved = await this.llm.resolveCallConfig(selection, signal)
    return {
      provider: resolved.provider,
      model: resolved.model,
      ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
    }
  }

  private async state(signal?: AbortSignal): Promise<{ choices: Map<string, ModelSelection>, options: HostConfigOption[] }> {
    const selected = this.model.current()
    if (!selected) return { choices: new Map(), options: [] }

    let resolved: ModelSelection
    let routeAvailable = true
    try {
      resolved = await this.resolveSelection(selected, signal)
      this.hasResolvedState = true
    } catch (error) {
      if (!this.hasResolvedState) throw error
      resolved = selected
      routeAvailable = false
    }

    const choices = new Map<string, ModelSelection>()
    const groups: Array<{ group: string, name: string, options: Array<{ value: string, name: string, description?: string }> }> = await Promise.all(
      this.llm.listProviders().map(async provider => {
        try {
          const entries = (await this.llm.listModels(provider.id)).map(model => {
            const val = modelValue(provider.id, model.id)
            choices.set(val, { provider: provider.id, model: model.id })
            return {
              value: val,
              name: model.name,
              ...(model.description === undefined ? {} : { description: model.description }),
            }
          })
          return { group: String(provider.id), name: provider.name, options: entries }
        } catch {
          return { group: String(provider.id), name: provider.name, options: [] }
        }
      }),
    )

    const currentValue = modelValue(resolved.provider, resolved.model)
    if (!choices.has(currentValue)) {
      choices.set(currentValue, { provider: resolved.provider, model: resolved.model })
      let group = groups.find(item => item.group === String(resolved.provider))
      if (!group) {
        group = { group: String(resolved.provider), name: String(resolved.provider), options: [] }
        groups.push(group)
      }
      group.options.unshift({ value: currentValue, name: String(resolved.model) })
    }

    const nonEmptyGroups: HostConfigGroup[] = groups.filter(group => group.options.length > 0)
    const options: HostConfigOption[] = [{
      id: MODEL_CONFIG_ID,
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue,
      options: nonEmptyGroups,
    }]

    const info = routeAvailable ? await this.llm.resolveModelInfo(resolved.provider, resolved.model, signal) : undefined
    if (info?.reasoning !== undefined) {
      options.push({
        id: REASONING_CONFIG_ID,
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: resolved.reasoningEffort === undefined ? PROVIDER_DEFAULT_REASONING_VALUE : String(resolved.reasoningEffort),
        options: [
          ...(info.reasoning.defaultEffort === undefined ? [{ value: PROVIDER_DEFAULT_REASONING_VALUE, name: 'Provider default' }] : []),
          ...info.reasoning.efforts.map(effort => ({
            value: String(effort.id),
            name: effort.name,
            ...(effort.description === undefined ? {} : { description: effort.description }),
          })),
        ],
      })
    }

    return { choices, options }
  }
}
