/**
 * The engine's worker pool, bound to the mapping worker: each file is curated
 * by applyMappingsWorker, and the files no worker reported on get DICOM-shaped
 * results. Keeps the API curateMany drives the pool through.
 */

import { phiSafeToken } from './engine/hash'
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
  TFileInfoIndex,
  TMappingOptions,
  TMapResults,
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

export type TMappingWorkerOptions = TMappingOptions & TTransferOptions

export type ProgressCallback = (message: TProgressMessage) => void

// TODO: only send to worker once
let mappingOptions: Partial<TMappingOptions> = {}

bindWorkerPool({
  workerUrl: () => new URL('./applyMappingsWorker.js', import.meta.url),

  requestFields: () => ({
    // Not partial anymore.
    serializedMappingOptions: serializeMappingOptions(
      mappingOptions as TMappingOptions,
    ),
  }),

  results: {
    fileError: (fileInfo, error, ordinal) =>
      ({
        sourceInstanceUID: `error_${ordinal}`,
        outputFilePath: '',
        mappings: {},
        anomalies: [],
        errors: [error],
        quarantine: {},
        fileInfo,
      }) satisfies TMapResults,

    workerLost: (fileInfo, error, ordinal) =>
      ({
        sourceInstanceUID: `worker_crash_${ordinal}`,
        outputFilePath: '',
        mappings: {},
        anomalies: [],
        errors: [error],
        quarantine: {},
        fileInfo,
        workerLost: true,
      }) satisfies TMapResults,

    // Hard read errors (file could not be read at all, or directory could not
    // be listed, marked by `scanTarget`) are surfaced in both passes, via
    // `errors`. We deliberately OMIT `outputFilePath` so the raw input path is
    // not leaked into the server-bound log; the raw path is retained in
    // `fileInfo` for the private (input) log, and a path-less trace is
    // rendered in the server-bound log by the consumer.
    scanError: ({ fileInfo, anomalies, errors, scanTarget }) =>
      ({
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
      }) satisfies TMapResults,

    // Benign anomalies (non-DICOM, too-small, excluded filetypes) are noise
    // during the first pass (form generation), so only emitted on the write
    // pass (outputs.write), and they carry the input path in `outputFilePath`.
    scanAnomaly: ({ fileInfo, anomalies }) => {
      if (!resolveOutputs(mappingOptions.outputs).write) return undefined
      return {
        sourceInstanceUID: `scan_${fileInfo.name.replace(/[^a-zA-Z0-9]/g, '_')}`,
        outputFilePath: `${fileInfo.path}/${fileInfo.name}`, // Use the actual file path
        mappings: {},
        anomalies: anomalies, // Keep the original anomalies array
        errors: [],
        quarantine: {},
      } satisfies TMapResults
    },
  },
})

export function setMappingWorkerOptions(opts: TMappingWorkerOptions): void {
  const { outputTarget, hashMethod, hashPartSize, ...options } = opts
  mappingOptions = options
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
  return initializeEngineWorkers(
    skipCollectingMappings,
    fileInfoIndex,
    // The pool reports only results this binding and its worker made.
    progressCb as TPoolProgressCallback | undefined,
    workerCount,
    rejectCb,
  )
}
