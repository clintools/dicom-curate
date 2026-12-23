import { curateOne } from './curateOne'
import { DICOM_TRANSFORM } from './dicomTransform'
import {
  PASSTHROUGH_TRANSFORM,
  passThroughFile,
  type TPassthroughResults,
  type TSerializedTargetPathRule,
  targetPathFunction,
} from './engine/passThrough'
import {
  createWorkerHandler,
  type TFileProcessor,
} from './engine/workerHandler'
import type {
  TApplyRequest,
  TWorkerEmit,
  TWorkerResponse,
} from './engine/workerProtocol'
import { resolveOutputs } from './outputs'
import { deserializeMappingOptions } from './serializeMappingOptions'
import type { TSerializedMappingOptions } from './types'

/**
 * The mapping worker's message handling: the engine's file-worker handler,
 * curating each file with curateOne. Kept out of applyMappingsWorker.ts so it
 * can be unit-tested in-process.
 */

export type {
  LookupResponse,
  UploadError,
  UploadResult,
} from './engine/workerProtocol'
export { safeSerializeError } from './engine/workerProtocol'

export type MappingRequest = TApplyRequest & {
  serializedMappingOptions: TSerializedMappingOptions
  /**
   * The target path rule of each pass-through transform that has one, by
   * transform id. Absent when none has.
   */
  targetPaths?: Record<string, TSerializedTargetPathRule>
}

/** Results as curateOne or passThroughFile return them, forwarded verbatim. */
type MapResults = Awaited<ReturnType<typeof curateOne>> | TPassthroughResults

/** Everything the mapping worker sends back to the main thread. */
export type MappingResponse = TWorkerResponse<MapResults>

/**
 * Callback used to emit results to the main thread. The optional transfer list
 * matches the worker postMessage form used to hand off a ReadableStream — the
 * upload stream is the only thing this worker ever transfers.
 */
export type MappingEmit = TWorkerEmit<MapResults>

/** The DICOM transform's processor: curates the file with curateOne. */
const curateDicomFile: TFileProcessor<MappingRequest, MapResults> = (data) => {
  const { serializedMappingOptions } = data
  const mappingOptions = deserializeMappingOptions(serializedMappingOptions)

  return ({ previousMappedFileInfo, uploader }) =>
    curateOne({
      fileInfo: data.fileInfo,
      outputTarget: data.outputTarget ?? {},
      hashMethod: data.hashMethod,
      hashPartSize: data.hashPartSize,
      mappingOptions,
      previousSourceFileInfo: data.previousFileInfo,
      previousMappedFileInfo,
      uploader,
    })
}

/** The pass-through transform's processor: copies the file unchanged. */
const passThroughRequest: TFileProcessor<MappingRequest, MapResults> = (
  data,
) => {
  const id = data.transform ?? defaultTransform(data)
  // A factory that throws or returns no function fails each file with
  // TARGET_PATH_RULE_ERROR, rather than this outer call, which would take
  // the worker down.
  let targetPath: ReturnType<typeof targetPathFunction>
  try {
    targetPath = targetPathFunction(data.targetPaths?.[id])
  } catch (error) {
    targetPath = () => {
      throw error
    }
  }
  const { write } = resolveOutputs(data.serializedMappingOptions.outputs)

  return ({ previousMappedFileInfo, uploader }) =>
    passThroughFile({
      fileInfo: data.fileInfo,
      outputTarget: data.outputTarget ?? {},
      write,
      targetPath,
      hashMethod: data.hashMethod,
      hashPartSize: data.hashPartSize,
      previousSourceFileInfo: data.previousFileInfo,
      previousMappedFileInfo,
      uploader,
    })
}

/**
 * The transform of a request that names none: pass-through for
 * `curationSpec: 'none'`, which curates nothing, otherwise DICOM.
 */
function defaultTransform(data: MappingRequest): string {
  return data.serializedMappingOptions.curationSpecStr === 'none'
    ? PASSTHROUGH_TRANSFORM
    : DICOM_TRANSFORM
}

/**
 * Build the message handler for a mapping worker, with every built-in
 * transform. All results are sent through `emit`.
 */
export function createMappingHandler(emit: MappingEmit) {
  return createWorkerHandler<MappingRequest, MapResults>(emit, {
    defaultTransform,
    processors: new Map([
      [DICOM_TRANSFORM, curateDicomFile],
      [PASSTHROUGH_TRANSFORM, passThroughRequest],
    ]),
  })
}
