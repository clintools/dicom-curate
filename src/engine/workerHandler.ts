import { transformKind } from './transform'
import type { TFileInfo } from './types'
import {
  type LookupResponse,
  safeSerializeError,
  type TApplyRequest,
  type TWorkerEmit,
  type UploadError,
  type UploadResult,
} from './workerProtocol'

/**
 * Thread-agnostic message handling for a file worker. Kept out of the worker
 * entry point so it can be unit-tested in-process — Vitest's v8 provider cannot
 * attribute coverage to code running inside a worker_threads child.
 */

/** What the main thread does for a file worker while it handles one file. */
export type TWorkerIO = {
  /** Look up the postMappedHash fileInfoIndex holds for an output path. */
  previousMappedFileInfo: (
    outputPath: string,
  ) => Promise<{ postMappedHash?: string } | undefined>
  /** Proxy a custom upload; set when the request's outputTarget is custom. */
  uploader?: (args: {
    key: string
    stream: ReadableStream<Uint8Array>
    size: number
    contentType?: string
    headers?: Record<string, string>
  }) => Promise<{ etag?: string }>
}

/**
 * Handles one 'apply' request, for the transform `request.transform` names or
 * the default. The outer call runs before the per-file error
 * handling, so what it throws escapes the message handler; the promise the
 * inner call returns is the file's result, or its error response.
 */
export type TFileProcessor<TRequest extends TApplyRequest, TResult> = (
  request: TRequest,
) => (io: TWorkerIO) => Promise<TResult>

/**
 * A file worker's transforms: each kind's processor, and the run's default
 * transform. A request names a transform by id (see transformId), and goes to
 * the processor of that id's kind.
 */
export type TFileTransforms<TRequest extends TApplyRequest, TResult> = {
  /** The transform of a request that names none. */
  defaultTransform: (request: TRequest) => string
  processors: ReadonlyMap<string, TFileProcessor<TRequest, TResult>>
}

/**
 * Build the message handler for a file worker. Each 'apply' request goes to
 * the processor of the transform it names, or the default; a request naming
 * an unknown transform gets an error response. All results are sent through
 * `emit`; the per-worker lookup/upload round-trip state is captured in the
 * closure. Safe as singletons because the pool dispatches at most one file per
 * worker at a time, so only one lookup and one upload are ever in flight.
 */
export function createWorkerHandler<TRequest extends TApplyRequest, TResult>(
  emit: TWorkerEmit<TResult>,
  transforms: TFileTransforms<TRequest, TResult>,
) {
  /**
   * Send an error response back to the main thread. Uses safeSerializeError
   * to prevent DataCloneError from causing the worker to die silently.
   */
  function postErrorResponse(error: unknown, fileInfo: TFileInfo): void {
    try {
      emit({
        response: 'error',
        error: safeSerializeError(error),
        fileInfo,
      })
    } catch {
      // Last resort: if even the safe serialization fails, send a minimal response
      // so the main thread can recover the worker slot.
      emit({
        response: 'error',
        error: 'Worker error (failed to serialize)',
        fileInfo: {
          name: fileInfo?.name ?? 'unknown',
          path: fileInfo?.path ?? 'unknown',
          kind: fileInfo?.kind ?? 'unknown',
        } as TFileInfo,
      })
    }
  }

  /**
   * Pending lookup resolve function. At most one lookup is in flight at a time
   * because each worker processes one file at a time sequentially.
   */
  let pendingLookupResolve:
    | ((result: { postMappedHash?: string } | undefined) => void)
    | null = null

  /**
   * Request a postMappedHash lookup from the main thread.
   * Returns a Promise that resolves when the main thread replies with
   * a 'lookupResult' message.
   */
  function lookupMappedFileInfo(
    outputPath: string,
  ): Promise<{ postMappedHash?: string } | undefined> {
    return new Promise((resolve) => {
      pendingLookupResolve = resolve
      emit({
        response: 'lookup',
        outputPath,
      })
    })
  }

  // Pending resolve/reject for an in-flight custom upload round-trip.
  let pendingUploadResolve: ((r: { etag?: string }) => void) | null = null
  let pendingUploadReject: ((e: unknown) => void) | null = null

  /**
   * Proxy a custom upload through the main thread. Transfers the ReadableStream
   * directly (zero-copy, no materialisation) so the main thread can hand it
   * as-is to the user-supplied TCustomUploader.
   */
  function uploadViaMain(args: {
    key: string
    stream: ReadableStream<Uint8Array>
    size: number
    contentType?: string
    headers?: Record<string, string>
  }): Promise<{ etag?: string }> {
    return new Promise((resolve, reject) => {
      pendingUploadResolve = resolve
      pendingUploadReject = reject
      emit(
        {
          response: 'upload',
          key: args.key,
          stream: args.stream,
          size: args.size,
          contentType: args.contentType,
          headers: args.headers,
        },
        [args.stream],
      )
    })
  }

  function handleMessage(
    event: MessageEvent<TRequest | LookupResponse | UploadResult | UploadError>,
  ): void {
    // Handle lookup response from main thread
    if ('response' in event.data && event.data.response === 'lookupResult') {
      const resolve = pendingLookupResolve
      pendingLookupResolve = null
      if (resolve) {
        const hash = (event.data as LookupResponse).postMappedHash
        resolve(hash ? { postMappedHash: hash } : undefined)
      }
      return
    }

    // Handle custom upload result/error from main thread
    if ('response' in event.data && event.data.response === 'uploadResult') {
      const resolve = pendingUploadResolve
      pendingUploadResolve = null
      pendingUploadReject = null
      resolve?.({ etag: event.data.etag })
      return
    }
    if ('response' in event.data && event.data.response === 'uploadError') {
      const reject = pendingUploadReject
      pendingUploadResolve = null
      pendingUploadReject = null
      reject?.(new Error(event.data.error))
      return
    }

    const data = event.data as TRequest
    if (data.request !== 'apply') {
      console.error(`Unknown request ${(data as { request: string }).request}`)
      return
    }

    const id = data.transform ?? transforms.defaultTransform(data)
    const processFile = transforms.processors.get(transformKind(id))
    if (!processFile) {
      postErrorResponse(new Error(`Unknown transform: ${id}`), data.fileInfo)
      return
    }

    const processRequest = processFile(data)

    const fileInfo = data.fileInfo
    try {
      processRequest({
        previousMappedFileInfo: lookupMappedFileInfo,
        // The custom uploader runs on the main thread.
        // The "custom" flag is just an indicator that the uploader function is provided.
        uploader: data.outputTarget?.custom ? uploadViaMain : undefined,
      })
        .then((mapResults) => {
          // Send finished message for completion
          emit({
            response: 'finished',
            mapResults: mapResults,
          })
        })
        .catch((error) => {
          // also catch promise rejections
          postErrorResponse(error, fileInfo)
        })
    } catch (error) {
      postErrorResponse(error, fileInfo)
      // no need to throw here, it would terminate the worker
    }
  }

  return { handleMessage }
}
