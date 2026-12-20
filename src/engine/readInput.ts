import { LazyFileBlob } from './blobUtil'
import { loadS3Client } from './s3Client'
import type { TFileInfo } from './types'

/**
 * Open an input file as a Blob, with its modification time when the source
 * gives one. Path inputs are streamed on demand; S3 and HTTP inputs are read
 * whole.
 */
export async function readInputFile(
  fileInfo: TFileInfo,
): Promise<{ file: Blob; mtime?: string }> {
  let mtime: string | undefined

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
    const streamToBlob = async (stream: AsyncIterable<any>): Promise<Blob> => {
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
