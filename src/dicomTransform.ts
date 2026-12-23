import type { TMatcher } from './engine/transform'

/**
 * The DICOM transform: curates a file with its curation spec (curateOne). Its
 * processor is registered in applyMappingsCore.ts; its route is built in
 * runTransforms.ts.
 */

export const DICOM_TRANSFORM = 'dicom'

/**
 * (Valid) DICOM files are at least 132 bytes (128-byte preamble + 4-byte
 * signature), with "DICM" at offset 128.
 */
export const DICOM_MATCH: TMatcher = {
  minSize: 132,
  signature: { offset: 128, ascii: 'DICM', label: 'DICOM' },
}
