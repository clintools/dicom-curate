/**
 * Pass-through through real workers: a mixed run curates DICOM files and
 * copies the rest, a resumed run transfers neither kind again, and
 * `curationSpec: 'none'` copies every file in the pass-through shape. Covers
 * the non-DICOM, corrupt and partial files of #81.
 */
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  integrationOptions,
  integrationSpec,
  listFilesRecursive,
  runCapturingProgress,
  useWorkspaces,
  writeImages,
} from '../testutils/integrationHarness'
import {
  OUTPUT_FILE_PREFIX,
  type TFileInfoIndex,
  type TMapResults,
} from './types'

const SUBJECT = join('study', 'subject')

/** Writes the non-DICOM, corrupt and partial files beside `count` instances. */
async function writeMixedInput(inputDir: string, count = 2) {
  const images = await writeImages(inputDir, count)
  const dir = join(inputDir, SUBJECT)
  const notes = Buffer.from('plain text, not DICOM\n'.repeat(20))
  writeFileSync(join(dir, 'notes.txt'), notes)
  writeFileSync(join(dir, 'tiny.bin'), Buffer.from('tiny'))
  // A DICOM signature over a garbage body.
  const corrupt = Buffer.alloc(400, 0xff)
  corrupt.fill(0, 0, 128)
  corrupt.write('DICM', 128, 'ascii')
  writeFileSync(join(dir, 'corrupt.dcm'), corrupt)
  // A valid instance cut short in its header.
  const whole = readFileSync(join(dir, images[0].name))
  writeFileSync(join(dir, 'partial.dcm'), whole.subarray(0, 200))
  return { images, notes }
}

function byName(results: TMapResults[]) {
  return new Map(results.map((r) => [r.fileInfo?.name, r]))
}

/** What a consumer records from a run, for the next one to skip unchanged files. */
function fileInfoIndexOf(results: TMapResults[]): TFileInfoIndex {
  const index: TFileInfoIndex = {}
  for (const r of results) {
    if (!r.fileInfo || r.errors.length > 0) continue
    const { path, name, size, mtime, preMappedHash, postMappedHash } =
      r.fileInfo
    index[`${path}/${name}`] = { size, mtime, preMappedHash }
    if (r.outputFilePath && postMappedHash) {
      index[`${OUTPUT_FILE_PREFIX}${r.outputFilePath}`] = { postMappedHash }
    }
  }
  return index
}

describe('pass-through', () => {
  const workspace = useWorkspaces()

  it('curates DICOM files and passes the rest through', async () => {
    const { inputDir, outputDir } = workspace()
    const { images, notes } = await writeMixedInput(inputDir)

    const { result, progress } = await runCapturingProgress(
      integrationOptions(inputDir, outputDir, integrationSpec(), {
        unmatchedFiles: 'passthrough',
        transforms: [
          { kind: 'dicom' },
          // Only non-DICOM files reach it: the DICOM transform comes first.
          {
            kind: 'passthrough',
            targetPath: () => {
              // A helper beside the rule, as specs define them.
              const folder = (name: string) =>
                name.endsWith('.txt') ? 'text' : 'other'
              return (file) => `copied/${folder(file.name)}/${file.name}`
            },
          },
        ],
      }),
    )

    const results = byName(result.mapResultsList)
    // Every file has its own progress message.
    const perFile = progress.flatMap((m) =>
      m.response === 'progress' && m.mapResults ? [m.mapResults] : [],
    )
    expect(perFile).toHaveLength(images.length + 4)

    for (const { name } of images) {
      const r = results.get(name)
      expect(r?.transform).toBeUndefined()
      expect(r?.errors).toEqual([])
      expect(r).toHaveProperty('sourceInstanceUID')
    }

    const copied = results.get('notes.txt')
    expect(copied).toMatchObject({
      transform: 'passthrough',
      outputFilePath: 'copied/text/notes.txt',
      errors: [],
    })
    expect(copied).not.toHaveProperty('sourceInstanceUID')
    expect(readFileSync(join(outputDir, 'copied/text/notes.txt'))).toEqual(
      notes,
    )
    // Too small for the DICOM transform, so passed through.
    expect(results.get('tiny.bin')).toMatchObject({
      transform: 'passthrough',
      outputFilePath: 'copied/other/tiny.bin',
    })

    // Signed as DICOM, so curated, and failed as unparseable.
    for (const name of ['corrupt.dcm', 'partial.dcm']) {
      const r = results.get(name)
      expect(r?.transform, name).toBeUndefined()
      expect(r?.errors.length, name).toBeGreaterThan(0)
    }
    expect(
      listFilesRecursive(outputDir).filter((f) => f.startsWith('curated')),
    ).toHaveLength(images.length)
  })

  it('reports unmatched files as anomalies by default', async () => {
    const { inputDir, outputDir } = workspace()
    const { images } = await writeMixedInput(inputDir)

    const { result } = await runCapturingProgress(
      integrationOptions(inputDir, outputDir, integrationSpec()),
    )

    // Scan anomalies name the file by outputFilePath, and have no fileInfo.
    const anomalies = (name: string) =>
      result.mapResultsList.find((r) => r.outputFilePath?.endsWith(`/${name}`))
        ?.anomalies
    expect(anomalies('notes.txt')).toEqual([
      expect.stringContaining('without DICOM signature'),
    ])
    expect(anomalies('tiny.bin')).toEqual([
      expect.stringContaining('very small file'),
    ])
    expect(listFilesRecursive(outputDir)).toHaveLength(images.length)
  })

  it('transfers no unchanged file of either kind again', async () => {
    const { inputDir, outputDir } = workspace()
    await writeMixedInput(inputDir)
    const options = integrationOptions(inputDir, outputDir, integrationSpec(), {
      unmatchedFiles: 'passthrough',
    })

    const first = await runCapturingProgress(options)
    const written = listFilesRecursive(outputDir)
    expect(written.length).toBeGreaterThan(0)
    rmSync(outputDir, { recursive: true, force: true })

    const second = await runCapturingProgress({
      ...options,
      fileInfoIndex: fileInfoIndexOf(first.result.mapResultsList),
    })

    expect(listFilesRecursive(outputDir)).toEqual([])
    const skipped = second.result.mapResultsList.filter(
      (r) => r.errors.length === 0,
    )
    expect(skipped.map((r) => r.transform ?? 'dicom').sort()).toEqual(
      expect.arrayContaining(['dicom', 'passthrough']),
    )
    for (const r of skipped) expect(r.mappingRequired).toBe(false)
  })

  it("copies every file to its input path for curationSpec 'none'", async () => {
    const { inputDir, outputDir } = workspace()
    const { images } = await writeMixedInput(inputDir)

    const { result } = await runCapturingProgress(
      integrationOptions(inputDir, outputDir, 'none'),
    )

    const inputFiles = listFilesRecursive(inputDir).sort()
    // As before transforms: the same files, to the same targets.
    expect(listFilesRecursive(join(outputDir, 'input')).sort()).toEqual(
      inputFiles,
    )
    expect(result.mapResultsList).toHaveLength(images.length + 4)
    for (const r of result.mapResultsList) {
      expect(r.transform).toBe('passthrough')
      expect(r.errors).toEqual([])
      for (const field of ['sourceInstanceUID', 'mappings', 'quarantine']) {
        expect(r).not.toHaveProperty(field)
      }
      expect(r.outputFilePath).toBe(`${r.fileInfo?.path}/${r.fileInfo?.name}`)
    }
  })

  // Root reads a mode-0000 directory regardless.
  it.skipIf(process.getuid?.() === 0)(
    "reports what a 'none' run cannot read in the pass-through shape",
    async () => {
      const { inputDir, outputDir } = workspace()
      await writeMixedInput(inputDir)
      // A file read by its worker, and a directory the scan cannot list.
      const lockedFile = join(inputDir, SUBJECT, 'locked.bin')
      writeFileSync(lockedFile, 'secret')
      chmodSync(lockedFile, 0o000)
      const lockedDir = join(inputDir, 'study', 'locked')
      mkdirSync(lockedDir)
      writeFileSync(join(lockedDir, 'inner.bin'), 'secret')
      chmodSync(lockedDir, 0o000)
      try {
        const { result } = await runCapturingProgress(
          integrationOptions(inputDir, outputDir, 'none'),
        )
        const failed = result.mapResultsList.filter((r) => r.errors.length)
        expect(failed).toHaveLength(2)
        for (const r of result.mapResultsList) {
          expect(r.transform).toBe('passthrough')
          for (const field of ['sourceInstanceUID', 'mappings', 'quarantine']) {
            expect(r).not.toHaveProperty(field)
          }
        }
        const scanError = failed.find((r) => r.scanTarget === 'directory')
        // As a DICOM scan error: no output path in the server-bound log.
        expect(scanError).toBeDefined()
        expect(scanError).not.toHaveProperty('outputFilePath')
      } finally {
        chmodSync(lockedFile, 0o644)
        chmodSync(lockedDir, 0o755)
      }
    },
  )

  it('fails a file whose target path rule throws, and continues', async () => {
    const { inputDir, outputDir } = workspace()
    await writeMixedInput(inputDir)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { result } = await runCapturingProgress(
      integrationOptions(inputDir, outputDir, integrationSpec(), {
        transforms: [
          { kind: 'dicom' },
          {
            kind: 'passthrough',
            targetPath: () => (file) => {
              if (file.name === 'notes.txt') throw new Error('no rule')
              return `copied/${file.name}`
            },
          },
        ],
      }),
    )
    warn.mockRestore()

    const results = byName(result.mapResultsList)
    expect(results.get('notes.txt')?.errors).toEqual([
      expect.stringContaining('target path rule'),
    ])
    expect(results.get('tiny.bin')?.errors).toEqual([])
    expect(listFilesRecursive(outputDir)).toContain('copied/tiny.bin')
  })

  it('runs a spec and a target path rule loaded from strings, with helpers', async () => {
    const { inputDir, outputDir } = workspace()
    const { images } = await writeMixedInput(inputDir, 1)

    // As a consumer loads them: source text, with spec-local helpers.
    const specSource = `() => {
      function folder(parser) { return 'curated-' + parser.getFilePathComp('subject') }
      return {
        version: '4.0',
        hostProps: {},
        inputPathPattern: 'input/study/subject',
        dicomPS315EOptions: 'Off',
        modifyDicomHeader: () => ({}),
        outputFilePathComponents: (parser) => [folder(parser), parser.getFilePathComp(parser.FILENAME)],
        errors: () => [],
      }
    }`
    const ruleSource = `() => {
      function upper(name) { return name.toUpperCase() }
      return (file) => 'copied/' + upper(file.name)
    }`

    const { result } = await runCapturingProgress(
      integrationOptions(
        inputDir,
        outputDir,
        new Function(`return ${specSource}`)(),
        {
          unmatchedFiles: 'anomaly',
          transforms: [
            { kind: 'dicom' },
            {
              kind: 'passthrough',
              match: { globs: ['**/*.txt'] },
              targetPath: new Function(`return ${ruleSource}`)(),
            },
          ],
        },
      ),
    )

    const results = byName(result.mapResultsList)
    // The helper named the folder; the leaf is renamed after the instance.
    expect(results.get(images[0].name)?.outputFilePath).toMatch(
      /^curated-subject\/CT_[\d.]+\.dcm$/,
    )
    expect(results.get('notes.txt')?.outputFilePath).toBe('copied/NOTES.TXT')
  })
})
