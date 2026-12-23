import { readInputFile } from './readInput'
import type { TFileInfo, THashMethod, TOutputTarget } from './types'
import { checkUnchangedSource, hashSourceFile } from './unchanged'
import { type TUploadFn, writeOutput } from './writeOutput'

/**
 * The pass-through transform: copies a file unchanged to the output path its
 * target path rule gives. Built into the engine, as it needs nothing but the
 * engine's reading, hashing and writing.
 */

export const PASSTHROUGH_TRANSFORM = 'passthrough'

/** The input path of a file, as a target path rule sees it. */
export type TTargetPathInput = {
  /** The file's directory, relative to the input root ('' for none). */
  path: string
  name: string
}

/**
 * The output path of a pass-through file, relative to the output root.
 *
 * - `{ template }`: `{path}` and `{name}` replaced by the input path's.
 * - A factory returning the rule, serialised like a curation spec: it may
 *   define helpers in its body, but close over nothing outside it.
 *
 * Absent, a file keeps its input path: `{path}/{name}`.
 */
export type TTargetPathRule =
  | { template: string }
  | (() => (file: TTargetPathInput) => string)

/** A target path rule as it crosses postMessage. */
export type TSerializedTargetPathRule =
  | { template: string }
  | { factorySource: string }

export const DEFAULT_TARGET_PATH_TEMPLATE = '{path}/{name}'

/**
 * Error for a file whose target path rule threw or returned no path. Fixed
 * text: errors reach the server-bound log, which must not carry input paths.
 */
export const TARGET_PATH_RULE_ERROR =
  'The target path rule threw or returned no path: file not written'

/** Upload error for a file whose output directory could not be created. */
export const OUTPUT_DIRECTORY_ERROR =
  'Could not create the output directory: file not written'

const compiledRules = new Map<string, (file: TTargetPathInput) => string>()

/** The function a serialised target path rule stands for. */
export function targetPathFunction(
  rule: TSerializedTargetPathRule | undefined,
): (file: TTargetPathInput) => string {
  if (!rule || 'template' in rule) {
    const template = rule?.template ?? DEFAULT_TARGET_PATH_TEMPLATE
    return ({ path, name }) =>
      template.replace(/\{(path|name)\}/g, (_, key: 'path' | 'name') =>
        key === 'path' ? path : name,
      )
  }
  let fn = compiledRules.get(rule.factorySource)
  if (!fn) {
    const factory = new Function(`return (${rule.factorySource})`)() as () => (
      file: TTargetPathInput,
    ) => string
    fn = factory()
    if (typeof fn !== 'function') {
      throw new Error('A target path rule factory must return a function')
    }
    compiledRules.set(rule.factorySource, fn)
  }
  return fn
}

/** A pass-through file's result. It has no DICOM fields. */
export type TPassthroughResults = {
  transform: typeof PASSTHROUGH_TRANSFORM
  /** Absent when the file was not written, or skipped as unchanged. */
  outputFilePath?: string
  fileInfo?: {
    name: string
    size: number
    path: string
    mtime?: string
    preMappedHash?: string
    postMappedHash?: string
  }
  anomalies: string[]
  errors: string[]
  /** As for a DICOM result. */
  workerLost?: true
  /** As for a DICOM result: a scan error of a `'none'` run. */
  scanTarget?: 'directory'
  uploadErrors?: string[]
  mappedBlob?: Blob
  outputUpload?: { url: string; status: number; etag?: string }
  /** False when the file was skipped as unchanged. */
  mappingRequired?: boolean
  curationTime?: number
}

export type TPassThroughArgs = {
  fileInfo: TFileInfo
  outputTarget: TOutputTarget
  /** Whether the run writes files. If not, the file is only hashed. */
  write: boolean
  targetPath: (file: TTargetPathInput) => string
  hashMethod?: THashMethod
  hashPartSize?: number
  previousSourceFileInfo?: {
    size?: number
    mtime?: string
    preMappedHash?: string
  }
  previousMappedFileInfo?: (
    outputFilePath: string,
  ) => Promise<{ postMappedHash?: string } | undefined>
  uploader?: TUploadFn
  signal?: AbortSignal
}

/**
 * Copy a file unchanged to its target path, unless fileInfoIndex shows the
 * source, or the output at its target path, unchanged. The output's hash is the
 * source's, so the file is read once for hashing and once for writing.
 */
export async function passThroughFile({
  fileInfo,
  outputTarget,
  write,
  targetPath,
  hashMethod,
  hashPartSize,
  previousSourceFileInfo,
  previousMappedFileInfo,
  uploader,
  signal,
}: TPassThroughArgs): Promise<TPassthroughResults> {
  const startTime = performance.now()
  const { name, size, path } = fileInfo

  const { file, mtime } = await readInputFile(fileInfo)

  const unchangedSource = await checkUnchangedSource({
    file,
    fileInfo,
    mtime,
    previousSourceFileInfo,
    hashMethod,
    hashPartSize,
  })
  let { preMappedHash } = unchangedSource

  const skipped = (
    outputFilePath?: string,
    postMappedHash?: string,
  ): TPassthroughResults => ({
    transform: PASSTHROUGH_TRANSFORM,
    ...(outputFilePath !== undefined && { outputFilePath }),
    anomalies: [],
    errors: [],
    mappingRequired: false,
    fileInfo: {
      name,
      size,
      path,
      mtime: previousSourceFileInfo?.mtime,
      preMappedHash,
      ...(postMappedHash !== undefined && { postMappedHash }),
    },
    curationTime: performance.now() - startTime,
  })

  if (unchangedSource.canSkip && previousSourceFileInfo) return skipped()

  let outputFilePath: string | undefined
  try {
    outputFilePath = targetPath({ path, name })
  } catch (error) {
    console.warn('[dicom-curate] The target path rule threw:', error)
  }
  if (typeof outputFilePath !== 'string' || outputFilePath === '') {
    // No mtime or hash: copied into fileInfoIndex, they would skip the file
    // as unchanged once the rule gives it a path.
    return {
      transform: PASSTHROUGH_TRANSFORM,
      anomalies: [],
      errors: [TARGET_PATH_RULE_ERROR],
      mappingRequired: true,
      fileInfo: { name, size, path },
      curationTime: performance.now() - startTime,
    }
  }

  preMappedHash ??= await hashSourceFile(file, name, hashMethod, hashPartSize)
  // The output is the source's bytes, so it has the source's hash.
  const postMappedHash = write ? preMappedHash : undefined

  const result: TPassthroughResults = {
    transform: PASSTHROUGH_TRANSFORM,
    outputFilePath,
    anomalies: [],
    errors: [],
    mappingRequired: true,
  }

  if (write) {
    const previousPostMappedHash =
      previousMappedFileInfo && postMappedHash !== undefined
        ? (await previousMappedFileInfo(outputFilePath))?.postMappedHash
        : undefined
    if (
      previousPostMappedHash !== undefined &&
      previousPostMappedHash === postMappedHash
    ) {
      return skipped(outputFilePath, postMappedHash)
    }

    const parts = outputFilePath.split('/')
    result.fileInfo = { name, size, path }
    const written = await writeOutput(result, {
      outputTarget,
      dirPath: parts.slice(0, -1).join('/'),
      fileName: parts[parts.length - 1],
      modifiedBlob: file,
      mtime,
      preMappedHash,
      postMappedHash,
      uploader,
      signal,
    })
    if (!written) {
      // Retryable, and without the hashes that would skip it as unchanged.
      result.uploadErrors = [OUTPUT_DIRECTORY_ERROR]
      result.curationTime = performance.now() - startTime
      return result
    }
  }

  result.fileInfo = {
    name,
    size,
    path,
    mtime,
    preMappedHash,
    ...(postMappedHash !== undefined && { postMappedHash }),
  }
  result.curationTime = performance.now() - startTime
  return result
}
