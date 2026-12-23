import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type FileScanMsg,
  ScanController,
  type ScanFilters,
  scanDirectoryNode,
  shouldProcessFileItem,
} from './engine/scanCore'
import { runTransforms } from './runTransforms'
import type { OrganizeOptions } from './types'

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

const spec = (() => ({})) as unknown as OrganizeOptions['curationSpec']

/** The scan filters a run with these options sends. */
function runFilters(options: Partial<OrganizeOptions>): ScanFilters {
  const { routes, defaultTransform } = runTransforms({
    curationSpec: spec,
    ...options,
  })
  return filters({ routes, defaultTransform })
}

function fileMessages(msgs: FileScanMsg[]) {
  return Object.fromEntries(
    msgs.flatMap((m) =>
      m.response === 'file'
        ? [[m.fileInfo.name, 'transform' in m ? m.transform : 'default']]
        : [],
    ),
  )
}

describe('runTransforms', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'run-transforms-'))
    const dicom = Buffer.alloc(200)
    dicom.write('DICM', 128, 'ascii')
    writeFileSync(join(root, 'scan.dcm'), dicom)
    writeFileSync(join(root, 'plain.bin'), Buffer.alloc(200))
    writeFileSync(join(root, 'tiny.bin'), Buffer.alloc(10))
    writeFileSync(join(root, 'clip.mp4'), Buffer.alloc(300))
  })

  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('defaults to the DICOM transform, or pass-through for none', () => {
    expect(runTransforms({ curationSpec: spec })).toEqual({
      routes: [
        {
          kind: 'dicom',
          match: {
            minSize: 132,
            signature: { offset: 128, ascii: 'DICM', label: 'DICOM' },
          },
        },
      ],
      defaultTransform: 'dicom',
    })
    expect(runTransforms({ curationSpec: 'none' })).toEqual({
      routes: [{ kind: 'passthrough', match: {} }],
      defaultTransform: 'passthrough',
    })
  })

  it('scans as the signature check did before transforms', async () => {
    const before = await scan(root, filters({}))
    const after = await scan(root, runFilters({}))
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
    const after = await scan(root, runFilters({ curationSpec: 'none' }))
    expect(sorted(after)).toEqual(sorted(before))
    expect(before.filter((m) => m.response === 'file')).toHaveLength(4)
  })

  it('filters S3 objects as before, by size only', async () => {
    for (const item of [
      { Key: 'a/scan.dcm', Size: 5000 },
      { Key: 'a/tiny.dcm', Size: 10 },
    ]) {
      const before: string[] = []
      const after: string[] = []
      expect(await shouldProcessFileItem(item, after, runFilters({}))).toBe(
        await shouldProcessFileItem(item, before, filters({})),
      )
      expect(after).toEqual(before)
    }
  })

  it('passes unmatched files through', async () => {
    const msgs = await scan(root, runFilters({ unmatchedFiles: 'passthrough' }))
    expect(fileMessages(msgs)).toEqual({
      'scan.dcm': 'default',
      'plain.bin': 'passthrough',
      'tiny.bin': 'passthrough',
      'clip.mp4': 'passthrough',
    })
    expect(msgs.filter((m) => m.response === 'scanAnomalies')).toEqual([])
  })

  it('routes by glob before the DICOM check', async () => {
    const msgs = await scan(
      root,
      runFilters({
        transforms: [
          { kind: 'passthrough', match: { globs: ['**/*.mp4', '*.mp4'] } },
          { kind: 'dicom' },
        ],
      }),
    )
    expect(fileMessages(msgs)).toEqual({
      'clip.mp4': 'passthrough',
      'scan.dcm': 'default',
    })
    // The first route's miss explains an unrouted file.
    expect(
      msgs.flatMap((m) => (m.response === 'scanAnomalies' ? m.anomalies : [])),
    ).toEqual(
      expect.arrayContaining(['Skipped file matching no transform: plain.bin']),
    )
  })

  it('names later transforms of a kind by occurrence', () => {
    const { routes, targetPaths } = runTransforms({
      curationSpec: 'none',
      transforms: [
        {
          kind: 'passthrough',
          match: { globs: ['*.mp4'] },
          targetPath: { template: 'video/{name}' },
        },
        { kind: 'passthrough', targetPath: () => (f) => `other/${f.name}` },
      ],
      unmatchedFiles: 'passthrough',
    })
    expect(routes.map((r) => r.id ?? r.kind)).toEqual([
      'passthrough',
      'passthrough#1',
      'passthrough#2',
    ])
    expect(targetPaths).toEqual({
      passthrough: { template: 'video/{name}' },
      'passthrough#1': {
        factorySource: expect.stringContaining('other/'),
      },
    })
  })

  it('rejects invalid transform lists', () => {
    expect(() => runTransforms({ curationSpec: spec, transforms: [] })).toThrow(
      'non-empty',
    )
    expect(() =>
      runTransforms({
        curationSpec: spec,
        transforms: [{ kind: 'video' } as never],
      }),
    ).toThrow("Unknown transform kind 'video'")
    expect(() =>
      runTransforms({ curationSpec: 'none', transforms: [{ kind: 'dicom' }] }),
    ).toThrow("curationSpec 'none'")
    expect(() =>
      runTransforms({ curationSpec: spec, unmatchedFiles: 'copy' as never }),
    ).toThrow('unmatchedFiles')
    expect(() =>
      runTransforms({
        curationSpec: spec,
        transforms: [{ kind: 'dicom', match: { globs: [] } }],
      }),
    ).toThrow('non-empty globs')
  })

  it('rejects a target path factory that returns no function', () => {
    expect(() =>
      runTransforms({
        curationSpec: 'none',
        transforms: [
          {
            kind: 'passthrough',
            // @ts-expect-error: a factory returning the path, not the rule
            targetPath: () => 'out/fixed',
          },
        ],
      }),
    ).toThrow("targetPath's factory must return the target path function")
  })

  it('rejects a target path rule that closes over a variable', () => {
    const prefix = 'out'
    expect(() =>
      runTransforms({
        curationSpec: 'none',
        transforms: [
          {
            kind: 'passthrough',
            targetPath: () => (f) => `${prefix}/${f.name}`,
          },
        ],
      }),
    ).toThrow('closed-over variables: prefix')
  })
})
