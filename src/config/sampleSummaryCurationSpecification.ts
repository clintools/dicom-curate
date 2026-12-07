import type { TCurationSpecification } from '../types'

/*
 * Sample of a summary-table curation specification.
 *
 * It declares `additionalData.output`, so consumers aggregate the per-file
 * `listing` into a CSV summary table written to `output.path`. Run it with
 * `outputs: { files: false }`: de-identification is off, so a write run either
 * fails on the empty output path or, with `files: 'original'`, copies each
 * original file unchanged. A spec that does write curated DICOMs returns the
 * summary data in the same run.
 *
 * One CSV row is emitted per unique value of `lookups[output.rowKey]`
 * (here, per unique SeriesInstanceUID). The CSV columns are the `info`
 * entries, in declaration order:
 *   StudyInstanceUID, SeriesInstanceUID, SeriesDescription,
 *   FolderX, FolderY, SOPInstanceUIDs
 *
 * `info` entries default to first-wins within a row group. The optional third
 * tuple element 'list' aggregates distinct values across the group, joined
 * with ';' (used here for SOPInstanceUIDs so every instance is captured).
 */
export function sampleSummaryCurationSpecification(): TCurationSpecification {
  const hostProps = { protocolNumber: 'Demo' }

  return {
    inputPathPattern: 'any',

    additionalData: {
      collect: (parser) => ({
        lookups: {
          PerSeries: parser.getDicom('SeriesInstanceUID'),
        },
        info: [
          ['StudyInstanceUID', parser.getDicom('StudyInstanceUID')],
          ['SeriesInstanceUID', parser.getDicom('SeriesInstanceUID')],
          ['SeriesDescription', parser.getDicom('SeriesDescription')],
          ['FolderX', parser.getFilePathComp(0)],
          ['FolderY', parser.getFilePathComp(1)],
          ['SOPInstanceUIDs', parser.getDicom('SOPInstanceUID'), 'list'],
        ],
        collect: [],
      }),
      output: {
        path: 'reports/series_summary.csv',
        rowKey: 'PerSeries',
      },
    },

    version: '4.0',
    hostProps,

    // No de-identification or header modification in summary mode.
    dicomPS315EOptions: 'Off',
    modifyDicomHeader: () => ({}),
    // Unused when consumers run with `outputs: { files: false }`.
    outputFilePathComponents: () => [],
    errors: () => [],
  }
}
