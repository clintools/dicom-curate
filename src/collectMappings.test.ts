import * as dcmjs from 'dcmjs'
import { sample } from '../testdata/sample'
import collectMappings from './collectMappings'
import { sample2PassCurationSpecification } from './config/sample2PassCurationSpecification'
import { extractColumnMappings } from './csvMapping'
import { defaultPs315Options } from './deidentifyPS315E'
import type { TCurationSpecification, TMappingOptions, TParser } from './types'

// A minimal spec that maps input path 'study/subject/test.dcm' to the same
// output path, so no filename replacement occurs and outputFilePath is predictable.
function makeSpec(
  overrides: Partial<TCurationSpecification> = {},
): () => TCurationSpecification {
  return () => ({
    version: '4.0',
    inputPathPattern: 'study/subject',
    hostProps: {},
    dicomPS315EOptions: 'Off',
    modifyDicomHeader: () => ({}),
    outputFilePathComponents: () => ['study', 'subject', 'test.dcm'],
    errors: () => [],
    ...overrides,
  })
}

describe('collectMappings with none specification', () => {
  it('returns early with naturalized dataset and empty map results', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: 'none',
    }

    const [naturalData, mapResults] = collectMappings(
      'some/input/file.dcm',
      sample,
      mappingOptions,
    )

    const expectedNaturalData =
      dcmjs.data.DicomMetaDictionary.naturalizeDataset(sample.dict)

    expect(naturalData).toEqual(expectedNaturalData)
    expect(mapResults).toEqual({
      sourceInstanceUID: '',
      outputFilePath: '',
      mappings: {},
      anomalies: [],
      errors: [],
      quarantine: {},
    })
  })

  it('does not require function-style curation spec details in none mode', () => {
    const mappingOptions = {
      curationSpec: 'none',
      // missing fields that would otherwise be used on the non-none branch
      columnMappings: undefined,
      outputs: undefined,
    } as TMappingOptions

    expect(() =>
      collectMappings('input.dcm', sample, mappingOptions),
    ).not.toThrow()
  })
})

describe('collectMappings preExclude', () => {
  it('sets excluded: pre and returns early when preExclude returns true', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: makeSpec({ preExclude: () => true }),
    }

    const [, mapResults] = collectMappings(
      'study/subject/test.dcm',
      sample,
      mappingOptions,
    )

    expect(mapResults.excluded).toBe('pre')
    expect(mapResults.mappings).toEqual({})
    expect(mapResults.outputFilePath).toBe('')
  })

  it('continues normally when preExclude returns false', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: makeSpec({ preExclude: () => false }),
    }

    const [, mapResults] = collectMappings(
      'study/subject/test.dcm',
      sample,
      mappingOptions,
    )

    expect(mapResults.excluded).toBeUndefined()
    expect(mapResults.outputFilePath).toBe('study/subject/test.dcm')
  })

  it('passes original DICOM tags to preExclude via parser.getDicom', () => {
    let capturedPatientId: string | undefined

    const mappingOptions: TMappingOptions = {
      curationSpec: makeSpec({
        preExclude: (parser) => {
          capturedPatientId = parser.getDicom('PatientID')
          return false
        },
      }),
    }

    collectMappings('study/subject/test.dcm', sample, mappingOptions)

    // sample has PatientID '00100020' → 'Test Long String'
    expect(capturedPatientId).toBe('Test Long String')
  })

  it('does not call postExclude when preExclude returns true', () => {
    const postExclude = vi.fn(() => false)

    const mappingOptions: TMappingOptions = {
      curationSpec: makeSpec({ preExclude: () => true, postExclude }),
    }

    collectMappings('study/subject/test.dcm', sample, mappingOptions)

    expect(postExclude).not.toHaveBeenCalled()
  })
})

describe('collectMappings postExclude', () => {
  it('sets excluded: post and skips header mappings when postExclude returns true', () => {
    const modifyDicomHeader = vi.fn(() => ({ PatientID: 'REPLACED' }))

    const mappingOptions: TMappingOptions = {
      curationSpec: makeSpec({
        postExclude: () => true,
        modifyDicomHeader,
      }),
    }

    const [, mapResults] = collectMappings(
      'study/subject/test.dcm',
      sample,
      mappingOptions,
    )

    expect(mapResults.excluded).toBe('post')
    expect(mapResults.mappings).toEqual({})
    expect(modifyDicomHeader).not.toHaveBeenCalled()
  })

  it('continues normally when postExclude returns false', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: makeSpec({ postExclude: () => false }),
    }

    const [, mapResults] = collectMappings(
      'study/subject/test.dcm',
      sample,
      mappingOptions,
    )

    expect(mapResults.excluded).toBeUndefined()
  })

  it('exposes the computed output file path via parser.outputFilePath', () => {
    let capturedPath: string | undefined

    const mappingOptions: TMappingOptions = {
      curationSpec: makeSpec({
        outputFilePathComponents: () => ['out', 'dir', 'file.dcm'],
        postExclude: (parser) => {
          capturedPath = parser.outputFilePath
          return false
        },
      }),
    }

    collectMappings('study/subject/test.dcm', sample, mappingOptions)

    // When outputFilePath differs from inputFilePath, the filename segment is
    // replaced with `${modality}_${uid}.dcm`; verify the directory prefix.
    expect(capturedPath).toMatch(/^out\/dir\//)
  })

  it('exposes DICOM tags via parser.getDicom in postExclude', () => {
    let capturedModality: string | undefined

    const mappingOptions: TMappingOptions = {
      curationSpec: makeSpec({
        postExclude: (parser) => {
          capturedModality = parser.getDicom('Modality')
          return false
        },
      }),
    }

    collectMappings('study/subject/test.dcm', sample, mappingOptions)

    // sample has Modality '00080060' → 'TEST_CODE'
    expect(capturedModality).toBe('TEST_CODE')
  })
})

describe('collectMappings listing', () => {
  type ListingCollect = (parser: {
    getDicom: (attrName: string) => any
    getFilePathComp: (component: string | number | symbol) => string
    getFrom: (source: string, identifier: string) => string | number
  }) => {
    lookups: { [lookupField: string]: string }
    info: (
      | [name: string, value: string]
      | [name: string, value: string, mode: 'list']
    )[]
    collect: [value: string, format: RegExp | string[], lookupField: string][]
  }

  function listingSpec(collect: ListingCollect): () => TCurationSpecification {
    return () =>
      makeSpec({
        additionalData: { collect },
      })()
  }

  it('emits the full lookups map on the listing', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: listingSpec(() => ({
        lookups: { PerSeries: 'series-1', PerStudy: 'study-1' },
        info: [['Label', 'value']],
        collect: [],
      })),
    }

    const [, mapResults] = collectMappings(
      'study/subject/test.dcm',
      sample,
      mappingOptions,
    )

    expect(mapResults.listing).toBeDefined()
    expect(mapResults.listing!.lookups).toEqual({
      PerSeries: 'series-1',
      PerStudy: 'study-1',
    })
  })

  it('passes through the optional info aggregation mode marker', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: listingSpec(() => ({
        lookups: { PerSeries: 'series-1' },
        info: [
          ['StudyInstanceUID', 'study-1'],
          ['SOPInstanceUIDs', 'sop-1', 'list'],
        ],
        collect: [],
      })),
    }

    const [, mapResults] = collectMappings(
      'study/subject/test.dcm',
      sample,
      mappingOptions,
    )

    expect(mapResults.listing!.info).toEqual([
      ['StudyInstanceUID', 'study-1'],
      ['SOPInstanceUIDs', 'sop-1', 'list'],
    ])
  })

  it('preserves the mode marker while flattening single-element PN values', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: listingSpec(() => ({
        lookups: { PerSeries: 'series-1' },
        info: [
          // dcmjs single-element PN array of digits -> flattened to Alphabetic,
          // while the 'list' marker is retained.
          ['PatientID', [{ Alphabetic: '12345' }] as unknown as string, 'list'],
        ],
        collect: [],
      })),
    }

    const [, mapResults] = collectMappings(
      'study/subject/test.dcm',
      sample,
      mappingOptions,
    )

    expect(mapResults.listing!.info).toEqual([['PatientID', '12345', 'list']])
  })

  it('still resolves collectByValue lookup values', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: listingSpec(() => ({
        lookups: { PerSeries: 'series-1' },
        info: [],
        collect: [['Comment', /.*/, 'PerSeries']],
      })),
    }

    const [, mapResults] = collectMappings(
      'study/subject/test.dcm',
      sample,
      mappingOptions,
    )

    // collectByValue appends lookups[lookupField] as the final tuple element.
    expect(mapResults.listing!.collectByValue).toEqual([
      ['Comment', /.*/, 'PerSeries', 'series-1'],
    ])
  })
})

describe('collectMappings outputs', () => {
  const inputPath = 'study/subject/test.dcm'
  const run = (
    curationSpec: TMappingOptions['curationSpec'],
    outputs?: TMappingOptions['outputs'],
  ) => collectMappings(inputPath, sample, { curationSpec, outputs })[1]

  it('calls collect() unless listing is false', () => {
    const collect = vi.fn(() => ({ lookups: {}, info: [], collect: [] }))
    const spec = makeSpec({ additionalData: { collect } })

    expect(run(spec, { listing: false }).listing).toBeUndefined()
    expect(collect).not.toHaveBeenCalled()

    expect(run(spec).listing).toBeDefined()
  })

  it('calls errors() unless validate is false', () => {
    const errors = vi.fn((): [string, boolean][] => [['bad file', true]])
    const spec = makeSpec({ errors })

    expect(run(spec, { validate: false }).errors).toEqual([])
    expect(errors).not.toHaveBeenCalled()

    expect(run(spec).errors).toEqual(['bad file'])
  })

  it("returns the mappings and output path for 'preview', neither for false", () => {
    const spec = makeSpec({
      modifyDicomHeader: () => ({ PatientID: 'NEW-ID' }),
      outputFilePathComponents: () => ['curated', 'test.dcm'],
    })

    const preview = run(spec, { files: 'preview' })
    expect(preview.mappings.PatientID[3]).toBe('NEW-ID')
    expect(preview.outputFilePath).toMatch(/^curated\//)

    const none = run(spec, { files: false })
    expect(none.mappings).toEqual({})
    expect(none.outputFilePath).toBe(inputPath)
  })

  it('collects the 2-pass form with no table', () => {
    const { listing, errors } = run(sample2PassCurationSpecification, {
      files: false,
      validate: false,
    })

    expect(listing!.collectByValue.length).toBeGreaterThan(0)
    expect(errors).toEqual([])
  })
})

describe('collectMappings with no table row', () => {
  const additionalData = {
    mapping: {
      subject: {
        value: () => 'PATIENT-1',
        lookup: (row) => row.oldId,
        replace: (row) => row.newId,
      },
    },
    collect: () => ({
      lookups: { subject: 'PATIENT-1' },
      info: [],
      collect: [],
    }),
  } satisfies TCurationSpecification['additionalData']

  const listing = {
    lookups: { subject: 'PATIENT-1' },
    info: [],
    collectByValue: [],
  }

  const subject = (parser: TParser) => String(parser.getMapping!('subject'))

  // The table has a row, but not this file's.
  const run = (
    overrides: Partial<TCurationSpecification>,
    outputs?: TMappingOptions['outputs'],
  ) =>
    collectMappings('study/subject/test.dcm', sample, {
      curationSpec: makeSpec({
        additionalData,
        dicomPS315EOptions: defaultPs315Options,
        ...overrides,
      }),
      columnMappings: extractColumnMappings(
        [{ oldId: 'OTHER', newId: 'NEW' }],
        additionalData.mapping,
      ),
      outputs,
    })[1]

  const missInErrors: Partial<TCurationSpecification> = {
    errors: (p) => [['bad subject', subject(p) === '']],
  }
  const missInHeader: Partial<TCurationSpecification> = {
    modifyDicomHeader: (p) => ({ PatientID: subject(p) }),
  }
  const hooks: [string, Partial<TCurationSpecification>][] = [
    ['errors', missInErrors],
    [
      'outputFilePathComponents',
      { outputFilePathComponents: (p) => [subject(p), 'test.dcm'] },
    ],
    ['modifyDicomHeader', missInHeader],
  ]

  it.each(hooks)('returns only the listing when %s finds no row', (_, hook) => {
    // Exact, so mappings from the de-identification before modifyDicomHeader
    // would fail it.
    expect(run(hook)).toEqual({
      sourceInstanceUID: expect.any(String),
      mappings: {},
      anomalies: ['Not written: no table row for subject'],
      errors: [],
      quarantine: {},
      listing,
      unmapped: true,
    })
  })

  it.each(hooks)('throws from %s when no listing is returned', (_, hook) => {
    expect(() => run(hook, { listing: false })).toThrow('No row for subject')
    expect(() =>
      run({ ...hook, additionalData: { mapping: additionalData.mapping } }),
    ).toThrow('No row for subject')
  })

  it('keeps validation and postExclude errors but not de-identification ones', () => {
    // No dateOffset, so de-identification records an error per date.
    const result = run({
      ...missInHeader,
      errors: () => [['bad file', true]],
      postExclude: () => {
        throw new Error('boom')
      },
      dicomPS315EOptions: {
        ...defaultPs315Options,
        retainLongitudinalTemporalInformationOptions: 'Offset',
      },
    })

    expect(result.unmapped).toBe(true)
    expect(result.errors).toEqual([
      'bad file',
      'postExclude threw an error: boom — treating file as included (fail-safe)',
    ])
  })

  it('throws any other hook error', () => {
    const modifyDicomHeader = () => {
      throw new Error('boom')
    }

    expect(() => run({ modifyDicomHeader })).toThrow('boom')
  })

  it('maps a file whose spec handles the missing row', () => {
    const result = run({
      modifyDicomHeader: (p) => {
        try {
          return { PatientID: subject(p) }
        } catch {
          return { PatientID: 'FALLBACK' }
        }
      },
    })

    expect(result.unmapped).toBeUndefined()
    expect(result.mappings.PatientID[3]).toBe('FALLBACK')
  })

  it("adds no anomaly for 'preview', which never writes", () => {
    const result = run(missInHeader, { files: 'preview' })

    expect(result.unmapped).toBe(true)
    expect(result.anomalies).toEqual([])
  })

  it('keeps a preExclude failure', () => {
    const result = run({
      ...missInErrors,
      preExclude: () => {
        throw new Error('boom')
      },
    })

    expect(result.unmapped).toBe(true)
    expect(result.errors).toEqual([
      'preExclude threw an error: boom — treating file as included (fail-safe)',
    ])
  })
})

describe('collectMappings filter error handling', () => {
  it('treats file as included and records error when preExclude throws', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: makeSpec({
        preExclude: () => {
          throw new Error('boom in preExclude')
        },
      }),
    }

    const [, mapResults] = collectMappings(
      'study/subject/test.dcm',
      sample,
      mappingOptions,
    )

    expect(mapResults.excluded).toBeUndefined()
    expect(mapResults.errors).toContain(
      'preExclude threw an error: boom in preExclude — treating file as included (fail-safe)',
    )
  })

  it('treats file as included and records error when postExclude throws', () => {
    const mappingOptions: TMappingOptions = {
      curationSpec: makeSpec({
        postExclude: () => {
          throw new Error('boom in postExclude')
        },
      }),
    }

    const [, mapResults] = collectMappings(
      'study/subject/test.dcm',
      sample,
      mappingOptions,
    )

    expect(mapResults.excluded).toBeUndefined()
    expect(mapResults.errors).toContain(
      'postExclude threw an error: boom in postExclude — treating file as included (fail-safe)',
    )
  })
})
