import * as dcmjs from 'dcmjs'
import { assertRunOptions } from './assertRunOptions'
import { composeSpecs } from './composeSpecs'
import curateDict from './curateDict'
import { describeParseError } from './describeParseError'
import {
  cancellableReadableStreamIterable,
  LazyCompositeBlob,
  readableStreamToAsyncIterable,
} from './engine/blobUtil'
import { hashStream, phiSafeToken } from './engine/hash'
import { OUTPUT_DIRECTORY_ERROR } from './engine/passThrough'
import { readInputFile } from './engine/readInput'
import { checkUnchangedSource, hashSourceFile } from './engine/unchanged'
import { writeOutput } from './engine/writeOutput'
import { assertOutputs, resolveOutputs } from './outputs'
import type {
  TDicomMapResults,
  TFileInfo,
  THashMethod,
  TMappingOptions,
  TOutputTarget,
} from './types'

export type TCurateOneArgs = {
  fileInfo: TFileInfo
  outputTarget: TOutputTarget
  mappingOptions: TMappingOptions
  // hash algorithm to use when previousSourceFileInfo is provided. Defaults to 'md5'.
  // Supported values: 'md5', 'aws-s3-etag-2025', 'crc64' (NVMe-style), 'crc32', or 'sha256'.
  hashMethod?: THashMethod
  // Part size (in bytes) for 'aws-s3-etag-2025' hash method. Defaults to 5 MB.
  hashPartSize?: number
  // If provided, curateOne() will skip processing the file if the passed values
  // match the current properties of the input file.
  previousSourceFileInfo?: {
    size?: number
    mtime?: string
    preMappedHash?: string
  }
  // The caller may not know the name of the mapped file in advance
  // so this callback can be used to provide previous mapped file info by mapped name
  // once it is known.
  // If this callback is provided and it returns a postMappedHash that matches
  // what curateOne generated, then the output file is not written again.
  previousMappedFileInfo?: (mappedFileName: string) => Promise<
    | {
        postMappedHash?: string
      }
    | undefined
  >
  /**
   * Custom upload handler. When outputTarget.custom is set this must be
   * provided. Receives the mapped file as a ReadableStream; consume it exactly
   * once. The worker-side adapter (uploadViaMain) transfers the ReadableStream
   * directly to the main thread as a transferable object.
   */
  uploader?: (args: {
    key: string
    stream: ReadableStream<Uint8Array>
    size: number
    contentType?: string
    headers?: Record<string, string>
    signal?: AbortSignal
  }) => Promise<{ etag?: string }>
  /** AbortSignal forwarded to the custom uploader so it can cancel in-flight requests. */
  signal?: AbortSignal
}

// dcmjs reports an undefined value length (0xFFFFFFFF) as -1.
const UNDEFINED_LENGTH = -1

// dcmjs applies untilTag and the top-level NumberOfFrames inside sequence
// items, so nested Pixel Data (Icon Image Sequence) throws or is mis-sized.
// Keep both at the top level, matching the sync reader. See #331.
class TopLevelUntilTagReader extends dcmjs.async.AsyncDicomReader {
  private sequenceDepth = 0
  /** Set when a sequence item holds encapsulated (compressed) Pixel Data. */
  nestedEncapsulatedPixelData = false

  async readSequence(
    listener: { information?: { numberOfFrames?: unknown } },
    sqTagInfo: unknown,
    options?: dcmjs.data.ReadFileOptions,
  ) {
    const { information } = listener
    const numberOfFrames = information?.numberOfFrames
    if (information) information.numberOfFrames = undefined
    this.sequenceDepth++
    try {
      return await super.readSequence(listener, sqTagInfo, {
        ...options,
        untilTag: null,
      })
    } finally {
      this.sequenceDepth--
      if (information) information.numberOfFrames = numberOfFrames
    }
  }

  readPixelData(tagInfo: { length: number }) {
    if (this.sequenceDepth > 0 && tagInfo.length === UNDEFINED_LENGTH) {
      this.nestedEncapsulatedPixelData = true
    }
    return super.readPixelData(tagInfo)
  }
}

// DicomDict.write encapsulates only the top-level Pixel Data. A nested
// encapsulated Pixel Data would be written back with an explicit length, its
// compressed bytes then read as native pixels. See #331.
export const NESTED_ENCAPSULATED_PIXEL_DATA_ERROR =
  'Encapsulated Pixel Data inside a sequence (e.g. Icon Image Sequence) cannot be re-encoded: remove the sequence or leave the header unmodified'

// An empty path targets the output root itself: EISDIR on disk, and every file
// onto the same object on S3 or HTTP.
export const EMPTY_OUTPUT_FILE_PATH_ERROR =
  'outputFilePathComponents returned an empty path: file not written'

function hasNestedPixelData(
  dataset: dcmjs.DicomDataset,
  nested = false,
): boolean {
  return Object.entries(dataset).some(
    ([tag, element]) =>
      (nested && tag === '7FE00010') ||
      (element.vr === 'SQ' &&
        (element.Value ?? []).some((item) =>
          hasNestedPixelData(item as dcmjs.DicomDataset, true),
        )),
  )
}

// The streaming reader stores each Pixel Data frame as a list of fragments, but
// DicomDict.write expects one ArrayBuffer per frame and keeps only the first
// fragment. One fragment per frame is valid for the top-level Pixel Data in
// every transfer syntax; a nested encapsulated one is not re-encoded at all
// (NESTED_ENCAPSULATED_PIXEL_DATA_ERROR). See #331.
function mergePixelDataFragments(dataset: dcmjs.DicomDataset): void {
  for (const [tag, element] of Object.entries(dataset)) {
    if (tag === '7FE00010' && element.Value) {
      element.Value = (element.Value as unknown[]).map((frame) =>
        Array.isArray(frame) ? concatBuffers(frame) : frame,
      ) as typeof element.Value
    } else if (element.vr === 'SQ') {
      for (const item of element.Value ?? []) {
        mergePixelDataFragments(item as dcmjs.DicomDataset)
      }
    }
  }
}

function concatBuffers(buffers: ArrayBuffer[]): ArrayBuffer {
  if (buffers.length === 1) return buffers[0]
  const merged = new Uint8Array(buffers.reduce((n, b) => n + b.byteLength, 0))
  let offset = 0
  for (const buffer of buffers) {
    merged.set(new Uint8Array(buffer), offset)
    offset += buffer.byteLength
  }
  return merged.buffer
}

export async function curateOne({
  fileInfo,
  outputTarget,
  mappingOptions,
  hashMethod,
  hashPartSize,
  previousSourceFileInfo,
  previousMappedFileInfo,
  uploader,
  signal,
}: TCurateOneArgs): Promise<
  // anomalies is minimally present.
  Omit<Partial<TDicomMapResults>, 'anomalies'> & {
    anomalies: TDicomMapResults['anomalies']
  }
> {
  assertOutputs(mappingOptions)
  const composedSpec =
    mappingOptions.curationSpec === 'none'
      ? undefined
      : composeSpecs(mappingOptions.curationSpec())
  if (composedSpec) assertRunOptions(composedSpec, mappingOptions)
  const outputs = resolveOutputs(mappingOptions.outputs)

  const startTime = performance.now()

  // 1) Read the file, and 2) its mtime if available
  const { file, mtime } = await readInputFile(fileInfo)

  let preMappedHash: string | undefined
  let postMappedHash: string | undefined

  // 4) decide if we can skip mapping based on previousSourceFileInfo
  const unchangedSource = await checkUnchangedSource({
    file,
    fileInfo,
    mtime,
    previousSourceFileInfo,
    hashMethod,
    hashPartSize,
  })
  preMappedHash = unchangedSource.preMappedHash
  const { canSkip } = unchangedSource

  const noMapResult = (
    outputFilePath?: string,
    knownPostMappedHash?: string,
  ) => {
    const retval: TDicomMapResults = {
      sourceInstanceUID: `unchanged_${fileInfo.name.replace(/[^a-zA-Z0-9]/g, '_')}`,
      mappings: {},
      anomalies: [],
      errors: [],
      quarantine: {},
      mappingRequired: false,
      fileInfo: {
        name: fileInfo.name,
        size: fileInfo.size,
        path: fileInfo.path,
        mtime: previousSourceFileInfo?.mtime,
        preMappedHash: preMappedHash,
        ...(knownPostMappedHash !== undefined && {
          postMappedHash: knownPostMappedHash,
        }),
      },
      // include curationTime even when skipped to measure hashing/check time
      curationTime: performance.now() - startTime,
      outputFilePath,
    }
    return retval
  }

  const hasFilter = !!(composedSpec?.preExclude ?? composedSpec?.postExclude)

  if (canSkip && previousSourceFileInfo && !hasFilter) {
    return noMapResult()
  }

  // 5) parse DICOM
  let mappedDicomData: {
    write: (...args: any[]) => ArrayBuffer | Blob | Promise<ArrayBuffer | Blob>
  }
  let clonedMapResults: TDicomMapResults

  if (mappingOptions.curationSpec !== 'none') {
    dcmjs.log.setLevel(dcmjs.log.levels.ERROR)
    dcmjs.log.getLogger('validation.dcmjs').setLevel(dcmjs.log.levels.SILENT)
    let dicomData: dcmjs.data.DicomDict
    // Byte offset within `file` where the PixelData tag (7FE0,0010) starts.
    // When set, pixel data is appended to the re-serialised header as a
    // zero-copy Blob slice rather than being loaded into memory.
    let pixelDataOffset = -1
    // A nested encapsulated Pixel Data parses, but cannot be re-encoded.
    let nestedEncapsulatedPixelData = false
    try {
      const reader = new TopLevelUntilTagReader()
      const parseFeed = cancellableReadableStreamIterable(file.stream())
      const feedDone = reader.stream.fromAsyncStream(parseFeed.iterable)
      // Build a "never resolves, only rejects" sentinel from feedDone so we can
      // race it against readFile() without letting a normal feedDone resolution
      // exit the race too early (fromAsyncStream resolves after setComplete() but
      // before readFile() finishes parsing the buffered data).
      //
      // Attaching .catch() here also prevents "Uncaught (in promise)" in the
      // failure case: if the underlying ReadableStream fails (e.g. a mode-0000
      // file that Chrome reads via its network service and reports as
      // "TypeError: network error"), feedDone rejects while readFile() is still
      // blocked inside ensureAvailable() — which has no timeout and can only be
      // woken by addBuffer/setComplete, calls that never come when fromAsyncStream
      // threw. Without this early .catch() the browser fires "Uncaught (in
      // promise)" before the finally block ever runs.
      const feedErrorSignal = new Promise<never>((_, reject) => {
        feedDone.catch(reject)
      })
      // Stop reading at the top-level PixelData tag.  The fixed dcmjs read()
      // loop breaks out of the scan when readTagHeader() returns
      // {untilTag: true}, leaving stream.offset pointing at the byte
      // immediately after the 4-byte tag (i.e. the VR field for explicit-LE).
      // Subtracting 4 gives the start of the PixelData tag, which is exactly
      // the offset we need for the slice.
      try {
        // Race readFile against feedErrorSignal: on a normal run feedErrorSignal
        // stays pending forever so readFile wins; on stream failure feedErrorSignal
        // rejects immediately, breaking the deadlock where readFile() would hang
        // waiting for data that will never arrive.
        await Promise.race([
          reader.readFile({
            ignoreErrors: true,
            noCopy: true,
            untilTag: '7FE00010',
          }),
          feedErrorSignal,
        ])
      } finally {
        // Do not await feedDone without cancelling first: dcmjs fromAsyncStream
        // appends every chunk to an internal buffer until the source ends.
        await parseFeed.cancel()
        await feedDone.catch(() => {})
        if (typeof reader.stream.consume === 'function') {
          reader.stream.consume()
        }
      }

      const rawOffset = reader.stream.offset - 4
      if (rawOffset > 0 && rawOffset < file.size) {
        pixelDataOffset = rawOffset
      }

      mergePixelDataFragments(reader.dict)
      nestedEncapsulatedPixelData = reader.nestedEncapsulatedPixelData
      dicomData = new dcmjs.data.DicomDict(reader.meta)
      dicomData.dict = reader.dict
    } catch (error) {
      console.warn(
        `[dicom-curate] Could not parse ${fileInfo.name} as DICOM data:`,
        error,
      )
      const mapResults = {
        // PHI-safe strings: the raw filename is intentionally omitted because
        // anomalies/errors are shared between the private (input) log and the
        // server-bound (output) log. The raw name/path is carried only in
        // fileInfo, keeping it in the private log. See #283.
        anomalies: [`Could not parse file as DICOM data`],
        errors: [`File is not a valid DICOM file or is corrupted`],
        sourceInstanceUID: `invalid_${phiSafeToken(`${fileInfo.path}/${fileInfo.name}`)}`,
        fileInfo: {
          name: fileInfo.name,
          size: fileInfo.size,
          path: fileInfo.path,
          mtime,
          preMappedHash,
          parseError: describeParseError(error),
        },
        curationTime: performance.now() - startTime,
      }

      return mapResults
    }
    // 6) perform mapping

    ;({ dicomData: mappedDicomData, mapResults: clonedMapResults } = curateDict(
      `${fileInfo.path}/${fileInfo.name}`,
      dicomData,
      mappingOptions,
    ))

    const headerChanged = Object.keys(clonedMapResults.mappings).length > 0
    // Only a re-serialised header re-encodes the nested Pixel Data; unchanged
    // files keep their original bytes, and a removed sequence is not written.
    const wouldReencodeNestedEncapsulated =
      nestedEncapsulatedPixelData &&
      headerChanged &&
      hasNestedPixelData((mappedDicomData as dcmjs.data.DicomDict).dict)

    // If the spec produced no DICOM header changes, short-circuit to
    // preserve the original file bytes (the dcmjs round-trip is not byte-preserving).
    if (!headerChanged) {
      mappedDicomData = {
        write: () => file,
      }
    } else if (pixelDataOffset >= 0) {
      // Append PixelData from the original file as a zero-copy Blob slice.
      const origWrite = mappedDicomData.write.bind(mappedDicomData)
      const pixelBlob = file.slice(pixelDataOffset)
      mappedDicomData = {
        write: (options?: any) => {
          const headerBuf = origWrite(options) as ArrayBuffer
          return new LazyCompositeBlob(headerBuf, pixelBlob)
        },
      }
    }

    // File excluded by preExclude or postExclude — skip write and return immediately.
    if (clonedMapResults.excluded) {
      clonedMapResults.mappingRequired = false
      clonedMapResults.fileInfo = {
        name: fileInfo.name,
        size: fileInfo.size,
        path: fileInfo.path,
        mtime,
        preMappedHash,
      }
      clonedMapResults.curationTime = performance.now() - startTime
      return clonedMapResults
    }

    // No mtime or hash in fileInfo: copied into fileInfoIndex, they would skip the
    // file as unchanged once the table has its row.
    if (clonedMapResults.unmapped) {
      clonedMapResults.mappingRequired = true
      clonedMapResults.fileInfo = {
        name: fileInfo.name,
        size: fileInfo.size,
        path: fileInfo.path,
      }
      clonedMapResults.curationTime = performance.now() - startTime
      return clonedMapResults
    }

    // Without a target the result is a Blob, which needs no path.
    const hasOutputTarget =
      outputTarget?.directory !== undefined ||
      !!(outputTarget?.http || outputTarget?.s3 || outputTarget?.custom)

    // Not written: a re-encoded header would carry the compressed icon as native
    // pixels, and an empty path would target the output root.
    const notWrittenError = wouldReencodeNestedEncapsulated
      ? NESTED_ENCAPSULATED_PIXEL_DATA_ERROR
      : outputs.write && hasOutputTarget && !clonedMapResults.outputFilePath
        ? EMPTY_OUTPUT_FILE_PATH_ERROR
        : undefined
    if (notWrittenError) {
      const { outputFilePath: _notWritten, ...unwritten } = clonedMapResults
      return {
        ...unwritten,
        errors: [...unwritten.errors, notWrittenError],
        mappingRequired: true,
        fileInfo: {
          name: fileInfo.name,
          size: fileInfo.size,
          path: fileInfo.path,
          // Copied into fileInfoIndex, they would skip the file as unchanged once
          // the spec gives it a path.
          ...(notWrittenError !== EMPTY_OUTPUT_FILE_PATH_ERROR && {
            mtime,
            preMappedHash,
          }),
        },
        curationTime: performance.now() - startTime,
      }
    }

    // Indicate that mapping was required (we didn't hit the early-skip branch above)
    // Previously mappingRequired was only set to false when skipping; ensure it's
    // explicitly set to true when mapping was performed so consumers can rely on
    // the flag being present in both cases.
    clonedMapResults.mappingRequired = true
  } else {
    // If curationSpec is 'none', we skip all mapping and just pass through the original data with minimal mapResults
    mappedDicomData = {
      write: () => file,
    }
    clonedMapResults = {
      sourceInstanceUID: `passthrough_${fileInfo.name.replace(/[^a-zA-Z0-9]/g, '_')}`,
      mappings: {},
      anomalies: [],
      errors: [],
      quarantine: {},
      fileInfo: {
        name: fileInfo.name,
        size: fileInfo.size,
        path: fileInfo.path,
        mtime,
        preMappedHash,
      },
      outputFilePath: `${fileInfo.path}/${fileInfo.name}`,
      mappingRequired: false,
    }
  }

  // If we didn't compute preMappedHash yet, do it now
  if (!preMappedHash) {
    preMappedHash = await hashSourceFile(
      file,
      fileInfo.name,
      hashMethod,
      hashPartSize,
    )
  }

  // 7) write output if requested
  if (outputs.write) {
    const dirPath = clonedMapResults
      .outputFilePath!.split('/')
      .slice(0, -1)
      .join('/')
    const fileName = clonedMapResults.outputFilePath!.split('/').slice(-1)[0]

    const modifiedData = await mappedDicomData.write({
      allowInvalidVRLength: true,
    })
    // Normalize to Blob so all downstream paths stream rather than holding
    // the full file in memory.  When write() already returns a Blob (zero-copy
    // header+pixel-data concat) no extra copy is made here.
    const modifiedBlob: Blob =
      modifiedData instanceof Blob
        ? modifiedData
        : new Blob([modifiedData], { type: 'application/octet-stream' })

    // Stream through once for hashing — no full materialization.
    postMappedHash = await hashStream(
      readableStreamToAsyncIterable(modifiedBlob.stream()),
      hashMethod ?? 'md5',
      hashPartSize,
    )

    const previousPostMappedHash = previousMappedFileInfo
      ? (await previousMappedFileInfo(clonedMapResults.outputFilePath!))
          ?.postMappedHash
      : undefined

    if (
      previousPostMappedHash !== undefined &&
      previousPostMappedHash === postMappedHash
    ) {
      // The listing describes the source file, so an unchanged output keeps it:
      // without it the file drops out of the summary table.
      return {
        ...noMapResult(clonedMapResults.outputFilePath, postMappedHash),
        ...(clonedMapResults.listing && { listing: clonedMapResults.listing }),
      }
    }

    const written = await writeOutput(clonedMapResults, {
      outputTarget,
      dirPath,
      fileName,
      modifiedBlob,
      mtime,
      preMappedHash,
      postMappedHash,
      uploader,
      signal,
    })
    if (!written) {
      // Retryable: without fileInfo, nothing marks the file unchanged.
      clonedMapResults.uploadErrors = [
        ...(clonedMapResults.uploadErrors ?? []),
        OUTPUT_DIRECTORY_ERROR,
      ]
      return clonedMapResults
    }
  }

  // 8) attach fileInfo and return
  clonedMapResults.fileInfo = {
    name: fileInfo.name,
    size: fileInfo.size,
    path: fileInfo.path,
    mtime,
    preMappedHash,
    postMappedHash,
  }

  clonedMapResults.curationTime = performance.now() - startTime

  return clonedMapResults
}
