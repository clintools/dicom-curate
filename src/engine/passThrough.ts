import { isNode, readInputFile } from './readInput'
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
 * Error for a file whose target path rule threw, or gave no path inside the
 * output root. Fixed text: errors reach the server-bound log, which must not
 * carry input paths.
 */
export const TARGET_PATH_RULE_ERROR =
  'The target path rule threw or gave no path inside the output: file not written'

/**
 * Upload error for a file whose output directory could not be created, or
 * whose output path would leave it (see writeOutput). Fixed text, as for
 * TARGET_PATH_RULE_ERROR.
 */
export const OUTPUT_DIRECTORY_ERROR =
  'Could not create the output directory, or the output path leaves it: file not written'

/**
 * The input path of a file as a target path rule sees it. A scanned file keeps
 * its directory and name; an S3 key, or the path of an HTTP URL, is split at
 * its last `/`.
 */
export function targetPathInput(fileInfo: TFileInfo): TTargetPathInput {
  let fullPath: string
  if (fileInfo.kind === 's3') {
    fullPath = fileInfo.objectKey
  } else if (fileInfo.kind === 'http') {
    fullPath = urlPath(fileInfo.url)
  } else {
    return { path: fileInfo.path, name: fileInfo.name }
  }
  const slash = fullPath.lastIndexOf('/')
  return {
    path: fullPath.slice(0, slash === -1 ? 0 : slash).replace(/^\/+/, ''),
    name: fullPath.slice(slash + 1),
  }
}

/**
 * The decoded path of a URL, without its scheme, host, query or fragment: what
 * transform globs and target path rules see of an HTTP input.
 */
export function urlPath(url: string): string {
  let pathname: string
  try {
    pathname = new URL(url).pathname
  } catch {
    return url
  }
  return pathname
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
    .join('/')
}

/**
 * A target path made relative to the output root, or undefined if it would
 * leave the root or names no file: it has a `.` or `..` segment, or ends in
 * `/`. Empty segments are dropped, so a leading `/` (as `{path}/{name}` gives
 * for a file at the input root) stays under the root. A directory output also
 * checks the path it resolves to, by its platform's rules (see writeOutput).
 */
export function safeTargetPath(targetPath: string): string | undefined {
  if (targetPath.endsWith('/')) return undefined
  const segments = targetPath.split('/').filter((segment) => segment !== '')
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === '.' || segment === '..')
  ) {
    return undefined
  }
  return segments.join('/')
}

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
export async function passThroughFile(
  args: TPassThroughArgs,
): Promise<TPassthroughResults> {
  const startTime = performance.now()
  const { fileInfo, outputTarget, write } = args
  // Streamed, so a pass-through file is never resident whole, except:
  // - to an HTTP output in a browser. Its fetch sends a Blob's own bytes, not
  //   its stream(), so a lazy Blob would upload empty; and a browser can
  //   rarely stream a request body (not over HTTP/1.1).
  // - when a written file has no output, so is returned as mappedBlob: a
  //   lazy Blob would cross postMessage empty.
  const hasOutput = Boolean(
    outputTarget?.directory ||
      outputTarget?.http ||
      outputTarget?.s3 ||
      outputTarget?.custom,
  )
  const opened = await readInputFile(fileInfo, {
    stream: (hasOutput || !write) && !(outputTarget?.http && !isNode()),
  })

  try {
    return await copyOpenedFile(args, opened, startTime)
  } finally {
    // Closes a streamed S3 file's client and its sockets.
    opened.dispose?.()
  }
}

async function copyOpenedFile(
  {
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
  }: TPassThroughArgs,
  { file, mtime }: { file: Blob; mtime?: string },
  startTime: number,
): Promise<TPassthroughResults> {
  const { name, size, path } = fileInfo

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
    const target = targetPath(targetPathInput(fileInfo))
    if (typeof target === 'string') outputFilePath = safeTargetPath(target)
  } catch (error) {
    console.warn('[dicom-curate] The target path rule threw:', error)
  }
  if (outputFilePath === undefined) {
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
