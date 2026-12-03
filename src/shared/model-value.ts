/** A model route choice: which provider route and which model within it. */
export interface ModelChoice {
  provider: string
  model: string
}

/** dsh names a model in its picker as the JSON of `[provider, model]`; anything else is not a model choice. */
export function parseModelValue(value: string): ModelChoice | null {
  try {
    const parsed = JSON.parse(value)
    if (Array.isArray(parsed) && parsed.length === 2 && parsed.every((part) => typeof part === 'string' && part)) {
      return { provider: parsed[0], model: parsed[1] }
    }
  } catch {
    // not a model choice
  }
  return null
}

export const modelValue = (choice: ModelChoice): string => JSON.stringify([choice.provider, choice.model])
