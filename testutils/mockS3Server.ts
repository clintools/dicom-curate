/**
 * Local S3 stand-in: path-style ListObjectsV2, GetObject (with single byte
 * ranges), PutObject and multipart uploads, recording the access key ID that
 * signed each request.
 *
 * Reached through `endpoint` and `forcePathStyle: true`. Signatures are not
 * verified; only the `Credential=<AKID>/` scope of the SigV4 header is read.
 */
import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'

export type S3Op = 'list' | 'get' | 'put'

export type S3RequestRecord = {
  op: S3Op
  accessKeyId: string | undefined
  rejected: boolean
  /** The object key, for 'get' and 'put'. */
  key?: string
  /** A GetObject's `Range` header; absent for a whole-object GET. */
  range?: string
}

export type MockS3Server = {
  endpoint: string
  /** Objects per bucket; PutObject creates the bucket on first write. */
  buckets: Map<string, Map<string, Buffer>>
  /**
   * Objects served from files on disk, never held in memory: bucket -> key ->
   * path. Listed, without an ETag.
   */
  files: Map<string, Map<string, string>>
  /**
   * With `discardUploads`, what each completed upload sent, in place of the
   * object: hashed as it arrived, then dropped.
   */
  discarded: { bucket: string; key: string; size: number; etag: string }[]
  requests: S3RequestRecord[]
  /** Reject later `op` requests signed with this key. */
  revoke(accessKeyId: string, op: S3Op): void
  /**
   * Called on arrival, before the revocation check, so a test can switch
   * credentials or revoke a key at an exact request. Setting the record's
   * `rejected` rejects that one request as a revoked key would be.
   */
  onRequest?: (record: S3RequestRecord) => void
  close(): Promise<void>
}

const EXPIRED_TOKEN_XML =
  '<?xml version="1.0" encoding="UTF-8"?><Error><Code>ExpiredToken</Code><Message>The provided token has expired.</Message></Error>'

const LAST_MODIFIED = new Date('2026-01-01T00:00:00.000Z')

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function etagOf(body: Buffer): string {
  return `"${createHash('md5').update(body).digest('hex')}"`
}

function accessKeyIdOf(req: IncomingMessage): string | undefined {
  return /Credential=([^/]+)\//.exec(req.headers.authorization ?? '')?.[1]
}

/** A request body: its bytes, unless discarded, with its size and MD5. */
type Body = { bytes?: Buffer; size: number; md5: Buffer }

async function readBody(req: IncomingMessage, keep: boolean): Promise<Body> {
  const chunks: Buffer[] = []
  const md5 = createHash('md5')
  let size = 0
  for await (const chunk of req) {
    md5.update(chunk as Buffer)
    size += (chunk as Buffer).length
    if (keep) chunks.push(chunk as Buffer)
  }
  return {
    ...(keep && { bytes: Buffer.concat(chunks) }),
    size,
    md5: md5.digest(),
  }
}

export async function startMockS3Server({
  pageSize = 1000,
  discardUploads = false,
}: {
  /** Keys per ListObjectsV2 page, whatever `max-keys` the client sends. */
  pageSize?: number
  /**
   * Hash upload bodies as they arrive and keep only their size and ETag, in
   * `discarded`, so a large upload does not land in this process's memory.
   */
  discardUploads?: boolean
} = {}): Promise<MockS3Server> {
  const buckets = new Map<string, Map<string, Buffer>>()
  const files = new Map<string, Map<string, string>>()
  const discarded: MockS3Server['discarded'] = []
  const multipart = new Map<
    string,
    { bucket: string; key: string; parts: Map<number, Body> }
  >()
  let nextUploadId = 1
  const requests: S3RequestRecord[] = []
  const revoked = new Set<string>()

  function listPage(
    res: ServerResponse,
    bucket: string,
    url: URL,
    objects: Map<string, Buffer>,
  ) {
    const prefix = url.searchParams.get('prefix') ?? ''
    const start = Number(url.searchParams.get('continuation-token') ?? '0')
    const onDisk = files.get(bucket) ?? new Map<string, string>()
    const keys = [...new Set([...objects.keys(), ...onDisk.keys()])]
      .filter((k) => k.startsWith(prefix))
      .sort()
    const page = keys.slice(start, start + pageSize)
    const next = start + pageSize < keys.length ? start + pageSize : undefined

    const contents = page
      .map((key) => {
        const object = objects.get(key)
        // A file's ETag would need a read of it: listed without one.
        const etag = object ? `<ETag>${etagOf(object)}</ETag>` : ''
        const size = object?.length ?? statSync(onDisk.get(key)!).size
        return `<Contents><Key>${xmlEscape(key)}</Key><LastModified>${LAST_MODIFIED.toISOString()}</LastModified>${etag}<Size>${size}</Size><StorageClass>STANDARD</StorageClass></Contents>`
      })
      .join('')
    const body = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xmlEscape(bucket)}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${pageSize}</MaxKeys><IsTruncated>${next !== undefined}</IsTruncated>${contents}${next !== undefined ? `<NextContinuationToken>${next}</NextContinuationToken>` : ''}</ListBucketResult>`
    res.writeHead(200, { 'Content-Type': 'application/xml' })
    res.end(body)
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const [bucket = '', ...keyParts] = url.pathname
      .slice(1)
      .split('/')
      .map(decodeURIComponent)
    const key = keyParts.join('/')
    // Multipart requests (POST, and PUT with a part number) count as puts.
    const op: S3Op =
      req.method === 'PUT' || req.method === 'POST'
        ? 'put'
        : key === ''
          ? 'list'
          : 'get'
    const accessKeyId = accessKeyIdOf(req)

    const range = req.headers.range
    const record: S3RequestRecord = {
      op,
      accessKeyId,
      rejected: false,
      ...(op !== 'list' && { key }),
      ...(op === 'get' && range !== undefined && { range }),
    }
    requests.push(record)
    server.onRequest?.(record)

    // Drained before any reply so a rejected PutObject cannot stall its socket.
    const body = await readBody(req, !discardUploads || req.method === 'POST')

    if (record.rejected || revoked.has(`${accessKeyId}:${op}`)) {
      record.rejected = true
      res.writeHead(400, { 'Content-Type': 'application/xml' })
      res.end(EXPIRED_TOKEN_XML)
      return
    }

    const objects = buckets.get(bucket)
    if (op === 'put') {
      const uploadId = url.searchParams.get('uploadId')
      if (req.method === 'POST' && url.searchParams.has('uploads')) {
        const id = String(nextUploadId++)
        multipart.set(id, { bucket, key, parts: new Map() })
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${xmlEscape(bucket)}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        )
        return
      }
      const upload = uploadId ? multipart.get(uploadId) : undefined
      if (uploadId && !upload) {
        res.writeHead(404, { 'Content-Type': 'application/xml' })
        res.end(
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchUpload</Code></Error>',
        )
        return
      }
      if (upload && req.method === 'PUT') {
        upload.parts.set(Number(url.searchParams.get('partNumber')), body)
        res.writeHead(200, { ETag: `"${body.md5.toString('hex')}"` })
        res.end()
        return
      }
      if (upload && uploadId) {
        multipart.delete(uploadId)
        const parts = [...upload.parts.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, part]) => part)
        const etag = `"${createHash('md5')
          .update(Buffer.concat(parts.map((p) => p.md5)))
          .digest('hex')}-${parts.length}"`
        store(upload.bucket, upload.key, parts, etag)
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>${xmlEscape(bucket)}</Bucket><Key>${xmlEscape(key)}</Key><ETag>${xmlEscape(etag)}</ETag></CompleteMultipartUploadResult>`,
        )
        return
      }
      const etag = `"${body.md5.toString('hex')}"`
      store(bucket, key, [body], etag)
      res.writeHead(200, { ETag: etag })
      res.end()
      return
    }
    if (op === 'list') {
      listPage(res, bucket, url, objects ?? new Map())
      return
    }
    const filePath = files.get(bucket)?.get(key)
    if (filePath && !objects?.has(key)) {
      serveFile(req, res, filePath)
      return
    }
    const object = objects?.get(key)
    if (!object) {
      res.writeHead(404, { 'Content-Type': 'application/xml' })
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>',
      )
      return
    }
    const headers = {
      'Content-Type': 'application/octet-stream',
      ETag: etagOf(object),
      'Last-Modified': LAST_MODIFIED.toUTCString(),
    }
    const ifMatch = req.headers['if-match']
    if (ifMatch !== undefined && ifMatch !== headers.ETag) {
      res.writeHead(412, { 'Content-Type': 'application/xml' })
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold</Message></Error>',
      )
      return
    }
    // Single ranges only, as the SDK sends them: `bytes=start-end`.
    const ranged = range && /^bytes=(\d+)-(\d*)$/.exec(range)
    if (ranged) {
      const start = Number(ranged[1])
      const end = Math.min(
        ranged[2] === '' ? object.length - 1 : Number(ranged[2]),
        object.length - 1,
      )
      if (start >= object.length) {
        res.writeHead(416, { 'Content-Range': `bytes */${object.length}` })
        res.end()
        return
      }
      const slice = object.subarray(start, end + 1)
      res.writeHead(206, {
        ...headers,
        'Content-Length': slice.length,
        'Content-Range': `bytes ${start}-${end}/${object.length}`,
      })
      res.end(slice)
      return
    }
    res.writeHead(200, { ...headers, 'Content-Length': object.length })
    res.end(object)
  }

  function store(bucket: string, key: string, parts: Body[], etag: string) {
    if (discardUploads) {
      const size = parts.reduce((n, p) => n + p.size, 0)
      discarded.push({ bucket, key, size, etag })
      return
    }
    const target = buckets.get(bucket) ?? new Map<string, Buffer>()
    buckets.set(bucket, target)
    target.set(key, Buffer.concat(parts.map((p) => p.bytes ?? Buffer.alloc(0))))
  }

  const httpServer = createServer((req, res) => {
    handle(req, res).catch((error) => {
      res.writeHead(500)
      res.end(String(error))
    })
  })
  await new Promise<void>((resolve) =>
    httpServer.listen(0, '127.0.0.1', resolve),
  )
  const { port } = httpServer.address() as AddressInfo

  const server: MockS3Server = {
    endpoint: `http://127.0.0.1:${port}`,
    buckets,
    files,
    discarded,
    requests,
    revoke(accessKeyId, op) {
      revoked.add(`${accessKeyId}:${op}`)
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.closeAllConnections()
        httpServer.close((error) => (error ? reject(error) : resolve()))
      }),
  }
  return server
}

/** GetObject of an object on disk, streamed, honouring a single byte range. */
function serveFile(req: IncomingMessage, res: ServerResponse, path: string) {
  const { size } = statSync(path)
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Last-Modified': LAST_MODIFIED.toUTCString(),
  }
  const ranged =
    req.headers.range && /^bytes=(\d+)-(\d*)$/.exec(req.headers.range)
  let start = 0
  let end = size - 1
  if (ranged) {
    start = Number(ranged[1])
    end = Math.min(ranged[2] === '' ? size - 1 : Number(ranged[2]), size - 1)
    if (start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` })
      res.end()
      return
    }
    res.writeHead(206, {
      ...headers,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${size}`,
    })
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': size })
  }
  if (size === 0) {
    res.end()
    return
  }
  createReadStream(path, { start, end }).pipe(res)
}
