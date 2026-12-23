import { assertRunOptions } from './assertRunOptions'
import { composeSpecs } from './composeSpecs'
import { extractColumnMappings, type TColumnMappings } from './csvMapping'
import { curateOne } from './curateOne'
import {
  runTransfer,
  type TRunProgressCallback,
  type TRunScanFilters,
} from './engine/run'
import * as mappingWorkerPool from './mappingWorkerPool'
import {
  type ProgressCallback,
  setMappingWorkerOptions,
  type TMappingWorkerOptions,
} from './mappingWorkerPool'
import { assertOutputs } from './outputs'
import { runTransforms, type TRunTransforms } from './runTransforms'
import type { OrganizeOptions, TProgressMessageDone } from './types'

export type { SpecPart } from './composeSpecs'
export { composeSpecs } from './composeSpecs'
export { specVersion } from './config/specVersion'
export type { Row } from './csvMapping'
export { csvTextToRows } from './csvMapping'
export { TCurateOneArgs } from './curateOne'
export { hash, hashStream } from './engine/hash'
export type { ProgressCallback } from './mappingWorkerPool'
export type {
  OrganizeOptions,
  TCurationSpecification,
  TCustomUploader,
  TMapResults,
  TProgressMessage,
  TPs315Options,
} from './types'

async function collectMappingOptions(
  organizeOptions: OrganizeOptions,
): Promise<TMappingWorkerOptions> {
  //
  // first, get the folder mappings and set output directory
  //

  if (organizeOptions.outputUploader && organizeOptions.outputEndpoint) {
    throw new Error(
      'outputUploader and outputEndpoint are mutually exclusive — provide one or the other.',
    )
  }

  assertOutputs(organizeOptions)

  const outputTarget: TMappingWorkerOptions['outputTarget'] = {}
  if (organizeOptions.outputUploader) {
    outputTarget.custom = true
  } else if (organizeOptions.outputEndpoint) {
    if ('bucketName' in organizeOptions.outputEndpoint) {
      outputTarget.s3 = organizeOptions.outputEndpoint
    } else {
      outputTarget.http = organizeOptions.outputEndpoint
    }
  } else if (organizeOptions.outputDirectory) {
    outputTarget.directory = organizeOptions.outputDirectory
  }

  //
  // then, get the curation spec
  //
  const curationSpec = organizeOptions.curationSpec

  const composedSpec =
    typeof curationSpec === 'function'
      ? composeSpecs(curationSpec())
      : undefined
  if (composedSpec) assertRunOptions(composedSpec, organizeOptions)
  const additionalData = composedSpec?.additionalData

  // Parse the column mappings if the spec requires them and they exist.
  // The need for mapping can come from additionalData or from the
  // retainLongitudinalTemporalInformationOptions option
  let columnMappings: TColumnMappings | undefined
  if (organizeOptions.table && additionalData?.mapping) {
    columnMappings = extractColumnMappings(
      organizeOptions.table,
      additionalData.mapping,
    )
  }

  const hashMethod = organizeOptions.hashMethod
  const hashPartSize = organizeOptions.hashPartSize

  const dateOffset = organizeOptions.dateOffset

  return {
    outputTarget,
    columnMappings,
    curationSpec,
    outputs: organizeOptions.outputs,
    dateOffset,
    hashMethod,
    hashPartSize,
  }
}

/**
 * The scan filters of a run: the curation spec's excluded filetypes, or for
 * 'none' no default exclusions, and the routes of the run's transforms.
 */
function specScanFilters(
  organizeOptions: OrganizeOptions,
  transforms: TRunTransforms,
): TRunScanFilters {
  let specExcludedFiletypes: string[] | undefined
  let noDefaultExclusions = false

  if (organizeOptions.curationSpec === 'none') {
    // "none" spec means no curation at all, we just copy everything
    noDefaultExclusions = true
  } else {
    const curationSpec = composeSpecs(organizeOptions.curationSpec())
    specExcludedFiletypes = curationSpec.excludedFiletypes
  }

  return {
    excludedFiletypes: specExcludedFiletypes,
    noDefaultExclusions,
    transforms: transforms.routes,
    defaultTransform: transforms.defaultTransform,
  }
}

async function curateMany(
  organizeOptions: OrganizeOptions,
  onProgress?: ProgressCallback,
): Promise<TProgressMessageDone> {
  // Before the run starts: an invalid transform list fails it outright.
  const transforms = runTransforms(organizeOptions)

  // The run forwards only messages the mapping pool and its workers made.
  return runTransfer(
    organizeOptions,
    onProgress as TRunProgressCallback | undefined,
    {
      pool: mappingWorkerPool,
      // Built here, not in the engine: this file is the package entry, so the
      // URL resolves next to dist/esm/scanDirectoryWorker.js.
      scanWorkerUrl: () => new URL('./scanDirectoryWorker.js', import.meta.url),
      configure: async () => {
        // Set global mappingWorkerOptions
        setMappingWorkerOptions({
          ...((await collectMappingOptions(
            organizeOptions,
          )) as TMappingWorkerOptions),
          targetPaths: transforms.targetPaths,
        })
      },
      scanFilters: () => specScanFilters(organizeOptions, transforms),
    },
  ) as Promise<TProgressMessageDone>
}

// This is needed here for OUTPUT_FILE_PREFIX to also be exported by the package
export * from './types'

export { curateMany, curateOne, extractColumnMappings }
