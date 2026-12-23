/**
 * File worker pool management.
 *
 * Manages the pool of workers that process the files of a run. Handles worker
 * creation, crash recovery, replacement spawning, dispatch, backpressure and
 * the state the stall watchdog reads. What a worker does to a file, and the
 * results reported for files it never finished, come from the binding set
 * with bindWorkerPool().
 */

import { delay } from './delay'
import { describeWorkerError } from './describeWorkerError'
import { getHttpInputHeaders, getHttpOutputHeaders } from './httpHeaders'
import {
  createS3CredentialResolver,
  resolveS3InputFileInfo,
  resolveS3OutputTarget,
  type TS3CredentialResolver,
  type TS3InputSource,
} from './s3Credentials'
import type {
  TCustomUploader,
  TFileInfo,
  TFileInfoIndex,
  THashMethod,
  TOutputTarget,
  TUnlocatedFileInfo,
} from './types'
import { OUTPUT_FILE_PREFIX } from './types'
import { createWorker } from './worker'
import {
  safeSerializeError,
  type TApplyRequest,
  type UploadError,
  type UploadResult,
} from './workerProtocol'

// -------------------------------------------------------------------------
// Types
// -------------------------------------------------------------------------

/** How a run's files are read, compared and written, whatever is done to them. */
export type TTransferOptions = {
  outputTarget?: TOutputTarget
  hashMethod?: THashMethod
  hashPartSize?: number
}

/**
 * A file or directory the scan reported instead of queueing. With `errors` it
 * could not be read or listed; otherwise it was filtered out.
 */
export type TScanFinding = {
  fileInfo: TFileInfo | TUnlocatedFileInfo
  anomalies: string[]
  errors?: string[]
  scanTarget?: 'directory'
}

/**
 * The per-file results the pool reports. They are carried, never read: the
 * binding builds the ones the pool makes, and its worker the rest.
 */
export type TPoolResult = unknown

type TPoolProgressBase = {
  totalFiles?: number
  processedFiles?: number
  scanComplete?: boolean
}

export type TPoolProgressMessage =
  | (TPoolProgressBase & {
      response: 'progress'
      mapResults?: TPoolResult
      error?: Error
    })
  | (TPoolProgressBase & {
      response: 'done'
      mapResultsList: TPoolResult[]
    })

export type TPoolProgressCallback = (message: TPoolProgressMessage) => void

/** What the pool needs from the code that processes files. */
export type TPoolBinding = {
  /** The script each file worker runs. */
  workerUrl: () => URL
  /**
   * Fields added to every 'apply' request, besides the file and the transfer
   * options. Called once per dispatch; a throw fails that file's dispatch.
   */
  requestFields: () => Record<string, unknown>
  /** Results for files and scan findings that no worker reported on. */
  results: {
    /**
     * A file that failed: its dispatch threw or its worker reported an error.
     * `ordinal` is the file's position among the files accounted so far.
     */
    fileError: (
      fileInfo: TFileInfo | undefined,
      error: string,
      ordinal: number,
      /** The file's transform; absent for the default. */
      transform?: string,
    ) => TPoolResult
    /** A file whose worker crashed, exited or stalled while holding it. */
    workerLost: (
      fileInfo: TFileInfo | undefined,
      error: string,
      ordinal: number,
      transform?: string,
    ) => TPoolResult
    /** A scan finding with read errors: a file or directory that could not be read. */
    scanError: (finding: TScanFinding & { errors: string[] }) => TPoolResult
    /** A scan finding with anomalies only. Undefined leaves it unreported. */
    scanAnomaly: (finding: TScanFinding) => TPoolResult | undefined
  }
}

/** Subset of Node.js worker_threads.Worker used for the 'exit' event. */
type NodeWorkerLike = {
  on(event: string, cb: (code: number) => void): void
}

// -------------------------------------------------------------------------
// Module-level state
// -------------------------------------------------------------------------

let transferOptions: TTransferOptions = {}
let binding: TPoolBinding | undefined
export const availableMappingWorkers: Worker[] = []
let workersActive = 0
let mapResultsList: TPoolResult[] | undefined
let filesMapped = 0

// Track which file each worker is currently processing. When a worker crashes
// (via onerror, on('exit'), or the stall watchdog), this map lets us identify
// the failing file and include it in the error report.
const workerCurrentFile = new Map<Worker, TFileInfo>()
// The transform of each worker's current file, when not the default. Read only
// while the file is current, so a stale entry for an idle worker is harmless.
const workerCurrentTransform = new Map<Worker, string>()

// Track the last time a mapping worker, and separately the scanner, reported
// progress. Used by the stall watchdog. Kept apart because the scanner's file
// counter runs even while it is paused for backpressure (see ScanController
// in scanCore.ts), so scan activity must never be treated as evidence that
// the mapping pump itself is still alive.
let lastMappingProgressTime = 0
let lastScanProgressTime = 0

// Workers that reported 'initError' before joining the pool. The failure can
// beat either push -- initializeMappingWorkers' or spawnReplacementWorker's --
// and neither may make a terminated worker dispatchable. Each entry is deleted
// by the push that reads it, so no dead Worker handle is retained.
const initFailedWorkers = new Set<Worker>()
let lastInitErrorMessage = ''

// False while initializeMappingWorkers is still assembling the pool: an
// availableMappingWorkers of zero means nothing then, so the no-workers-left
// rejection must wait until the pool is complete.
let poolInitialized = false

// Rejects the whole run. Set by curateMany via initializeMappingWorkers; used
// when every mapping worker has failed to initialize, since then no dispatch
// can ever drain the queue and 'done' is unreachable.
let rejectRunCallback: ((reason: Error) => void) | undefined

// Ceiling on an explicitly requested worker count. The default path caps itself
// at 8; this only has to stop a caller's bad arithmetic from spawning threads
// until the process dies, so it sits well above any real request.
const MAX_WORKER_COUNT = 64

// Files whose dispatch failed back to back. Header resolution is the usual
// cause and it runs per file, so one expired token fails every file in turn:
// unbounded, a 100k-file run turns the whole queue into error results and
// reports 'done' within seconds, which an operator cannot tell apart from a
// genuine mass failure. High enough that a handful of individually bad files
// still just error and the run continues.
//
// Under a live provider outage the backoff below paces failures faster than
// this count, so the duration gate is what decides. This gate decides when
// failures arrive more slowly than the backoff -- a queue the scanner is only
// trickling into -- where two failures eleven seconds apart must not be read
// as a systemic one.
const MAX_CONSECUTIVE_DISPATCH_FAILURES = 20

// ...and the streak has to have lasted this long, so that on the count alone a
// token refresh that blips for a second cannot tear a run down.
const MIN_DISPATCH_FAILURE_STREAK_MS = 10_000

// Backoff between dispatch attempts while a streak is live, doubling from the
// SECOND consecutive failure: an isolated bad file waits not at all, which is
// what keeps MAX_CONSECUTIVE_DISPATCH_FAILURES worth of scattered failures
// cheap. Failed files surface as plain error results, indistinguishable from a
// genuinely bad file, so this backoff is the only thing bounding the loss --
// it has to reach MIN_DISPATCH_FAILURE_STREAK_MS in roughly
// MAX_CONSECUTIVE_DISPATCH_FAILURES files. At 50ms doubling to a 500ms ceiling
// the twentieth failure lands at ~8.3s, so a streak reports at ~25 files.
const DISPATCH_BACKOFF_BASE_MS = 50
const DISPATCH_BACKOFF_MAX_MS = 500
let consecutiveDispatchFailures = 0
let dispatchFailureStreakStart = 0
let dispatchFailureReported = false

// When the next dispatch attempt may proceed, and whether a loop is already
// making it. Both are checked at the top of the dispatch loop rather than
// after a failure, because a failed dispatch returns its worker to the pool
// immediately: a loop sleeping after the release holds nothing, so every other
// dispatchMappingJobs() call -- one per scan-worker message -- would pop that
// worker and fail another file at full speed. Deferring every caller bounds a
// streak by time; admitting only one of them keeps that bound at ~25 files
// rather than ~25 per worker.
let dispatchBackoffUntil = 0
let dispatchProbeActive = false

// Number of replacement workers currently being created asynchronously.
// The termination condition in dispatchMappingJobs() waits for this to reach 0
// before finishing, to avoid orphaning in-flight replacements.
let pendingReplacements = 0

// Set once the termination condition has emitted 'done'. Guards the whole
// termination block: re-entering it appends the scan findings a second time to
// a mapResultsList the consumer already holds a reference to.
let doneEmitted = false

// Set to true when curateMany is aborted via AbortSignal. Guards dispatch,
// crash recovery, and worker message handlers against acting on stale state
// after teardown.
let aborted = false

// Identifies the run the pool currently belongs to. Bumped by every teardown
// and every fresh initialization, and captured by spawnReplacementWorker so its
// continuations can tell whether their run is still current. Pool state is
// module-global: without this, a replacement resolving after its run ended
// decrements the next run's pendingReplacements, which then never reaches zero.
let currentRunId = 0

// Stored fileInfoIndex from initializeMappingWorkers, used for lookup
// responses when workers query for previousMappedFileInfo.
let currentFileInfoIndex: TFileInfoIndex | undefined

// User-supplied custom uploader, set via setCustomUploader().
let currentUploader: TCustomUploader | undefined

let inputS3Source: TS3InputSource | undefined
let outputS3Credentials: TS3CredentialResolver | undefined

// AbortSignal from curateMany, forwarded to currentUploader.upload() calls.
let currentSignal: AbortSignal | undefined

// Shared state accessed by both scan worker (in index.ts) and dispatch (here).
// Exported so index.ts can push items and read the queue length.
export let filesToProcess: {
  fileInfo: TFileInfo
  /** The transform the file was routed to; absent for the default. */
  transform?: string
  scanAnomalies: string[]
  previousFileInfo?: { size?: number; mtime?: string; preMappedHash?: string }
}[] = []

let directoryScanFinished = false

export function setDirectoryScanFinished(value: boolean): void {
  directoryScanFinished = value
}

// Track scan anomalies separately since they don't go through the processing pipeline
export let scanAnomalies: TScanFinding[] = []

// Callbacks set by curateMany, stored here for use by the dispatch loop.
let progressCallback: TPoolProgressCallback = () => {}

// Callback to resume the scan worker when the processing queue drains below
// the low-water mark. Set by curateMany via setScanResumeCallback().
let scanResumeCallback: (() => void) | null = null
let scanPaused = false

// Total files discovered by the scanner (including those still buffered in the
// worker). Set via 'count' messages from the scan worker. When available, used
// in place of the queue-based heuristic for progress reporting.
let totalDiscoveredFiles: number | undefined

/**
 * Low-water mark for the file processing queue. When the queue size drops
 * below this threshold after a dispatch, the scan worker is resumed.
 */
const LOW_WATER_MARK = 50

// -------------------------------------------------------------------------
// Public API
// -------------------------------------------------------------------------

/**
 * Set what the pool's workers run and how the pool reports what they don't.
 * Set once, before any run.
 */
export function bindWorkerPool(poolBinding: TPoolBinding): void {
  binding = poolBinding
}

function requireBinding(): TPoolBinding {
  if (!binding) throw new Error('The worker pool has no binding')
  return binding
}

export function setTransferOptions(opts: TTransferOptions): void {
  transferOptions = opts
  outputS3Credentials = opts.outputTarget?.s3
    ? createS3CredentialResolver(opts.outputTarget.s3)
    : undefined
}

// Shared with the scan worker's listing, so both draw on one credential cache.
export function setInputS3Source(source: TS3InputSource | undefined): void {
  inputS3Source = source
}

export function setCustomUploader(uploader: TCustomUploader | undefined): void {
  currentUploader = uploader
}

export function setAbortSignal(signal: AbortSignal | undefined): void {
  currentSignal = signal
}

/**
 * Register a callback that resumes the scan worker. Called by curateMany
 * after the scan worker is created.
 */
export function setScanResumeCallback(cb: (() => void) | null): void {
  scanResumeCallback = cb
  scanPaused = false
}

/**
 * Update the total discovered file count from the scan worker's 'count'
 * messages. Pass undefined to reset (e.g. at the start of a new run).
 */
export function setTotalDiscoveredFiles(n: number | undefined): void {
  totalDiscoveredFiles = n
}

/**
 * Mark the scan as paused. Called from the scan worker message handler in
 * index.ts when the queue exceeds the high-water mark.
 */
export function markScanPaused(): void {
  scanPaused = true
}

/**
 * Hard-terminate all workers (idle and active) and reset pool state.
 * Called when curateMany is aborted via AbortSignal. Equivalent to a
 * tab reload — partially written files are handled by hash checks on
 * the next run.
 */
export function terminateAllWorkers(): void {
  aborted = true
  currentRunId += 1

  // Terminate idle workers
  while (availableMappingWorkers.length) {
    availableMappingWorkers.pop()!.terminate()
  }

  // Terminate active workers (those with an in-flight file)
  for (const [worker] of workerCurrentFile) {
    try {
      worker.terminate()
    } catch {
      /* already terminated */
    }
  }
  workerCurrentFile.clear()
  workerCurrentTransform.clear()

  // Clear the queue and reset counters
  filesToProcess.length = 0
  workersActive = 0
  pendingReplacements = 0
  resetDispatchFailureState()
  dispatchProbeActive = false
  doneEmitted = false
  directoryScanFinished = false
  scanPaused = false
  scanResumeCallback = null
}

/**
 * Whether the current run has been aborted. Used by worker message handlers
 * to bail out on messages arriving after teardown.
 */
export function isAborted(): boolean {
  return aborted
}

/**
 * Initialize the mapping worker pool. Call once per curateMany invocation.
 */
export async function initializeMappingWorkers(
  skipCollectingMappings?: boolean,
  fileInfoIndex?: TFileInfoIndex,
  progressCb?: TPoolProgressCallback,
  workerCount?: number,
  rejectCb?: (reason: Error) => void,
): Promise<void> {
  transferOptions = {}
  workersActive = 0
  poolInitialized = false
  initFailedWorkers.clear()
  lastInitErrorMessage = ''
  resetDispatchFailureState()
  dispatchProbeActive = false
  currentRunId += 1
  const runId = currentRunId
  rejectRunCallback = rejectCb
  mapResultsList = skipCollectingMappings ? undefined : []
  filesMapped = 0
  pendingReplacements = 0
  doneEmitted = false
  aborted = false
  workerCurrentFile.clear()
  workerCurrentTransform.clear()
  lastMappingProgressTime = Date.now()
  lastScanProgressTime = Date.now()
  currentFileInfoIndex = fileInfoIndex
  currentUploader = undefined
  filesToProcess = []
  directoryScanFinished = false
  scanAnomalies = []
  totalDiscoveredFiles = undefined

  if (progressCb) progressCallback = progressCb

  // Validated after the reset above, not before: throwing first left the
  // previous run's rejectRunCallback and poolInitialized in place, so a
  // finished run's failure path stayed armed against a pool that no longer
  // exists. A count below one builds an empty pool, which can neither dispatch
  // nor reach the termination condition while files are queued; an absurd count
  // spawns that many threads before the run does any work at all. Rejected
  // rather than clamped: silently running with a different count would hide the
  // caller bug.
  if (
    workerCount !== undefined &&
    (!Number.isInteger(workerCount) ||
      workerCount < 1 ||
      workerCount > MAX_WORKER_COUNT)
  ) {
    throw new Error(
      `workerCount must be an integer between 1 and ${MAX_WORKER_COUNT}, received ${workerCount}`,
    )
  }

  const effectiveWorkerCount =
    workerCount ?? Math.max(1, Math.min(await getHardwareConcurrency(), 8))

  const results = await Promise.allSettled(
    Array.from({ length: effectiveWorkerCount }, () => createMappingWorker()),
  )
  const workers: Worker[] = []
  let creationFailure: { reason: unknown } | undefined
  for (const result of results) {
    if (result.status === 'fulfilled') {
      workers.push(result.value)
    } else if (!creationFailure) {
      creationFailure = { reason: result.reason }
    }
  }
  // These workers carry this run's ID, so once it is superseded they drop every
  // message and any file dispatched to one waits for the stall watchdog.
  const superseded = aborted || runId !== currentRunId
  if (creationFailure || superseded) {
    for (const worker of workers) {
      try {
        worker.terminate()
      } catch {
        // Worker may already be terminated
      }
    }
    if (creationFailure && !superseded) throw creationFailure.reason
    return
  }

  // A worker whose 'initError' already arrived was terminated by
  // handleWorkerInitFailure before this push and must not become dispatchable.
  // The entry is deleted as it is read: this push is its only consumer.
  for (const worker of workers) {
    if (initFailedWorkers.delete(worker)) continue
    availableMappingWorkers.push(worker)
  }
  poolInitialized = true
  rejectIfNoWorkersLeft(
    `All mapping workers failed to initialize: ${lastInitErrorMessage}`,
  )
}

/**
 * Dispatch queued files to available mapping workers.
 * Also checks the termination condition (all files processed, no pending
 * replacements, scan finished) and emits the 'done' progress message.
 */
export async function dispatchMappingJobs(): Promise<void> {
  if (aborted) return

  const runId = currentRunId

  while (filesToProcess.length > 0 && availableMappingWorkers.length > 0) {
    // A streak is live, so pace the retries -- and let only one loop do the
    // pacing. Both checks sit above the pops, so a caller that defers leaves
    // the queue and the pool exactly as it found them.
    //
    // Tracked per iteration rather than globally: a loop already past this gate
    // when the streak began holds nothing, and must not release the probe some
    // other loop is holding.
    let holdsDispatchProbe = false
    try {
      if (consecutiveDispatchFailures > 0) {
        // break rather than return: the backpressure resume and the termination
        // check below still belong to this pass.
        if (dispatchProbeActive) break
        dispatchProbeActive = true
        holdsDispatchProbe = true
        const waitMs = dispatchBackoffUntil - Date.now()
        if (waitMs > 0) await delay(waitMs)
        // The run can be torn down during the wait and another started in its
        // place, which resets `aborted` to false. The run check is what catches
        // that.
        if (aborted || runId !== currentRunId) return
        // Both loop invariants can go stale across the wait: another loop past
        // this gate can drain the queue, and an idle 'initError' removes a
        // worker without spawning a replacement. The while condition last held
        // before the sleep, so the pops below must be re-earned.
        if (
          filesToProcess.length === 0 ||
          availableMappingWorkers.length === 0
        ) {
          break
        }
      }

      const { fileInfo, transform, previousFileInfo } = filesToProcess.pop()!
      const mappingWorker = availableMappingWorkers.pop()!

      // Track which file this worker is processing so we can identify it
      // if the worker crashes.
      workerCurrentFile.set(mappingWorker, fileInfo)
      if (transform !== undefined) {
        workerCurrentTransform.set(mappingWorker, transform)
      } else {
        workerCurrentTransform.delete(mappingWorker)
      }

      // Increment before the awaits below: a concurrent dispatchMappingJobs()
      // call triggered by a finishing worker must see a non-zero count or it
      // will emit 'done' prematurely while headers are still being resolved.
      workersActive += 1

      const { outputTarget, hashMethod, hashPartSize } = transferOptions

      // A header provider that rejects (expired credentials, a network failure)
      // would otherwise leave this file popped and this worker slot consumed
      // for the rest of the run, so the termination condition could never be
      // met.
      try {
        // Independent providers, and both are per-file round trips on the
        // dispatch hot path, so they are resolved together rather than in turn.
        const [inputFileInfo, resolvedOutputTarget] = await Promise.all([
          fileInfo.kind === 's3'
            ? resolveS3InputFileInfo(fileInfo, inputS3Source)
            : getHttpInputHeaders(fileInfo),
          outputTarget?.s3
            ? resolveS3OutputTarget(outputTarget, outputS3Credentials)
            : getHttpOutputHeaders(outputTarget),
        ])

        // Same double-recovery guard as the failure branch below, and for the
        // same reason: those awaits can outlive their file. If the stall
        // watchdog or an abort has already recovered this worker, posting to it
        // now leaves workersActive incremented for a reply that can never
        // arrive.
        if (!workerCurrentFile.has(mappingWorker)) continue

        mappingWorker.postMessage({
          request: 'apply',
          fileInfo: inputFileInfo,
          ...(transform !== undefined && { transform }),
          outputTarget: resolvedOutputTarget,
          previousFileInfo,
          hashMethod,
          hashPartSize,
          ...requireBinding().requestFields(),
        } satisfies TApplyRequest)
        resetDispatchFailureState()
      } catch (error) {
        // Same double-recovery guard as recoverCrashedWorker, and for the same
        // reason: this await can outlive its file. The stall watchdog may have
        // already recovered the worker, or an abort may have cleared the map --
        // accounting again would double-count the file, return a terminated
        // worker to the pool, and drive workersActive to -1. Continue rather
        // than return: the queue drain, the backpressure resume and the
        // termination check below still belong to this pass.
        if (!workerCurrentFile.has(mappingWorker)) continue

        console.error(
          'Failed to dispatch file to mapping worker:',
          error,
          `File: ${fileInfo.path}/${fileInfo.name}`,
        )
        const message = error instanceof Error ? error.message : String(error)
        failFileAndReturnWorker(mappingWorker, fileInfo, message)

        // Reported once per streak (a success resets it). The run owner decides
        // what to do: its rejection tears the pool down, which empties the
        // queue and ends this loop. With no callback wired the run drains into
        // error results as before -- which is why the backoff below is not
        // conditional on having reported: nothing guarantees a report stops
        // anything.
        if (consecutiveDispatchFailures === 0) {
          dispatchFailureStreakStart = Date.now()
        }
        consecutiveDispatchFailures += 1
        dispatchBackoffUntil =
          Date.now() + dispatchBackoffMs(consecutiveDispatchFailures)

        const streakDuration = Date.now() - dispatchFailureStreakStart
        if (
          !dispatchFailureReported &&
          consecutiveDispatchFailures >= MAX_CONSECUTIVE_DISPATCH_FAILURES &&
          streakDuration >= MIN_DISPATCH_FAILURE_STREAK_MS
        ) {
          dispatchFailureReported = true
          rejectRunCallback?.(
            new Error(
              `Dispatch failed for ${consecutiveDispatchFailures} consecutive files over ${Math.round(streakDuration / 1000)}s, last: ${message}`,
            ),
          )
        }
      }
    } finally {
      // Released on every exit from an iteration that acquired it: success,
      // failure, a worker something else recovered, or a bail-out before the
      // pops. Held across the whole attempt rather than just the wait, so a pool
      // of N workers cannot pile N failures into one backoff window.
      //
      // Ownership is checked, not assumed: a loop that slept through a teardown
      // would otherwise release a probe the next run's loop has since acquired.
      if (holdsDispatchProbe && runId === currentRunId) {
        dispatchProbeActive = false
      }
    }
  }

  // Backpressure: resume the scan worker when the queue drains below the
  // low-water mark. This prevents the queue from staying empty while the
  // scan worker is paused.
  if (
    scanPaused &&
    filesToProcess.length < LOW_WATER_MARK &&
    scanResumeCallback
  ) {
    scanPaused = false
    scanResumeCallback()
  }

  if (
    !doneEmitted &&
    workersActive === 0 &&
    pendingReplacements === 0 &&
    directoryScanFinished &&
    filesToProcess.length === 0
  ) {
    doneEmitted = true

    // End and remove all workers
    while (availableMappingWorkers.length) {
      availableMappingWorkers.pop()!.terminate()
    }

    console.log(`Finished mapping ${filesMapped} files`)
    console.log('job is finished')

    if (!mapResultsList) mapResultsList = []

    const { results } = requireBinding()

    // Create individual mapResults entries for each scan finding.
    //
    // Two kinds of scan findings are surfaced differently:
    //
    //  - Benign anomalies (non-DICOM, too-small, excluded filetypes): the
    //    binding decides whether a run reports them at all.
    //
    //  - Hard read errors (file could not be read at all, or directory could
    //    not be listed, marked by `scanTarget`): always surfaced.
    scanAnomalies.forEach((finding) => {
      const { errors } = finding
      const hasReadErrors = !!errors && errors.length > 0

      if (hasReadErrors) {
        mapResultsList!.push(results.scanError({ ...finding, errors }))
        return
      }

      if (finding.anomalies.length > 0) {
        const scanAnomalyResult = results.scanAnomaly(finding)
        if (scanAnomalyResult !== undefined) {
          mapResultsList!.push(scanAnomalyResult)
        }
      }
    })

    safeProgress({
      response: 'done',
      mapResultsList: mapResultsList,
      processedFiles: filesMapped,
      totalFiles: filesMapped,
      // Always true here -- the termination condition requires it -- but set
      // explicitly so a consumer never reads `undefined` on the final message.
      scanComplete: true,
    })
  }
}

// -------------------------------------------------------------------------
// Internal helpers
// -------------------------------------------------------------------------

/**
 * Report progress without letting a consumer throw escape into the pool.
 *
 * Reporting sits between `workersActive -= 1` and `dispatchMappingJobs()`,
 * which is the only place backpressure is released and 'done' is emitted, so an
 * escaping throw wedges the run -- or, from the 'done' site, becomes an
 * unhandled rejection, since dispatch is always called unawaited.
 */
function safeProgress(message: TPoolProgressMessage): void {
  try {
    progressCallback(message)
  } catch (error) {
    console.error('Progress callback threw; continuing:', error)
  }
}

/**
 * How long to wait before the next dispatch attempt, given the streak so far.
 *
 * Zero for the first failure: a run with scattered bad files must not pay for
 * the streak machinery, which is the whole reason
 * MAX_CONSECUTIVE_DISPATCH_FAILURES is set as high as it is.
 */
function dispatchBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures < 2) return 0
  return Math.min(
    DISPATCH_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 2),
    DISPATCH_BACKOFF_MAX_MS,
  )
}

/**
 * Clear every piece of dispatch-failure state together.
 *
 * Split out because the two callers had drifted: leaving `dispatchFailureReported`
 * set behind a zeroed count means 'never back off again, and start the next
 * streak from a stale streak start'.
 *
 * Leaves `dispatchProbeActive` alone: this also runs from the dispatch success
 * path, which may be a loop that never acquired the probe. Ownership stays with
 * the acquiring iteration; the two teardown callers clear it themselves.
 */
function resetDispatchFailureState(): void {
  consecutiveDispatchFailures = 0
  dispatchFailureStreakStart = 0
  dispatchFailureReported = false
  dispatchBackoffUntil = 0
}

/**
 * Account for a file that could not be mapped and return its worker to the
 * pool, reporting it in the same shape as a worker-reported error.
 *
 * Shared by every non-crash failure path, so the pool's invariant holds in one
 * place: each popped file ends up mapped or errored exactly once, and each
 * popped worker goes back to the pool.
 */
function failFileAndReturnWorker(
  mappingWorker: Worker,
  fileInfo: TFileInfo | undefined,
  errorMessage: string,
): void {
  const errorMapResults = requireBinding().results.fileError(
    fileInfo,
    errorMessage,
    filesMapped + 1,
    workerCurrentTransform.get(mappingWorker),
  )

  availableMappingWorkers.push(mappingWorker)
  workerCurrentFile.delete(mappingWorker)
  mapResultsList?.push(errorMapResults)
  workersActive -= 1
  filesMapped += 1

  // Erroring a file is progress. The worker message listener refreshes this for
  // its own callers, but the dispatch-failure path never reaches the listener,
  // so without this a pool steadily turning files into error results looks
  // completely dead to the stall watchdog.
  lastMappingProgressTime = Date.now()

  safeProgress({
    response: 'progress',
    mapResults: errorMapResults,
    processedFiles: filesMapped,
    totalFiles:
      totalDiscoveredFiles ??
      filesToProcess.length + filesMapped + workersActive,
    scanComplete: directoryScanFinished,
  })
}

/**
 * Return the number of logical CPUs available, working in both browser and
 * Node.js environments. Falls back to `os.cpus().length` when the global
 * `navigator` object is not available (Node.js < 21).
 */
async function getHardwareConcurrency(): Promise<number> {
  if (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) {
    return navigator.hardwareConcurrency
  }
  const { cpus } = await import('node:os')
  return cpus().length
}

/**
 * Recover from a mapping worker crash. Returns the worker slot, counts the
 * in-flight file as a mapping error, and re-dispatches. Called from onerror,
 * on('exit'), and the stall watchdog.
 */
function recoverCrashedWorker(
  mappingWorker: Worker,
  errorMessage: string,
): void {
  // Bail out if processing has been aborted — no recovery needed.
  if (aborted) return

  // Guard against double-recovery (e.g., both onerror and on('exit') firing
  // for the same crash). Without this, workersActive could go negative.
  if (!workerCurrentFile.has(mappingWorker)) {
    return
  }

  const fileInfo = workerCurrentFile.get(mappingWorker)
  workerCurrentFile.delete(mappingWorker)

  console.error(
    `Mapping worker crashed: ${errorMessage}`,
    fileInfo ? `File: ${fileInfo.path}/${fileInfo.name}` : '(unknown file)',
  )

  // Terminate the crashed worker and create error results
  try {
    mappingWorker.terminate()
  } catch {
    // Worker may already be terminated
  }

  const errorMapResults = requireBinding().results.workerLost(
    fileInfo,
    errorMessage,
    filesMapped + 1,
    workerCurrentTransform.get(mappingWorker),
  )

  mapResultsList?.push(errorMapResults)
  workersActive -= 1
  filesMapped += 1

  safeProgress({
    response: 'progress',
    mapResults: errorMapResults,
    processedFiles: filesMapped,
    totalFiles:
      totalDiscoveredFiles ??
      filesToProcess.length + filesMapped + workersActive,
    scanComplete: directoryScanFinished,
  })

  // Counted before dispatching: with an empty queue dispatchMappingJobs() runs
  // straight through to the termination check, so incrementing afterwards lets
  // 'done' fire while this replacement is in flight -- orphaning the worker it
  // creates and re-entering the termination block once it joins the pool.
  spawnReplacementWorker()

  dispatchMappingJobs()
}

/**
 * Drop an idle worker that can no longer serve a file -- it broke the message
 * protocol, or it died holding nothing -- and replace it. There is no in-flight
 * file to account, but leaving it in the pool means handing it the next one.
 */
function retireIdleWorker(mappingWorker: Worker): void {
  if (aborted) return

  const index = availableMappingWorkers.indexOf(mappingWorker)
  if (index !== -1) availableMappingWorkers.splice(index, 1)
  try {
    mappingWorker.terminate()
  } catch {
    // Worker may already be terminated
  }

  // Before the dispatch, for the reason spelled out in recoverCrashedWorker.
  spawnReplacementWorker()

  dispatchMappingJobs()
}

/**
 * Spawn a replacement for a worker that has left the pool, so the pool doesn't
 * shrink permanently -- a directory with many problematic files could otherwise
 * kill every worker.
 *
 * Increments pendingReplacements synchronously, so callers must call this
 * before any dispatch that could otherwise reach the termination check.
 */
function spawnReplacementWorker(): void {
  pendingReplacements += 1
  const runId = currentRunId

  void createMappingWorker()
    .then((worker) => {
      // If the run that asked for this replacement is over, the continuation
      // must touch no shared state.
      if (runId !== currentRunId || aborted) {
        worker.terminate()
        return
      }
      pendingReplacements -= 1
      // The replacement's own 'initError' can land before this continuation
      // runs, when handleWorkerInitFailure has no pool entry to remove.
      if (initFailedWorkers.delete(worker)) {
        dispatchMappingJobs()
        // Nothing else will report it: handleWorkerInitFailure ran while this
        // replacement was still counted as pending, so it saw a non-empty pool.
        rejectIfNoWorkersLeft(
          `All mapping workers failed to initialize: ${lastInitErrorMessage}`,
        )
        return
      }
      availableMappingWorkers.push(worker)
      dispatchMappingJobs()
    })
    .catch((error: unknown) => {
      console.error('Failed to create replacement worker:', error)
      // A failure from run 1 must not tear down a healthy run 2.
      if (runId !== currentRunId || aborted) return
      pendingReplacements -= 1
      dispatchMappingJobs()
      // Whatever killed the worker can equally stop a new one being built (an
      // OOM kill takes the thread and the memory to replace it), and this may
      // have been the last worker. Nothing else notices: the queue keeps its
      // files and no dispatch can ever run again.
      rejectIfNoWorkersLeft(
        `No mapping workers left: a replacement could not be created (${
          error instanceof Error ? error.message : String(error)
        })`,
      )
    })
}

/**
 * Reject the run once no mapping worker is left to do any work. Dispatch needs
 * an available worker and the termination condition needs an empty queue, so
 * an empty pool with files still queued can satisfy neither: nothing would
 * ever settle the run again.
 *
 * Not meaningful while initializeMappingWorkers is still assembling the pool
 * (an empty pool then is just one not built yet), nor once the run is over.
 */
function rejectIfNoWorkersLeft(reason: string): void {
  if (!poolInitialized || aborted || doneEmitted) return
  if (
    availableMappingWorkers.length > 0 ||
    workersActive > 0 ||
    pendingReplacements > 0
  ) {
    return
  }
  rejectRunCallback?.(new Error(reason))
}

/**
 * Handle a worker that reported 'initError': its environment never
 * initialized, so it can never answer a dispatch. Distinct from a crash
 * because the common case is an idle worker -- the pool has no ready
 * handshake, so workers become dispatchable before their module has loaded.
 */
function handleWorkerInitFailure(mappingWorker: Worker, error: string): void {
  if (aborted) return

  console.error('Mapping worker failed to initialize:', error)
  lastInitErrorMessage = error

  // A file was dispatched before the failure surfaced: recover it like any
  // crash. A pool-wide breakage makes the replacement fail the same way, but
  // fast, so this converges on the idle path below rather than stalling.
  if (workerCurrentFile.has(mappingWorker)) {
    recoverCrashedWorker(
      mappingWorker,
      `Mapping worker failed to initialize: ${error}`,
    )
    return
  }

  // Idle worker: remove it so it can never receive a file, and spawn no
  // replacement -- an environment that cannot initialize a worker will not
  // do better on retry.
  const index = availableMappingWorkers.indexOf(mappingWorker)
  if (index !== -1) {
    availableMappingWorkers.splice(index, 1)
  } else {
    // Not in the pool: the failure beat one of the two pushes, neither of which
    // is reachable from here. Recorded so that push drops it instead. Only this
    // branch records, so every entry has a consumer.
    initFailedWorkers.add(mappingWorker)
  }
  try {
    mappingWorker.terminate()
  } catch {
    // Worker may already be terminated
  }

  rejectIfNoWorkersLeft(
    `All mapping workers failed to initialize: ${lastInitErrorMessage}`,
  )
}

/**
 * Create a single mapping worker with all error/exit/message handlers attached.
 * Used by both initializeMappingWorkers (initial pool) and recoverCrashedWorker
 * (replacement after crash).
 */
async function createMappingWorker(): Promise<Worker> {
  // Read before the await: a worker that finishes creation after a teardown
  // must belong to the run that requested it, not the next one.
  const runId = currentRunId
  const mappingWorker = await createWorker(requireBinding().workerUrl(), {
    type: 'module',
  })

  // Handle worker-level errors (uncaught exceptions, DataCloneError, etc.).
  // The previous `onerror = console.error` only logged and did not recover
  // the worker slot, causing curateMany to hang.
  mappingWorker.onerror = (event) => {
    const errorMessage = describeWorkerError(event)
    if (workerCurrentFile.has(mappingWorker)) {
      recoverCrashedWorker(mappingWorker, errorMessage)
      return
    }
    // A worker that died while idle holds no file, so recoverCrashedWorker would
    // return having done nothing and leave a dead thread pooled for the next
    // dispatch. Pool membership also distinguishes this from the second event of
    // one crash: onerror and 'exit' can both fire, and only the first finds the
    // worker still dispatchable.
    if (availableMappingWorkers.includes(mappingWorker)) {
      console.error(`Mapping worker died while idle: ${errorMessage}`)
      retireIdleWorker(mappingWorker)
    }
  }

  // Handle unexpected worker exit (OOM, segfault, unhandled rejection that
  // kills the thread). Only available in Node.js worker_threads.
  if ('on' in mappingWorker) {
    ;(mappingWorker as unknown as NodeWorkerLike).on('exit', (code: number) => {
      // Normal exit (code 0) after terminate() is expected -- ignore it.
      // Non-zero exit means the worker crashed.
      if (code === 0) return
      if (workerCurrentFile.has(mappingWorker)) {
        recoverCrashedWorker(
          mappingWorker,
          `Worker exited unexpectedly with code ${code}`,
        )
        return
      }
      // Idle death, as in onerror above. The pool membership check is what
      // stops this firing a second time for a crash onerror already recovered:
      // every intentional terminate() removes the worker from the pool first, so
      // the non-zero exit it produces is correctly ignored here.
      if (availableMappingWorkers.includes(mappingWorker)) {
        console.error(`Mapping worker exited while idle with code ${code}`)
        retireIdleWorker(mappingWorker)
      }
    })
  }

  mappingWorker.addEventListener('message', (event) => {
    // Ignore messages from workers after abort — the pool is torn down.
    // terminate() does not discard replies already queued, and the next run
    // resets `aborted`, so only the run check stops a previous run's worker
    // reaching this run's uploader or pool.
    if (aborted || runId !== currentRunId) return

    // Any message from a worker means mapping progress is being made.
    // Recorded before the lookup/upload branches below so a consumer upload
    // that generates message traffic isn't mistaken for a hung worker -- a
    // single upload that stays completely silent for the full stall timeout
    // still trips the watchdog, since there's no per-upload progress signal
    // to hook here.
    lastMappingProgressTime = Date.now()

    // Handle lookup requests from the worker. The worker sends these when
    // curateOne needs to check if a mapped file was already uploaded
    // (previousMappedFileInfo). The index is kept on the main thread to
    // avoid copying 200k+ entries to every worker.
    if (event.data.response === 'lookup') {
      const outputPath: string = event.data.outputPath
      const entry = currentFileInfoIndex?.[OUTPUT_FILE_PREFIX + outputPath]
      mappingWorker.postMessage({
        response: 'lookupResult',
        postMappedHash: entry?.postMappedHash,
      })
      return
    }

    if (event.data.response === 'upload') {
      const msg = event.data as {
        response: 'upload'
        key: string
        stream: ReadableStream<Uint8Array>
        size: number
        contentType?: string
        headers?: Record<string, string>
      }
      if (!currentUploader) {
        mappingWorker.postMessage({
          response: 'uploadError',
          error: 'No custom uploader configured',
        } satisfies UploadError)
        return
      }
      currentUploader
        .upload({
          key: msg.key,
          stream: msg.stream,
          size: msg.size,
          contentType: msg.contentType,
          headers: msg.headers,
          signal: currentSignal,
        })
        .then((result) => {
          mappingWorker.postMessage({
            response: 'uploadResult',
            etag: result.etag,
          } satisfies UploadResult)
        })
        .catch((e: unknown) => {
          mappingWorker.postMessage({
            response: 'uploadError',
            error: safeSerializeError(e),
          } satisfies UploadError)
        })
      return
    }

    switch (event.data.response) {
      case 'finished':
        // A reply that arrives after this worker was already recovered (stall
        // watchdog, or the default: branch below) would count its file twice,
        // push a terminated worker back into the pool, and drive workersActive
        // to -1 -- past which the termination condition can never hold.
        if (!workerCurrentFile.has(mappingWorker)) break
        workerCurrentFile.delete(mappingWorker)
        availableMappingWorkers.push(mappingWorker)

        // Insert null if skipping mapping collection
        mapResultsList?.push(event.data.mapResults)
        filesMapped += 1
        workersActive -= 1

        // Report progress
        safeProgress({
          response: 'progress',
          mapResults: event.data.mapResults,
          processedFiles: filesMapped,
          totalFiles:
            totalDiscoveredFiles ??
            filesToProcess.length + filesMapped + workersActive,
          scanComplete: directoryScanFinished,
        })

        dispatchMappingJobs()
        if (filesMapped % 100 === 0) {
          console.log(`Finished mapping ${filesMapped} files`)
        }
        break
      case 'error': {
        console.error('Error in mapping worker:', event.data.error)
        // Same guard as 'finished': the file may already have been accounted
        // by a recovery that ran while this reply was in flight.
        if (!workerCurrentFile.has(mappingWorker)) break
        // The queued fileInfo, not the echoed one: what was dispatched carries
        // resolved credentials and headers, and this result reaches the caller.
        failFileAndReturnWorker(
          mappingWorker,
          workerCurrentFile.get(mappingWorker),
          event.data.error.toString(),
        )
        dispatchMappingJobs()

        break
      }
      case 'initError':
        handleWorkerInitFailure(mappingWorker, event.data.error)
        break
      default:
        // An unrecognised message says nothing about whether the worker is
        // still busy, so returning it to the pool risks double-counting its
        // file when it does reply. A busy worker is recovered like a crash,
        // which accounts its file exactly once; an idle one has no file to
        // account but must still go, since recoverCrashedWorker would ignore
        // it and leave it in the pool to be handed the next file.
        console.error(`Unknown response from worker ${event.data.response}`)
        if (workerCurrentFile.has(mappingWorker)) {
          recoverCrashedWorker(
            mappingWorker,
            `Unknown response from worker: ${String(event.data.response)}`,
          )
        } else {
          retireIdleWorker(mappingWorker)
        }
        break
    }
  })

  return mappingWorker
}

/**
 * Get the workerCurrentFile map. Used by the stall watchdog in curateMany
 * to iterate over stuck workers.
 */
export function getWorkerCurrentFile(): Map<Worker, TFileInfo> {
  return workerCurrentFile
}

/**
 * Get the current count of active workers. Used by the stall watchdog.
 */
export function getWorkersActive(): number {
  return workersActive
}

/**
 * Get the last time a mapping worker reported progress. Used by the stall
 * watchdog while mapping work is outstanding.
 */
export function getLastMappingProgressTime(): number {
  return lastMappingProgressTime
}

/**
 * Get the last time the scanner reported progress, including its
 * backpressure-immune file counter. Used by the stall watchdog only once
 * there is no mapping work outstanding and it is waiting on the scan itself.
 */
export function getLastScanProgressTime(): number {
  return lastScanProgressTime
}

/**
 * Number of replacement workers still being created. Used by the stall
 * watchdog: the pool's termination condition waits on this, so a run with a
 * replacement in flight is not finished no matter how idle it looks.
 */
export function getPendingReplacements(): number {
  return pendingReplacements
}

/**
 * Whether the directory scan has finished. Used by the stall watchdog to tell
 * an idle-but-unfinished run from a completed one.
 */
export function isDirectoryScanFinished(): boolean {
  return directoryScanFinished
}

/**
 * Refresh the scan progress baseline. Called on every scan-worker message,
 * including the backpressure-immune file counter -- so this must only ever
 * stand as evidence the scanner is alive, never the mapping pump.
 */
export function resetScanProgressTime(): void {
  lastScanProgressTime = Date.now()
}

/**
 * Restart both stall watchdog baselines after it has taken recovery action,
 * so a run that stays stuck reports once per timeout rather than once per
 * watchdog tick.
 */
export function resetProgressTimestamps(): void {
  lastMappingProgressTime = Date.now()
  lastScanProgressTime = Date.now()
}

/**
 * Move both stall watchdog baselines forward by time the page was not running,
 * so it never counts as silence. Capped at now: progress handled on resume
 * already sits after the suspension, and a future baseline would hide a stall.
 */
export function shiftProgressTimestamps(ms: number): void {
  const now = Date.now()
  lastMappingProgressTime = Math.min(lastMappingProgressTime + ms, now)
  lastScanProgressTime = Math.min(lastScanProgressTime + ms, now)
}
