import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  type MockS3Server,
  startMockS3Server,
} from '../../testutils/mockS3Server'
import {
  OUTPUT_DIRECTORY_ERROR,
  passThroughFile,
  safeTargetPath,
  TARGET_PATH_RULE_ERROR,
  type TPassThroughArgs,
  targetPathFunction,
  targetPathInput,
} from './passThrough'
import type { TFileInfo } from './types'

const BYTES = Buffer.from('not a DICOM file, copied byte for byte')

describe('targetPathFunction', () => {
  it('keeps the input path by default', () => {
    expect(targetPathFunction(undefined)({ path: 'a/b', name: 'c.txt' })).toBe(
      'a/b/c.txt',
    )
  })

  it('fills a template', () => {
    const rule = targetPathFunction({ template: 'out/{name}/{path}/{name}' })
    expect(rule({ path: 'a', name: 'c.txt' })).toBe('out/c.txt/a/c.txt')
  })

  it('runs a factory whose rule calls a helper defined beside it', () => {
    const factory = () => {
      const extension = (name: string) => name.split('.').pop()
      return (file: { path: string; name: string }) =>
        `${extension(file.name)}/${file.name}`
    }
    const rule = targetPathFunction({ factorySource: factory.toString() })
    expect(rule({ path: 'a', name: 'c.txt' })).toBe('txt/c.txt')
  })

  it('runs a factory given as source text', () => {
    const rule = targetPathFunction({
      factorySource:
        '() => { function upper(s) { return s.toUpperCase() } return (f) => upper(f.name) }',
    })
    expect(rule({ path: '', name: 'c.txt' })).toBe('C.TXT')
  })

  it('rejects a factory that returns no function', () => {
    expect(() => targetPathFunction({ factorySource: '() => 42' })).toThrow(
      'must return a function',
    )
  })
})

describe('safeTargetPath', () => {
  it('keeps a relative path', () => {
    expect(safeTargetPath('a/b/c.txt')).toBe('a/b/c.txt')
  })

  it('keeps names a POSIX path or S3 key allows', () => {
    expect(safeTargetPath('logs/2026-01-01T10:00:00.json')).toBe(
      'logs/2026-01-01T10:00:00.json',
    )
    expect(safeTargetPath('a/b\\c.txt')).toBe('a/b\\c.txt')
  })

  it('keeps a leading or doubled slash under the root', () => {
    expect(safeTargetPath('/c.txt')).toBe('c.txt')
    expect(safeTargetPath('/etc//cron.d/job')).toBe('etc/cron.d/job')
  })

  it.each([
    'a/../../b.txt',
    '..',
    './c.txt',
    'a/b/',
    '',
    '/',
  ])('rejects %j', (target) => {
    expect(safeTargetPath(target)).toBeUndefined()
  })
})

describe('targetPathInput', () => {
  it('keeps a scanned file its directory and name', () => {
    expect(
      targetPathInput({
        path: 'root/sub',
        name: 'a.txt',
        size: 1,
        kind: 'path',
        fullPath: '/x/root/sub/a.txt',
      }),
    ).toEqual({ path: 'root/sub', name: 'a.txt' })
  })

  it('splits an S3 key', () => {
    const key = 'input/sub/notes.txt'
    expect(
      targetPathInput({
        path: key,
        name: key,
        size: 1,
        kind: 's3',
        objectKey: key,
      }),
    ).toEqual({ path: 'input/sub', name: 'notes.txt' })
    expect(
      targetPathInput({
        path: 'n.txt',
        name: 'n.txt',
        size: 1,
        kind: 's3',
        objectKey: 'n.txt',
      }),
    ).toEqual({ path: '', name: 'n.txt' })
  })

  it("splits an HTTP URL's decoded path", () => {
    const url = 'https://example.com/data/my%20notes.txt?sig=1'
    expect(
      targetPathInput({ path: url, name: url, size: -1, kind: 'http', url }),
    ).toEqual({ path: 'data', name: 'my notes.txt' })
  })
})

describe('passThroughFile', () => {
  let root: string
  let inputDir: string
  let outputDir: string
  let fileInfo: TFileInfo

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pass-through-'))
    inputDir = join(root, 'in')
    outputDir = join(root, 'out')
    rmSync(inputDir, { recursive: true, force: true })
    mkdirSync(join(inputDir, 'sub'), { recursive: true })
    const fullPath = join(inputDir, 'sub', 'notes.txt')
    writeFileSync(fullPath, BYTES)
    fileInfo = {
      path: 'sub',
      name: 'notes.txt',
      size: BYTES.length,
      kind: 'path',
      fullPath,
    }
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  function run(overrides: Partial<TPassThroughArgs> = {}) {
    return passThroughFile({
      fileInfo,
      outputTarget: { directory: outputDir },
      write: true,
      targetPath: targetPathFunction(undefined),
      ...overrides,
    })
  }

  it('copies the file unchanged to its target path', async () => {
    const result = await run()
    expect(readFileSync(join(outputDir, 'sub', 'notes.txt'))).toEqual(BYTES)
    expect(result).toEqual({
      transform: 'passthrough',
      outputFilePath: 'sub/notes.txt',
      anomalies: [],
      errors: [],
      mappingRequired: true,
      fileInfo: {
        name: 'notes.txt',
        size: BYTES.length,
        path: 'sub',
        mtime: expect.any(String),
        preMappedHash: expect.any(String),
        postMappedHash: expect.any(String),
      },
      curationTime: expect.any(Number),
    })
    // Same bytes, same hash.
    expect(result.fileInfo?.postMappedHash).toBe(result.fileInfo?.preMappedHash)
  })

  it('has no DICOM fields', async () => {
    const result = await run()
    for (const field of ['sourceInstanceUID', 'mappings', 'quarantine']) {
      expect(result).not.toHaveProperty(field)
    }
  })

  it('writes to the path the rule gives', async () => {
    await run({ targetPath: targetPathFunction({ template: 'x/{name}' }) })
    expect(readFileSync(join(outputDir, 'x', 'notes.txt'))).toEqual(BYTES)
  })

  it.each([
    ['../escaped.txt'],
    ['/abs/../../escaped.txt'],
  ])('writes nothing outside the output for %j', async (template) => {
    const result = await run({ targetPath: targetPathFunction({ template }) })
    expect(result.errors).toEqual([TARGET_PATH_RULE_ERROR])
    expect(result).not.toHaveProperty('outputFilePath')
    expect(() => readFileSync(join(root, 'escaped.txt'))).toThrow()
  })

  it('writes a file whose name has a colon', async () => {
    const result = await run({
      targetPath: targetPathFunction({ template: 'logs/10:00.txt' }),
    })
    expect(result.errors).toEqual([])
    expect(readFileSync(join(outputDir, 'logs', '10:00.txt'))).toEqual(BYTES)
  })

  it('writes a file at the input root under the output', async () => {
    fileInfo = { ...fileInfo, path: '' }
    const result = await run()
    expect(result.outputFilePath).toBe('notes.txt')
    expect(readFileSync(join(outputDir, 'notes.txt'))).toEqual(BYTES)
  })

  it('fails the file, without its path, when the rule throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await run({
      targetPath: () => {
        throw new Error('no rule for sub/notes.txt')
      },
    })
    warn.mockRestore()
    expect(result.errors).toEqual([TARGET_PATH_RULE_ERROR])
    expect(result.errors.join()).not.toContain('notes')
    expect(result).not.toHaveProperty('outputFilePath')
    // No hashes, which copied into fileInfoIndex would skip it next time.
    expect(result.fileInfo).toEqual({
      name: 'notes.txt',
      size: BYTES.length,
      path: 'sub',
    })
  })

  it('fails the file when the rule returns no path', async () => {
    const result = await run({ targetPath: () => '' })
    expect(result.errors).toEqual([TARGET_PATH_RULE_ERROR])
  })

  it('skips a source unchanged by size and mtime', async () => {
    const first = await run()
    rmSync(outputDir, { recursive: true, force: true })
    const second = await run({
      previousSourceFileInfo: {
        size: BYTES.length,
        mtime: first.fileInfo?.mtime,
      },
    })
    expect(second.mappingRequired).toBe(false)
    expect(second).not.toHaveProperty('outputFilePath')
    expect(() => readFileSync(join(outputDir, 'sub', 'notes.txt'))).toThrow()
  })

  it('skips a source unchanged by hash', async () => {
    const first = await run()
    const second = await run({
      previousSourceFileInfo: { preMappedHash: first.fileInfo?.preMappedHash },
    })
    expect(second.mappingRequired).toBe(false)
  })

  it('skips an output unchanged at its target path', async () => {
    const first = await run()
    rmSync(outputDir, { recursive: true, force: true })
    const lookups: string[] = []
    const second = await run({
      previousMappedFileInfo: async (outputFilePath) => {
        lookups.push(outputFilePath)
        return { postMappedHash: first.fileInfo?.postMappedHash }
      },
    })
    expect(lookups).toEqual(['sub/notes.txt'])
    expect(second.mappingRequired).toBe(false)
    expect(second.outputFilePath).toBe('sub/notes.txt')
    expect(() => readFileSync(join(outputDir, 'sub', 'notes.txt'))).toThrow()
  })

  it('only hashes the file when the run does not write', async () => {
    const result = await run({ write: false })
    expect(result.outputFilePath).toBe('sub/notes.txt')
    expect(result.fileInfo?.preMappedHash).toEqual(expect.any(String))
    expect(result.fileInfo).not.toHaveProperty('postMappedHash')
    expect(() => readFileSync(join(outputDir, 'sub', 'notes.txt'))).toThrow()
  })

  it('returns the file as a Blob without an output target', async () => {
    const result = await run({ outputTarget: {} })
    expect(result.mappedBlob).toBeDefined()
    expect(Buffer.from(await result.mappedBlob!.arrayBuffer())).toEqual(BYTES)
  })

  it('reports an output directory it cannot create', async () => {
    // A file where the output directory should be.
    writeFileSync(outputDir, '')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await run()
    error.mockRestore()
    expect(result.uploadErrors).toEqual([OUTPUT_DIRECTORY_ERROR])
    expect(result.fileInfo).not.toHaveProperty('preMappedHash')
  })

  it('streams the file to a custom uploader', async () => {
    const uploads: { key: string; bytes: Buffer; size: number }[] = []
    const result = await run({
      outputTarget: { custom: true },
      uploader: async ({ key, stream, size }) => {
        const chunks: Uint8Array[] = []
        for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>)
          chunks.push(chunk)
        uploads.push({ key, size, bytes: Buffer.concat(chunks) })
        return { etag: 'e' }
      },
    })
    expect(uploads).toEqual([
      { key: 'sub/notes.txt', size: BYTES.length, bytes: BYTES },
    ])
    expect(result.outputUpload).toEqual({
      url: 'sub/notes.txt',
      status: 200,
      etag: 'e',
    })
  })
})

describe('passThroughFile streaming', () => {
  const BIG = Buffer.alloc(3 * 1024 * 1024 + 17)
  for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 31) % 251

  let server: MockS3Server | undefined
  let http: Server | undefined
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pass-through-stream-'))
  })

  afterEach(async () => {
    await server?.close()
    server = undefined
    await new Promise<void>((resolve) =>
      http ? http.close(() => resolve()) : resolve(),
    )
    http = undefined
    rmSync(root, { recursive: true, force: true })
  })

  /**
   * An HTTP server serving BIG at GET, gzipped if `gzip` whatever the client
   * accepts, and keeping what each PUT sent.
   */
  async function httpServer({ gzip = false } = {}) {
    const puts: { url: string; bytes: Buffer; length?: string }[] = []
    const gets: string[] = []
    const getHeaders: IncomingHttpHeaders[] = []
    http = createServer(async (req, res) => {
      if (req.method === 'PUT') {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        puts.push({
          url: req.url ?? '',
          bytes: Buffer.concat(chunks),
          length: req.headers['content-length'],
        })
        res.writeHead(200, { ETag: '"put"' })
        res.end()
        return
      }
      gets.push(req.url ?? '')
      getHeaders.push(req.headers)
      const body = gzip ? gzipSync(BIG) : BIG
      res.writeHead(200, {
        'Content-Length': body.length,
        ETag: '"big-v1"',
        'Last-Modified': new Date('2026-02-01T00:00:00Z').toUTCString(),
        ...(gzip && { 'Content-Encoding': 'gzip' }),
      })
      res.end(body)
    })
    await new Promise<void>((resolve) => http!.listen(0, '127.0.0.1', resolve))
    const { port } = http.address() as AddressInfo
    return { url: `http://127.0.0.1:${port}`, puts, gets, getHeaders }
  }

  it('streams an S3 object through, with its size and mtime from a 1-byte GET', async () => {
    server = await startMockS3Server()
    server.buckets.set('in', new Map([['a/big.bin', BIG]]))
    const outputDir = join(root, 'out')

    const result = await passThroughFile({
      fileInfo: {
        kind: 's3',
        objectKey: 'a/big.bin',
        path: 'a',
        name: 'big.bin',
        size: BIG.length,
        bucketOptions: {
          bucketName: 'in',
          region: 'us-east-1',
          endpoint: server.endpoint,
          forcePathStyle: true,
          credentials: { accessKeyId: 'K', secretAccessKey: 'S' },
        },
      },
      outputTarget: { directory: outputDir },
      write: true,
      targetPath: targetPathFunction(undefined),
    })

    expect(result.errors).toEqual([])
    expect(readFileSync(join(outputDir, 'a', 'big.bin')).equals(BIG)).toBe(true)
    expect(result.fileInfo?.mtime).toBe('2026-01-01T00:00:00.000Z')
    // A 1-byte GET for the metadata, then one streamed GET to hash and one to
    // write: never one download held for both.
    expect(
      server.requests.filter((r) => r.op === 'get').map((r) => r.range),
    ).toEqual(['bytes=0-0', undefined, undefined])
  })

  it('streams an HTTP file to an HTTP PUT byte for byte', async () => {
    const { url, puts, gets } = await httpServer()

    const result = await passThroughFile({
      fileInfo: {
        kind: 'http',
        url: `${url}/source/big.bin`,
        path: 'source',
        name: 'big.bin',
        size: -1,
      },
      outputTarget: { http: { url: `${url}/upload` } },
      write: true,
      targetPath: targetPathFunction({ template: 'copied/{name}' }),
    })

    expect(result.errors).toEqual([])
    expect(result.uploadErrors).toBeUndefined()
    expect(result.fileInfo?.mtime).toBe('2026-02-01T00:00:00.000Z')
    expect(puts).toHaveLength(1)
    expect(puts[0].url).toBe('/upload/copied/big.bin')
    expect(puts[0].length).toBe(String(BIG.length))
    expect(puts[0].bytes.equals(BIG)).toBe(true)
    // A first GET for the length, then one to hash and one to upload.
    expect(gets).toHaveLength(3)
  })

  function s3FileInfo(): TFileInfo {
    return {
      kind: 's3',
      objectKey: 'a/big.bin',
      path: 'a/big.bin',
      name: 'a/big.bin',
      size: BIG.length,
      bucketOptions: {
        bucketName: 'in',
        region: 'us-east-1',
        endpoint: server!.endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId: 'K', secretAccessKey: 'S' },
      },
    }
  }

  it('fails an S3 object replaced after its first GET, writing nothing', async () => {
    server = await startMockS3Server()
    const objects = new Map([['a/big.bin', BIG]])
    server.buckets.set('in', objects)
    // Replaced once the first GET has seen version one.
    server.onRequest = (record) => {
      if (record.op === 'get' && record.range === undefined) {
        objects.set('a/big.bin', Buffer.from('version two'))
      }
    }
    const outputDir = join(root, 'out')

    await expect(
      passThroughFile({
        fileInfo: s3FileInfo(),
        outputTarget: { directory: outputDir },
        write: true,
        targetPath: targetPathFunction(undefined),
      }),
    ).rejects.toThrow()
    expect(() => readFileSync(join(outputDir, 'a', 'big.bin'))).toThrow()
  })

  it("destroys a streamed S3 object's client once the file is done", async () => {
    const { S3Client } = await import('@aws-sdk/client-s3')
    const destroy = vi.spyOn(S3Client.prototype, 'destroy')
    server = await startMockS3Server()
    server.buckets.set('in', new Map([['a/big.bin', BIG]]))

    await passThroughFile({
      fileInfo: s3FileInfo(),
      outputTarget: { directory: join(root, 'out') },
      write: true,
      targetPath: targetPathFunction(undefined),
    })
    // Whole read, for a written file with no output.
    await passThroughFile({
      fileInfo: s3FileInfo(),
      outputTarget: {},
      write: true,
      targetPath: targetPathFunction(undefined),
    })

    expect(destroy).toHaveBeenCalledTimes(2)
    destroy.mockRestore()
  })

  it('returns the bytes of an S3 object as mappedBlob when there is no output', async () => {
    server = await startMockS3Server()
    server.buckets.set('in', new Map([['a/big.bin', BIG]]))

    const result = await passThroughFile({
      fileInfo: s3FileInfo(),
      outputTarget: {},
      write: true,
      targetPath: targetPathFunction(undefined),
    })

    expect(result.mappedBlob?.size).toBe(BIG.length)
    // A plain Blob, whose bytes survive postMessage.
    const copy = structuredClone(result.mappedBlob!)
    expect(Buffer.from(await copy.arrayBuffer()).equals(BIG)).toBe(true)
  })

  it('pins later HTTP GETs to the version the first saw, uncompressed', async () => {
    const { url, getHeaders } = await httpServer()

    await passThroughFile({
      fileInfo: {
        kind: 'http',
        url: `${url}/source/big.bin`,
        path: '',
        name: '',
        size: -1,
      },
      outputTarget: { http: { url: `${url}/upload` } },
      write: true,
      targetPath: targetPathFunction(undefined),
    })

    expect(getHeaders.map((h) => h['accept-encoding'])).toEqual([
      'identity',
      'identity',
      'identity',
    ])
    expect(getHeaders.map((h) => h['if-match'])).toEqual([
      undefined,
      '"big-v1"',
      '"big-v1"',
    ])
  })

  it('reads a compressed HTTP response whole, uploading its decoded bytes', async () => {
    const { url, puts, gets } = await httpServer({ gzip: true })

    const result = await passThroughFile({
      fileInfo: {
        kind: 'http',
        url: `${url}/source/big.bin`,
        path: '',
        name: '',
        size: -1,
      },
      outputTarget: { http: { url: `${url}/upload` } },
      write: true,
      targetPath: targetPathFunction(undefined),
    })

    expect(result.uploadErrors).toBeUndefined()
    expect(puts[0].length).toBe(String(BIG.length))
    expect(puts[0].bytes.equals(BIG)).toBe(true)
    // The first GET, then the whole read.
    expect(gets).toHaveLength(2)
  })
})
