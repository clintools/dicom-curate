import {
  deserializeMappingOptions,
  serializeMappingOptions,
} from './serializeMappingOptions'
import type { TMappingOptions } from './types'

describe('serializeMappingOptions with none specification', () => {
  it('serializes none as curationSpecStr none', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: 'none',
      outputs: { files: false, validate: false },
      dateOffset: 'P1D',
    }

    const serialized = serializeMappingOptions(mappingOptions)

    expect(serialized.curationSpecStr).toBe('none')
    expect(serialized.outputs).toEqual({ files: false, validate: false })
    expect(serialized.dateOffset).toBe('P1D')
  })

  it('deserializes curationSpecStr none back to none literal', () => {
    const deserialized = deserializeMappingOptions({
      curationSpecStr: 'none',
      outputs: { files: 'original' },
      dateOffset: 'P2D',
    })

    expect(deserialized.curationSpec).toBe('none')
    expect(deserialized.outputs).toEqual({ files: 'original' })
    expect(deserialized.dateOffset).toBe('P2D')
  })

  it('round-trips none mapping options without mutating other fields', () => {
    const original: TMappingOptions = {
      curationSpec: 'none',
      outputs: { validate: false },
      dateOffset: 'P3D',
    }

    const serialized = serializeMappingOptions(original)
    const roundTripped = deserializeMappingOptions(serialized)

    expect(roundTripped).toEqual(original)
  })

  it('round-trips function curation specs through serialize and deserialize', () => {
    const original: TMappingOptions = {
      curationSpec: () => [],
    }

    const { curationSpec } = deserializeMappingOptions(
      serializeMappingOptions(original),
    )

    expect(typeof curationSpec).toBe('function')
    if (typeof curationSpec !== 'function') {
      throw new Error('expected function curation spec')
    }
    expect(curationSpec()).toEqual([])
  })
})

describe('function specification deserialization', () => {
  it('deserializes and invokes a function curation spec', () => {
    const serialized = serializeMappingOptions({
      curationSpec: () => [],
    })

    const { curationSpec } = deserializeMappingOptions(serialized)

    expect(typeof curationSpec).toBe('function')
    if (typeof curationSpec !== 'function') {
      throw new Error('expected function curation spec')
    }
    expect(curationSpec()).toEqual([])
  })

  it('round-trips outputs with a function curation spec', () => {
    const original: TMappingOptions = {
      curationSpec: () => [],
      outputs: { files: 'preview', validate: false },
      dateOffset: 'P1D',
    }

    const roundTripped = deserializeMappingOptions(
      serializeMappingOptions(original),
    )

    expect(roundTripped.outputs).toEqual({ files: 'preview', validate: false })
    expect(roundTripped.dateOffset).toBe('P1D')
    const { curationSpec: roundTrippedSpec } = roundTripped
    if (typeof roundTrippedSpec !== 'function') {
      throw new Error('expected function curation spec')
    }
    expect(roundTrippedSpec()).toEqual([])
  })
})
