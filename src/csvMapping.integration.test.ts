/**
 * Direct CSV-load mapping driven through `curateMany` — a caller-supplied
 * `table` joined per file.
 *
 * `applyMappingsWorker.test.ts` already exercises the mapping worker against a
 * real worker, but one file per run — so it cannot detect mis-attribution. The
 * property that matters here is that a multi-file join keeps each row bound to
 * its own file when several workers process the batch concurrently.
 */
import {
  csvMappingSpec,
  integrationOptions,
  listFilesRecursive,
  runCapturingProgress,
  useWorkspaces,
  writeImages,
} from '../testutils/integrationHarness'
import type { TDicomMapResults } from './types'

/** Target ids this suite maps onto; source ids come from `writeImages`. */
const mappedId = (i: number) => `NEW-${String(i).padStart(4, '0')}`

describe('direct CSV-load mapping through real workers', () => {
  const workspace = useWorkspaces()

  it('binds each CSV row and listing to its own file across a concurrent batch', async () => {
    const { inputDir, outputDir } = workspace()
    const count = 12
    const written = await writeImages(inputDir, count)

    const table = written.map((w, i) => ({
      oldId: w.patientId,
      newId: mappedId(i),
    }))

    const { result } = await runCapturingProgress(
      integrationOptions(inputDir, outputDir, csvMappingSpec(), {
        workerCount: 3,
        table,
      }),
    )

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(count)

    const results = (result.mapResultsList ?? []) as TDicomMapResults[]
    expect(results).toHaveLength(count)
    for (const r of results) {
      expect(r.errors ?? []).toEqual([])
    }

    // The join must be per-file: every source id maps to its own new id, and
    // concurrency must not shuffle rows between files.
    //
    // Keyed on fileInfo.name because a result's `from` and `to` both come from
    // the same parser — comparing them to each other passes even when the
    // result is attributed to the wrong file.
    const expected = new Map(
      written.map((w, i) => [w.name, { from: w.patientId, to: mappedId(i) }]),
    )
    const actual = new Map(
      results.map((r) => {
        const mapping = r.mappings?.PatientID
        return [r.fileInfo?.name, { from: mapping?.[0], to: mapping?.[3] }]
      }),
    )
    expect(actual).toEqual(expected)

    // The same write run returns each file's listing.
    expect(listFilesRecursive(outputDir)).toHaveLength(count)
    const listings = new Map(
      results.map((r) => [r.fileInfo?.name, r.listing?.lookups]),
    )
    expect(listings).toEqual(
      new Map(written.map((w) => [w.name, { PatientID: w.patientId }])),
    )
  })

  it("returns the mappings without writing for files: 'preview'", async () => {
    const { inputDir, outputDir } = workspace()
    const [written] = await writeImages(inputDir, 1)

    const { result } = await runCapturingProgress(
      integrationOptions(inputDir, outputDir, csvMappingSpec(), {
        table: [{ oldId: written.patientId, newId: mappedId(0) }],
        outputs: { files: 'preview', listing: false },
      }),
    )

    const [mapped] = (result.mapResultsList ?? []) as TDicomMapResults[]
    expect(mapped.errors).toEqual([])
    expect(mapped.mappings.PatientID[3]).toBe(mappedId(0))
    expect(mapped.outputFilePath).toMatch(/^curated\//)
    expect(mapped.listing).toBeUndefined()
    expect(listFilesRecursive(outputDir)).toEqual([])
  })

  it('fails only the unmapped files when no listing is returned', async () => {
    const { inputDir, outputDir } = workspace()
    const count = 6
    const mappedCount = 4
    const written = await writeImages(inputDir, count)

    const table = written.slice(0, mappedCount).map((w, i) => ({
      oldId: w.patientId,
      newId: mappedId(i),
    }))

    const { result } = await runCapturingProgress(
      integrationOptions(inputDir, outputDir, csvMappingSpec(), {
        workerCount: 2,
        table,
        outputs: { listing: false },
      }),
    )

    const results = (result.mapResultsList ?? []) as TDicomMapResults[]
    expect(results).toHaveLength(count)

    const failed = results.filter((r) => (r.errors ?? []).length > 0)
    const succeeded = results.filter((r) => (r.errors ?? []).length === 0)

    // Which files failed, not just how many: the unmapped ones and only those.
    const names = (rs: typeof results) => rs.map((r) => r.fileInfo?.name).sort()
    expect(names(succeeded)).toEqual(
      written
        .slice(0, mappedCount)
        .map((w) => w.name)
        .sort(),
    )
    expect(names(failed)).toEqual(
      written
        .slice(mappedCount)
        .map((w) => w.name)
        .sort(),
    )

    // Partial coverage is a per-file failure, not a run failure.
    expect(result.response).toBe('done')
    for (const r of failed) {
      expect(r.errors.join(' ')).toMatch(/No row for/)
      // Falsy rather than undefined: a mapping failure leaves outputFilePath as
      // '' here, whereas a scan read failure leaves it undefined. Either way
      // nothing is written — asserted on disk below, which is the guarantee
      // that actually matters.
      expect(r.outputFilePath).toBeFalsy()
    }
    for (const r of succeeded) {
      expect(r.mappings?.PatientID?.[3]).toMatch(/^NEW-\d{4}$/)
    }

    expect(listFilesRecursive(outputDir)).toHaveLength(mappedCount)
  })

  it('returns the listing of unmapped files, so one more run writes them', async () => {
    const { inputDir, outputDir } = workspace()
    const count = 6
    const mappedCount = 4
    const written = await writeImages(inputDir, count)

    const table = written.slice(0, mappedCount).map((w, i) => ({
      oldId: w.patientId,
      newId: mappedId(i),
    }))
    const run = async (rows: typeof table) => {
      const { result } = await runCapturingProgress(
        integrationOptions(inputDir, outputDir, csvMappingSpec(), {
          workerCount: 2,
          table: rows,
        }),
      )
      return result.mapResultsList as TDicomMapResults[]
    }

    const first = await run(table)
    expect(first).toHaveLength(count)
    expect(first.flatMap((r) => r.errors)).toEqual([])
    expect(listFilesRecursive(outputDir)).toHaveLength(mappedCount)

    const unmapped = first.filter((r) => r.unmapped)
    expect(
      new Map(unmapped.map((r) => [r.fileInfo?.name, r.listing?.lookups])),
    ).toEqual(
      new Map(
        written
          .slice(mappedCount)
          .map((w) => [w.name, { PatientID: w.patientId }]),
      ),
    )

    const added = unmapped.map((r, i) => ({
      oldId: r.listing!.lookups.PatientID,
      newId: mappedId(mappedCount + i),
    }))
    const second = await run([...table, ...added])

    expect(second.filter((r) => r.unmapped)).toEqual([])
    expect(listFilesRecursive(outputDir)).toHaveLength(count)
  })
})
