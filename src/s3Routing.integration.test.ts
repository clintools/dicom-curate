/**
 * S3 routing without downloads: in a run with several transforms, a DICOM
 * check reads 4 bytes of an object with a ranged GET, and a key glob decides
 * without any read. A run with one transform reads no signature, as before
 * transforms, so non-DICOM objects still reach the DICOM transform whole.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import {
  integrationSpec,
  listFilesRecursive,
  runCapturingProgress,
  useWorkspaces,
  writeImages,
} from '../testutils/integrationHarness'
import { type MockS3Server, startMockS3Server } from '../testutils/mockS3Server'
import type { OrganizeOptions, TMapResults } from './types'

const BUCKET = 'input-bucket'
const NOTES = 'input/study/subject/notes.txt'
const CLIP = 'input/study/subject/clip.mp4'

describe('S3 routing', () => {
  const workspace = useWorkspaces()
  let server: MockS3Server | undefined

  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  async function seeded() {
    const { inputDir, outputDir } = workspace()
    const images = await writeImages(inputDir, 2)
    server = await startMockS3Server()
    const objects = new Map<string, Buffer>()
    for (const rel of listFilesRecursive(inputDir)) {
      objects.set(`input/${rel}`, readFileSync(join(inputDir, rel)))
    }
    objects.set(NOTES, Buffer.from('not DICOM\n'.repeat(50)))
    objects.set(CLIP, Buffer.alloc(4096, 1))
    server.buckets.set(BUCKET, objects)
    const dicomKeys = images.map((i) => `input/study/subject/${i.name}`)
    return { s3: server, outputDir, dicomKeys }
  }

  function options(
    s3: MockS3Server,
    outputDir: string,
    overrides: Partial<OrganizeOptions>,
  ): OrganizeOptions {
    return {
      inputType: 's3',
      inputS3Bucket: {
        bucketName: BUCKET,
        region: 'us-east-1',
        endpoint: s3.endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId: 'KEY', secretAccessKey: 'secret' },
      },
      outputDirectory: outputDir,
      curationSpec: integrationSpec(),
      workerCount: 2,
      ...overrides,
    } as OrganizeOptions
  }

  /** Each key's GETs in order: its Range header, or 'whole'. */
  function getsByKey(s3: MockS3Server): Map<string, string[]> {
    const gets = new Map<string, string[]>()
    for (const r of s3.requests) {
      if (r.op !== 'get' || !r.key) continue
      gets.set(r.key, [...(gets.get(r.key) ?? []), r.range ?? 'whole'])
    }
    return gets
  }

  const byKey = (results: TMapResults[]) =>
    new Map(results.map((r) => [r.fileInfo?.name, r]))

  it('routes a mixed bucket with ranged reads, downloading no object to route it', async () => {
    const { s3, outputDir, dicomKeys } = await seeded()

    const { result } = await runCapturingProgress(
      options(s3, outputDir, { unmatchedFiles: 'passthrough' }),
    )

    const gets = getsByKey(s3)
    // The DICOM check reads only the signature, before any whole GET.
    for (const key of [...dicomKeys, NOTES, CLIP]) {
      expect(gets.get(key)?.[0], key).toBe('bytes=128-131')
    }
    const results = byKey(result.mapResultsList)
    for (const key of dicomKeys) {
      expect(results.get(key)?.transform, key).toBeUndefined()
      expect(results.get(key)?.errors, key).toEqual([])
    }
    for (const key of [NOTES, CLIP]) {
      expect(results.get(key)).toMatchObject({
        transform: 'passthrough',
        errors: [],
        // The key's directory and name, not the key twice.
        outputFilePath: key,
      })
      expect(readFileSync(join(outputDir, key))).toEqual(
        s3.buckets.get(BUCKET)?.get(key),
      )
    }
  })

  it('sends an object whose signature read fails to the DICOM transform, not to a pass-through its key ruled out', async () => {
    const { s3, outputDir, dicomKeys } = await seeded()
    const [failing] = dicomKeys
    s3.onRequest = (record) => {
      if (record.key === failing && record.range === 'bytes=128-131') {
        record.rejected = true
      }
    }

    const { result } = await runCapturingProgress(
      options(s3, outputDir, {
        transforms: [
          { kind: 'passthrough', match: { globs: ['**/*.mp4'] } },
          { kind: 'dicom' },
        ],
      }),
    )

    const failed = byKey(result.mapResultsList).get(failing)
    expect(failed?.transform).toBeUndefined()
    expect(failed?.errors).toEqual([])
    expect(listFilesRecursive(outputDir)).not.toContain(failing)
  })

  it('routes listed keys with ranged reads too', async () => {
    const { s3, outputDir, dicomKeys } = await seeded()

    const { result } = await runCapturingProgress(
      options(s3, outputDir, {
        unmatchedFiles: 'passthrough',
        inputPaths: [NOTES, dicomKeys[0]].map((key) => ({
          path: key,
          name: key,
        })),
      }),
    )

    const gets = getsByKey(s3)
    expect(gets.get(NOTES)?.[0]).toBe('bytes=128-131')
    expect(gets.get(dicomKeys[0])?.[0]).toBe('bytes=128-131')
    expect(byKey(result.mapResultsList).get(NOTES)?.transform).toBe(
      'passthrough',
    )
  })

  it('routes by key glob without reading the object', async () => {
    const { s3, outputDir } = await seeded()

    await runCapturingProgress(
      options(s3, outputDir, {
        transforms: [
          { kind: 'passthrough', match: { globs: ['**/*.mp4'] } },
          { kind: 'dicom' },
        ],
      }),
    )

    const gets = getsByKey(s3)
    // Taken by the glob, with no signature read: only the pass-through's own
    // reads, its first byte for the metadata, then a stream to hash and one
    // to write.
    expect(gets.get(CLIP)).toEqual(['bytes=0-0', 'whole', 'whole'])
    // Neither transform takes it, so only its signature is read.
    expect(gets.get(NOTES)).toEqual(['bytes=128-131'])
  })

  it('reads no signature with one transform, as before transforms', async () => {
    const { s3, outputDir } = await seeded()

    const { result } = await runCapturingProgress(options(s3, outputDir, {}))

    expect(
      s3.requests.filter((r) => r.op === 'get' && r.range !== undefined),
    ).toEqual([])
    // Not routed: the DICOM transform takes it whole, as before transforms.
    expect(getsByKey(s3).get(NOTES)).toEqual(['whole'])
    const notes = byKey(result.mapResultsList).get(NOTES)
    expect(notes).toBeDefined()
    expect(notes?.transform).toBeUndefined()
  })
})
