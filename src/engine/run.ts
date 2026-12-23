import picomatch from 'picomatch'
import { describeWorkerError } from './describeWorkerError'
import { urlPath } from './passThrough'
import {
  createS3CredentialResolver,
  type TS3CredentialResolver,
} from './s3Credentials'
import type { FileScanMsg, FileScanRequest } from './scanCore'
import {
  matchesPath,
  routeFile,
  routeId,
  type TRoutedFile,
  type TTransformRoute,
  transformField,
} from './transform'
import type {
  TCustomUploader,
  TFileInfo,
  TFileInfoIndex,
  THTTPHeaderProvider,
  TInputPath,
  TS3BucketOptions,
} from './types'
import { createWorker } from './worker'
import type * as workerPool from './workerPool'
import type { TPoolProgressCallback, TPoolProgressMessage } from './workerPool'

/**
 * The run lifecycle of a transfer: the scan worker, scanner backpressure, the
 * stall watchdog, abort handling and settling. The pool it drives and what is
 * done to each file come in through a binding, so nothing here depends on DICOM.
 */

/** Where a run reads its files from. */
export type TRunInput =
  | {
      inputType: 'directory'
      inputDirectory: FileSystemDirectoryHandle
      inputPaths?: TInputPath[]
    }
  | { inputType: 'files'; inputFiles: File[] }
  | { inputType: 'path'; inputDirectory: string; inputPaths?: TInputPath[] }
  | {
      inputType: 'http'
      inputUrls: string[]
      headers?: Record<string, string> | THTTPHeaderProvider
    }
  | {
      inputType: 's3'
      inputS3Bucket: TS3BucketOptions
      inputPaths?: TInputPath[]
    }

/** The options a run reads itself. See OrganizeOptions for what each does. */
export type TRunOptions = {
  skipCollectingMappings?: boolean
  fileInfoIndex?: TFileInfoIndex
  excludedPathGlobs?: string[]
  workerCount?: number
  stallTimeoutMs?: number
  outputUploader?: TCustomUploader
  signal?: AbortSignal
} & TRunInput

/** A pool message as the run forwards it. */
export type TRunProgressMessage = TPoolProgressMessage & {
  suspensions?: { count: number; totalMs: number }
}

export type TRunDoneMessage = Extract<TRunProgressMessage, { response: 'done' }>

export type TRunProgressCallback = (message: TRunProgressMessage) => void

type TPoolModule = typeof workerPool

/**
 * The worker pool API a run drives. Passed in rather than imported, so the
 * binding decides which pool module, and what the pool reports, a run uses.
 */
export type TRunPool = Pick<
  TPoolModule,
  | 'dispatchMappingJobs'
  | 'filesToProcess'
  | 'getLastMappingProgressTime'
  | 'getLastScanProgressTime'
  | 'getPendingReplacements'
  | 'getWorkerCurrentFile'
  | 'getWorkersActive'
  | 'isDirectoryScanFinished'
  | 'markScanPaused'
  | 'resetProgressTimestamps'
  | 'resetScanProgressTime'
  | 'scanAnomalies'
  | 'setAbortSignal'
  | 'setCustomUploader'
  | 'setDirectoryScanFinished'
  | 'setInputS3Source'
  | 'setScanResumeCallback'
  | 'setTotalDiscoveredFiles'
  | 'shiftProgressTimestamps'
  | 'terminateAllWorkers'
> & {
  // Method syntax: a binding's pool may report a narrower message type.
  initializeMappingWorkers(
    skipCollectingMappings?: boolean,
    fileInfoIndex?: TFileInfoIndex,
    progressCb?: TPoolProgressCallback,
    workerCount?: number,
    rejectCb?: (reason: Error) => void,
  ): Promise<void>
}

/** Scan filters a binding sets for its files. */
export type TRunScanFilters = {
  excludedFiletypes?: string[]
  noDefaultExclusions: boolean
  /**
   * The transforms' routes, in order. Files from inputs that are not scanned
   * ('files', 'http') are matched by path alone when there is one route; when
   * there are several, by their bytes too for 'files', by their URL alone for
   * 'http'.
   */
  transforms: TTransformRoute[]
  /** The transform messages leave unnamed. Defaults to the first route's. */
  defaultTransform?: string
}

/** What a run needs from the code that processes files. */
export type TRunBinding = {
  pool: TRunPool
  /**
   * The scan worker's script. Built by a module at the package root, so the
   * URL resolves next to the package entry rather than inside engine/.
   */
  scanWorkerUrl: () => URL
  /**
   * Sets the binding's options for this run. Called once the pool exists and
   * before any file is queued; a throw or rejection fails the run.
   */
  configure: () => Promise<void>
  /**
   * The scan filters. Called once the scan worker exists, for inputs that are
   * scanned; a throw fails the run.
   */
  scanFilters: () => TRunScanFilters
}

/*
 * Directory scanner web worker management
 *
 * worker accepts these messages:
 *   command: 'scan', directoryHandle
 *   command: 'stop'
 * worker sends these messages:
 *   response: 'file', file info (TFileInfo)
 *   response: 'done'
 */
// TODO: implement a buffering stream to request fileHandles in batches
async function initializeFileListWorker(
  pool: TRunPool,
  scanWorkerUrl: URL,
  // Must be failRun, not rejectCallback: every failure path below ends a run
  // that still owns a mapping worker pool, and only failRun tears it down.
  failRun: (reason: Error) => void,
  isRunOver: () => boolean,
  resolveS3Credentials?: TS3CredentialResolver,
) {
  const {
    dispatchMappingJobs,
    isDirectoryScanFinished,
    markScanPaused,
    resetScanProgressTime,
    setDirectoryScanFinished,
    setTotalDiscoveredFiles,
  } = pool
  const fileListWorker = await createWorker(scanWorkerUrl, { type: 'module' })

  fileListWorker.onerror = (error) => {
    console.error('Scan worker crashed:', error)
    failRun(new Error(`Scan worker crashed: ${describeWorkerError(error)}`))
  }

  // Node worker_threads reports some deaths (OOM kill, unhandled rejection in
  // the thread) only via 'exit', never onerror. Without this the run waits
  // forever on a scanner that no longer exists: the watchdog can log the stall
  // but has nothing to recover and no way to settle.
  if ('on' in fileListWorker) {
    ;(
      fileListWorker as unknown as {
        on(event: string, cb: (code: number) => void): void
      }
    ).on('exit', (code: number) => {
      // Code 0 is a normal exit; a non-zero code after the scan finished, or
      // after this run ended (its own abort terminated the worker), is
      // intentional. `isRunOver` is scoped to the run that owns this worker:
      // the pool's abort flag is module-global, so a later run resetting it
      // would make a dead run's exit look live again.
      if (code === 0 || isDirectoryScanFinished() || isRunOver()) return
      console.error(`Scan worker exited unexpectedly with code ${code}`)
      failRun(new Error(`Scan worker exited unexpectedly with code ${code}`))
    })
  }

  fileListWorker.addEventListener(
    'message',
    (event: MessageEvent<FileScanMsg>) => {
      // A live scanner is progress too: without this, a long stretch that
      // yields no mappable files (deep excluded tree, slow remote listing)
      // reads as a stall. Refreshes only the scan baseline: the file counter
      // runs even while paused for backpressure, so it must never be able to
      // mask a wedged mapping pump.
      resetScanProgressTime()

      switch (event.data.response) {
        case 'file': {
          const { fileInfo, transform, previousFileInfo } = event.data
          pool.filesToProcess.push({
            fileInfo,
            ...(transform !== undefined && { transform }),
            scanAnomalies: [], // Files sent to processing have no scan anomalies
            previousFileInfo,
          })

          // Backpressure: when the queue grows too large, pause the scan
          // worker so file handles don't accumulate unboundedly in memory.
          // The scan worker supports 'stop' and 'resume' commands.
          const HIGH_WATER_MARK = 100
          if (pool.filesToProcess.length > HIGH_WATER_MARK) {
            fileListWorker.postMessage({ request: 'stop' })
            markScanPaused()
          }
          dispatchMappingJobs()
          break
        }
        case 'scanAnomalies': {
          // Handle scan anomalies separately - they don't go to processing
          const {
            fileInfo: anomalyFileInfo,
            anomalies,
            errors,
            scanTarget,
          } = event.data
          pool.scanAnomalies.push({
            fileInfo: anomalyFileInfo,
            anomalies,
            errors,
            scanTarget,
          })
          break
        }
        case 'count': {
          // Scanner is counting files ahead of processing (backpressure active).
          // Update the discovered total so progress reporting uses the real count.
          setTotalDiscoveredFiles(event.data.totalDiscovered)
          break
        }
        case 'done': {
          console.log('directoryScanFinished')
          setDirectoryScanFinished(true)
          break
        }
        case 's3CredentialsRequest': {
          void (async () => {
            let reply: FileScanRequest
            try {
              reply = {
                request: 's3Credentials',
                credentials: await resolveS3Credentials?.(),
              }
            } catch (error) {
              reply = {
                request: 's3Credentials',
                error: error instanceof Error ? error.message : String(error),
              }
            }
            if (!isRunOver()) fileListWorker.postMessage(reply)
          })()
          break
        }
        case 'error': {
          console.error('Scan worker error:', event.data.error)
          fileListWorker.terminate()
          failRun(new Error(event.data.error))
          break
        }
        default: {
          console.error(
            // @ts-expect-error: event.data is never here (all cases handled),
            // but we log anyway as a defensive guard against future message types.
            `Unknown response from worker ${event.data.response}`,
          )
        }
      }
      dispatchMappingJobs()
    },
  )

  return fileListWorker
}

/**
 * Queue a file that no scan routed, to the route `file` matches. A run with
 * one route checks only the file's path, as before transforms a file of an
 * unscanned input was queued whatever its size or bytes. A file no route
 * matches becomes a scan anomaly. A failed read does not stop the run: see
 * routeFile.
 */
async function queueUnscannedFile(
  pool: TRunPool,
  fileInfo: TFileInfo,
  file: TRoutedFile,
  { transforms, defaultTransform }: TRunScanFilters,
  isRunOver: () => boolean,
  /** The file as its scan anomaly names it. Defaults to `fileInfo`. */
  anomalyFileInfo: TFileInfo = fileInfo,
): Promise<void> {
  if (transforms.length <= 1) {
    if (
      transforms.length === 1 &&
      !matchesPath(file.path ?? file.name, transforms[0].match)
    ) {
      pool.scanAnomalies.push({
        fileInfo: anomalyFileInfo,
        anomalies: [`Skipped file matching no transform: ${file.name}`],
      })
      return
    }
    pool.filesToProcess.push({
      fileInfo,
      ...(transforms.length === 1 &&
        transformField(
          transforms[0],
          defaultTransform ?? routeId(transforms[0]),
        )),
      scanAnomalies: [],
    })
    return
  }
  const anomalies: string[] = []
  const route = await routeFile(file, transforms, anomalies)
  // The run may have ended during the read, and the queues been reassigned.
  if (isRunOver()) return
  if (route === undefined) {
    pool.scanAnomalies.push({ fileInfo: anomalyFileInfo, anomalies })
    return
  }
  pool.filesToProcess.push({
    fileInfo,
    ...transformField(
      transforms[route],
      defaultTransform ?? routeId(transforms[0]),
    ),
    scanAnomalies: anomalies,
  })
}

/**
 * Queue every file of a 'files' input. Stops, queueing nothing more, once
 * `isRunOver`: routing awaits each file's bytes, and the pool's queues are
 * reassigned for the next run.
 */
async function queueFilesForMapping(
  pool: TRunPool,
  organizeOptions: Extract<TRunOptions, { inputType: 'files' }>,
  scanFilters: TRunScanFilters,
  isRunOver: () => boolean,
) {
  const { dispatchMappingJobs, setDirectoryScanFinished } = pool
  for (const inputFile of organizeOptions.inputFiles) {
    if (isRunOver()) return
    const fileInfo: TFileInfo = {
      path: '',
      name: inputFile.name,
      size: inputFile.size,
      kind: 'blob',
      blob: inputFile,
    }
    await queueUnscannedFile(
      pool,
      fileInfo,
      {
        name: inputFile.name,
        size: inputFile.size,
        readAscii: async (offset, length) =>
          String.fromCharCode(
            ...new Uint8Array(
              await inputFile.slice(offset, offset + length).arrayBuffer(),
            ),
          ),
      },
      scanFilters,
      isRunOver,
    )
  }
  if (isRunOver()) return
  // No scan runs for this input type, so nothing else would ever satisfy the
  // termination condition and curateMany would never settle. Set before
  // dispatching so settling never depends on a dispatch call elsewhere.
  setDirectoryScanFinished(true)
  // Dispatch jobs once after all files are queued to prevent race conditions
  dispatchMappingJobs()
}

/** Queue every URL of an 'http' input. See queueFilesForMapping. */
async function queueUrlsForMapping(
  pool: TRunPool,
  organizeOptions: Extract<TRunOptions, { inputType: 'http' }>,
  scanFilters: TRunScanFilters,
  isRunOver: () => boolean,
) {
  const { dispatchMappingJobs, setDirectoryScanFinished } = pool
  for (const inputUrl of organizeOptions.inputUrls) {
    if (isRunOver()) return
    const fileInfo: TFileInfo = {
      kind: 'http',
      url: inputUrl,
      headers: organizeOptions.headers,
      size: -1,
      name: inputUrl,
      path: inputUrl,
    }
    // Neither size nor bytes are known without a request: routed by the
    // URL's path. Its anomaly names that path, not the URL, whose query may
    // hold credentials and which reaches the server-bound log.
    const routedPath = urlPath(inputUrl).replace(/^\/+/, '')
    const slash = routedPath.lastIndexOf('/')
    await queueUnscannedFile(
      pool,
      fileInfo,
      { name: routedPath, path: routedPath, size: Number.NaN },
      scanFilters,
      isRunOver,
      {
        ...fileInfo,
        path: slash === -1 ? '' : routedPath.slice(0, slash),
        name: routedPath.slice(slash + 1),
      },
    )
  }
  if (isRunOver()) return

  // No scan runs for this input type either; set before dispatching for the
  // same reason as queueFilesForMapping above.
  setDirectoryScanFinished(true)
  dispatchMappingJobs()
}

const DEFAULT_STALL_TIMEOUT_MS = 10 * 60_000
const MIN_STALL_TIMEOUT_MS = 1_000

/** Whole minutes as minutes, otherwise seconds: "10 minutes", "20 seconds". */
function describeDuration(ms: number): string {
  if (ms % 60_000 === 0) {
    const minutes = ms / 60_000
    return `${minutes} minute${minutes === 1 ? '' : 's'}`
  }
  const seconds = ms / 1000
  return `${seconds} second${seconds === 1 ? '' : 's'}`
}

/**
 * Run one transfer: scan or queue the input, drive the worker pool until every
 * file is reported, and settle with the pool's 'done' message. Owns the stall
 * watchdog, scanner backpressure and abort handling; what is done to each file
 * comes from the binding.
 */
export async function runTransfer(
  organizeOptions: TRunOptions,
  onProgress: TRunProgressCallback | undefined,
  binding: TRunBinding,
): Promise<TRunDoneMessage> {
  const { pool } = binding
  const {
    dispatchMappingJobs,
    getLastMappingProgressTime,
    getLastScanProgressTime,
    getPendingReplacements,
    getWorkerCurrentFile,
    getWorkersActive,
    initializeMappingWorkers,
    isDirectoryScanFinished,
    resetProgressTimestamps,
    setAbortSignal,
    setCustomUploader,
    setInputS3Source,
    setScanResumeCallback,
    shiftProgressTimestamps,
    terminateAllWorkers,
  } = pool
  // Early rejection for pre-aborted signal — don't create any workers.
  if (organizeOptions.signal?.aborted) {
    return Promise.reject(
      new DOMException('The operation was aborted.', 'AbortError'),
    )
  }
  const { stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS } = organizeOptions
  // Rejected rather than clamped, like workerCount: a tiny or NaN timeout
  // recovers every busy worker on the first check.
  if (
    !Number.isInteger(stallTimeoutMs) ||
    stallTimeoutMs < MIN_STALL_TIMEOUT_MS
  ) {
    return Promise.reject(
      new Error(
        `stallTimeoutMs must be an integer of at least ${MIN_STALL_TIMEOUT_MS}, received ${stallTimeoutMs}`,
      ),
    )
  }

  return new Promise<TRunDoneMessage>((resolve, reject) => {
    // Prevents double-settle when abort races with natural completion.
    let settled = false

    // Whether a scan was ever requested for this run. The watchdog's
    // no-mapping-work branch also holds before the scan request is posted, and
    // permanently for an inputType that starts no scanner, so it must not
    // report either as a scanner going quiet.
    let scanRequested = false

    const signal = organizeOptions.signal

    // Stall watchdog: if there's outstanding work and no progress relevant to
    // it for the stall timeout, recover any stuck workers (counting their
    // in-flight files as mapping errors) and re-pump the dispatch loop. Guards
    // against crashes no handler sees (e.g. OOM kills) and against a lost
    // dispatch.
    const STALL_TIMEOUT_MS = stallTimeoutMs
    // A tenth of a short timeout, so a check never overshoots it by much.
    const STALL_CHECK_INTERVAL_MS = Math.min(60_000, STALL_TIMEOUT_MS / 10)
    const stallTimeout = describeDuration(STALL_TIMEOUT_MS)
    // Fixed rather than scaled with the interval: a short timeout's interval
    // would report a hidden tab's routine 1 s timer throttling as suspensions.
    const SUSPENSION_GAP_MS = 3 * 60_000
    let lastTickTime = Date.now()
    let suspensionCount = 0
    let suspendedMs = 0
    const stallWatchdog = setInterval(() => {
      // Only on-time running counts towards the timeout: a late tick's lateness
      // is assumed suspended (frozen tab, sleep). Throttled timers look the
      // same, so a stall under throttling is detected late, never missed.
      const now = Date.now()
      const gap = now - lastTickTime
      lastTickTime = now
      if (gap > STALL_CHECK_INTERVAL_MS) {
        shiftProgressTimestamps(gap - STALL_CHECK_INTERVAL_MS)
      }
      if (gap > SUSPENSION_GAP_MS) {
        console.warn(
          `Stall watchdog tick ${Math.round(gap / 1000)} s after the previous one; treating the gap as a suspension or throttling, not a stall.`,
        )
        suspensionCount += 1
        suspendedMs += gap
      }

      // Gating on active workers alone misses the worst case: a dispatch loop
      // killed between `workersActive -= 1` and the re-dispatch leaves zero
      // workers active with the queue still full and the scanner paused, since
      // backpressure is only released from inside dispatchMappingJobs().
      // Mirrors the pool's 4-way termination condition exactly, replacements
      // included: a replacement worker that never finishes being created stalls
      // a run that otherwise looks complete, and dropping that term here would
      // silence the one signal that reports it.
      const workersActive = getWorkersActive()
      const queueLength = pool.filesToProcess.length
      const scanFinished = isDirectoryScanFinished()
      const pendingReplacements = getPendingReplacements()
      const mappingWorkOutstanding =
        workersActive > 0 || queueLength > 0 || pendingReplacements > 0
      if (!mappingWorkOutstanding && scanFinished) {
        return
      }

      // With mapping work outstanding, only mapping activity counts: the
      // scanner's file counter runs even while paused for backpressure, so
      // scan activity could mask a dead pump for the rest of the scan. Fall
      // back to the scan timestamp only when the run is purely waiting on
      // the scanner to surface more files.
      const relevantProgressTime = mappingWorkOutstanding
        ? getLastMappingProgressTime()
        : getLastScanProgressTime()
      if (now - relevantProgressTime <= STALL_TIMEOUT_MS) return

      console.error(
        `Stall detected: no ${mappingWorkOutstanding ? 'mapping' : 'scan'} progress for ${stallTimeout} (${workersActive} worker(s) active, ${queueLength} file(s) queued, ${pendingReplacements} replacement(s) pending, scan ${scanFinished ? 'finished' : 'in progress'}).`,
      )

      if (!mappingWorkOutstanding) {
        // Waiting on a scanner that has gone quiet, with nothing dispatched
        // and nothing queued: there is no worker to recover and no file to
        // re-dispatch, so the loop below and the re-pump can do nothing. The
        // scanner is not paused either — backpressure only pauses it while the
        // queue is full, which would have made mapping work outstanding.
        // Silence for the stall timeout in that state means it is never coming
        // back, and waiting forever is the failure this watchdog exists to end.
        failRun(
          new Error(
            scanRequested
              ? `Scan worker stopped reporting progress for ${stallTimeout}`
              : `No mapping work and no directory scan in progress for ${stallTimeout}`,
          ),
        )
        return
      }

      const workerCurrentFile = getWorkerCurrentFile()
      // Recover all stuck workers. Iterate over a copy since
      // recoverCrashedWorker modifies workerCurrentFile.
      for (const [worker] of [...workerCurrentFile]) {
        // Import recoverCrashedWorker indirectly via the worker's onerror.
        // The onerror handler calls recoverCrashedWorker internally.
        if (worker.onerror) {
          // Synthetic error event -- avoid ErrorEvent constructor which is
          // unavailable in Node.js < 23. The onerror handler only reads
          // event.message via duck-typing so a plain object suffices.
          worker.onerror({
            message: `Worker stalled (no response for ${stallTimeout})`,
          } as unknown as ErrorEvent)
        }
      }

      // Unconditional: when the stall is a lost dispatch rather than a stuck
      // worker there is nothing for the loop above to recover, and this is the
      // only call that drains the queue and releases scanner backpressure.
      void dispatchMappingJobs()

      resetProgressTimestamps()
    }, STALL_CHECK_INTERVAL_MS)

    // Progress callback wraps the user's callback and handles lifecycle
    const progressCallback: TPoolProgressCallback = (poolMsg) => {
      // Built per message: a shared object would carry one consumer's mutation
      // into later messages.
      const msg =
        suspensionCount > 0
          ? {
              ...poolMsg,
              suspensions: { count: suspensionCount, totalMs: suspendedMs },
            }
          : poolMsg
      if (msg.response === 'done') {
        // Settle first: a consumer that throws must not be able to stop
        // curateMany from resolving, and 'done' is forwarded at most once.
        if (settled) return
        settled = true
        clearInterval(stallWatchdog)
        signal?.removeEventListener('abort', onAbort)
        resolve(msg)
      }

      // resolve() only queues the awaiter as a microtask, so a synchronous
      // consumer still observes 'done' before the caller of curateMany resumes.
      try {
        onProgress?.(msg)
      } catch (error) {
        console.error('Error in curateMany progress callback:', error)
      }
    }

    const rejectCallback = (reason: Error) => {
      if (settled) return
      settled = true
      clearInterval(stallWatchdog)
      signal?.removeEventListener('abort', onAbort)
      reject(reason)
    }

    // Reference to the scan worker, hoisted so the abort handler can
    // terminate it. Assigned later when a directory/path/s3 input is used.
    let fileListWorker: Worker | undefined

    // For failures that leave nothing to wait for (scan worker death, every
    // mapping worker failing to initialize). Guarded on settled so a stale
    // event from a finished run cannot tear down a newer one's pool state.
    const failRun = (reason: Error) => {
      if (settled) return
      try {
        fileListWorker?.terminate()
      } catch {
        /* already terminated */
      }
      terminateAllWorkers()
      rejectCallback(reason)
    }

    const onAbort = () => {
      // Terminate the scan worker if it exists
      try {
        fileListWorker?.terminate()
      } catch {
        /* already terminated */
      }

      // Hard-terminate all mapping workers and reset pool state
      terminateAllWorkers()

      // Reject with standard AbortError
      rejectCallback(
        new DOMException('The operation was aborted.', 'AbortError'),
      )
    }

    if (signal) {
      // Re-check in case abort happened between the early check and here
      if (signal.aborted) {
        clearInterval(stallWatchdog)
        rejectCallback(
          new DOMException('The operation was aborted.', 'AbortError'),
        )
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    ;(async () => {
      try {
        // create the mapping workers
        await initializeMappingWorkers(
          organizeOptions.skipCollectingMappings,
          organizeOptions.fileInfoIndex,
          progressCallback,
          organizeOptions.workerCount,
          failRun,
        )

        // The pool can reject the run from inside that call (every worker
        // failed to initialize). Both failRun and onAbort are settled-guarded,
        // so anything created past this point could never be torn down.
        if (settled) return

        // Set the binding's options for this run
        await binding.configure()
        setCustomUploader(organizeOptions.outputUploader)
        const inputS3Source =
          organizeOptions.inputType === 's3'
            ? {
                bucket: organizeOptions.inputS3Bucket,
                resolve: createS3CredentialResolver(
                  organizeOptions.inputS3Bucket,
                ),
              }
            : undefined
        setInputS3Source(inputS3Source)
        setAbortSignal(organizeOptions.signal)

        //
        // If the request provides a directory, then use the worker
        // to recursively convert to fileSystemHandles.
        // If the request provides a list of File objects,
        // send them to the mapping workers directly.
        //
        if (
          organizeOptions.inputType === 'directory' ||
          organizeOptions.inputType === 'path' ||
          organizeOptions.inputType === 's3'
        ) {
          // Checked again after the await:
          // until the assignment completes, failRun and onAbort see
          // fileListWorker as undefined and their terminate() is a no-op, so a
          // run that settles during creation can only be cleaned up here.
          if (settled) return
          fileListWorker = await initializeFileListWorker(
            pool,
            binding.scanWorkerUrl(),
            failRun,
            () => settled,
            inputS3Source?.resolve,
          )
          if (settled) {
            try {
              fileListWorker.terminate()
            } catch {
              // already terminated
            }
            return
          }

          // Wire up backpressure resume: when the dispatch loop drains the
          // queue below the low-water mark, it calls this to resume scanning.
          setScanResumeCallback(() => {
            fileListWorker!.postMessage({ request: 'resume' })
          })
          const {
            excludedFiletypes: specExcludedFiletypes,
            noDefaultExclusions,
            transforms,
            defaultTransform: runDefault,
          } = binding.scanFilters()
          // Only when it is not the first route's, as the scanner assumes.
          const defaultTransform =
            runDefault !== undefined && runDefault !== routeId(transforms[0])
              ? { defaultTransform: runDefault }
              : {}

          // Convert glob patterns to regex source strings for the worker.
          // Globs are matched against the full file path (S3 key or relative filesystem path).
          const excludedPathRegexes = organizeOptions.excludedPathGlobs?.map(
            (glob) => picomatch.makeRe(glob).source,
          )

          if (organizeOptions.inputType === 'directory') {
            fileListWorker.postMessage({
              request: 'scan',
              directoryHandle: organizeOptions.inputDirectory,
              excludedFiletypes: specExcludedFiletypes,
              excludedPathRegexes,
              transforms,
              ...defaultTransform,
              noDefaultExclusions,
              fileInfoIndex: organizeOptions.fileInfoIndex,
              inputPaths: organizeOptions.inputPaths,
            } satisfies FileScanRequest)
          } else if (organizeOptions.inputType === 's3') {
            const { credentials: _, ...bucketOptions } =
              organizeOptions.inputS3Bucket
            fileListWorker.postMessage({
              request: 'scan',
              bucketOptions,
              excludedFiletypes: specExcludedFiletypes,
              excludedPathRegexes,
              fileInfoIndex: organizeOptions.fileInfoIndex,
              inputPaths: organizeOptions.inputPaths,
              transforms,
              ...defaultTransform,
              noDefaultExclusions,
            } satisfies FileScanRequest)
          } else {
            fileListWorker.postMessage({
              request: 'scan',
              path: organizeOptions.inputDirectory,
              excludedFiletypes: specExcludedFiletypes,
              excludedPathRegexes,
              fileInfoIndex: organizeOptions.fileInfoIndex,
              inputPaths: organizeOptions.inputPaths,
              transforms,
              ...defaultTransform,
              noDefaultExclusions,
            } satisfies FileScanRequest)
          }
          scanRequested = true
        } else if (organizeOptions.inputType === 'files') {
          await queueFilesForMapping(
            pool,
            organizeOptions,
            binding.scanFilters(),
            () => settled,
          )
        } else if (organizeOptions.inputType === 'http') {
          await queueUrlsForMapping(
            pool,
            organizeOptions,
            binding.scanFilters(),
            () => settled,
          )
        } else {
          console.error('`inputType` does not match any supported type')
        }

        dispatchMappingJobs()
      } catch (error) {
        // failRun, not rejectCallback: collectMappingOptions and the spec
        // composition can both throw after the pool is built. Rejecting alone
        // leaves those workers running, holding the Node event loop open.
        failRun(error as Error)
      }
    })()
  })
}
