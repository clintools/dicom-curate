import { readableStreamToAsyncIterable } from './blobUtil'
import { hashStream } from './hash'
import type { TFileInfo, THashMethod } from './types'

/**
 * Whether an input file is unchanged since the run that recorded
 * previousSourceFileInfo: by hash when one was recorded, otherwise by size and
 * mtime. Returns the hash it computed, if any.
 */
export async function checkUnchangedSource({
  file,
  fileInfo,
  mtime,
  previousSourceFileInfo,
  hashMethod,
  hashPartSize,
}: {
  file: Blob
  fileInfo: TFileInfo
  mtime?: string
  previousSourceFileInfo?: {
    size?: number
    mtime?: string
    preMappedHash?: string
  }
  hashMethod?: THashMethod
  hashPartSize?: number
}): Promise<{ canSkip: boolean; preMappedHash?: string }> {
  let preMappedHash: string | undefined

  let canSkip = false

  if (previousSourceFileInfo?.preMappedHash !== undefined) {
    try {
      // choose hashing algorithm: default to md5 for S3 ETag compatibility
      preMappedHash = await hashStream(
        file.stream() as unknown as AsyncIterable<Uint8Array>,
        hashMethod ?? 'md5',
        hashPartSize,
      )
    } catch (e) {
      console.warn(`Failed to compute preMappedHash for ${fileInfo.name}`, e)
    }

    if (preMappedHash !== undefined) {
      canSkip = previousSourceFileInfo.preMappedHash === preMappedHash
    }
  }

  if (!canSkip) {
    // basic: only size+mtime
    if (
      previousSourceFileInfo?.size !== undefined &&
      previousSourceFileInfo?.mtime !== undefined
    ) {
      canSkip =
        previousSourceFileInfo.size === fileInfo.size &&
        previousSourceFileInfo.mtime === mtime
    }
  }

  return { canSkip, preMappedHash }
}

/** Hash an input file, or return undefined with a warning if that fails. */
export async function hashSourceFile(
  file: Blob,
  fileName: string,
  hashMethod?: THashMethod,
  hashPartSize?: number,
): Promise<string | undefined> {
  try {
    // choose hashing algorithm: default to md5 for S3 ETag compatibility
    return await hashStream(
      readableStreamToAsyncIterable(file.stream()),
      hashMethod ?? 'md5',
      hashPartSize,
    )
  } catch (e) {
    console.warn(`Failed to compute preMappedHash for ${fileName}`, e)
    return undefined
  }
}
