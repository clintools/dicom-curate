import type { TTransformRoute } from './engine/transform'
import type { OrganizeOptions } from './types'

/**
 * The DICOM transform: curates a file with its curation spec (curateOne). Its
 * processor is registered in applyMappingsCore.ts; this is its route.
 */

export const DICOM_TRANSFORM = 'dicom'

/**
 * (Valid) DICOM files are at least 132 bytes (128-byte preamble + 4-byte
 * signature), with "DICM" at offset 128.
 */
const DICOM_ROUTE: TTransformRoute = {
  kind: DICOM_TRANSFORM,
  match: {
    minSize: 132,
    signature: { offset: 128, ascii: 'DICM', label: 'DICOM' },
  },
}

/** 'none' copies every file unchanged, so its route takes every file. */
const DICOM_NONE_ROUTE: TTransformRoute = { kind: DICOM_TRANSFORM, match: {} }

/** The routes for a run's curation spec, in order. */
export function dicomRoutes(
  curationSpec: OrganizeOptions['curationSpec'],
): TTransformRoute[] {
  return [curationSpec === 'none' ? DICOM_NONE_ROUTE : DICOM_ROUTE]
}
