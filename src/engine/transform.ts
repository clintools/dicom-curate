/**
 * Transforms: what the engine does to a file is chosen per file, by the first
 * transform whose matcher accepts it. A transform has two halves:
 *
 * - a route, the data the scanner evaluates on the main side of postMessage:
 *   a kind naming the transform and a matcher deciding which files it takes;
 * - a processor, registered under the same kind in the file worker (see
 *   TFileProcessor in workerHandler.ts), which handles each file routed to it.
 *
 * The first transform of a run is its default. Scan messages, queued files and
 * 'apply' requests name a transform only when it is not the default, so a run
 * with one transform sends exactly the messages it sent before transforms.
 */

/**
 * Decides from a file's size and leading bytes whether a transform takes it.
 * Data rather than a function, so it crosses postMessage to the scan worker.
 * An empty matcher takes every file.
 */
export type TMatcher = {
  /** The smallest size, in bytes, of a file the transform takes. */
  minSize?: number
  /** Bytes a file the transform takes holds at an offset. */
  signature?: {
    offset: number
    /** The expected bytes, as ASCII. */
    ascii: string
    /** Names the format in the anomaly for a file without the signature. */
    label: string
  }
}

/** A transform as the scanner sees it. */
export type TTransformRoute = {
  kind: string
  match: TMatcher
}

/** What the scanner knows about a file when it routes it. */
export type TRoutedFile = {
  /** The name anomalies report the file under. */
  name: string
  size: number
  /**
   * Reads `length` bytes at `offset` as ASCII. Absent when the bytes cannot be
   * read without fetching the file (S3): a signature is then assumed to match
   * and the processor decides.
   */
  readAscii?: (offset: number, length: number) => Promise<string>
}

/**
 * The index of the first route whose matcher takes the file, or undefined if
 * none does. A file no route takes gets the anomaly explaining why the first
 * route did not take it. Matchers are evaluated in order, the size check of
 * each before its signature read.
 */
export async function routeFile(
  file: TRoutedFile,
  routes: readonly TTransformRoute[],
  fileAnomalies: string[],
): Promise<number | undefined> {
  let firstMismatch: string | undefined
  for (const [index, { match }] of routes.entries()) {
    const mismatch = await matcherMismatch(file, match)
    if (mismatch === undefined) return index
    firstMismatch ??= mismatch
  }
  if (firstMismatch !== undefined) fileAnomalies.push(firstMismatch)
  return undefined
}

/** Why the matcher does not take the file, or undefined if it does. */
async function matcherMismatch(
  file: TRoutedFile,
  match: TMatcher,
): Promise<string | undefined> {
  if (match.minSize !== undefined && file.size < match.minSize) {
    return `Skipped very small file: ${file.name} (${file.size} bytes)`
  }

  const { signature } = match
  if (signature && file.readAscii) {
    const found = await file.readAscii(signature.offset, signature.ascii.length)
    if (found !== signature.ascii) {
      return `Skipped file without ${signature.label} signature: ${file.name}`
    }
  }

  return undefined
}

/**
 * The transform field of a message for the route at `index`: absent for the
 * default (first) route.
 */
export function transformField(
  routes: readonly TTransformRoute[],
  index: number,
): { transform?: string } {
  return index === 0 ? {} : { transform: routes[index].kind }
}
