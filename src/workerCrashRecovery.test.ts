/**
 * Integration tests for mapping worker crash recovery.
 *
 * Both scan and mapping workers are mocked:
 * - Scan workers use MockScanWorker that reads real files from disk
 * - Mapping workers use MockWorker with configurable crash behaviors
 *
 * Test DICOM files are created on disk via testutils/dicomFixtures.
 *
 * IMPORTANT: The mapping worker pool uses LIFO (stack) dispatch -- the last
 * worker pushed to availableMappingWorkers is the first to receive work.
 * Since workers are created in index order, worker[N-1] gets the first file.
 * Crash workers should be placed at the END of the behaviors array so they
 * are guaranteed to receive files.
 */

import { cpus } from 'node:os'
import {
  cleanupTestDicomDir,
  createTestDicomDir,
} from '../testutils/dicomFixtures'
import type { MockWorkerBehavior } from '../testutils/mockMappingWorker'
import {
  configureMockMappingWorkers,
  getMockWorkersCreated,
  getNextMockBehavior,
  MockWorker,
  registerMockWorker,
  resetMockWorkers,
} from '../testutils/mockMappingWorker'
import { MockScanWorker } from '../testutils/mockScanWorker'
import type {
  TCurationSpecification,
  TDicomMapResults,
  TProgressMessage,
} from './types'

let scanWorkerInstance: MockScanWorker | undefined

vi.doMock('./engine/worker', () => ({
  createWorker: async (scriptPath: string | URL, _options?: any) => {
    const urlStr = scriptPath.toString()

    if (urlStr.includes('scanDirectoryWorker')) {
      scanWorkerInstance = new MockScanWorker()
      return scanWorkerInstance as unknown as Worker
    }

    const behavior = getNextMockBehavior()
    const mock = new MockWorker(behavior)
    registerMockWorker(mock)
    return mock as unknown as Worker
  },
  fixupNodeWorkerEnvironment: async () => {},
}))

const { curateMany } = await import('./index')
// Imported alongside curateMany so a test can drive the pool into states the
// public API can no longer produce -- the wedge the watchdog exists to break.
const pool = await import('./mappingWorkerPool')

const WORKER_COUNT = Math.max(3, Math.min(cpus().length || 1, 8))

/** Create a behaviors array with normal workers first, crash workers last (LIFO). */
function makeBehaviors(
  ...crashBehaviors: MockWorkerBehavior[]
): MockWorkerBehavior[] {
  const normals: MockWorkerBehavior[] = Array(
    WORKER_COUNT - crashBehaviors.length,
  ).fill('normal')
  // Crash workers go last so they're popped first from the LIFO stack
  return [...normals, ...crashBehaviors]
}

async function flushMicrotasks(rounds = 1): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }
}

/** Let any already-scheduled setTimeout(0) work run to completion. */
async function settle(): Promise<void> {
  for (let tick = 0; tick < 10; tick++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** Drive real timers until `predicate` holds; the mock workers reply on setTimeout(0). */
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let tick = 0; tick < 500; tick++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('waitFor: condition was never met')
}

function queuedFile(name: string) {
  return {
    fileInfo: { kind: 'path', path: '/wedged', name, size: 1 } as any,
    scanAnomalies: [],
  }
}

function minimalSpec() {
  return {
    version: '4.0' as const,
    hostProps: {
      protocolNumber: 'crash-recovery-test',
    },
  } as unknown as TCurationSpecification
}

describe('worker crash recovery', () => {
  let testDir: string

  beforeAll(() => {
    testDir = createTestDicomDir(10)
  })

  afterAll(() => {
    cleanupTestDicomDir(testDir)
  })

  afterEach(() => {
    scanWorkerInstance?.terminate()
    scanWorkerInstance = undefined
    vi.useRealTimers()
    resetMockWorkers()
  })

  it('all files process normally with no crashes (baseline)', async () => {
    configureMockMappingWorkers(Array(WORKER_COUNT).fill('normal'))

    const result = await curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)
    expect(result.mapResultsList).toHaveLength(10)

    const errors = result.mapResultsList!.filter(
      (r) => r.errors && r.errors.length > 0,
    )
    expect(errors).toHaveLength(0)
  })

  it('recovers from onerror and reports file as mapping error', async () => {
    configureMockMappingWorkers(makeBehaviors('crash-onerror'))

    const result = await curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)

    const crashErrors = result.mapResultsList!.filter((r) =>
      r.errors?.some((e) => e.includes('Simulated worker crash')),
    )
    expect(crashErrors.length).toBeGreaterThanOrEqual(1)
    expect(crashErrors.every((r) => r.workerLost === true)).toBe(true)
    const mapped = result.mapResultsList!.filter(
      (r) => !crashErrors.includes(r),
    )
    expect(mapped.some((r) => r.workerLost !== undefined)).toBe(false)

    // Replacement worker created (total > initial pool size)
    expect(getMockWorkersCreated().length).toBeGreaterThan(WORKER_COUNT)
  })

  it('reports a worker script that failed to load as a mapping error', async () => {
    configureMockMappingWorkers(makeBehaviors('load-failure'))

    const result = await curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    expect(result.response).toBe('done')
    const loadErrors = result.mapResultsList!.filter((r) =>
      r.errors?.some((e) => e.includes('Worker script failed to load')),
    )
    expect(loadErrors.length).toBeGreaterThanOrEqual(1)
  })

  it('recovers from unexpected exit (non-zero code)', async () => {
    configureMockMappingWorkers(makeBehaviors('crash-exit'))

    const result = await curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)

    const exitErrors = result.mapResultsList!.filter((r) =>
      r.errors?.some((e) => e.includes('exited unexpectedly')),
    )
    expect(exitErrors.length).toBeGreaterThanOrEqual(1)
  })

  it('handles multiple worker crashes without hanging', async () => {
    configureMockMappingWorkers(
      makeBehaviors('crash-onerror', 'crash-exit', 'crash-onerror'),
    )

    const result = await curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)
    expect(result.mapResultsList).toHaveLength(10)

    const allErrors = result.mapResultsList!.filter(
      (r) => r.errors && r.errors.length > 0,
    )
    expect(allErrors.length).toBeGreaterThanOrEqual(1)
  })

  it('double-recovery guard prevents counting file twice', async () => {
    configureMockMappingWorkers(makeBehaviors('crash-onerror-and-exit'))

    const result = await curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)
    expect(result.mapResultsList).toHaveLength(10)
  })

  it('stall watchdog terminates stuck workers', async () => {
    vi.useFakeTimers()

    configureMockMappingWorkers(makeBehaviors('hang'))

    const curatePromise = curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    // The mock scan worker uses setTimeout(0) per file, and mock mapping
    // workers use setTimeout(0) for responses. With fake timers, each
    // vi.advanceTimersByTime() + microtask flush processes one tick.
    // We need enough ticks for: 10 file emissions + 9 normal worker
    // responses + dispatch cycles.
    for (let i = 0; i < 200; i++) {
      vi.advanceTimersByTime(1)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    }

    // Now 9 normal files should be processed and 1 is stuck (hanging).
    // Advance past the stall watchdog timeout (10 minutes).
    // The watchdog checks every 60s, so advance in 60s chunks.
    for (let i = 0; i < 11; i++) {
      vi.advanceTimersByTime(60 * 1000)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    }

    // Let the recovery, replacement worker creation, and final dispatch complete
    for (let i = 0; i < 50; i++) {
      vi.advanceTimersByTime(1)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    }

    const result = await curatePromise

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)

    const stallErrors = result.mapResultsList!.filter((r) =>
      r.errors?.some((e) => e.includes('stalled')),
    )
    expect(stallErrors.length).toBeGreaterThanOrEqual(1)
  }, 30_000)

  it('waits a full timeout after a page suspension before recovering a stuck worker', async () => {
    vi.useFakeTimers()

    configureMockMappingWorkers(makeBehaviors('hang'))

    const progressMessages: TProgressMessage[] = []
    const curatePromise = curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      (msg) => progressMessages.push(msg),
    )

    const advance = async (ms: number, times: number) => {
      for (let i = 0; i < times; i++) {
        vi.advanceTimersByTime(ms)
        await flushMicrotasks()
      }
    }

    // 9 files mapped, 1 stuck on the hanging worker.
    await advance(1, 200)

    // The page freezes for 15 min, then resumes into one watchdog tick.
    vi.setSystemTime(Date.now() + 15 * 60 * 1000)
    await advance(60 * 1000, 1)
    const stalledSoFar = progressMessages.filter(
      (m) =>
        m.response === 'progress' &&
        m.mapResults?.errors.some((e) => e.includes('stalled')),
    )
    expect(stalledSoFar).toHaveLength(0)

    // Then a full timeout of on-time ticks recovers the stuck worker.
    await advance(60 * 1000, 11)
    await advance(1, 50)

    const result = await curatePromise

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)
    expect(result.suspensions).toEqual({ count: 1, totalMs: 16 * 60 * 1000 })
    const stalledResults = result.mapResultsList!.filter((r) =>
      r.errors?.some((e) => e.includes('stalled')),
    )
    expect(stalledResults).toHaveLength(1)
    expect(stalledResults[0].workerLost).toBe(true)
  }, 30_000)

  it('stall watchdog re-pumps a stalled dispatch with no active workers', async () => {
    vi.useFakeTimers()

    configureMockMappingWorkers(['normal'])

    const curatePromise = curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: 1,
      },
      () => {},
    )

    // Let the async setup finish without advancing any timer, so the scan
    // worker never emits.
    await flushMicrotasks(20)

    // Reproduce the wedge a killed pump leaves behind: work queued, scan
    // finished, nothing active and no dispatch pending. Injected rather than
    // provoked, because the pump can no longer be killed from a callback.
    scanWorkerInstance!.terminate()
    pool.filesToProcess.push(
      queuedFile('wedged-1.dcm'),
      queuedFile('wedged-2.dcm'),
    )
    pool.setDirectoryScanFinished(true)

    // The previous gate (workersActive > 0) could never fire in this state,
    // so the run hung here indefinitely.
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(60 * 1000)
      await flushMicrotasks()
    }

    // Let the re-pumped dispatch and the worker responses drain.
    for (let i = 0; i < 50; i++) {
      vi.advanceTimersByTime(1)
      await flushMicrotasks()
    }

    const result = await curatePromise

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(2)
  }, 30_000)

  it('does not let scan activity mask a stalled mapping pump', async () => {
    vi.useFakeTimers()

    configureMockMappingWorkers(['hang'])

    const curatePromise = curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: 1,
      },
      () => {},
    )

    await flushMicrotasks(20)

    // Let the scan emit its files and the single (hanging) worker swallow the
    // first one: mapping work is now outstanding and no mapping message will
    // ever arrive.
    for (let i = 0; i < 200; i++) {
      vi.advanceTimersByTime(1)
      await flushMicrotasks()
    }

    // The scanner keeps reporting in every minute, as real 'count' messages
    // through the scan-worker message handler. Its file counter runs even
    // while paused for backpressure, so it must never stand in for mapping
    // progress: with work outstanding, only mapping activity counts.
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(60 * 1000)
      scanWorkerInstance!.emitCount(10)
      await flushMicrotasks()
    }

    // Let the recovery, replacement worker, and remaining files drain.
    for (let i = 0; i < 100; i++) {
      vi.advanceTimersByTime(1)
      await flushMicrotasks()
    }

    const result = await curatePromise

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)
    const stallErrors = result.mapResultsList!.filter((r) =>
      r.errors?.some((e) => e.includes('stalled')),
    )
    expect(stallErrors.length).toBe(1)
  }, 30_000)

  it('does not false-fire on a healthy scan with nothing dispatched yet', async () => {
    vi.useFakeTimers()
    const errorSpy = vi.spyOn(console, 'error')

    configureMockMappingWorkers(['normal'])

    const curatePromise = curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: 1,
      },
      () => {},
    )

    await flushMicrotasks(20)

    // Nothing queued, nothing active, scan not finished -- purely waiting on
    // the scanner. A deep tree of excluded files or a slow remote listing
    // looks exactly like this, and must not be reported as a stall as long
    // as the scanner keeps reporting in.
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(60 * 1000)
      scanWorkerInstance!.emitCount(0)
      await flushMicrotasks()
    }

    expect(
      errorSpy.mock.calls.some((call) =>
        String(call[0]).includes('Stall detected'),
      ),
    ).toBe(false)

    // Let the scan actually finish so the run can settle.
    scanWorkerInstance!.terminate()
    pool.setDirectoryScanFinished(true)
    for (let i = 0; i < 50; i++) {
      vi.advanceTimersByTime(1)
      await flushMicrotasks()
    }

    const result = await curatePromise
    expect(result.response).toBe('done')

    errorSpy.mockRestore()
  }, 30_000)

  // The mirror image of the test above: a scanner that stops reporting has
  // nothing for the watchdog to recover and nothing to re-dispatch, so
  // detecting the stall is all it can do -- and detection alone leaves the run
  // waiting forever.
  it('rejects the run when the scanner stops reporting', async () => {
    vi.useFakeTimers()

    configureMockMappingWorkers(['normal'])

    const curatePromise = curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: 1,
      },
      () => {},
    )

    await flushMicrotasks(20)

    // Kill the scanner before it emits anything: no files queued, no worker
    // active, no 'done' -- the run is left waiting on a scanner that will
    // never speak again. (A real one wedges rather than dies, which is why the
    // 'exit' handler cannot cover this.)
    scanWorkerInstance!.terminate()

    for (let i = 0; i < 11; i++) {
      vi.advanceTimersByTime(60 * 1000)
      await flushMicrotasks()
    }

    await expect(curatePromise).rejects.toThrow(
      /Scan worker stopped reporting progress/,
    )
  }, 30_000)

  it('rejects the run when every mapping worker fails to initialize', async () => {
    configureMockMappingWorkers(Array(WORKER_COUNT).fill('init-error'))

    const curatePromise = curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    await expect(curatePromise).rejects.toThrow(
      /All mapping workers failed to initialize/,
    )

    expect(getMockWorkersCreated().every((w) => w.terminated)).toBe(true)
    expect(pool.availableMappingWorkers.length).toBe(0)

    // Here the failures land after setup created the scan worker, so failRun
    // is what tears it down.
    expect(scanWorkerInstance?.terminated ?? true).toBe(true)
  })

  it('starts no scan when the pool fails during assembly', async () => {
    configureMockMappingWorkers(
      Array(WORKER_COUNT).fill('init-error-immediate'),
    )

    const curatePromise = curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    await expect(curatePromise).rejects.toThrow(
      /All mapping workers failed to initialize/,
    )

    // The rejection lands before setup reaches the scan worker. Since failRun
    // and the abort handler are both settled-guarded, a worker created past
    // that point could never be terminated -- it would scan the whole tree
    // for a dead run and hold the Node event loop open.
    expect(scanWorkerInstance).toBeUndefined()
  })

  it('drops an idle worker that fails to initialize and completes with the rest', async () => {
    configureMockMappingWorkers(makeBehaviors('init-error'))

    const result = await curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)

    // The failed worker never received a file, so nothing was errored, and
    // no replacement was spawned for it (total created == initial pool).
    const errors = result.mapResultsList!.filter(
      (r) => r.errors && r.errors.length > 0,
    )
    expect(errors).toHaveLength(0)
    expect(getMockWorkersCreated().length).toBe(WORKER_COUNT)
  })

  it('recovers a worker whose init failure surfaces after a file was dispatched', async () => {
    configureMockMappingWorkers(makeBehaviors('init-error-on-apply'))

    const result = await curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)

    // The in-flight file was accounted exactly once, as a crash-style error.
    const initErrors = result.mapResultsList!.filter((r) =>
      r.errors?.some((e) => e.includes('failed to initialize')),
    )
    expect(initErrors).toHaveLength(1)

    // The broken worker was replaced so the pool did not shrink.
    expect(getMockWorkersCreated().length).toBeGreaterThan(WORKER_COUNT)
  })

  it('rejects the run when the scan worker exits without an error event', async () => {
    vi.useFakeTimers()

    configureMockMappingWorkers(Array(WORKER_COUNT).fill('normal'))

    const curatePromise = curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    // Setup finishes without advancing timers, so the scan has emitted
    // nothing -- then kill the thread as an OOM does: 'exit' and nothing more.
    await flushMicrotasks(20)
    scanWorkerInstance!.emitExit(1)

    await expect(curatePromise).rejects.toThrow(
      /Scan worker exited unexpectedly with code 1/,
    )
  })

  it('ignores a normal scan worker exit', async () => {
    configureMockMappingWorkers(Array(WORKER_COUNT).fill('normal'))

    const curatePromise = curateMany(
      {
        inputType: 'path',
        inputDirectory: testDir,
        curationSpec: minimalSpec,
        outputs: { files: 'preview' },
        workerCount: WORKER_COUNT,
      },
      () => {},
    )

    await waitFor(() => scanWorkerInstance !== undefined)
    scanWorkerInstance!.emitExit(0)

    const result = await curatePromise
    expect(result.response).toBe('done')
    expect(result.processedFiles).toBe(10)
  })

  it('emits done once when the last worker crashes at end of run', async () => {
    const singleFileDir = createTestDicomDir(1)

    try {
      configureMockMappingWorkers(['hang'])

      const doneMessages: TProgressMessage[] = []
      const curatePromise = curateMany(
        {
          inputType: 'path',
          inputDirectory: singleFileDir,
          curationSpec: minimalSpec,
          outputs: { files: 'preview' },
          workerCount: 1,
        },
        (msg) => {
          if (msg.response === 'done') doneMessages.push(msg)
        },
      )

      // Crash only once the sole file is in flight and the scan has finished,
      // so recovery runs with an empty queue - the end-of-run case where the
      // termination condition is already satisfied.
      await waitFor(
        () => pool.isDirectoryScanFinished() && pool.getWorkersActive() === 1,
      )

      // A hard scan read-failure is reported from the termination block, so a
      // second pass through it appends this entry to mapResultsList twice.
      pool.scanAnomalies.push({
        fileInfo: {
          kind: 'path',
          path: singleFileDir,
          name: 'unreadable.dcm',
        } as any,
        anomalies: [],
        errors: ['Simulated read failure'],
      })

      const [crashed] = getMockWorkersCreated()
      crashed.onerror!({ message: 'Simulated end-of-run crash' })

      const result = await curatePromise

      // Give the replacement worker time to be created and dispatched: doing
      // that after 'done' rather than before can produce duplicates.
      await settle()
      expect(getMockWorkersCreated()).toHaveLength(2)

      expect(result.response).toBe('done')
      expect(doneMessages).toHaveLength(1)
      expect(
        (result.mapResultsList as TDicomMapResults[]).filter((r) =>
          r.sourceInstanceUID.startsWith('scan_'),
        ),
      ).toHaveLength(1)
      expect(result.mapResultsList).toHaveLength(2)

      // Torn down with the pool rather than left running past the run.
      expect(getMockWorkersCreated()[1].terminated).toBe(true)
    } finally {
      cleanupTestDicomDir(singleFileDir)
    }
  }, 30_000)
})
