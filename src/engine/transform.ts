/**
 * Transforms: what the engine does to a file is chosen per file, by the first
 * transform whose matcher accepts it. A transform has two halves:
 *
 * - a route, the data the scanner evaluates on the main side of postMessage:
 *   a kind naming the transform and a matcher deciding which files it takes;
 * - a processor, registered under the same kind in the file worker (see
 *   TFileProcessor in workerHandler.ts), which handles each file routed to it.
 *
 * A route names its transform by an id, its kind unless the run has several
 * transforms of that kind (see transformId). Each run has a default transform,
 * the one a file goes to when nothing routes it. Scan messages, queued files
 * and 'apply' requests name a transform only when it is not the default, so a
 * run with one transform sends exactly the messages it sent before transforms.
 */

/**
 * Decides from a file's path, size and leading bytes whether a transform takes
 * it. Data rather than a function, so it crosses postMessage to the scan
 * worker. An empty matcher takes every file. Checks run path first, then size,
 * then signature, so a path or size mismatch reads no bytes.
 */
export type TMatcher = {
  /**
   * Regex sources, one of which the file's path must match: the path the
   * scan's excluded path globs are matched against (an S3 key, or the path
   * relative to the input root).
   */
  pathRegexes?: string[]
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
  /** The processor that handles the files routed here. */
  kind: string
  /**
   * Names this transform in messages, unique within the run. Defaults to
   * `kind`. See transformId.
   */
  id?: string
  match: TMatcher
}

/**
 * The id of the `occurrence`th (from 0) transform of a kind in a run: the kind
 * itself for the first, `kind#n` for later ones.
 */
export function transformId(kind: string, occurrence: number): string {
  return occurrence === 0 ? kind : `${kind}#${occurrence}`
}

/** The kind of the transform an id names. */
export function transformKind(id: string): string {
  const hash = id.indexOf('#')
  return hash === -1 ? id : id.slice(0, hash)
}

/** The id that names a route's transform in messages. */
export function routeId(route: TTransformRoute): string {
  return route.id ?? route.kind
}

/** What the scanner knows about a file when it routes it. */
export type TRoutedFile = {
  /** The name anomalies report the file under. */
  name: string
  /** Matched against `pathRegexes`; the name when absent. */
  path?: string
  /** NaN when unknown (an HTTP input): a size check then passes. */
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

// Matchers arrive as regex sources; each is compiled once per worker.
const compiledRegexes = new Map<string, RegExp>()

function compiled(source: string): RegExp {
  let regex = compiledRegexes.get(source)
  if (!regex) {
    regex = new RegExp(source)
    compiledRegexes.set(source, regex)
  }
  return regex
}

/** Why the matcher does not take the file, or undefined if it does. */
async function matcherMismatch(
  file: TRoutedFile,
  match: TMatcher,
): Promise<string | undefined> {
  if (
    match.pathRegexes &&
    !match.pathRegexes.some((source) =>
      compiled(source).test(file.path ?? file.name),
    )
  ) {
    return `Skipped file matching no transform: ${file.name}`
  }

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
 * The transform field of a message for a route: absent for the run's default
 * transform, named by its id.
 */
export function transformField(
  route: TTransformRoute,
  defaultTransform: string,
): { transform?: string } {
  const id = routeId(route)
  return id === defaultTransform ? {} : { transform: id }
}
