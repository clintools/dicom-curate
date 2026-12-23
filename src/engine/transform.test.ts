import {
  routeFile,
  routeId,
  type TMatcher,
  type TRoutedFile,
  type TTransformRoute,
  transformField,
  transformId,
  transformKind,
} from './transform'

const signed: TMatcher = {
  minSize: 132,
  signature: { offset: 128, ascii: 'DICM', label: 'DICOM' },
}

function file(
  size: number,
  bytes?: string,
): TRoutedFile & { reads: [number, number][] } {
  const reads: [number, number][] = []
  return {
    name: 'a.bin',
    size,
    reads,
    readAscii:
      bytes === undefined
        ? undefined
        : async (offset, length) => {
            reads.push([offset, length])
            return bytes
          },
  }
}

describe('routeFile', () => {
  it('routes to the first route whose matcher takes the file', async () => {
    const routes: TTransformRoute[] = [
      { kind: 'dicom', match: signed },
      { kind: 'copy', match: {} },
    ]
    const anomalies: string[] = []
    expect(await routeFile(file(200, 'DICM'), routes, anomalies)).toBe(0)
    expect(await routeFile(file(200, 'XXXX'), routes, anomalies)).toBe(1)
    expect(anomalies).toEqual([])
  })

  it('reads the signature bytes at the matcher offset', async () => {
    const f = file(200, 'DICM')
    await routeFile(f, [{ kind: 'dicom', match: signed }], [])
    expect(f.reads).toEqual([[128, 4]])
  })

  it('reports a file below the minimum size without reading it', async () => {
    const f = file(10, 'DICM')
    const anomalies: string[] = []
    const route = await routeFile(
      f,
      [{ kind: 'dicom', match: signed }],
      anomalies,
    )
    expect(route).toBeUndefined()
    expect(f.reads).toEqual([])
    expect(anomalies).toEqual(['Skipped very small file: a.bin (10 bytes)'])
  })

  it('names the format of a missing signature from the matcher', async () => {
    const anomalies: string[] = []
    await routeFile(
      file(200, 'XXXX'),
      [{ kind: 'dicom', match: signed }],
      anomalies,
    )
    expect(anomalies).toEqual(['Skipped file without DICOM signature: a.bin'])
  })

  it('reports only why the first route did not take an unrouted file', async () => {
    const anomalies: string[] = []
    const route = await routeFile(
      file(200, 'XXXX'),
      [
        { kind: 'dicom', match: signed },
        { kind: 'big', match: { minSize: 1000 } },
      ],
      anomalies,
    )
    expect(route).toBeUndefined()
    expect(anomalies).toEqual(['Skipped file without DICOM signature: a.bin'])
  })

  it('assumes a signature matches when the bytes cannot be read', async () => {
    const anomalies: string[] = []
    expect(
      await routeFile(file(200), [{ kind: 'dicom', match: signed }], anomalies),
    ).toBe(0)
    expect(anomalies).toEqual([])
  })

  it('takes every file with an empty matcher', async () => {
    expect(
      await routeFile(file(0, ''), [{ kind: 'copy', match: {} }], []),
    ).toBe(0)
  })

  it('assumes the signature matches when its read fails', async () => {
    const f: TRoutedFile = {
      name: 'a.bin',
      size: 200,
      readAscii: async () => {
        throw new Error('EIO')
      },
    }
    const anomalies: string[] = []
    expect(
      await routeFile(f, [{ kind: 'dicom', match: signed }], anomalies),
    ).toBe(0)
    expect(anomalies).toEqual([
      'Unable to determine file validity - processing anyway: a.bin - Error: EIO',
    ])
  })

  it('never sends a file whose read fails to a route that ruled it out', async () => {
    let reads = 0
    const f: TRoutedFile = {
      name: 'b.dcm',
      path: 'study/b.dcm',
      size: 200,
      readAscii: async () => {
        reads++
        throw new Error('503 SlowDown')
      },
    }
    const routes: TTransformRoute[] = [
      { kind: 'passthrough', match: { pathRegexes: ['\\.mp4$'] } },
      { kind: 'dicom', match: signed },
      { kind: 'other', match: signed },
    ]
    const anomalies: string[] = []
    expect(await routeFile(f, routes, anomalies)).toBe(1)
    expect(reads).toBe(1)
    expect(anomalies).toHaveLength(1)
  })
})

describe('path matchers', () => {
  const routes: TTransformRoute[] = [
    { kind: 'video', match: { pathRegexes: ['\\.mp4$'] } },
    { kind: 'dicom', match: signed },
  ]

  it('routes by path before reading any bytes', async () => {
    const f = { ...file(200, 'DICM'), path: 'a/clip.mp4' }
    expect(await routeFile(f, routes, [])).toBe(0)
    expect(f.reads).toEqual([])
  })

  it('falls through to the next route on a path mismatch', async () => {
    const f = { ...file(200, 'DICM'), path: 'a/b.dcm' }
    expect(await routeFile(f, routes, [])).toBe(1)
  })

  it('matches the name when the file has no path', async () => {
    const f = { ...file(200), name: 'clip.mp4' }
    expect(await routeFile(f, routes, [])).toBe(0)
  })

  it('reports the first route that missed', async () => {
    const anomalies: string[] = []
    const f = { ...file(200, 'XXXX'), path: 'a/b.txt' }
    expect(await routeFile(f, routes, anomalies)).toBeUndefined()
    expect(anomalies).toEqual(['Skipped file matching no transform: a.bin'])
  })
})

describe('transform ids', () => {
  it('names the first transform of a kind by its kind', () => {
    expect(transformId('passthrough', 0)).toBe('passthrough')
    expect(transformId('passthrough', 2)).toBe('passthrough#2')
  })

  it('recovers the kind from an id', () => {
    expect(transformKind('passthrough')).toBe('passthrough')
    expect(transformKind('passthrough#2')).toBe('passthrough')
  })

  it('defaults a route id to its kind', () => {
    expect(routeId({ kind: 'dicom', match: {} })).toBe('dicom')
    expect(routeId({ kind: 'dicom', id: 'dicom#1', match: {} })).toBe('dicom#1')
  })
})

describe('transformField', () => {
  it('leaves the default transform unnamed', () => {
    const field = transformField({ kind: 'dicom', match: signed }, 'dicom')
    expect(field).toEqual({})
    expect('transform' in field).toBe(false)
  })

  it('names any other transform by its id', () => {
    expect(transformField({ kind: 'copy', match: {} }, 'dicom')).toEqual({
      transform: 'copy',
    })
    expect(
      transformField({ kind: 'copy', id: 'copy#1', match: {} }, 'copy'),
    ).toEqual({ transform: 'copy#1' })
  })
})
