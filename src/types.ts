import type { TNaturalData } from 'dcmjs'
import type { SpecPart } from './composeSpecs'
import type { Row, TColumnMappings, TMappedValues } from './csvMapping'
import type { TPassthroughResults, TTargetPathRule } from './engine/passThrough'
import type { TRunInput } from './engine/run'
import type {
  TCustomUploader,
  TFileInfoIndex,
  THashMethod,
  THTTPOptions,
  TS3BucketOptions,
} from './engine/types'

export type {
  TPassthroughResults,
  TTargetPathInput,
  TTargetPathRule,
} from './engine/passThrough'
export * from './engine/types'

/**
 * Takes the files whose path matches one of `globs` (picomatch syntax), matched
 * like `excludedPathGlobs`: against the S3 key, or the path relative to the
 * input root.
 */
export type TPathMatcher = { globs: string[] }

/**
 * What a run does to the files a matcher takes. A file goes to the first
 * transform that takes it.
 *
 * - `dicom`: curates the file with `curationSpec`. Takes files with a DICOM
 *   signature (and, if `match` is set, a matching path).
 * - `passthrough`: copies the file unchanged to the path `targetPath` gives,
 *   by default its input path. Takes every file `match` takes, or every file.
 */
export type TTransform =
  | { kind: 'dicom'; match?: TPathMatcher }
  | {
      kind: 'passthrough'
      match?: TPathMatcher
      targetPath?: TTargetPathRule
    }

export type Iso8601Duration = string

export type TPs315Options = {
  cleanDescriptorsOption: boolean
  cleanDescriptorsExceptions: false | string[]
  retainLongitudinalTemporalInformationOptions: 'Full' | 'Off' | 'Offset'
  retainPatientCharacteristicsOption: false | string[]
  retainDeviceIdentityOption: boolean
  retainUIDsOption: 'On' | 'Off' | 'Hashed'
  retainSafePrivateOption: 'Off' | 'Quarantine'
  retainInstitutionIdentityOption: boolean
}

/** What a run produces. Omitted keys take their defaults. */
export type TOutputs = {
  // 'curated' (default): write files with the spec's modifications.
  // 'original': write files unmodified, at their input path.
  // 'preview': return `mappings` and `outputFilePath` as for 'curated', write nothing.
  // false: neither modify nor write.
  files?: 'curated' | 'original' | 'preview' | false
  // Return each file's `listing` if the spec has `collect`. Default true.
  listing?: boolean
  // Run the spec's `errors` checks. Default true.
  validate?: boolean
}

export type OrganizeOptions = {
  outputDirectory?: FileSystemDirectoryHandle | string
  outputEndpoint?: THTTPOptions | TS3BucketOptions
  curationSpec: (() => TCurationSpecification | SpecPart[]) | NoneSpecification
  table?: Row[]
  outputs?: TOutputs
  dateOffset?: Iso8601Duration
  // If true, the TMapResults values will not be accumulated and
  // will be only returned one by one in progress messages.
  // Only anomalies results will be returned by curateMany() and the final
  // 'done' progress message.
  skipCollectingMappings?: boolean
  // Hash algorithm to use when calculating & comparing original and mapped file hashes.
  // Used in conjunction with fileInfoIndex.
  // Defaults to 'md5'.
  hashMethod?: THashMethod
  // Part size (in bytes) used by the upstream S3 multipart upload.
  // Only relevant when hashMethod is 'aws-s3-etag-2025': files larger than
  // this threshold produce a composite ETag-style hash; smaller files produce
  // a plain MD5. Defaults to 5 * 1024 * 1024 (5 MB), matching the
  // @aws-sdk/lib-storage Upload class default.
  hashPartSize?: number
  // optional previous file info map keyed by "path/name"
  // if set, used to determine if mapping can be skipped for files that appear unchanged
  fileInfoIndex?: TFileInfoIndex
  // Optional glob patterns to exclude files by path during scanning.
  // Patterns are matched against the full file path (e.g., S3 object key, or
  // relative path from the input directory root).
  // Example: ['**/logs/**'] excludes any file under a 'logs' directory.
  // Uses picomatch glob syntax.
  excludedPathGlobs?: string[]
  // Maximum number of concurrent mapping workers. Must be an integer between
  // 1 and 64; anything else is rejected rather than clamped.
  // Defaults to the platform's hardware concurrency (capped at 8).
  // Reducing this limits peak memory usage at the cost of slower throughput.
  workerCount?: number
  // Silence (ms) before the stall watchdog recovers stuck mapping workers, or
  // fails the run if setup or the scan goes quiet. An integer of at least 1000;
  // default 10 min. Keep it above the slowest file's map and upload plus 40 s
  // of upload retries. Throttled timers in a hidden tab stretch it to ~10 min.
  stallTimeoutMs?: number
  /**
   * Custom uploader for resumable / chunked uploads.
   * Mutually exclusive with outputEndpoint.
   * The uploader runs on the main thread; when curateMany() is used, the
   * mapped file's ReadableStream is transferred zero-copy from the worker
   * and handed directly to the uploader.
   */
  outputUploader?: TCustomUploader
  // Optional AbortSignal to cancel processing. When aborted, all workers are
  // hard-terminated and curateMany rejects with a DOMException (name: 'AbortError').
  // Equivalent to reloading the page — partially written files are detected and
  // re-processed on the next run via the hash-based fileInfoIndex check.
  signal?: AbortSignal
  /**
   * The transforms, in order: each file goes to the first that takes it. By
   * default `[{ kind: 'dicom' }]`, or `[{ kind: 'passthrough' }]` for
   * `curationSpec: 'none'`, which cannot be combined with a `dicom` transform.
   * Files given as `inputFiles` or `inputUrls` are not scanned, so are routed
   * by their path alone.
   */
  transforms?: TTransform[]
  /**
   * What happens to a file no transform takes. 'anomaly' (default) reports it
   * as a scan anomaly; 'passthrough' copies it unchanged to its input path.
   */
  unmatchedFiles?: 'anomaly' | 'passthrough'
} & TRunInput

export type TMappingOptions = {
  columnMappings?: TColumnMappings
  curationSpec: (() => TCurationSpecification | SpecPart[]) | NoneSpecification
  outputs?: TOutputs
  dateOffset?: Iso8601Duration
}

export type TSerializedMappingOptions = Omit<
  TMappingOptions,
  'curationSpec'
> & {
  curationSpecStr: string
}

// Includes deep sequences
type TAttr = { [name: string]: string | TAttr[] }

/**
 * A file's result. Narrow on `transform`: a pass-through file's result has no
 * DICOM fields (`sourceInstanceUID`, `mappings`, `quarantine`).
 */
export type TMapResults = TDicomMapResults | TPassthroughResults

/** A DICOM file's result, or a scan finding's. */
export type TDicomMapResults = {
  /** Absent on DICOM results, as before transforms. */
  transform?: 'dicom'
  sourceInstanceUID: string
  // may be omitted if no file has been written
  outputFilePath?: string
  // optional information about the source file (size, name, path, mtime)
  fileInfo?: {
    name: string
    size: number
    path: string
    mtime?: string
    // present when parsing failed
    parseError?: string
    preMappedHash?: string
    postMappedHash?: string
  }
  // optional hashes for input/output state
  // SHA-256 hex string of the file read from disk prior to mapping
  // and of the file after mapping
  // these will be present in fileInfo for traceability

  mappings: {
    // objectpath: deep object access string compatible with lodash get/set
    // TAttr[]: exclude individual { key: value } objects
    [objectPath: string]:
      | [string, 'replace', string, string | TAttr[]]
      | [string, 'delete', string, undefined]
  }
  anomalies: string[]
  errors: string[]
  /**
   * Set on a scan error whose `fileInfo` names a directory, not a file. A
   * `handle` fileInfo then holds a `FileSystemDirectoryHandle`.
   */
  scanTarget?: 'directory'
  /**
   * The file never finished mapping: its worker crashed, exited, failed to
   * initialise, sent an unrecognised reply, or was recycled by the stall
   * watchdog. The file may be valid and worth a retry, but it may also be what
   * killed the worker, in which case it kills a retry's too: bound retries.
   */
  workerLost?: true
  /** Upload/write failures only (retryable). Separate from `errors` which
   *  contains DICOM validation issues that cannot be resolved by retrying. */
  uploadErrors?: string[]
  quarantine: { [objectPath: string]: string }
  listing?: {
    info: TMappingTwoPassInfo[]
    collectByValue: [...TMappingTwoPassCollect, string | number][]
    // Full lookups map for this file, so consumers can group rows by an
    // arbitrary lookup key (including ones not referenced by any collect[]
    // entry). Required for `output`, where collect may be empty.
    lookups: { [lookupField: string]: string }
  }
  mappedBlob?: Blob
  // Optional info when the mapped output was uploaded to a remote target.
  // For custom uploaders, `url` holds the URL-encoded output key (not a resolvable URL).
  outputUpload?: { url: string; status: number; etag?: string }
  // If true, mapping was skipped because the file appears unchanged from previous run
  // New semantics: mappingRequired indicates that mapping must be applied.
  // This replaces the old `noMappingRequired` flag (inverted semantics).
  mappingRequired?: boolean
  // Set when the file was excluded by a preExclude or postExclude in the curation spec.
  // 'pre': excluded before mapping (original tags); 'post': excluded after output path computed.
  excluded?: 'pre' | 'post'
  // Set when the table has no row for the file and its `listing` is returned. The
  // file is not written, and `errors` has no entry for the missing row unless
  // `preExclude` or `postExclude` looked it up too.
  unmapped?: true
  // Time in ms for curation logic
  curationTime?: number
}

export type TPs315EElement = {
  name: string
  keyword: string
  tag: string
  stdCompIOD: 'Y' | 'N'
  id: string
  basicProfile: string
  cleanDescOpt?: string
  cleanStructContOpt?: string
  rtnLongFullDatesOpt?: string
  rtnLongModifDatesOpt?: string
  rtnUIDsOpt?: string
  rtnPatCharsOpt?: string
  rtnDevIdOpt?: string
  rtnInstIdOpt?: string
  cleanGraphOpt?: string
  rtnSafePrivOpt?: string
  // introduced by us
  exceptCondition?: (attrs: TNaturalData) => boolean
}

export type TParser = {
  getFrom(source: string, identifier: string): string | number
  getFilePathComp: (component: string | number | symbol) => string
  getMapping: ((value: string) => string | number) | undefined
  getDicom: (attrName: string) => any
  // Reads the file meta information group (group 0002) — not the dataset. Use
  // for MediaStorageSOPClassUID, which is where a DICOMDIR declares its SOP class.
  // Returns the ORIGINAL value even in postExclude, where getDicom has already
  // switched to de-identified values. Non-string meta values read as undefined.
  getMetaDicom: (attrName: string) => string | undefined
  missingDicom: (attrName: string) => boolean
  protectUid: (uid: string) => string
  addDays: (dicomDateString: string, offsetDays: number) => string
  FILENAME: symbol
  FILEBASENAME: symbol
}

// Parser passed to postExclude — same as TParser but with the computed output path attached.
// Use parser.outputFilePath to access the output path; parser.getFilePathComp() still
// returns input path components (as in preExclude).
export type TPostExcludeParser = TParser & {
  outputFilePath: string
}

// Optional aggregation marker on an info entry. When omitted, the value is
// treated as first-wins within a summary row group. 'list' collects distinct
// values across the group. The union is open for forward-compatible modes
// (e.g. 'count', 'set', 'min', 'max') added later without breaking specs.
type TMappingTwoPassInfoMode = 'list'
type TMappingTwoPassInfo =
  | [name: string, value: string]
  | [name: string, value: string, mode: TMappingTwoPassInfoMode]
type TMappingTwoPassCollect = [
  value: string,
  format: RegExp | string[],
  lookupField: string,
]

// Summary table the consumer builds from each file's `listing`: one CSV row
// per unique value of lookups[rowKey].
type TSummaryOutput = {
  // CSV path relative to the curation output root, e.g.
  // 'reports/series_summary.csv'.
  path: string
  // A key of the `lookups` map returned by collect(). Defines the row group.
  rowKey: string
}

type TCollect = (
  parser: Pick<TParser, 'getDicom' | 'getFilePathComp' | 'getFrom'>,
) => {
  lookups: { [lookupField: string]: string }
  info: TMappingTwoPassInfo[]
  collect: TMappingTwoPassCollect[]
}

// `output` is a summary table built from the `listing` that `collect` returns, so
// needs `collect`. composeSpecs merges per key: a later spec part replaces only
// the keys it sets.
type TAdditionalData = { mapping?: TMappedValues } & (
  | { collect?: TCollect; output?: never }
  | { collect: TCollect; output: TSummaryOutput }
)

type HPPrimitive =
  | string
  | number
  | boolean
  | null
  | RegExp
  | ((...args: any[]) => any)
export type HPValue = HPPrimitive | { [k: string]: HPValue } | HPValue[]

export type HostProps = Record<string, HPValue>

export type NoneSpecification = 'none'

export type TCurationSpecification<THost extends HostProps = HostProps> = {
  version: string
  modifyDicomHeader: (parser: TParser) => { [keyword: string]: string }
  outputFilePathComponents: (parser: TParser) => string[]
  errors: (parser: TParser) => [message: string, failure: boolean][]
  dicomPS315EOptions: TPs315Options | 'Off'
  inputPathPattern: string
  hostProps: THost
  additionalData?: TAdditionalData
  excludedFiletypes?: string[]
  // Called with original (pre-mapping) DICOM tags. Return true to exclude (skip) the file.
  //
  // Example — skip files whose Patient ID doesn't match the expected format:
  //   preExclude: (parser) => !/^AB\d{2}-\d{3}$/.test(parser.getDicom('PatientID')),
  preExclude?: (parser: TParser) => boolean
  // Called after the output path is computed and PS315E de-identification has run.
  // parser.getDicom() returns de-identified tag values at this point.
  // Use parser.outputFilePath to access the computed output path.
  // Return true to exclude (skip) writing/uploading the file.
  //
  // Example — skip files mapped into an 'exclude' output folder, or with an unwanted modality:
  //   postExclude: (parser) =>
  //     parser.outputFilePath.includes('/exclude/') || parser.getDicom('Modality') === 'SR',
  postExclude?: (parser: TPostExcludeParser) => boolean
}

type TProgressMessageBase = {
  totalFiles?: number
  processedFiles?: number
  // Whether the directory scan has finished. Until it has, `totalFiles` is a
  // lower bound the scanner is still revising, not an exact denominator.
  scanComplete?: boolean
  // Gaps of over 3 min between stall watchdog checks, from suspension, timer
  // throttling or a blocked main thread; excluded from stall detection. Absent
  // until the first one. Shorter delays are also excluded but not reported.
  // `totalMs` sums each reported gap in full.
  suspensions?: { count: number; totalMs: number }
}

type TProgressMessageProgress = TProgressMessageBase & {
  response: 'progress'
  mapResults?: TMapResults
  error?: Error
}

export type TProgressMessageDone = TProgressMessageBase & {
  response: 'done'
  mapResultsList: TMapResults[]
}

export type TProgressMessage = TProgressMessageProgress | TProgressMessageDone
