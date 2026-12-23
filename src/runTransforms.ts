import picomatch from 'picomatch'
import { assertNoClosure } from './checkClosure'
import { DICOM_MATCH, DICOM_TRANSFORM } from './dicomTransform'
import {
  PASSTHROUGH_TRANSFORM,
  type TSerializedTargetPathRule,
  type TTargetPathRule,
  targetPathFunction,
} from './engine/passThrough'
import {
  type TMatcher,
  type TTransformRoute,
  transformId,
} from './engine/transform'
import type { OrganizeOptions, TPathMatcher, TTransform } from './types'

/** A run's transforms, as the scanner, the pool and the workers need them. */
export type TRunTransforms = {
  /** In order; the last takes unmatched files if they are passed through. */
  routes: TTransformRoute[]
  /** The transform messages leave unnamed. */
  defaultTransform: string
  /** Each pass-through transform's target path rule, by id, if any has one. */
  targetPaths?: Record<string, TSerializedTargetPathRule>
}

const KINDS: ReadonlySet<string> = new Set([
  DICOM_TRANSFORM,
  PASSTHROUGH_TRANSFORM,
])

/**
 * The transforms of a run: `transforms`, or the curation spec's default, then
 * a catch-all pass-through if unmatched files are passed through. Throws on
 * an invalid list.
 */
export function runTransforms(
  organizeOptions: Pick<
    OrganizeOptions,
    'curationSpec' | 'transforms' | 'unmatchedFiles'
  >,
): TRunTransforms {
  const none = organizeOptions.curationSpec === 'none'
  const unmatchedFiles = organizeOptions.unmatchedFiles ?? 'anomaly'
  if (unmatchedFiles !== 'anomaly' && unmatchedFiles !== 'passthrough') {
    throw new Error(
      `unmatchedFiles must be 'anomaly' or 'passthrough', got '${String(unmatchedFiles)}'`,
    )
  }

  const transforms: TTransform[] = organizeOptions.transforms ?? [
    { kind: none ? PASSTHROUGH_TRANSFORM : DICOM_TRANSFORM },
  ]
  if (!Array.isArray(transforms) || transforms.length === 0) {
    throw new Error('transforms must be a non-empty array')
  }
  for (const transform of transforms) {
    if (!KINDS.has(transform?.kind)) {
      throw new Error(
        `Unknown transform kind '${String(transform?.kind)}': expected 'dicom' or 'passthrough'`,
      )
    }
    if (none && transform.kind === DICOM_TRANSFORM) {
      throw new Error(
        "curationSpec 'none' curates nothing, so cannot have a 'dicom' transform",
      )
    }
  }

  const all: TTransform[] =
    unmatchedFiles === 'passthrough'
      ? [...transforms, { kind: PASSTHROUGH_TRANSFORM }]
      : transforms

  const occurrences = new Map<string, number>()
  const routes: TTransformRoute[] = []
  const targetPaths: Record<string, TSerializedTargetPathRule> = {}
  for (const transform of all) {
    const occurrence = occurrences.get(transform.kind) ?? 0
    occurrences.set(transform.kind, occurrence + 1)
    const id = transformId(transform.kind, occurrence)

    routes.push({
      kind: transform.kind,
      ...(id !== transform.kind && { id }),
      match: matcher(transform),
    })
    if (transform.kind === PASSTHROUGH_TRANSFORM && transform.targetPath) {
      targetPaths[id] = serializeTargetPathRule(transform.targetPath)
    }
  }

  return {
    routes,
    defaultTransform: none ? PASSTHROUGH_TRANSFORM : DICOM_TRANSFORM,
    ...(Object.keys(targetPaths).length > 0 && { targetPaths }),
  }
}

function matcher(transform: TTransform): TMatcher {
  const pathRegexes = transform.match && pathMatcherRegexes(transform.match)
  return {
    ...(pathRegexes && { pathRegexes }),
    ...(transform.kind === DICOM_TRANSFORM && DICOM_MATCH),
  }
}

/** Globs as regex sources, as `excludedPathGlobs` reach the scan worker. */
function pathMatcherRegexes(match: TPathMatcher): string[] {
  if (!Array.isArray(match.globs) || match.globs.length === 0) {
    throw new Error('A transform match needs a non-empty globs array')
  }
  return match.globs.map((glob) => picomatch.makeRe(glob).source)
}

/** Throws on a rule that cannot cross to the workers. */
export function serializeTargetPathRule(
  rule: TTargetPathRule,
): TSerializedTargetPathRule {
  if (typeof rule === 'function') {
    assertNoClosure(rule)
    const serialized = { factorySource: rule.toString() }
    // Built once here too, so a factory that throws or returns no function
    // fails the run up front rather than every file in the workers.
    try {
      targetPathFunction(serialized)
    } catch (error) {
      throw new Error(
        `targetPath's factory must return the target path function: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return serialized
  }
  if (typeof rule?.template === 'string') {
    return { template: rule.template }
  }
  throw new Error(
    'targetPath must be { template } or a function returning the target path function',
  )
}
