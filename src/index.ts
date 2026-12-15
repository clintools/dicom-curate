import picomatch from 'picomatch'
import { composeSpecs } from './composeSpecs'
import { extractColumnMappings, type TColumnMappings } from './csvMapping'
import { curateOne } from './curateOne'
import { describeWorkerError } from './describeWorkerError'
import {
  dispatchMappingJobs,
  filesToProcess,
  getLastMappingProgressTime,
  getLastScanProgressTime,
  getPendingReplacements,
  getWorkerCurrentFile,
  getWorkersActive,
  initializeMappingWorkers,
  isDirectoryScanFinished,
  markScanPaused,
  type ProgressCallback,
  resetProgressTimestamps,
  resetScanProgressTime,
  scanAnomalies,
  setAbortSignal,
  setCustomUploader,
  setDirectoryScanFinished,
  setInputS3Source,
  setMappingWorkerOptions,
  setScanResumeCallback,
  setTotalDiscoveredFiles,
  shiftProgressTimestamps,
  type TMappingWorkerOptions,
  terminateAllWorkers,
} from './mappingWorkerPool'
import { iso8601 } from './offsetDateTime'
import { assertOutputs, resolveOutputs } from './outputs'
import {
  createS3CredentialResolver,
  type TS3CredentialResolver,
} from './s3Credentials'

import type { FileScanMsg, FileScanRequest } from './scanDirectoryWorker'
import type {
  OrganizeOptions,
  TCurationSpecification,
  TFileInfo,
  TProgressMessageDone,
  TPs315Options,
} from './types'
import { createWorker } from './worker'

export type { SpecPart } from './composeSpecs'
export { composeSpecs } from './composeSpecs'
export { specVersion } from './config/specVersion'
export type { Row } from './csvMapping'
export { csvTextToRows } from './csvMapping'
export { TCurateOneArgs } from './curateOne'
export { hash, hashStream } from './hash'
export type { ProgressCallback } from './mappingWorkerPool'
export type {
  OrganizeOptions,
  TCurationSpecification,
  TCustomUploader,
  TMapResults,
  TProgressMessage,
  TPs315Options,
} from './types'

function requiresDateOffset(
  deIdOpts: TPs315Options | 'Off',
): deIdOpts is TPs315Options & {
  retainLongitudinalTemporalInformationOptions: 'Offset'
} {
  return (
    deIdOpts !== 'Off' &&
    deIdOpts.retainLongitudinalTemporalInformationOptions === 'Offset'
  )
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
  // Must be failRun, not rejectCallback: every failure path below ends a run
  // that still owns a mapping worker pool, and only failRun tears it down.
  failRun: (reason: Error) => void,
  isRunOver: () => boolean,
  resolveS3Credentials?: TS3CredentialResolver,
) {
  const fileListWorker = await createWorker(
    new URL('./scanDirectoryWorker.js', import.meta.url),
    { type: 'module' },
  )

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
          const { fileInfo, previousFileInfo } = event.data
          filesToProcess.push({
            fileInfo,
            scanAnomalies: [], // Files sent to processing have no scan anomalies
            previousFileInfo,
          })

          // Backpressure: when the queue grows too large, pause the scan
          // worker so file handles don't accumulate unboundedly in memory.
          // The scan worker supports 'stop' and 'resume' commands.
          const HIGH_WATER_MARK = 100
          if (filesToProcess.length > HIGH_WATER_MARK) {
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
          scanAnomalies.push({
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

  let additionalData: TCurationSpecification['additionalData'] | undefined
  let deIdOpts: TPs315Options | 'Off' = 'Off'

  if (typeof curationSpec === 'function') {
    ;({ dicomPS315EOptions: deIdOpts, additionalData } = composeSpecs(
      curationSpec(),
    ))
  }

  // With no mapping and no de-identification, a summary spec run by default could
  // write identifiable files: writing must be explicit.
  if (
    additionalData?.output &&
    !additionalData.mapping &&
    deIdOpts === 'Off' &&
    organizeOptions.outputs?.files === undefined
  ) {
    throw new Error(
      "A spec with additionalData.output, no mapping and de-identification 'Off' must set outputs.files: false for the summary only, or 'curated' to write files too.",
    )
  }

  const outputs = resolveOutputs(organizeOptions.outputs)

  if (additionalData?.output && !outputs.listing) {
    throw new Error(
      'A spec with additionalData.output needs outputs.listing: the summary is built from it.',
    )
  }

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

  if (
    outputs.modify &&
    requiresDateOffset(deIdOpts) &&
    !dateOffset?.match(iso8601)
  ) {
    throw new Error(
      'When using "Offset" for retainLongitudinalTemporalInformationOptions, an iso8601 compatible dateOffset must be provided.',
    )
  }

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

function queueFilesForMapping(
  organizeOptions: Extract<OrganizeOptions, { inputType: 'files' }>,
) {
  organizeOptions.inputFiles.forEach((inputFile) => {
    const fileInfo: TFileInfo = {
      path: '',
      name: inputFile.name,
      size: inputFile.size,
      kind: 'blob',
      blob: inputFile,
    }
    filesToProcess.push({
      fileInfo,
      scanAnomalies: [],
    })
  })
  // No scan runs for this input type, so nothing else would ever satisfy the
  // termination condition and curateMany would never settle. Set before
  // dispatching so settling never depends on a dispatch call elsewhere.
  setDirectoryScanFinished(true)
  // Dispatch jobs once after all files are queued to prevent race conditions
  dispatchMappingJobs()
}

function queueUrlsForMapping(
  organizeOptions: Extract<OrganizeOptions, { inputType: 'http' }>,
) {
  organizeOptions.inputUrls.forEach((inputUrl) => {
    const fileInfo: TFileInfo = {
      kind: 'http',
      url: inputUrl,
      headers: organizeOptions.headers,
      size: -1,
      name: inputUrl,
      path: inputUrl,
    }
    filesToProcess.push({
      fileInfo,
      scanAnomalies: [],
    })
  })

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

async function curateMany(
  organizeOptions: OrganizeOptions,
  onProgress?: ProgressCallback,
): Promise<TProgressMessageDone> {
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

  return new Promise<TProgressMessageDone>((resolve, reject) => {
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
      const queueLength = filesToProcess.length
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
    const progressCallback: ProgressCallback = (poolMsg) => {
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

        // Set global mappingWorkerOptions
        setMappingWorkerOptions(
          (await collectMappingOptions(
            organizeOptions,
          )) as TMappingWorkerOptions,
        )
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
          let specExcludedFiletypes: string[] | undefined
          let noDicomSignatureCheck = false
          let noDefaultExclusions = false

          if (organizeOptions.curationSpec === 'none') {
            // "none" spec means no curation at all, we just copy everything
            noDicomSignatureCheck = true
            noDefaultExclusions = true
          } else {
            const curationSpec = composeSpecs(organizeOptions.curationSpec())
            specExcludedFiletypes = curationSpec.excludedFiletypes
          }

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
              noDicomSignatureCheck,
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
              noDicomSignatureCheck,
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
              noDicomSignatureCheck,
              noDefaultExclusions,
            } satisfies FileScanRequest)
          }
          scanRequested = true
        } else if (organizeOptions.inputType === 'files') {
          queueFilesForMapping(organizeOptions)
        } else if (organizeOptions.inputType === 'http') {
          queueUrlsForMapping(organizeOptions)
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

// This is needed here for OUTPUT_FILE_PREFIX to also be exported by the package
export * from './types'

export { curateMany, curateOne, extractColumnMappings }
