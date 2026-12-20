// Types of the transfer engine: what it reads, where it writes and how it
// checks for unchanged files. Nothing here may depend on DICOM.

export type TFileInfoIndex = Record<
  // Original file path/name
  // For postMappedHash, we also look up by output file path/name
  string,
  {
    size?: number
    mtime?: string
    preMappedHash?: string
    postMappedHash?: string
  }
>

/**
 * A file named by the `fileInfo.path` and `name` a full scan reports for it.
 * As `inputPaths`, only these are scanned, filtered and indexed as in a full
 * scan. An unreadable entry is a scan error; an empty list or an unlistable
 * root fails the run.
 */
export type TInputPath = { path: string; name: string }

export type THashMethod =
  | 'crc64'
  | 'crc32'
  | 'sha256'
  | 'md5'
  // Matches S3 ETag format: plain MD5 for single-part uploads, composite
  // md5(concat(md5(part1)...md5(partN)))-N for multipart uploads.
  // Uses hashPartSize to determine the part boundary (defaults to 5 MB).
  // The multipart ETag algorithm is undocumented by AWS but empirically
  // stable since ~2006 for SSE-S3 (AES256) encrypted objects.
  | 'aws-s3-etag-2025'

// Function that provides HTTP headers
// Useful when headers contain authorization tokens that may expire
// and curateMany() is long-running
export type THTTPHeaderProvider = () =>
  | Promise<Record<string, string>>
  | Record<string, string>

export type THTTPOptions = {
  // Target URL for upload - target file path is appended to this base URL
  url: string
  // Additional headers to include in HTTP requests
  headers?: Record<string, string> | THTTPHeaderProvider
}

export type TS3Credentials = {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  // Lets the engine reuse provider credentials until 5 minutes before this.
  expiration?: Date
}

// Called on the main thread whenever credentials are needed. Without an
// `expiration` on what it returns, it is called for every file, so it should
// cache.
export type TS3CredentialProvider = () =>
  | Promise<TS3Credentials>
  | TS3Credentials

export type TS3BucketOptions = {
  bucketName: string
  region?: string
  // Optional prefix to prepend to all uploaded object keys
  prefix?: string
  // Optional additional metadata to include with each uploaded object
  metadata?: Record<string, string>
  // Optional AWS credentials - if not provided, will use default SDK credentials resolution.
  // Read at every request, so changing a static object in place also takes effect.
  credentials?: TS3Credentials | TS3CredentialProvider
  // Optional S3 endpoint, commonly used for S3-compatible storage services
  endpoint?: string
  // If true, will use path-style addressing for S3 objects
  forcePathStyle?: boolean
  /**
   * Part size in bytes for multipart uploads. When set, the library
   * routes uploads through `@aws-sdk/lib-storage`'s `Upload` helper:
   *   - Bodies <= uploadPartSize: single PUT, S3 returns a plain MD5 ETag.
   *   - Bodies  > uploadPartSize: multipart, S3 returns a composite
   *     `<md5>-<N>` ETag.
   *
   * This matches the ETag convention produced by any S3 client that uses
   * lib-storage at the same `partSize`, making cross-bucket
   * "equal bytes ⇒ equal ETag" comparisons well-defined.
   *
   * When unset (or undefined), uploads use a plain `PutObject` regardless
   * of body size. S3 always returns a plain MD5 ETag in that case.
   *
   * Invalid part sizes are rejected by S3 at upload time; the error
   * surfaces via `uploadErrors` like any other S3 failure.
   */
  uploadPartSize?: number
}

/**
 * Interface for a user-supplied custom uploader. Receives a ReadableStream so
 * the implementation can perform chunked / resumable uploads without the
 * library dictating a specific server API.
 */
export interface TCustomUploader {
  upload(args: {
    /** Output path relative to the root (URL-encoded path segments). */
    key: string
    /** Stream of the mapped DICOM file bytes. Consume exactly once. */
    stream: ReadableStream<Uint8Array>
    /** Total byte length of the file. */
    size: number
    contentType?: string
    /** Derived metadata headers (X-File-*, x-source-file-hash, etc.). */
    headers?: Record<string, string>
    signal?: AbortSignal
  }): Promise<{ etag?: string } & Record<string, unknown>>
}

/** Output target for curation -- at most one of http, directory, s3, or custom. */
export type TOutputTarget = {
  http?: THTTPOptions
  directory?: FileSystemDirectoryHandle | string
  s3?: TS3BucketOptions
  /** Tells the worker to proxy uploads to the main thread, because a custom uploader was requested. */
  custom?: boolean
}

export type TFileInfo = {
  path: string
  name: string
  size: number
  mtime?: string
  preMappedHash?: string
  postMappedHash?: string
} & (
  | { kind: 'handle'; fileHandle: FileSystemFileHandle }
  | { kind: 'blob'; blob: Blob }
  | { kind: 'path'; fullPath: string }
  | {
      kind: 'http'
      url: string
      headers?: Record<string, string> | THTTPHeaderProvider
    }
  | {
      kind: 's3'
      // Absent on files queued by the scan; curateMany sets it at dispatch.
      bucketOptions?: TS3BucketOptions
      objectKey: string
    }
)

/**
 * A listed input (`TInputPath`) that could not be resolved to a file, so has
 * no handle, path or key to carry. Only ever reported as a scan error.
 */
export type TUnlocatedFileInfo = {
  path: string
  name: string
  size: number
  kind: 'unlocated'
}

// Prefixes an output path in fileInfoIndex. Used by the pool and the workers.
export const OUTPUT_FILE_PREFIX = 'output#'
