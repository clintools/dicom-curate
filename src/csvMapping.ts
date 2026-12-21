type TFieldValue = number | string

export type Row = { [columnName: string]: TFieldValue }

export type TMappedValues = {
  [key: string]: {
    value: (
      // parser: Pick<TParser, 'getDicom' | 'getFilePathComp' | 'getFrom'>,
      parser: {
        getDicom: (attrName: string) => any
        getFilePathComp: (component: string | number | symbol) => string
        getFrom: (source: string, identifier: string) => string | number
      },
    ) => string | number // is TFieldValue
    replace: (row: Row) => TFieldValue
    lookup: (row: Row) => TFieldValue
  }
}

export type TColumnMappings = {
  /** original rows, so that replace(row) can work */
  rows: Row[]

  /** for each mappingKey, a map from that mapping’s lookup(row) → rowIndex */
  rowIndexByFieldValue: {
    // `mappingKey` per the definitions in `mapping`
    [mappingKey: string]: {
      [fieldValue: TFieldValue]: number
    }
  }
}

export function csvTextToRows(csvText: string): Row[] {
  const lines = csvText.trim().split(/\r\n|\r|\n/)

  if (lines.length < 2) {
    return []
  }

  const headers = lines[0].split(',').map((h) => h.trim())

  // Build Row[] from the remaining lines
  return lines.slice(1).map((line) => {
    const cells = line.split(',').map((c) => c.trim())

    const obj: Row = {}
    headers.forEach((h, i) => {
      obj[h] = cells[i] ?? ''
    })
    return obj
  })
}

export function extractColumnMappings(
  rows: Row[],
  mapping: TMappedValues,
): TColumnMappings {
  // No prototype, so a row whose value is `__proto__` is indexed like any other.
  const rowIndexByFieldValue: TColumnMappings['rowIndexByFieldValue'] =
    Object.create(null)

  for (const key of Object.keys(mapping)) {
    const fn = mapping[key].lookup
    rowIndexByFieldValue[key] = Object.create(null)
    rows.forEach((row, i) => {
      const v = fn(row)
      // It's a denormalized dataset, so we don't care if the index is overwritten
      // by a later row with the same value.
      rowIndexByFieldValue[key][v] = i
    })
  }

  return { rows, rowIndexByFieldValue }
}

export function extractCsvMappings(
  csvText: string,
  mapping: TMappedValues,
): TColumnMappings {
  const rows = csvTextToRows(csvText)

  return extractColumnMappings(rows, mapping)
}

export class MissingRowError extends Error {
  override readonly name = 'MissingRowError'

  // The key only: the value can identify the patient, and errors are shared
  // with the server-bound log.
  constructor(readonly mappingKey: string) {
    super(`No row for ${mappingKey}`)
  }
}

export function getCsvMapping(
  columnMappings: TColumnMappings,
  mapping: TMappedValues,
  mappingKey: string,
  value: TFieldValue,
): TFieldValue {
  const rowIndex = columnMappings.rowIndexByFieldValue[mappingKey]
  // Own keys only: posted to a worker, the index regains its prototype, so
  // `constructor` or `toString` would match an inherited property.
  const rowIdx = Object.hasOwn(rowIndex, value) ? rowIndex[value] : undefined

  if (rowIdx == null) {
    throw new MissingRowError(mappingKey)
  }

  return mapping[mappingKey].replace(columnMappings.rows[rowIdx])
}
