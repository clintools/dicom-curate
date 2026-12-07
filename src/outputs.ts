import type { TOutputs } from './types'

const FILES_VALUES: unknown[] = ['curated', 'original', 'preview', false]

const OUTPUT_KEYS = ['files', 'listing', 'validate']

const REMOVED_FLAGS = {
  skipWrite: "outputs.files: 'preview', or false if skipModifications was set",
  skipModifications: "outputs.files: 'original', or false if skipWrite was set",
  skipValidation: 'outputs.validate: false',
}

/**
 * Untyped callers reach here unchecked: an ignored `skipWrite` or misspelt key
 * would write files, and an unknown `files` value would silently write none.
 */
export function assertOutputs(options: { outputs?: TOutputs }): void {
  for (const [flag, replacement] of Object.entries(REMOVED_FLAGS)) {
    if ((options as Record<string, unknown>)[flag] !== undefined) {
      throw new Error(
        `${flag} is not supported: use ${replacement}. If it was false, remove it.`,
      )
    }
  }

  const { outputs } = options
  if (outputs === undefined) return

  if (
    typeof outputs !== 'object' ||
    outputs === null ||
    Array.isArray(outputs)
  ) {
    throw new Error(
      `outputs must be an object, received ${JSON.stringify(outputs)}`,
    )
  }

  const unknownKey = Object.keys(outputs).find(
    (key) => !OUTPUT_KEYS.includes(key),
  )
  if (unknownKey !== undefined) {
    throw new Error(
      `outputs.${unknownKey} is not supported: use ${OUTPUT_KEYS.join(', ')}.`,
    )
  }

  // A null would turn the step off, as defaults only replace undefined.
  for (const key of ['listing', 'validate'] as const) {
    const value = outputs[key]
    if (value !== undefined && typeof value !== 'boolean') {
      throw new Error(
        `outputs.${key} must be a boolean, received ${String(value)}`,
      )
    }
  }

  const { files } = outputs
  if (files !== undefined && !FILES_VALUES.includes(files)) {
    throw new Error(
      `outputs.files must be 'curated', 'original', 'preview' or false, received ${String(files)}`,
    )
  }
}

/** The steps a run performs to produce `outputs`. */
export function resolveOutputs({
  files = 'curated',
  listing = true,
  validate = true,
}: TOutputs = {}) {
  return {
    write: files === 'curated' || files === 'original',
    modify: files === 'curated' || files === 'preview',
    listing,
    validate,
  }
}
