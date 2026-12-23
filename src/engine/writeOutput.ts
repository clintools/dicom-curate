import { readableStreamToAsyncIterable } from './blobUtil'
import createNestedDirectories from './createNestedDirectories'
import { fetchWithRetry } from './fetchWithRetry'
import { loadLibStorage } from './libStorage'
import { loadS3Client } from './s3Client'
import type { TOutputTarget } from './types'

/** Uploads through a custom uploader, consuming the stream exactly once. */
export type TUploadFn = (args: {
  key: string
  stream: ReadableStream<Uint8Array>
  size: number
  contentType?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}) => Promise<{ etag?: string }>

/** The fields of a file's result that writing it reads and sets. */
export type TWrittenResult = {
  outputFilePath?: string
  fileInfo?: { size: number }
  mappedBlob?: Blob
  outputUpload?: { url: string; status: number; etag?: string }
  uploadErrors?: string[]
}

export type TWriteOutputArgs = {
  outputTarget: TOutputTarget
  /** fileResult.outputFilePath, split into its directory and file name. */
  dirPath: string
  fileName: string
  modifiedBlob: Blob
  /** Of the source file, sent with the upload. */
  mtime?: string
  preMappedHash?: string
  postMappedHash?: string
  uploader?: TUploadFn
  signal?: AbortSignal
}

/**
 * Write a file to the output target at fileResult.outputFilePath, recording the
 * upload or its failure in fileResult. Without a target, keeps the file in
 * fileResult.mappedBlob. Returns false if the output directory could not be
 * created, when nothing was written.
 */
export async function writeOutput(
  fileResult: TWrittenResult,
  {
    outputTarget,
    dirPath,
    fileName,
    modifiedBlob,
    mtime,
    preMappedHash,
    postMappedHash,
    uploader,
    signal,
  }: TWriteOutputArgs,
): Promise<boolean> {
  const postMappedHashHeader = 'x-source-file-hash'

  // Check if outputTarget.directory is a FileSystemDirectoryHandle (browser) or string (Node.js)
  if (
    typeof outputTarget?.directory === 'object' &&
    'getFileHandle' in outputTarget.directory
  ) {
    const subDirectoryHandle = await createNestedDirectories(
      outputTarget.directory,
      dirPath,
    )
    if (subDirectoryHandle === false) {
      console.error(`Cannot create directory for ${dirPath}`)
    } else {
      const fileHandle = await subDirectoryHandle.getFileHandle(fileName, {
        create: true,
      })
      const writable = await fileHandle.createWritable()
      // Write via stream() rather than write(modifiedBlob): LazyCompositeBlob
      // keeps an empty native Blob body and exposes its bytes only through the
      // overridden stream(), which write(blob) bypasses (yielding 0-byte files).
      try {
        for await (const chunk of readableStreamToAsyncIterable(
          modifiedBlob.stream(),
        )) {
          await writable.write(chunk as unknown as Uint8Array<ArrayBuffer>)
        }
      } catch (error) {
        // A streamed source can fail mid-file: leave the file as it was.
        await writable.abort().catch(() => {})
        throw error
      }
      await writable.close()
    }
  } else if (typeof outputTarget?.directory === 'string') {
    // Node.js environment - use fs module to write file
    const fs = await import('fs').then((mod) => mod.promises)
    const path = await import('path')
    const root = path.resolve(outputTarget.directory)
    const fullDirPath = path.resolve(root, dirPath)
    // Contained by the platform's own rules, so a `..`, an absolute path or,
    // on Windows, a drive or backslash in a name cannot leave the root.
    const relative = path.relative(root, path.join(fullDirPath, fileName))
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      console.error('The output path leaves the output directory: not written')
      return false
    }

    try {
      await fs.mkdir(fullDirPath, { recursive: true })
    } catch (error) {
      console.error(`Cannot create directory for ${fullDirPath}:`, error)
      return false
    }

    const fullFilePath = path.join(fullDirPath, fileName)
    const { createWriteStream } = await import('node:fs')
    const { pipeline } = await import('node:stream/promises')
    const { Readable } = await import('node:stream')
    try {
      await pipeline(
        Readable.fromWeb(
          modifiedBlob.stream() as import('stream/web').ReadableStream,
        ),
        createWriteStream(fullFilePath),
      )
    } catch (error) {
      // A streamed source can fail mid-file: leave no partial file behind.
      await fs.rm(fullFilePath, { force: true })
      throw error
    }
  } else if (
    !outputTarget?.http &&
    !outputTarget?.s3 &&
    !outputTarget?.custom
  ) {
    // Only create mappedBlob when there is no output target at all (no
    // directory, no HTTP endpoint, no S3 bucket, no custom uploader). When
    // an upload target is present the blob has already been consumed and
    // keeping it around retains the full file content in memory for every
    // processed file, causing OOM crashes at scale.
    fileResult.mappedBlob = modifiedBlob
  }

  // If upload URL (bucket) is provided, perform an HTTP PUT upload to the server
  if (outputTarget?.http) {
    try {
      // Encode each part of the path, but not the slashes
      const key = fileResult
        .outputFilePath!.split('/')
        .map(encodeURIComponent)
        .join('/')

      // Combine the full upload URL by appending the bucket URL + optional prefix + file name (key)
      const uploadUrl = `${outputTarget.http.url}/${key}`

      // Create headers per helper described by the user
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': fileName,
        'X-File-Type': 'application/octet-stream',
        'X-File-Size': String(modifiedBlob.size),
        'X-Source-File-Size': String(fileResult.fileInfo?.size ?? ''),
        'X-Source-File-Modified-Time': mtime ?? '',
        'X-Source-File-Hash': preMappedHash ?? '',
      }

      if (outputTarget.http.headers) {
        Object.assign(headers, outputTarget.http.headers)
      }

      if (postMappedHashHeader && postMappedHash)
        headers[postMappedHashHeader] = postMappedHash

      const resp = await fetchWithRetry(uploadUrl, {
        method: 'PUT',
        headers,
        body: modifiedBlob,
      })

      if (!resp.ok) {
        console.error(
          `Upload failed for ${uploadUrl}: ${resp.status} ${resp.statusText}`,
        )
        fileResult.uploadErrors = fileResult.uploadErrors ?? []
        fileResult.uploadErrors.push(
          `Upload failed: ${resp.status} ${resp.statusText}`,
        )
      } else {
        // attach upload info if available
        const etag = resp.headers.get('etag') ?? undefined
        fileResult.outputUpload = fileResult.outputUpload ?? {
          url: uploadUrl,
          status: resp.status,
          etag,
        }
      }
    } catch (e) {
      console.error('Upload error', e)
      fileResult.uploadErrors = fileResult.uploadErrors ?? []
      fileResult.uploadErrors.push(
        `Upload error: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
  } else if (outputTarget?.s3) {
    // Dynamically import AWS SDK S3 client and lib-storage Upload helper
    const s3 = await loadS3Client()
    const libStorage = await loadLibStorage()

    const client = new s3.S3Client({
      region: outputTarget.s3.region,
      credentials: outputTarget.s3.credentials,
      endpoint: outputTarget.s3.endpoint,
      forcePathStyle: outputTarget.s3.forcePathStyle,
    })

    try {
      const prefix = outputTarget.s3.prefix
        ? outputTarget.s3.prefix.endsWith('/')
          ? outputTarget.s3.prefix
          : outputTarget.s3.prefix + '/'
        : ''
      const key = prefix + fileResult.outputFilePath!

      // Always route through lib-storage. When `uploadPartSize` is set,
      // bodies larger than that value are uploaded via multipart and S3
      // assigns a composite `<md5>-<N>` ETag; smaller bodies go through
      // a single PutObject internally and get a plain-MD5 ETag. When
      // `uploadPartSize` is undefined, we pass MAX_SAFE_INTEGER so every
      // body fits in "one part" and lib-storage always falls back to a
      // single PutObject — behaviourally identical to sending
      // `PutObjectCommand` directly, but keeps the upload path uniform.
      const partSize = outputTarget.s3.uploadPartSize ?? Number.MAX_SAFE_INTEGER

      const upload = new libStorage.Upload({
        client,
        params: {
          Bucket: outputTarget.s3.bucketName,
          Key: key,
          Body: modifiedBlob.stream(),
          ContentLength: modifiedBlob.size,
          ContentType: 'application/octet-stream',
          Metadata: {
            'source-file-size': String(fileResult.fileInfo?.size ?? ''),
            'source-file-modified-time': mtime ?? '',
            'source-file-hash': preMappedHash ?? '',
            ...(postMappedHash
              ? { 'source-file-post-mapped-hash': postMappedHash }
              : {}),
          },
        },
        partSize,
      })
      const uploadResponse = await upload.done()

      const uploadUrl = `s3://${outputTarget.s3.bucketName}/${key}`
      // attach upload info
      fileResult.outputUpload = {
        url: uploadUrl,
        status: 200,
        etag: uploadResponse.ETag ?? undefined,
      }
    } catch (e) {
      console.error('S3 Upload error', e)
      fileResult.uploadErrors = fileResult.uploadErrors ?? []
      fileResult.uploadErrors.push(
        `S3 Upload error: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
  } else if (outputTarget?.custom && !uploader) {
    throw new Error(
      'outputTarget.custom is set but no uploader was provided to curateOne',
    )
  } else if (outputTarget?.custom && uploader) {
    try {
      const key = fileResult
        .outputFilePath!.split('/')
        .map(encodeURIComponent)
        .join('/')

      const headers: Record<string, string> = {
        'Content-Type': modifiedBlob.type || 'application/octet-stream',
        'X-File-Name': fileName,
        'X-File-Size': String(modifiedBlob.size),
        'X-Source-File-Size': String(fileResult.fileInfo?.size ?? ''),
        'X-Source-File-Modified-Time': mtime ?? '',
        'x-source-file-hash': preMappedHash ?? '',
      }
      if (postMappedHash)
        headers['x-source-file-post-mapped-hash'] = postMappedHash

      const result = await uploader({
        key,
        stream: modifiedBlob.stream() as ReadableStream<Uint8Array>,
        size: modifiedBlob.size,
        contentType: modifiedBlob.type || 'application/octet-stream',
        headers,
        signal,
      })

      fileResult.outputUpload = {
        url: key,
        status: 200,
        etag: result.etag,
      }
    } catch (e) {
      console.error('Custom upload error', e)
      fileResult.uploadErrors = fileResult.uploadErrors ?? []
      fileResult.uploadErrors.push(
        `Custom upload error: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
  }

  return true
}
