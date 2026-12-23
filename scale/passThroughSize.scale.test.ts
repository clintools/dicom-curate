/**
 * Pass-through file size: peak memory must not track the size of the file
 * being copied, for a file larger than the multipart part size, from disk to
 * a multipart S3 upload and from an S3 object to disk.
 *
 * In-process, as fileSize.scale.test.ts and for the same reason: a worker's
 * RSS is not observable from the main thread. The mock S3 server shares the
 * process, so it hashes and drops uploads and serves the input from disk.
 */
import { randomBytes } from 'node:crypto'
import { createWriteStream, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { passThroughFile, targetPathFunction } from '../src/engine/passThrough'
import type { TFileInfo, TOutputTarget } from '../src/types'
import { MIB, measurePeakRssOverhead, mib } from '../testutils/memory'
import { type MockS3Server, startMockS3Server } from '../testutils/mockS3Server'
import { createWorkspace, type Workspace } from '../testutils/workspace'

/** Paid unmeasured by a warm-up at this size, as in fileSize.scale.test.ts. */
const SMALL_MIB = 64
const LARGE_MIB = Number(process.env.SCALE_LARGE_FILE_MIB ?? 256)
/** The multipart part size: both files are many parts. */
const PART_SIZE = 5 * MIB
/** Streaming scores near 0; holding one whole file about 1. */
const MAX_MEMORY_SLOPE = 0.5

if (!Number.isInteger(LARGE_MIB) || LARGE_MIB <= 2 * SMALL_MIB) {
  throw new Error(
    `SCALE_LARGE_FILE_MIB must be an integer greater than ${2 * SMALL_MIB}, got '${process.env.SCALE_LARGE_FILE_MIB}'`,
  )
}

/** Random bytes streamed to disk in 1 MiB chunks, so the fixture never sits in memory. */
async function writeFixture(path: string, sizeMib: number): Promise<string> {
  const out = createWriteStream(path)
  for (let i = 0; i < sizeMib; i++) {
    if (!out.write(randomBytes(MIB))) {
      await new Promise<void>((resolve) => out.once('drain', () => resolve()))
    }
  }
  await new Promise<void>((resolve, reject) =>
    out.end((error?: Error | null) => (error ? reject(error) : resolve())),
  )
  return path
}

describe('pass-through memory against file size', () => {
  let workspace: Workspace
  let server: MockS3Server
  let small: string
  let large: string

  beforeAll(async () => {
    workspace = createWorkspace('dicom-curate-scale-passthrough-')
    server = await startMockS3Server({ discardUploads: true })
    small = await writeFixture(join(workspace.inputDir, 'small.bin'), SMALL_MIB)
    large = await writeFixture(join(workspace.inputDir, 'large.bin'), LARGE_MIB)
    server.files.set(
      'in',
      new Map([
        ['small.bin', small],
        ['large.bin', large],
      ]),
    )
  })

  afterAll(async () => {
    await server?.close()
    workspace?.cleanup()
  })

  const bucket = (bucketName: string) => ({
    bucketName,
    region: 'us-east-1',
    endpoint: server.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: 'K', secretAccessKey: 'S' },
  })

  /** Throws on a failed copy, which would otherwise score as flat memory. */
  async function copy(fileInfo: TFileInfo, outputTarget: TOutputTarget) {
    const result = await passThroughFile({
      fileInfo,
      outputTarget,
      write: true,
      targetPath: targetPathFunction({ template: 'out/{name}' }),
    })
    const failures = [...result.errors, ...(result.uploadErrors ?? [])]
    if (failures.length > 0) throw new Error(failures.join('; '))
    return result
  }

  async function slopeOf(run: (path: string) => Promise<unknown>) {
    // The first copy pays module load, JIT and the SDK's first connection.
    await run(small)
    const smallRun = await measurePeakRssOverhead(() => run(small))
    const largeRun = await measurePeakRssOverhead(() => run(large))
    const smallBytes = statSync(small).size
    const largeBytes = statSync(large).size
    const slope =
      (largeRun.peakOverheadBytes - smallRun.peakOverheadBytes) /
      (largeBytes - smallBytes)
    console.log(
      `peak RSS overhead: ${mib(smallBytes)} file -> ${mib(smallRun.peakOverheadBytes)}, ` +
        `${mib(largeBytes)} file -> ${mib(largeRun.peakOverheadBytes)} (slope ${slope.toFixed(3)})`,
    )
    return slope
  }

  it('streams a file from disk to a multipart S3 upload', async () => {
    const slope = await slopeOf((path) =>
      copy(
        {
          kind: 'path',
          fullPath: path,
          path: 'in',
          name: path.endsWith('large.bin') ? 'large.bin' : 'small.bin',
          size: statSync(path).size,
        },
        { s3: { ...bucket('out'), uploadPartSize: PART_SIZE } },
      ),
    )

    // Uploaded whole, in parts.
    const last = server.discarded.at(-1)
    expect(last?.size).toBe(statSync(large).size)
    expect(last?.etag).toMatch(/-\d+"$/)
    expect(slope).toBeLessThan(MAX_MEMORY_SLOPE)
  })

  it('streams an S3 object to disk', async () => {
    const slope = await slopeOf((path) => {
      const name = path.endsWith('large.bin') ? 'large.bin' : 'small.bin'
      return copy(
        {
          kind: 's3',
          objectKey: name,
          path: 'in',
          name,
          size: statSync(path).size,
          bucketOptions: bucket('in'),
        },
        { directory: workspace.outputDir },
      )
    })

    expect(
      readFileSync(join(workspace.outputDir, 'out', 'small.bin')).equals(
        readFileSync(small),
      ),
    ).toBe(true)
    expect(statSync(join(workspace.outputDir, 'out', 'large.bin')).size).toBe(
      statSync(large).size,
    )
    expect(slope).toBeLessThan(MAX_MEMORY_SLOPE)
  })
})
