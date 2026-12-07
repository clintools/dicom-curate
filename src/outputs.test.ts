import { assertOutputs, resolveOutputs } from './outputs'
import type { TOutputs } from './types'

describe('resolveOutputs', () => {
  it('defaults to curated files, the listing and validation', () => {
    const all = { write: true, modify: true, listing: true, validate: true }
    expect(resolveOutputs()).toEqual(all)
    expect(resolveOutputs({})).toEqual(all)
  })

  it.each<[TOutputs['files'], { write: boolean; modify: boolean }]>([
    ['curated', { write: true, modify: true }],
    ['original', { write: true, modify: false }],
    ['preview', { write: false, modify: true }],
    [false, { write: false, modify: false }],
  ])('resolves files: %s', (files, expected) => {
    expect(resolveOutputs({ files })).toMatchObject(expected)
  })

  it('turns off the listing and validation independently', () => {
    expect(resolveOutputs({ listing: false })).toMatchObject({
      listing: false,
      validate: true,
    })
    expect(resolveOutputs({ validate: false })).toMatchObject({
      listing: true,
      validate: false,
    })
  })
})

describe('assertOutputs', () => {
  it.each([
    'curated',
    'original',
    'preview',
    false,
    undefined,
  ] as const)('accepts files: %s', (files) => {
    expect(() => assertOutputs({ outputs: { files } })).not.toThrow()
  })

  it.each([
    ['skipWrite', 'outputs.files'],
    ['skipModifications', 'outputs.files'],
    ['skipValidation', 'outputs.validate'],
  ])('rejects %s whatever its value, naming %s', (flag, replacement) => {
    for (const value of [true, false]) {
      expect(() => assertOutputs({ [flag]: value })).toThrow(
        new RegExp(`^${flag} is not supported: use ${replacement}`),
      )
    }
    expect(() => assertOutputs({ [flag]: undefined })).not.toThrow()
  })

  it('tells a caller passing false to remove the flag', () => {
    expect(() => assertOutputs({ skipValidation: false } as object)).toThrow(
      'If it was false, remove it.',
    )
  })

  it.each([
    [false],
    [null],
    ['preview'],
    [[]],
  ])('rejects outputs: %j', (outputs) => {
    expect(() =>
      assertOutputs({ outputs: outputs as unknown as TOutputs }),
    ).toThrow('outputs must be an object')
  })

  it.each(['file', 'skipWrite'])('rejects an unknown key: %s', (key) => {
    expect(() => assertOutputs({ outputs: { [key]: true } })).toThrow(
      `outputs.${key} is not supported`,
    )
  })

  it.each([
    { validate: null },
    { listing: null },
    { listing: 'false' },
    { validate: 0 },
  ])('rejects a non-boolean: %j', (outputs) => {
    expect(() =>
      assertOutputs({ outputs: outputs as unknown as TOutputs }),
    ).toThrow('must be a boolean')
  })

  it.each([true, null, 'none'])('rejects files: %s', (files) => {
    expect(() =>
      assertOutputs({ outputs: { files } as unknown as TOutputs }),
    ).toThrow('outputs.files must be')
  })
})
