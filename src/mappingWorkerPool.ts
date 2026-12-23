/**
 * The engine's worker pool, bound to the mapping worker: each file is curated
 * by applyMappingsWorker, and the files no worker reported on get DICOM-shaped
 * results. Keeps the API curateMany drives the pool through.
 */

import { phiSafeToken } from './engine/hash'
import {
  PASSTHROUGH_TRANSFORM,
  type TPassthroughResults,
  type TSerializedTargetPathRule,
} from './engine/passThrough'
import { transformKind } from './engine/transform'
import {
  bindWorkerPool,
  initializeMappingWorkers as initializeEngineWorkers,
  setTransferOptions,
  type TPoolProgressCallback,
  type TTransferOptions,
} from './engine/workerPool'
import { resolveOutputs } from './outputs'
import { serializeMappingOptions } from './serializeMappingOptions'
import type {
  TDicomMapResults,
  TFileInfoIndex,
  TMappingOptions,
  TProgressMessage,
} from './types'

export {
  availableMappingWorkers,
  dispatchMappingJobs,
  filesToProcess,
  getLastMappingProgressTime,
  getLastScanProgressTime,
  getPendingReplacements,
  getWorkerCurrentFile,
  getWorkersActive,
  isAborted,
  isDirectoryScanFinished,
  markScanPaused,
  resetProgressTimestamps,
  resetScanProgressTime,
  scanAnomalies,
  setAbortSignal,
  setCustomUploader,
  setDirectoryScanFinished,
  setInputS3Source,
  setScanResumeCallback,
  setTotalDiscoveredFiles,
  shiftProgressTimestamps,
  terminateAllWorkers,
} from './engine/workerPool'

export type TMappingWorkerOptions = TMappingOptions &
  TTransferOptions & {
    /** See MappingRequest.targetPaths. */
    targetPaths?: Record<string, TSerializedTargetPathRule>
  }

export type ProgressCallback = (message: TProgressMessage) => void

// TODO: only send to worker once
let mappingOptions: Partial<TMappingOptions> = {}
let targetPaths: Record<string, TSerializedTargetPathRule> | undefined

/**
 * Whether a file the pool reports on went to a pass-through transform: one it
 * names, or the default of a 'none' run (see applyMappingsCore).
 */
function isPassthrough(transform: string | undefined): boolean {
  return transform !== undefined
    ? transformKind(transform) === PASSTHROUGH_TRANSFORM
    : mappingOptions.curationSpec === 'none'
}

/** A pass-through file's error result, with no DICOM fields. */
function passthroughError(
  fileInfo: TPassthroughResults['fileInfo'],
  error: string,
): TPassthroughResults {
  return {
    transform: PASSTHROUGH_TRANSFORM,
    outputFilePath: '',
    anomalies: [],
    errors: [error],
    fileInfo,
  }
}

bindWorkerPool({
  workerUrl: () => new URL('./applyMappingsWorker.js', import.meta.url),

  requestFields: () => ({
    // Not partial anymore.
    serializedMappingOptions: serializeMappingOptions(
      mappingOptions as TMappingOptions,
    ),
    ...(targetPaths && { targetPaths }),
  }),

  results: {
    fileError: (fileInfo, error, ordinal, transform) =>
      isPassthrough(transform)
        ? passthroughError(fileInfo, error)
        : ({
            sourceInstanceUID: `error_${ordinal}`,
            outputFilePath: '',
            mappings: {},
            anomalies: [],
            errors: [error],
            quarantine: {},
            fileInfo,
          } satisfies TDicomMapResults),

    workerLost: (fileInfo, error, ordinal, transform) =>
      isPassthrough(transform)
        ? { ...passthroughError(fileInfo, error), workerLost: true }
        : ({
            sourceInstanceUID: `worker_crash_${ordinal}`,
            outputFilePath: '',
            mappings: {},
            anomalies: [],
            errors: [error],
            quarantine: {},
            fileInfo,
            workerLost: true,
          } satisfies TDicomMapResults),

    // Hard read errors (file could not be read at all, or directory could not
    // be listed, marked by `scanTarget`) are surfaced in both passes, via
    // `errors`. We deliberately OMIT `outputFilePath` so the raw input path is
    // not leaked into the server-bound log; the raw path is retained in
    // `fileInfo` for the private (input) log, and a path-less trace is
    // rendered in the server-bound log by the consumer.
    scanError: ({ fileInfo, anomalies, errors, scanTarget }) =>
      // A 'none' run's every result is pass-through. No outputFilePath either.
      isPassthrough(undefined)
        ? ({
            transform: PASSTHROUGH_TRANSFORM,
            anomalies: anomalies ?? [],
            errors,
            fileInfo,
            ...(scanTarget && { scanTarget }),
          } satisfies TPassthroughResults)
        : ({
            // phiSafeToken rather than the sanitised name: this result reaches
            // the server-bound log, so the UID must not encode the filename.
            sourceInstanceUID: `scan_${phiSafeToken(`${fileInfo.path}/${fileInfo.name}`)}`,
            // Intentionally no outputFilePath: an unread file has no
            // de-identified output path, and we must not place the raw input
            // path in the server-bound channel.
            mappings: {},
            anomalies: anomalies ?? [],
            errors,
            quarantine: {},
            fileInfo,
            scanTarget,
          } satisfies TDicomMapResults),

    // Benign anomalies (non-DICOM, too-small, excluded filetypes) are noise
    // during the first pass (form generation), so only emitted on the write
    // pass (outputs.write), and they carry the input path in `outputFilePath`.
    scanAnomaly: ({ fileInfo, anomalies }) => {
      if (!resolveOutputs(mappingOptions.outputs).write) return undefined
      if (isPassthrough(undefined)) {
        return {
          transform: PASSTHROUGH_TRANSFORM,
          outputFilePath: `${fileInfo.path}/${fileInfo.name}`,
          anomalies,
          errors: [],
        } satisfies TPassthroughResults
      }
      return {
        sourceInstanceUID: `scan_${fileInfo.name.replace(/[^a-zA-Z0-9]/g, '_')}`,
        outputFilePath: `${fileInfo.path}/${fileInfo.name}`, // Use the actual file path
        mappings: {},
        anomalies: anomalies, // Keep the original anomalies array
        errors: [],
        quarantine: {},
      } satisfies TDicomMapResults
    },
  },
})

export function setMappingWorkerOptions(opts: TMappingWorkerOptions): void {
  const {
    outputTarget,
    hashMethod,
    hashPartSize,
    targetPaths: rules,
    ...options
  } = opts
  mappingOptions = options
  targetPaths = rules
  setTransferOptions({ outputTarget, hashMethod, hashPartSize })
}

/**
 * Initialize the mapping worker pool. Call once per curateMany invocation.
 */
export async function initializeMappingWorkers(
  skipCollectingMappings?: boolean,
  fileInfoIndex?: TFileInfoIndex,
  progressCb?: ProgressCallback,
  workerCount?: number,
  rejectCb?: (reason: Error) => void,
): Promise<void> {
  mappingOptions = {}
  targetPaths = undefined
  return initializeEngineWorkers(
    skipCollectingMappings,
    fileInfoIndex,
    // The pool reports only results this binding and its worker made.
    progressCb as TPoolProgressCallback | undefined,
    workerCount,
    rejectCb,
  )
}
