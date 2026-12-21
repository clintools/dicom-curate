import { iso8601 } from './offsetDateTime'
import { resolveOutputs } from './outputs'
import type { Iso8601Duration, TCurationSpecification, TOutputs } from './types'

/** Reject a run whose options don't suit its composed spec. */
export function assertRunOptions(
  { additionalData, dicomPS315EOptions }: TCurationSpecification,
  { outputs, dateOffset }: { outputs?: TOutputs; dateOffset?: Iso8601Duration },
): void {
  // With no mapping and no de-identification, a summary spec run by default could
  // write identifiable files: writing must be explicit.
  if (
    additionalData?.output &&
    !additionalData.mapping &&
    dicomPS315EOptions === 'Off' &&
    outputs?.files === undefined
  ) {
    throw new Error(
      "A spec with additionalData.output, no mapping and de-identification 'Off' must set outputs.files: false for the summary only, or 'curated' to write files too.",
    )
  }

  const { listing, modify } = resolveOutputs(outputs)

  if (additionalData?.output && !listing) {
    throw new Error(
      'A spec with additionalData.output needs outputs.listing: the summary is built from it.',
    )
  }

  if (
    modify &&
    dicomPS315EOptions !== 'Off' &&
    dicomPS315EOptions.retainLongitudinalTemporalInformationOptions ===
      'Offset' &&
    !dateOffset?.match(iso8601)
  ) {
    throw new Error(
      'When using "Offset" for retainLongitudinalTemporalInformationOptions, an iso8601 compatible dateOffset must be provided.',
    )
  }
}
