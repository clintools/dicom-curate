import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DICOM_TRANSFORM, dicomRoutes } from './dicomTransform'
import {
  type FileScanMsg,
  ScanController,
  type ScanFilters,
  scanDirectoryNode,
  shouldProcessFileItem,
} from './engine/scanCore'

function filters(overrides: Partial<ScanFilters>): ScanFilters {
  return {
    excludedFiletypes: [],
    excludedPathRegexes: [],
    noDicomSignatureCheck: false,
    noDefaultExclusions: false,
    ...overrides,
  }
}

async function scan(root: string, scanFilters: ScanFilters) {
  const msgs: FileScanMsg[] = []
  await scanDirectoryNode(root, {
    filters: scanFilters,
    controller: new ScanController(),
    emit: (m) => msgs.push(m),
  })
  // Counts depend on timing; the routing is in the file and anomaly messages.
  return msgs.filter((m) => m.response !== 'count')
}

const sorted = (msgs: FileScanMsg[]) =>
  [...msgs].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))

describe('dicomRoutes', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'dicom-routes-'))
    const dicom = Buffer.alloc(200)
    dicom.write('DICM', 128, 'ascii')
    writeFileSync(join(root, 'scan.dcm'), dicom)
    writeFileSync(join(root, 'plain.bin'), Buffer.alloc(200))
    writeFileSync(join(root, 'tiny.bin'), Buffer.alloc(10))
  })

  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('routes every file to the DICOM transform', () => {
    expect(dicomRoutes(() => ({}) as never).map((r) => r.kind)).toEqual([
      DICOM_TRANSFORM,
    ])
    expect(dicomRoutes('none').map((r) => r.kind)).toEqual([DICOM_TRANSFORM])
  })

  it('scans as the signature check did before transforms', async () => {
    const before = await scan(root, filters({}))
    const after = await scan(
      root,
      filters({ routes: dicomRoutes(() => ({}) as never) }),
    )
    expect(sorted(after)).toEqual(sorted(before))
    expect(
      before.flatMap((m) =>
        m.response === 'scanAnomalies' ? m.anomalies : [],
      ),
    ).toEqual(
      expect.arrayContaining([
        'Skipped file without DICOM signature: plain.bin',
        'Skipped very small file: tiny.bin (10 bytes)',
      ]),
    )
  })

  it("scans 'none' as noDicomSignatureCheck did", async () => {
    const before = await scan(root, filters({ noDicomSignatureCheck: true }))
    const after = await scan(root, filters({ routes: dicomRoutes('none') }))
    expect(sorted(after)).toEqual(sorted(before))
    expect(before.filter((m) => m.response === 'file')).toHaveLength(3)
  })

  it('filters S3 objects as before, by size only', async () => {
    for (const item of [
      { Key: 'a/scan.dcm', Size: 5000 },
      { Key: 'a/tiny.dcm', Size: 10 },
    ]) {
      const before: string[] = []
      const after: string[] = []
      expect(
        await shouldProcessFileItem(
          item,
          after,
          filters({ routes: dicomRoutes(() => ({}) as never) }),
        ),
      ).toBe(await shouldProcessFileItem(item, before, filters({})))
      expect(after).toEqual(before)
    }
  })
})
