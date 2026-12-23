import type { TDicomData, TNaturalData } from 'dcmjs'
import * as dcmjs from 'dcmjs'
import { get as _get } from 'lodash'
import { composeSpecs } from './composeSpecs'
import { MissingRowError } from './csvMapping'
import deidentifyPS315E from './deidentifyPS315E'
import getParser from './getParser'
import { resolveOutputs } from './outputs'
import type {
  TCurationSpecification,
  TDicomMapResults,
  TMappingOptions,
  TParser,
} from './types'

export default function collectMappings(
  inputFilePath: string,
  dicomData: TDicomData,
  mappingOptions: TMappingOptions,
): [TNaturalData, TDicomMapResults] {
  const mapResults: TDicomMapResults = {
    // original UID for this dicomData
    sourceInstanceUID: '',
    // assembled string of path components
    outputFilePath: '',
    mappings: {},
    // a list of text strings describing any unexpected contents of the data
    anomalies: [],
    errors: [],
    quarantine: {},
  }

  if (mappingOptions.curationSpec === 'none') {
    return [
      dcmjs.data.DicomMetaDictionary.naturalizeDataset(dicomData.dict),
      mapResults,
    ]
  }

  const outputs = resolveOutputs(mappingOptions.outputs)

  // Make make the naturalized data so parser code operates on with tags not hex
  const naturalData = dcmjs.data.DicomMetaDictionary.naturalizeDataset(
    dicomData.dict,
  )
  // File meta group (0002), kept separate from the dataset so preExclude can
  // reach MediaStorageSOPClassUID. Absent on a file that was not read from
  // Part 10 bytes, so guard rather than assume.
  const naturalMetaData = dicomData.meta
    ? dcmjs.data.DicomMetaDictionary.naturalizeDataset(dicomData.meta)
    : undefined
  mapResults.sourceInstanceUID = naturalData.SOPInstanceUID

  const finalSpec = composeSpecs(mappingOptions.curationSpec())

  // create a parser object to be used in the eval'ed mappingFunctions
  const parser = getParser(
    finalSpec.inputPathPattern,
    inputFilePath,
    naturalData,
    finalSpec.dicomPS315EOptions,
    mappingOptions.columnMappings,
    finalSpec.additionalData,
    naturalMetaData,
  )

  try {
    applySpec({
      inputFilePath,
      dicomData,
      dateOffset: mappingOptions.dateOffset,
      outputs,
      finalSpec,
      parser,
      naturalData,
      mapResults,
    })
  } catch (e) {
    if (!(e instanceof MissingRowError) || !mapResults.listing) throw e

    return [
      naturalData,
      {
        sourceInstanceUID: mapResults.sourceInstanceUID,
        mappings: {},
        // The key only: the looked-up value can identify the patient, and
        // anomalies are shared with the server-bound log.
        anomalies: outputs.write
          ? [`Not written: no table row for ${e.mappingKey}`]
          : [],
        errors: mapResults.errors,
        quarantine: {},
        listing: mapResults.listing,
        unmapped: true,
      },
    ]
  }

  return [naturalData, mapResults]
}

/**
 * Run the spec's hooks, filling in `mapResults`. Throws MissingRowError if a hook
 * looks up a value the table has no row for.
 */
function applySpec({
  inputFilePath,
  dicomData,
  dateOffset,
  outputs,
  finalSpec,
  parser,
  naturalData,
  mapResults,
}: {
  inputFilePath: string
  dicomData: TDicomData
  dateOffset: TMappingOptions['dateOffset']
  outputs: ReturnType<typeof resolveOutputs>
  finalSpec: TCurationSpecification
  parser: TParser
  naturalData: TNaturalData
  mapResults: TDicomMapResults
}): void {
  // preExclude: original DICOM tags visible via parser.getDicom / parser.getMetaDicom
  try {
    if (finalSpec.preExclude?.(parser)) {
      mapResults.excluded = 'pre'
      // Write pass only, like benign scan anomalies: emitting on the
      // form-generation pass too would double-count the file.
      //
      // Name only, never the full path: anomalies are shared with the
      // server-bound log, and the raw path is carried in fileInfo instead.
      if (outputs.write) {
        mapResults.anomalies.push(
          `Skipped pre-excluded file: ${parser.getFilePathComp(parser.FILENAME)}`,
        )
      }
      return
    }
  } catch (e) {
    mapResults.errors.push(
      `preExclude threw an error: ${e instanceof Error ? e.message : String(e)} — treating file as included (fail-safe)`,
    )
  }

  // Not gated on outputs.write: a write run returns the listing too. Runs
  // before errors(), which can call getMapping: a file with no table row still
  // needs its listing.
  if (outputs.listing && finalSpec.additionalData?.collect) {
    const { lookups, info, collect } = finalSpec.additionalData.collect(parser)
    const collectByValue = collect.map((item) => {
      const [, , lookupField] = item
      const lookupValue = lookups[lookupField]
      return [...item, lookupValue] as [...typeof item, typeof lookupValue]
    })

    // FIXME: Bug in dcmjs. Flatten single-element PN arrays, preserving any
    // optional aggregation mode marker (3rd tuple element) untouched.
    const cleanedInfo = info.map((item) => {
      if (
        Array.isArray(item[1]) &&
        item[1].length === 1 &&
        typeof item[1][0] === 'object' &&
        'Alphabetic' in item[1][0] &&
        /^\d+$/.test(item[1][0].Alphabetic)
      ) {
        return (
          item.length > 2
            ? [item[0], item[1][0].Alphabetic, item[2]]
            : [item[0], item[1][0].Alphabetic]
        ) as typeof item
      } else {
        return item
      }
    })

    mapResults.listing = { info: cleanedInfo, collectByValue, lookups }
  }

  // List all validation errors, ahead of any preExclude failure
  if (outputs.validate) {
    mapResults.errors.unshift(
      ...finalSpec
        .errors(parser)
        .filter(([, failure]) => failure)
        .map(([message]) => message),
    )
  }

  if (outputs.modify) {
    mapResults.outputFilePath = finalSpec
      .outputFilePathComponents(parser)
      .join('/')
  } else {
    // When skipping modifications, preserve the input path structure so the
    // file is written to the output directory with its original relative path.
    mapResults.outputFilePath = inputFilePath
  }

  const rawModality = naturalData.Modality
  let modalityStr = ''
  if (typeof rawModality === 'string') {
    modalityStr = rawModality
  } else if (Array.isArray(rawModality) && rawModality.length > 0) {
    modalityStr = String(rawModality[0])
  }
  const modality = modalityStr.trim().replace(/\W/g, '') || 'OT'

  // Where deidentifyPS315E's errors sit in mapResults.errors.
  let deidentifyErrors = { start: 0, count: 0 }
  if (outputs.modify && finalSpec.dicomPS315EOptions !== 'Off') {
    const start = mapResults.errors.length
    deidentifyPS315E({
      naturalData,
      dicomPS315EOptions: finalSpec.dicomPS315EOptions,
      dateOffset,
      mapResults,
      originalDicomDict: dicomData.dict,
    })
    deidentifyErrors = { start, count: mapResults.errors.length - start }
    // Name the file with the de-identified UID, keeping the source UID out of the
    // path. deidentifyPS315E only records the replacement: curateDict applies it.
    // A UID set by modifyDicomHeader isn't reflected (#357).
    const uidMapping = mapResults.mappings.SOPInstanceUID
    const mappedInstanceUID =
      uidMapping?.[1] === 'replace' && typeof uidMapping[3] === 'string'
        ? uidMapping[3]
        : naturalData.SOPInstanceUID
    if (mapResults.outputFilePath && mappedInstanceUID) {
      const parts = mapResults.outputFilePath.split('/')
      parts[parts.length - 1] = `${modality}_${mappedInstanceUID}.dcm`
      mapResults.outputFilePath = parts.join('/')
    }
  } else if (mapResults.outputFilePath) {
    // if NOT de-identified: avoid restructure collision (src1/file1, src2/file1 -> tgt/file1 overwrite)
    // by using original SOP Instance UID as filename when output path differs from input.
    // When output path === input path (no-op spec), keep original filename.
    const normaliseFilename = (p: string) =>
      p.replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
    if (
      normaliseFilename(mapResults.outputFilePath) !==
      normaliseFilename(inputFilePath)
    ) {
      const parts = mapResults.outputFilePath.split('/')
      parts[parts.length - 1] =
        `${modality}_${mapResults.sourceInstanceUID}.dcm`
      mapResults.outputFilePath = parts.join('/')
    }
  }

  // postExclude: output path is finalised; parser.getDicom() returns de-identified
  // values — but parser.getMetaDicom() still returns the original meta group.
  try {
    if (
      finalSpec.postExclude?.({
        ...parser,
        outputFilePath: mapResults.outputFilePath,
      })
    ) {
      mapResults.excluded = 'post'
      // Write pass only — see the preExclude note above.
      if (outputs.write) {
        mapResults.anomalies.push(
          `Skipped post-excluded file: ${parser.getFilePathComp(parser.FILENAME)}`,
        )
      }
      return
    }
  } catch (e) {
    mapResults.errors.push(
      `postExclude threw an error: ${e instanceof Error ? e.message : String(e)} — treating file as included (fail-safe)`,
    )
  }

  // Moving this after collectMappingsInData as this should take precedence.
  // collect the tag mappings before assigning them into dicomData
  // - Note the mappingFunctions return a dictionary called 'dicomModifications' of functions to call
  //   for each tag they want to map
  if (outputs.modify) {
    let dicomMap: ReturnType<TCurationSpecification['modifyDicomHeader']>
    try {
      dicomMap = finalSpec.modifyDicomHeader(parser)
    } catch (e) {
      // An unmapped file drops its de-identification, errors included, as it
      // isn't written.
      if (e instanceof MissingRowError) {
        mapResults.errors.splice(deidentifyErrors.start, deidentifyErrors.count)
      }
      throw e
    }
    for (const attrPath in dicomMap) {
      // This overrides any default action if attrPath is the same
      mapResults.mappings[attrPath] = [
        _get(naturalData, attrPath),
        'replace',
        'mappingFunction',
        dicomMap[attrPath],
      ]
    }
  }
}
