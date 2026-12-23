import type { TFileInfo, THashMethod, TOutputTarget } from './types'

/**
 * Messages between the worker pool on the main thread and a file worker. The
 * engine knows nothing of what the worker does to a file: the binding adds the
 * fields its worker needs to every 'apply' request, and the worker's result is
 * carried back unread.
 */

export type TApplyRequest = {
  request: 'apply'
  fileInfo: TFileInfo
  /** The transform the file was routed to; absent for the worker's default. */
  transform?: string
  outputTarget?: TOutputTarget
  previousFileInfo?: {
    size?: number
    mtime?: string
    preMappedHash?: string
  }
  hashMethod?: THashMethod
  hashPartSize?: number
}

/** Response sent back from the main thread for a fileInfoIndex lookup. */
export type LookupResponse = {
  response: 'lookupResult'
  postMappedHash?: string
}

/** Response sent from the main thread when a custom upload succeeds. */
export type UploadResult = {
  response: 'uploadResult'
  etag?: string
}

/** Response sent from the main thread when a custom upload fails. */
export type UploadError = {
  response: 'uploadError'
  error: string
}

/** Everything a file worker sends back to the main thread. */
export type TWorkerResponse<TResult> =
  | { response: 'error'; error: string; fileInfo: TFileInfo }
  // Sent by the worker entry point, not the handler: the environment never
  // initialized, so the pool must stop dispatching to this worker.
  | { response: 'initError'; error: string }
  | { response: 'lookup'; outputPath: string }
  | {
      response: 'upload'
      key: string
      stream: ReadableStream<Uint8Array>
      size: number
      contentType?: string
      headers?: Record<string, string>
    }
  | { response: 'finished'; mapResults: TResult }

/**
 * Callback used to emit results to the main thread. The optional transfer list
 * matches the worker postMessage form used to hand off a ReadableStream — the
 * upload stream is the only thing a file worker ever transfers.
 */
export type TWorkerEmit<TResult> = (
  msg: TWorkerResponse<TResult>,
  transfer?: ReadableStream<Uint8Array>[],
) => void

/**
 * Safely serialize an error for postMessage to avoid DataCloneError.
 * Some error objects contain non-cloneable properties (circular references,
 * native handles, etc.) that cause postMessage to throw.
 */
export function safeSerializeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`
  }
  try {
    return String(error)
  } catch {
    return 'Unknown error (could not serialize)'
  }
}
