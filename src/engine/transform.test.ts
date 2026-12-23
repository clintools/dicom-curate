import {
  routeFile,
  type TMatcher,
  type TRoutedFile,
  type TTransformRoute,
  transformField,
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

  it('propagates a failed signature read', async () => {
    const f: TRoutedFile = {
      name: 'a.bin',
      size: 200,
      readAscii: async () => {
        throw new Error('EIO')
      },
    }
    await expect(
      routeFile(f, [{ kind: 'dicom', match: signed }], []),
    ).rejects.toThrow('EIO')
  })
})

describe('transformField', () => {
  const routes: TTransformRoute[] = [
    { kind: 'dicom', match: signed },
    { kind: 'copy', match: {} },
  ]

  it('leaves the default route unnamed', () => {
    expect(transformField(routes, 0)).toEqual({})
    expect('transform' in transformField(routes, 0)).toBe(false)
  })

  it('names any other route', () => {
    expect(transformField(routes, 1)).toEqual({ transform: 'copy' })
  })
})
