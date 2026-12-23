import { LazyFileBlob, LazyStreamBlob } from './blobUtil'
import { loadS3Client } from './s3Client'
import type { TFileInfo } from './types'

/** Whether this runs in Node rather than a browser. */
export function isNode(): boolean {
  return typeof process !== 'undefined' && !!process.versions?.node
}

/**
 * Open an input file as a Blob, with its modification time when the source
 * gives one. Path inputs are streamed on demand. S3 and HTTP inputs are read
 * whole, unless `stream` is set: then each read of the Blob streams a new
 * GET, so the file is never resident whole. DICOM curation reads its file
 * three times, so it keeps the one download.
 *
 * Every GET after the first must return the version the first saw (S3
 * IfMatch; HTTP If-Match or If-Unmodified-Since), so a file replaced mid-run
 * fails rather than being hashed from one version and written from another.
 * HTTP inputs stream only in Node: a browser cannot ask for an uncompressed
 * response, nor always see whether one was compressed, so the size the first
 * GET gives may not be the size of the bytes a stream yields.
 *
 * A streamed S3 file holds its client, and so its sockets, until `dispose`,
 * which the caller runs once it is done with the file.
 */
export async function readInputFile(
  fileInfo: TFileInfo,
  { stream = false }: { stream?: boolean } = {},
): Promise<{ file: Blob; mtime?: string; dispose?: () => void }> {
  let mtime: string | undefined

  if (
    stream &&
    (fileInfo.kind === 's3' || (fileInfo.kind === 'http' && isNode()))
  ) {
    const streamed =
      fileInfo.kind === 's3'
        ? await streamS3Object(fileInfo)
        : await streamHttpFile(fileInfo)
    if (streamed) return streamed
  }

  // 1) Read the file (from handle or blob)
  let file: Blob
  if (fileInfo.kind === 'blob') {
    file = fileInfo.blob
  } else if (fileInfo.kind === 'path') {
    // Node.js environment — stat the file for size/mtime, then wrap it in a
    // LazyFileBlob so the contents are streamed on demand rather than loaded
    // into memory up-front.
    const { stat } = await import('node:fs').then((m) => m.promises)
    const fileStats = await stat(fileInfo.fullPath)
    mtime = new Date(fileStats.mtimeMs).toISOString()
    file = new LazyFileBlob(fileInfo.fullPath, 0, fileStats.size)
  } else if (fileInfo.kind === 'http') {
    const headers: Record<string, string> = {}
    if (fileInfo.headers) {
      Object.assign(headers, fileInfo.headers)
    }
    const resp = await fetch(fileInfo.url, { headers })
    if (!resp.ok) {
      throw new Error(
        `Failed to fetch ${fileInfo.url}: ${resp.status} ${resp.statusText}`,
      )
    }
    file = await resp.blob()

    const lastModifiedHeader = resp.headers.get('last-modified')
    if (lastModifiedHeader) {
      mtime = new Date(lastModifiedHeader).toISOString()
    }
  } else if (fileInfo.kind === 's3') {
    const { bucketOptions } = fileInfo
    if (!bucketOptions) {
      throw new Error(`No bucketOptions for S3 object ${fileInfo.objectKey}`)
    }
    // Dynamically import AWS SDK S3 client
    const s3 = await loadS3Client()

    const client = new s3.S3Client({
      region: bucketOptions.region,
      credentials: bucketOptions.credentials,
      endpoint: bucketOptions.endpoint,
      forcePathStyle: bucketOptions.forcePathStyle,
    })
    // Destroyed once the object is read whole, so its sockets close.
    try {
      const fetchResponse = await client.send(
        new s3.GetObjectCommand({
          Bucket: bucketOptions.bucketName,
          Key: fileInfo.objectKey,
        }),
      )

      if (!fetchResponse.Body) {
        throw new Error(
          `Failed to fetch s3://${bucketOptions.bucketName}/${fileInfo.objectKey}: No data returned`,
        )
      }

      // Convert the response Body (a stream) into a Blob
      // The data type of Body is rather complex.
      const streamToBlob = async (
        stream: AsyncIterable<any>,
      ): Promise<Blob> => {
        const chunks: Uint8Array[] = []

        for await (const chunk of stream as AsyncIterable<any>) {
          let u8: Uint8Array

          if (typeof chunk === 'string') {
            u8 = new TextEncoder().encode(chunk)
          } else if (chunk instanceof ArrayBuffer) {
            u8 = new Uint8Array(chunk)
          } else if (ArrayBuffer.isView(chunk)) {
            const view = chunk as ArrayBufferView
            u8 = new Uint8Array(
              view.buffer,
              (view as any).byteOffset ?? 0,
              view.byteLength,
            )
          } else {
            // Fallback - attempt to convert to Uint8Array
            try {
              u8 = new Uint8Array(chunk)
            } catch (e) {
              // If conversion fails, skip this chunk
              continue
            }
          }

          chunks.push(u8)
        }

        return new Blob(chunks as any, { type: 'application/octet-stream' })
      }

      file = await streamToBlob(fetchResponse.Body as any)

      const lastModified = fetchResponse.LastModified
      if (lastModified) {
        mtime = new Date(lastModified).toISOString()
      }
    } finally {
      client.destroy()
    }
  } else {
    file = await fileInfo.fileHandle.getFile()
  }

  // 2) extract mtime if available
  if (!mtime) {
    try {
      const maybeFile = file as File
      if (maybeFile && typeof (maybeFile as any).lastModified === 'number') {
        mtime = new Date((maybeFile as any).lastModified).toISOString()
      }
    } catch (e) {
      // ignore
    }
  }

  return { file, mtime }
}

type TStreamed = { file: Blob; mtime?: string; dispose?: () => void }

/**
 * An S3 object as a LazyStreamBlob. Its size and modification time come
 * from a GET of its first byte: a GET rather than HeadObject, which a
 * bucket's CORS rule may not allow.
 */
async function streamS3Object(
  fileInfo: Extract<TFileInfo, { kind: 's3' }>,
): Promise<TStreamed | undefined> {
  const { bucketOptions, objectKey } = fileInfo
  if (!bucketOptions) {
    throw new Error(`No bucketOptions for S3 object ${objectKey}`)
  }
  // An empty object has no first byte to range over.
  if (fileInfo.size <= 0) return undefined

  const s3 = await loadS3Client()
  const client = new s3.S3Client({
    region: bucketOptions.region,
    credentials: bucketOptions.credentials,
    endpoint: bucketOptions.endpoint,
    forcePathStyle: bucketOptions.forcePathStyle,
  })
  const get = (range?: string, ifMatch?: string) =>
    client.send(
      new s3.GetObjectCommand({
        Bucket: bucketOptions.bucketName,
        Key: objectKey,
        Range: range,
        IfMatch: ifMatch,
      }),
    )

  let head: Awaited<ReturnType<typeof get>>
  try {
    head = await get('bytes=0-0')
    await head.Body?.transformToByteArray()
  } catch (error) {
    client.destroy()
    throw error
  }
  const total = /\/(\d+)$/.exec(head.ContentRange ?? '')?.[1]
  const size = total !== undefined ? Number(total) : fileInfo.size
  const mtime = head.LastModified
    ? new Date(head.LastModified).toISOString()
    : undefined

  const file = new LazyStreamBlob(async () => {
    // Pinned to the version the first GET saw: a 412 fails the file.
    const response = await get(undefined, head.ETag)
    if (!response.Body) {
      throw new Error(
        `Failed to fetch s3://${bucketOptions.bucketName}/${objectKey}: No data returned`,
      )
    }
    return response.Body.transformToWebStream() as ReadableStream<Uint8Array>
  }, size)
  return { file, mtime, dispose: () => client.destroy() }
}

/**
 * An HTTP file as a LazyStreamBlob, sized by the Content-Length of a first
 * GET whose body is discarded. Asks for the bytes uncompressed. Undefined
 * when the server sends no length, or compresses anyway: the file is then
 * read whole.
 */
async function streamHttpFile(
  fileInfo: Extract<TFileInfo, { kind: 'http' }>,
): Promise<TStreamed | undefined> {
  const headers: Record<string, string> = {}
  if (fileInfo.headers) Object.assign(headers, fileInfo.headers)
  if (
    !Object.keys(headers).some((h) => h.toLowerCase() === 'accept-encoding')
  ) {
    headers['Accept-Encoding'] = 'identity'
  }

  const get = async (extraHeaders: Record<string, string> = {}) => {
    const resp = await fetch(fileInfo.url, {
      headers: { ...headers, ...extraHeaders },
    })
    if (!resp.ok) {
      await resp.body?.cancel()
      throw new Error(
        `Failed to fetch ${fileInfo.url}: ${resp.status} ${resp.statusText}`,
      )
    }
    return resp
  }

  const first = await get()
  const length = first.headers.get('content-length')
  const encoding = first.headers.get('content-encoding')
  if (
    length === null ||
    !first.body ||
    (encoding !== null && encoding.toLowerCase() !== 'identity')
  ) {
    await first.body?.cancel()
    return undefined
  }
  await first.body.cancel()
  const lastModified = first.headers.get('last-modified')
  const etag = first.headers.get('etag')
  // If-Match takes only a strong ETag.
  const pinned: Record<string, string> =
    etag && !etag.startsWith('W/')
      ? { 'If-Match': etag }
      : lastModified
        ? { 'If-Unmodified-Since': lastModified }
        : {}

  const file = new LazyStreamBlob(async () => {
    const resp = await get(pinned)
    if (!resp.body) throw new Error(`Failed to fetch ${fileInfo.url}: no body`)
    return resp.body
  }, Number(length))
  return {
    file,
    mtime: lastModified ? new Date(lastModified).toISOString() : undefined,
  }
}
