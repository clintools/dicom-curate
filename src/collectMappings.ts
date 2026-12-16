import type { TDicomData, TNaturalData } from 'dcmjs'
import * as dcmjs from 'dcmjs'
import { get as _get } from 'lodash'
import { composeSpecs } from './composeSpecs'
import deidentifyPS315E from './deidentifyPS315E'
import getParser from './getParser'
import { resolveOutputs } from './outputs'
import type { TMappingOptions, TMapResults } from './types'

export default function collectMappings(
  inputFilePath: string,
  dicomData: TDicomData,
  mappingOptions: TMappingOptions,
): [TNaturalData, TMapResults] {
  const mapResults: TMapResults = {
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

  // preExclude: original DICOM tags visible via parser.getDicom / parser.getMetaDicom
  let preExcludeError: string | undefined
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
      return [naturalData, mapResults]
    }
  } catch (e) {
    preExcludeError = `preExclude threw an error: ${e instanceof Error ? e.message : String(e)} — treating file as included (fail-safe)`
  }

  // List all validation errors
  if (outputs.validate) {
    mapResults.errors = finalSpec
      .errors(parser)
      .filter(([, failure]) => failure)
      .map(([message]) => message)
  }

  if (preExcludeError) {
    mapResults.errors.push(preExcludeError)
  }

  // Not gated on outputs.write: a write run returns the listing too.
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

  if (outputs.modify && finalSpec.dicomPS315EOptions !== 'Off') {
    deidentifyPS315E({
      naturalData,
      dicomPS315EOptions: finalSpec.dicomPS315EOptions,
      dateOffset: mappingOptions.dateOffset,
      mapResults,
      originalDicomDict: dicomData.dict,
    })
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
      return [naturalData, mapResults]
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
    const dicomMap = finalSpec.modifyDicomHeader(parser)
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

  return [naturalData, mapResults]
}
