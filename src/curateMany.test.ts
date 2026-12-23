import type { MockedFunction } from 'vitest'
import type { TFileInfo, TProgressMessage } from './types'

async function flushAsyncSetup() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

/** Longer form, for setups that await a worker creation part way through. */
async function flushTicks(rounds = 30) {
  for (let tick = 0; tick < rounds; tick++) {
    await Promise.resolve()
  }
}

/**
 * Scan worker stand-in: only the surface initializeFileListWorker touches.
 * Deliberately has no `on`, so the Node-only 'exit' wiring is skipped.
 */
function makeMockScanWorker() {
  const messageListeners: ((event: { data: unknown }) => void)[] = []
  return {
    onerror: null as ((event: unknown) => void) | null,
    terminate: vi.fn(),
    postMessage: vi.fn(),
    addEventListener: vi.fn((event: string, listener: any) => {
      if (event === 'message') messageListeners.push(listener)
    }),
    emitMessage(data: unknown) {
      for (const listener of messageListeners) listener({ data })
    },
  }
}
describe('curateMany', () => {
  let curateMany: typeof import('./index').curateMany
  let mappingWorkerPool: typeof import('./mappingWorkerPool')
  let composeSpecsModule: typeof import('./composeSpecs')
  let workerModule: typeof import('./engine/worker')

  let capturedProgressCallback: ((msg: any) => void) | undefined

  function emitDone(result: Record<string, unknown> = {}) {
    if (!capturedProgressCallback) {
      throw new Error('Progress callback was not captured')
    }

    capturedProgressCallback({
      response: 'done',
      fileCount: 1,
      fileErrors: 0,
      warnings: [],
      elapsedSeconds: 0,
      ...result,
    })
  }

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    capturedProgressCallback = undefined

    vi.doMock('./mappingWorkerPool', () => ({
      availableMappingWorkers: [],
      dispatchMappingJobs: vi.fn(),
      filesToProcess: [],
      getLastMappingProgressTime: vi.fn(() => Date.now()),
      getLastScanProgressTime: vi.fn(() => Date.now()),
      getPendingReplacements: vi.fn(() => 0),
      getWorkerCurrentFile: vi.fn(() => new Map()),
      getWorkersActive: vi.fn(() => 0),
      initializeMappingWorkers: vi.fn(
        async (
          _skipCollectingMappings: unknown,
          _fileInfoIndex: unknown,
          progressCallback: (msg: any) => void,
        ) => {
          capturedProgressCallback = progressCallback
        },
      ),
      isDirectoryScanFinished: vi.fn(() => true),
      markScanPaused: vi.fn(),
      resetProgressTimestamps: vi.fn(),
      resetScanProgressTime: vi.fn(),
      scanAnomalies: [],
      shiftProgressTimestamps: vi.fn(),
      setDirectoryScanFinished: vi.fn(),
      setAbortSignal: vi.fn(),
      setCustomUploader: vi.fn(),
      setInputS3Source: vi.fn(),
      setMappingWorkerOptions: vi.fn(),
      setScanResumeCallback: vi.fn(),
      setTotalDiscoveredFiles: vi.fn(),
      terminateAllWorkers: vi.fn(),
    }))

    vi.doMock('./composeSpecs', () => ({
      composeSpecs: vi.fn(() => ({
        dicomPS315EOptions: 'Off',
      })),
    }))

    vi.doMock('./engine/worker', () => ({
      createWorker: vi.fn(),
    }))

    mappingWorkerPool = await import('./mappingWorkerPool')
    composeSpecsModule = await import('./composeSpecs')
    workerModule = await import('./engine/worker')
    ;({ curateMany } = await import('./index'))
  })

  it('rejects immediately for a pre-aborted signal and does not start worker initialization', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(
      curateMany({
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: 'none',
        signal: controller.signal,
      } as any),
    ).rejects.toMatchObject({
      name: 'AbortError',
    })

    expect(mappingWorkerPool.initializeMappingWorkers).not.toHaveBeenCalled()
    expect(mappingWorkerPool.terminateAllWorkers).not.toHaveBeenCalled()
  })

  it('rejects when initializeMappingWorkers fails inside the async IIFE', async () => {
    ;(
      mappingWorkerPool.initializeMappingWorkers as MockedFunction<
        typeof mappingWorkerPool.initializeMappingWorkers
      >
    ).mockRejectedValueOnce(new Error('init failed'))

    await expect(
      curateMany({
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: 'none',
      } as any),
    ).rejects.toThrow('init failed')

    expect(mappingWorkerPool.initializeMappingWorkers).toHaveBeenCalledTimes(1)
    expect(mappingWorkerPool.setMappingWorkerOptions).not.toHaveBeenCalled()
  })

  it('rejects when collectMappingOptions throws inside the async IIFE', async () => {
    ;(
      composeSpecsModule.composeSpecs as MockedFunction<
        typeof composeSpecsModule.composeSpecs
      >
    ).mockReturnValueOnce({
      dicomPS315EOptions: {
        retainLongitudinalTemporalInformationOptions: 'Offset',
      },
    } as any)

    await expect(
      curateMany({
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: () => ({}),
        dateOffset: 'not-an-iso8601-offset',
      } as any),
    ).rejects.toThrow(
      'When using "Offset" for retainLongitudinalTemporalInformationOptions',
    )

    expect(mappingWorkerPool.initializeMappingWorkers).toHaveBeenCalledTimes(1)
    expect(mappingWorkerPool.setMappingWorkerOptions).not.toHaveBeenCalled()
    expect(mappingWorkerPool.dispatchMappingJobs).not.toHaveBeenCalled()
  })

  it('rejects a removed skip flag without dispatching', async () => {
    await expect(
      curateMany({
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: 'none',
        skipWrite: true,
      } as any),
    ).rejects.toThrow('skipWrite is not supported')

    expect(mappingWorkerPool.setMappingWorkerOptions).not.toHaveBeenCalled()
    expect(mappingWorkerPool.dispatchMappingJobs).not.toHaveBeenCalled()
  })

  describe('options that depend on outputs.files', () => {
    const offsetSpec = {
      dicomPS315EOptions: {
        retainLongitudinalTemporalInformationOptions: 'Offset',
      },
    }
    const summarySpec = {
      dicomPS315EOptions: 'Off',
      additionalData: {
        collect: () => ({ lookups: {}, info: [], collect: [] }),
        output: { path: 'reports/summary.csv', rowKey: 'PerSeries' },
      },
    }
    const mappedSummarySpec = {
      ...summarySpec,
      additionalData: { ...summarySpec.additionalData, mapping: {} },
    }
    const deidentifiedSummarySpec = { ...summarySpec, dicomPS315EOptions: {} }

    function run(spec: unknown, outputs?: unknown) {
      ;(
        composeSpecsModule.composeSpecs as MockedFunction<
          typeof composeSpecsModule.composeSpecs
        >
      ).mockReturnValue(spec as any)
      return curateMany({
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: () => ({}),
        outputs,
      } as any)
    }

    it.each([
      ['Offset, preview', offsetSpec, { files: 'preview' }, 'dateOffset'],
      ['summary-only', summarySpec, undefined, 'must set outputs.files'],
      [
        'summary-only, files unset',
        summarySpec,
        { validate: false },
        'must set outputs.files',
      ],
      [
        'summary, listing: false',
        summarySpec,
        { files: false, listing: false },
        'needs outputs.listing',
      ],
    ])('rejects %s', async (_, spec, outputs, message) => {
      await expect(run(spec, outputs)).rejects.toThrow(message)
      expect(mappingWorkerPool.dispatchMappingJobs).not.toHaveBeenCalled()
    })

    it.each([
      ['Offset with no dateOffset, files: false', offsetSpec, { files: false }],
      [
        'Offset with no dateOffset, original',
        offsetSpec,
        { files: 'original' },
      ],
      ['summary-only, files: false', summarySpec, { files: false }],
      ['summary with mapping, by default', mappedSummarySpec, undefined],
      [
        'summary with de-identification, by default',
        deidentifiedSummarySpec,
        undefined,
      ],
    ])('accepts %s', async (_, spec, outputs) => {
      const promise = run(spec, outputs)
      await flushAsyncSetup()
      emitDone()
      await expect(promise).resolves.toBeDefined()
    })
  })

  it('accepts a spec with additionalData.output on a write run', async () => {
    ;(
      composeSpecsModule.composeSpecs as MockedFunction<
        typeof composeSpecsModule.composeSpecs
      >
    ).mockReturnValue({
      dicomPS315EOptions: 'Off',
      additionalData: {
        // A leftover 3.0 discriminant is ignored, not read as summary-only.
        type: 'listing',
        collect: () => ({ lookups: {}, info: [], collect: [] }),
        output: { path: 'reports/summary.csv', rowKey: 'PerSeries' },
      },
    } as any)

    const promise = curateMany({
      inputType: 'http',
      inputUrls: ['https://example.com/file.dcm'],
      curationSpec: () => ({}),
      outputs: { files: 'curated' },
    } as any)

    await flushAsyncSetup()
    emitDone()
    await expect(promise).resolves.toBeDefined()

    expect(mappingWorkerPool.setMappingWorkerOptions).toHaveBeenCalledWith(
      expect.objectContaining({ outputs: { files: 'curated' } }),
    )
  })

  it('rejects with AbortError if aborted while async setup is still in progress', async () => {
    let resolveInit!: () => void
    ;(
      mappingWorkerPool.initializeMappingWorkers as MockedFunction<
        typeof mappingWorkerPool.initializeMappingWorkers
      >
    ).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveInit = resolve
        }),
    )

    const controller = new AbortController()

    const promise = curateMany({
      inputType: 'http',
      inputUrls: ['https://example.com/file.dcm'],
      curationSpec: 'none',
      signal: controller.signal,
    } as any)

    controller.abort()

    await expect(promise).rejects.toMatchObject({
      name: 'AbortError',
    })

    expect(mappingWorkerPool.terminateAllWorkers).toHaveBeenCalledTimes(1)

    resolveInit()
    await Promise.resolve()
  })

  it('resolves on the happy path for http input', async () => {
    const promise = curateMany({
      inputType: 'http',
      inputUrls: [
        'https://example.com/file1.dcm',
        'https://example.com/file2.dcm',
      ],
      curationSpec: 'none',
    } as any)

    // Queueing awaits each file; done cannot come before it ends.
    await flushTicks()

    emitDone({
      fileCount: 2,
      elapsedSeconds: 1,
    })

    const result = await promise

    expect(result).toMatchObject({
      response: 'done',
      fileCount: 2,
      elapsedSeconds: 1,
    })
    expect(mappingWorkerPool.initializeMappingWorkers).toHaveBeenCalledTimes(1)
    expect(mappingWorkerPool.setMappingWorkerOptions).toHaveBeenCalledTimes(1)
    expect(mappingWorkerPool.dispatchMappingJobs).toHaveBeenCalled()
    expect(mappingWorkerPool.setDirectoryScanFinished).toHaveBeenCalledWith(
      true,
    )
    expect(mappingWorkerPool.filesToProcess).toHaveLength(2)
  })

  it('resolves on the happy path for files input', async () => {
    const promise = curateMany({
      inputType: 'files',
      inputFiles: [new File(['a'], 'file1.dcm'), new File(['b'], 'file2.dcm')],
      curationSpec: 'none',
    } as any)

    // Queueing awaits each file; done cannot come before it ends.
    await flushTicks()

    emitDone({ fileCount: 2 })

    await expect(promise).resolves.toMatchObject({ response: 'done' })

    expect(mappingWorkerPool.filesToProcess).toHaveLength(2)
    // Nothing scans for this input type, so this is the only thing that can
    // make the termination condition reachable.
    expect(mappingWorkerPool.setDirectoryScanFinished).toHaveBeenCalledWith(
      true,
    )
  })

  it("applies a single transform's globs to files input", async () => {
    const promise = curateMany({
      inputType: 'files',
      inputFiles: [new File(['a'], 'notes.txt'), new File(['b'], 'scan.dcm')],
      curationSpec: 'none',
      transforms: [{ kind: 'passthrough', match: { globs: ['*.txt'] } }],
    } as any)

    // Queueing awaits each file; done cannot come before it ends.
    await flushTicks()
    emitDone({ fileCount: 1 })
    await promise

    expect(
      mappingWorkerPool.filesToProcess.map(({ fileInfo }) => fileInfo.name),
    ).toEqual(['notes.txt'])
    expect(mappingWorkerPool.scanAnomalies).toEqual([
      expect.objectContaining({
        anomalies: ['Skipped file matching no transform: scan.dcm'],
      }),
    ])
  })

  it('names the only transform of a files input when it is not the default', async () => {
    const promise = curateMany({
      inputType: 'files',
      inputFiles: [new File(['a'], 'notes.txt')],
      curationSpec: () => ({}),
      transforms: [{ kind: 'passthrough' }],
    } as any)

    // Queueing awaits each file; done cannot come before it ends.
    await flushTicks()
    emitDone({ fileCount: 1 })
    await promise

    expect(mappingWorkerPool.filesToProcess).toEqual([
      expect.objectContaining({ transform: 'passthrough' }),
    ])
  })

  it('routes an http input by its URL path, and names no URL in its anomaly', async () => {
    const promise = curateMany({
      inputType: 'http',
      inputUrls: [
        'https://h.example/v/clip.mp4?X-Amz-Signature=secret1',
        'https://h.example/v/notes.txt?X-Amz-Signature=secret2',
      ],
      curationSpec: 'none',
      transforms: [{ kind: 'passthrough', match: { globs: ['**/*.mp4'] } }],
    } as any)

    // Queueing awaits each file; done cannot come before it ends.
    await flushTicks()
    emitDone({ fileCount: 1 })
    await promise

    expect(
      mappingWorkerPool.filesToProcess.map(({ fileInfo }) => fileInfo.name),
    ).toEqual(['https://h.example/v/clip.mp4?X-Amz-Signature=secret1'])
    expect(mappingWorkerPool.scanAnomalies).toHaveLength(1)
    const [finding] = mappingWorkerPool.scanAnomalies
    expect(finding.anomalies).toEqual([
      'Skipped file matching no transform: v/notes.txt',
    ])
    expect([finding.fileInfo.path, finding.fileInfo.name]).toEqual([
      'v',
      'notes.txt',
    ])
  })

  it('queues nothing more once the run is aborted mid-routing', async () => {
    const controller = new AbortController()
    let reads = 0
    const slowFile = (name: string) => {
      const file = new File(['x'.repeat(200)], name)
      vi.spyOn(file, 'slice').mockImplementation(
        () =>
          ({
            arrayBuffer: async () => {
              reads++
              await new Promise((resolve) => setTimeout(resolve, 5))
              return new ArrayBuffer(4)
            },
          }) as unknown as Blob,
      )
      return file
    }
    const promise = curateMany({
      inputType: 'files',
      inputFiles: Array.from({ length: 50 }, (_, i) => slowFile(`${i}.dcm`)),
      curationSpec: () => ({}),
      unmatchedFiles: 'passthrough',
      signal: controller.signal,
    } as any)
    promise.catch(() => {})

    await vi.waitFor(() => expect(reads).toBeGreaterThan(0))
    controller.abort()
    await expect(promise).rejects.toThrow()
    const queuedAtAbort = mappingWorkerPool.filesToProcess.length
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(mappingWorkerPool.filesToProcess.length).toBe(queuedAtAbort)
    expect(reads).toBeLessThan(50)
    expect(mappingWorkerPool.setDirectoryScanFinished).not.toHaveBeenCalledWith(
      true,
    )
  })

  it('queues a files-input file whose bytes cannot be read, rather than failing the run', async () => {
    const unreadable = new File(['x'.repeat(200)], 'gone.dcm')
    vi.spyOn(unreadable, 'slice').mockImplementation(
      () =>
        ({
          arrayBuffer: () => Promise.reject(new Error('NotReadableError')),
        }) as unknown as Blob,
    )
    const promise = curateMany({
      inputType: 'files',
      inputFiles: [unreadable, new File(['a'], 'notes.txt')],
      curationSpec: () => ({}),
      transforms: [
        { kind: 'dicom' },
        { kind: 'passthrough', match: { globs: ['*.txt'] } },
      ],
    } as any)

    // Queueing awaits each file; done cannot come before it ends.
    await flushTicks()
    emitDone({ fileCount: 2 })
    await expect(promise).resolves.toMatchObject({ response: 'done' })

    const [gone, notes] = mappingWorkerPool.filesToProcess
    expect(gone.fileInfo.name).toBe('gone.dcm')
    expect(gone.scanAnomalies).toEqual([
      expect.stringContaining('Unable to determine file validity'),
    ])
    expect(notes.fileInfo.name).toBe('notes.txt')
  })

  it('forwards progress messages to the caller before resolving', async () => {
    const onProgress = vi.fn()

    const promise = curateMany(
      {
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: 'none',
      } as any,
      onProgress,
    )

    await Promise.resolve()

    if (!capturedProgressCallback) {
      throw new Error('Progress callback was not captured')
    }

    capturedProgressCallback({
      response: 'progress',
      completedFileCount: 1,
      totalFileCount: 1,
      currentFile: 'file.dcm',
    })

    emitDone({
      fileCount: 1,
      elapsedSeconds: 1,
    })

    await expect(promise).resolves.toMatchObject({
      response: 'done',
      fileCount: 1,
    })

    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ response: 'progress' }),
    )
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ response: 'done' }),
    )
  })

  it('resolves when the caller throws from the done callback', async () => {
    const onProgress = vi.fn(() => {
      throw new Error('consumer callback exploded')
    })

    const promise = curateMany(
      {
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: 'none',
      } as any,
      onProgress,
    )

    await flushAsyncSetup()

    // The pool calls this synchronously from its termination block, so a throw
    // that escapes here would take the pump down with it.
    expect(() => emitDone({ fileCount: 1 })).not.toThrow()

    await expect(promise).resolves.toMatchObject({
      response: 'done',
      fileCount: 1,
    })
    expect(onProgress).toHaveBeenCalledTimes(1)
  })

  it('keeps the stall watchdog armed while a replacement worker is pending', async () => {
    vi.useFakeTimers()
    try {
      // Idle in every respect the watchdog checks except the one that matters:
      // a replacement is still being created, so the run is not finished.
      const pool = mappingWorkerPool as unknown as Record<
        string,
        MockedFunction<() => number | boolean>
      >
      pool.getLastMappingProgressTime.mockReturnValue(0)
      pool.getLastScanProgressTime.mockReturnValue(0)
      pool.getWorkersActive.mockReturnValue(0)
      pool.isDirectoryScanFinished.mockReturnValue(true)
      pool.getPendingReplacements.mockReturnValue(1)

      const controller = new AbortController()
      const promise = curateMany({
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: 'none',
        signal: controller.signal,
      } as any)

      await flushAsyncSetup()
      // Drain the URL queued at setup: the watchdog reads the live queue, and
      // this scenario needs it empty.
      mappingWorkerPool.filesToProcess.length = 0
      const dispatchesBeforeTick = (
        mappingWorkerPool.dispatchMappingJobs as MockedFunction<
          typeof mappingWorkerPool.dispatchMappingJobs
        >
      ).mock.calls.length

      vi.advanceTimersByTime(60_000)

      // Re-pumped rather than written off as a completed run.
      expect(mappingWorkerPool.dispatchMappingJobs).toHaveBeenCalledTimes(
        dispatchesBeforeTick + 1,
      )

      controller.abort()
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats a genuinely finished run as no stall', async () => {
    vi.useFakeTimers()
    try {
      const pool = mappingWorkerPool as unknown as Record<
        string,
        MockedFunction<() => number | boolean>
      >
      pool.getLastMappingProgressTime.mockReturnValue(0)
      pool.getLastScanProgressTime.mockReturnValue(0)
      pool.getWorkersActive.mockReturnValue(0)
      pool.isDirectoryScanFinished.mockReturnValue(true)
      pool.getPendingReplacements.mockReturnValue(0)

      const controller = new AbortController()
      const promise = curateMany({
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: 'none',
        signal: controller.signal,
      } as any)

      await flushAsyncSetup()
      // Drain the URL queued at setup: the watchdog reads the live queue, and
      // a genuinely finished run has it empty.
      mappingWorkerPool.filesToProcess.length = 0
      const dispatchesBeforeTick = (
        mappingWorkerPool.dispatchMappingJobs as MockedFunction<
          typeof mappingWorkerPool.dispatchMappingJobs
        >
      ).mock.calls.length

      vi.advanceTimersByTime(60_000)

      expect(mappingWorkerPool.dispatchMappingJobs).toHaveBeenCalledTimes(
        dispatchesBeforeTick,
      )

      controller.abort()
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('forwards done to the caller at most once', async () => {
    const onProgress = vi.fn()

    const promise = curateMany(
      {
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: 'none',
      } as any,
      onProgress,
    )

    await flushAsyncSetup()

    emitDone({ fileCount: 1 })
    emitDone({ fileCount: 99 })

    await expect(promise).resolves.toMatchObject({ fileCount: 1 })

    const doneCalls = onProgress.mock.calls.filter(
      ([msg]) => msg.response === 'done',
    )
    expect(doneCalls).toHaveLength(1)
  })

  it('terminates the mapping pool when setup throws after the pool is built', async () => {
    ;(
      composeSpecsModule.composeSpecs as MockedFunction<
        typeof composeSpecsModule.composeSpecs
      >
    ).mockReturnValueOnce({
      dicomPS315EOptions: {
        retainLongitudinalTemporalInformationOptions: 'Offset',
      },
    } as any)

    await expect(
      curateMany({
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: () => ({}),
        dateOffset: 'not-an-iso8601-offset',
      } as any),
    ).rejects.toThrow(
      'When using "Offset" for retainLongitudinalTemporalInformationOptions',
    )

    expect(mappingWorkerPool.terminateAllWorkers).toHaveBeenCalledTimes(1)
  })

  // Both teardown paths terminate fileListWorker, and both see it as undefined
  // until the assignment completes, so a run that settles during creation has
  // nothing left able to stop the scan worker.
  it('terminates a scan worker created for a run that settled during its creation', async () => {
    const scanWorker = makeMockScanWorker()
    let resolveCreate: ((worker: unknown) => void) | undefined
    ;(
      workerModule.createWorker as MockedFunction<
        typeof workerModule.createWorker
      >
    ).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve as (worker: unknown) => void
        }),
    )

    const controller = new AbortController()
    const promise = curateMany({
      inputType: 'path',
      inputDirectory: '/tmp/curate-many-test',
      curationSpec: 'none',
      signal: controller.signal,
    } as any)

    await flushTicks()
    expect(resolveCreate).toBeDefined()

    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })

    // The worker only exists now: after the run settled, and after both
    // teardown paths ran and found nothing to terminate.
    resolveCreate!(scanWorker)
    await flushTicks()

    expect(scanWorker.terminate).toHaveBeenCalledTimes(1)
    // A scan request from here walks the whole input tree for a dead run and
    // holds the Node event loop open with nothing able to stop it.
    expect(scanWorker.postMessage).not.toHaveBeenCalled()
  })

  // A late event from a finished run's scanner reaches whatever is in the
  // module-global pool by then -- possibly a later run's idle workers.
  it("leaves the mapping pool alone when a settled run's scanner reports late", async () => {
    const scanWorker = makeMockScanWorker()
    ;(
      workerModule.createWorker as MockedFunction<
        typeof workerModule.createWorker
      >
    ).mockResolvedValueOnce(scanWorker as unknown as Worker)

    const promise = curateMany({
      inputType: 'path',
      inputDirectory: '/tmp/curate-many-test',
      curationSpec: 'none',
    } as any)

    await flushTicks()
    emitDone()
    await expect(promise).resolves.toBeDefined()

    // Stands in for the idle pool of whichever run is current by then.
    const laterRunWorker = { terminate: vi.fn() }
    mappingWorkerPool.availableMappingWorkers.push(
      laterRunWorker as unknown as Worker,
    )

    scanWorker.onerror!({ message: 'Scan worker crashed' })
    scanWorker.emitMessage({ response: 'error', error: 'Scan worker error' })

    expect(laterRunWorker.terminate).not.toHaveBeenCalled()
    // failRun is settled-guarded.
    expect(mappingWorkerPool.terminateAllWorkers).not.toHaveBeenCalled()
  })

  it('keeps the directory marker on a scan error from the scanner', async () => {
    const scanWorker = makeMockScanWorker()
    ;(
      workerModule.createWorker as MockedFunction<
        typeof workerModule.createWorker
      >
    ).mockResolvedValueOnce(scanWorker as unknown as Worker)

    const promise = curateMany({
      inputType: 'path',
      inputDirectory: '/tmp/curate-many-test',
      curationSpec: 'none',
    } as any)

    await flushTicks()
    scanWorker.emitMessage({
      response: 'scanAnomalies',
      fileInfo: { path: 'root', name: 'bad', size: 0, kind: 'path' },
      anomalies: [],
      errors: ['Unable to list directory (filesystem error): EIO'],
      scanTarget: 'directory',
    })
    emitDone()
    await promise

    expect(mappingWorkerPool.scanAnomalies).toEqual([
      expect.objectContaining({ scanTarget: 'directory' }),
    ])
  })

  it('queues a scanned file with the transform it was routed to', async () => {
    const scanWorker = makeMockScanWorker()
    ;(
      workerModule.createWorker as MockedFunction<
        typeof workerModule.createWorker
      >
    ).mockResolvedValueOnce(scanWorker as unknown as Worker)

    const promise = curateMany({
      inputType: 'path',
      inputDirectory: '/tmp/curate-many-test',
      curationSpec: 'none',
    } as any)

    await flushTicks()
    // 'none' routes every file to pass-through, its default, so the scan
    // request needs no default and only other transforms' messages carry one.
    expect(scanWorker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        request: 'scan',
        transforms: [{ kind: 'passthrough', match: {} }],
      }),
    )
    expect(scanWorker.postMessage.mock.calls[0][0]).not.toHaveProperty(
      'defaultTransform',
    )
    scanWorker.emitMessage({
      response: 'file',
      fileInfo: { path: 'root', name: 'notes.txt', size: 1, kind: 'path' },
      transform: 'copy',
    })
    scanWorker.emitMessage({
      response: 'file',
      fileInfo: { path: 'root', name: 'a.dcm', size: 200, kind: 'path' },
    })
    emitDone()
    await promise

    const [routed, unrouted] = mappingWorkerPool.filesToProcess
    expect(routed.transform).toBe('copy')
    expect('transform' in unrouted).toBe(false)
  })

  it('names the default transform when it is not the first route', async () => {
    const scanWorker = makeMockScanWorker()
    ;(
      workerModule.createWorker as MockedFunction<
        typeof workerModule.createWorker
      >
    ).mockResolvedValueOnce(scanWorker as unknown as Worker)

    const promise = curateMany({
      inputType: 'path',
      inputDirectory: '/tmp/curate-many-test',
      curationSpec: () => ({}),
      transforms: [
        { kind: 'passthrough', match: { globs: ['**/*.mp4'] } },
        { kind: 'dicom' },
      ],
    } as any)

    await flushTicks()
    expect(scanWorker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        request: 'scan',
        transforms: [
          expect.objectContaining({ kind: 'passthrough' }),
          expect.objectContaining({ kind: 'dicom' }),
        ],
        defaultTransform: 'dicom',
      }),
    )
    emitDone()
    await promise
  })

  it('rejects an invalid transform list before the run starts', async () => {
    await expect(
      curateMany({
        inputType: 'path',
        inputDirectory: '/tmp/curate-many-test',
        curationSpec: 'none',
        transforms: [{ kind: 'dicom' }],
      } as any),
    ).rejects.toThrow("curationSpec 'none'")
    expect(workerModule.createWorker).not.toHaveBeenCalled()
  })

  it('names a scan worker script that failed to load', async () => {
    const scanWorker = makeMockScanWorker()
    ;(
      workerModule.createWorker as MockedFunction<
        typeof workerModule.createWorker
      >
    ).mockResolvedValueOnce(scanWorker as unknown as Worker)

    const promise = curateMany({
      inputType: 'path',
      inputDirectory: '/tmp/curate-many-test',
      curationSpec: 'none',
    } as any)

    await flushTicks()
    scanWorker.onerror!(new Event('error'))

    await expect(promise).rejects.toThrow(
      'Scan worker crashed: Worker script failed to load or parse',
    )
  })

  // The watchdog's no-mapping-work branch also holds during start-up and
  // permanently for an inputType that starts no scanner. Settling such a run is
  // right, but naming a component that never ran misdirects the operator.
  it('does not blame the scan worker when no scan was ever started', async () => {
    vi.useFakeTimers()
    try {
      const pool = mappingWorkerPool as unknown as Record<
        string,
        MockedFunction<() => number | boolean>
      >
      pool.getLastMappingProgressTime.mockReturnValue(0)
      pool.getLastScanProgressTime.mockReturnValue(0)
      pool.getWorkersActive.mockReturnValue(0)
      pool.isDirectoryScanFinished.mockReturnValue(false)
      pool.getPendingReplacements.mockReturnValue(0)

      const promise = curateMany({
        inputType: 'not-a-supported-input-type',
        curationSpec: 'none',
      } as any)

      await flushTicks()
      vi.advanceTimersByTime(60_000)

      await expect(promise).rejects.toThrow(
        'No mapping work and no directory scan in progress for 10 minutes',
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('still blames the scan worker once a scan has actually been requested', async () => {
    const scanWorker = makeMockScanWorker()
    ;(
      workerModule.createWorker as MockedFunction<
        typeof workerModule.createWorker
      >
    ).mockResolvedValueOnce(scanWorker as unknown as Worker)

    vi.useFakeTimers()
    try {
      const pool = mappingWorkerPool as unknown as Record<
        string,
        MockedFunction<() => number | boolean>
      >
      pool.getLastMappingProgressTime.mockReturnValue(0)
      pool.getLastScanProgressTime.mockReturnValue(0)
      pool.getWorkersActive.mockReturnValue(0)
      pool.isDirectoryScanFinished.mockReturnValue(false)
      pool.getPendingReplacements.mockReturnValue(0)

      const promise = curateMany({
        inputType: 'path',
        inputDirectory: '/tmp/curate-many-test',
        curationSpec: 'none',
      } as any)

      await flushTicks()
      expect(scanWorker.postMessage).toHaveBeenCalled()

      vi.advanceTimersByTime(60_000)

      await expect(promise).rejects.toThrow(
        'Scan worker stopped reporting progress for 10 minutes',
      )
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * Last progress at the moment the run started, shifted like the real pool.
   * Busy: one worker mapping with the scan finished. Otherwise: nothing
   * mapping, scan still running.
   */
  function stubPool({ busy }: { busy: boolean }) {
    const pool = vi.mocked(mappingWorkerPool)
    let lastProgress = Date.now()
    const worker = { onerror: vi.fn() }
    pool.getLastMappingProgressTime.mockImplementation(() => lastProgress)
    pool.getLastScanProgressTime.mockImplementation(() => lastProgress)
    pool.shiftProgressTimestamps.mockImplementation((ms) => {
      lastProgress = Math.min(lastProgress + ms, Date.now())
    })
    pool.getWorkersActive.mockReturnValue(busy ? 1 : 0)
    pool.isDirectoryScanFinished.mockReturnValue(busy)
    pool.getPendingReplacements.mockReturnValue(0)
    pool.getWorkerCurrentFile.mockReturnValue(
      new Map(busy ? [[worker as unknown as Worker, {} as TFileInfo]] : []),
    )
    return worker
  }

  function startHttpRun(
    signal: AbortSignal,
    onProgress = vi.fn<(msg: TProgressMessage) => void>(),
    options: { stallTimeoutMs?: number } = {},
  ) {
    return curateMany(
      {
        inputType: 'http',
        inputUrls: ['https://example.com/file.dcm'],
        curationSpec: 'none',
        signal,
        ...options,
      } as any,
      onProgress,
    )
  }

  describe('page suspension', () => {
    const SUSPENSION_MS = 15 * 60_000

    function nextForwardedSuspensions(
      onProgress: MockedFunction<(msg: TProgressMessage) => void>,
    ) {
      capturedProgressCallback!({ response: 'progress' })
      return onProgress.mock.lastCall![0].suspensions
    }

    it('does not recover busy workers on the first tick after a suspension', async () => {
      vi.useFakeTimers()
      try {
        const worker = stubPool({ busy: true })
        const controller = new AbortController()
        const onProgress = vi.fn<(msg: TProgressMessage) => void>()
        const promise = startHttpRun(controller.signal, onProgress)
        await flushAsyncSetup()
        const dispatchesBeforeTick = vi.mocked(
          mappingWorkerPool.dispatchMappingJobs,
        ).mock.calls.length

        // Frozen: the clock moves on but no timer fires until the page resumes.
        vi.setSystemTime(Date.now() + SUSPENSION_MS)
        vi.advanceTimersByTime(60_000)

        expect(worker.onerror).not.toHaveBeenCalled()
        expect(mappingWorkerPool.dispatchMappingJobs).toHaveBeenCalledTimes(
          dispatchesBeforeTick,
        )
        expect(mappingWorkerPool.shiftProgressTimestamps).toHaveBeenCalledWith(
          SUSPENSION_MS,
        )
        expect(nextForwardedSuspensions(onProgress)).toEqual({
          count: 1,
          totalMs: SUSPENSION_MS + 60_000,
        })

        controller.abort()
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not fail a scanning run on the first tick after a suspension', async () => {
      const scanWorker = makeMockScanWorker()
      ;(
        workerModule.createWorker as MockedFunction<
          typeof workerModule.createWorker
        >
      ).mockResolvedValueOnce(scanWorker as unknown as Worker)

      vi.useFakeTimers()
      try {
        stubPool({ busy: false })

        const controller = new AbortController()
        const onProgress = vi.fn<(msg: TProgressMessage) => void>()
        const promise = curateMany(
          {
            inputType: 'path',
            inputDirectory: '/tmp/curate-many-test',
            curationSpec: 'none',
            signal: controller.signal,
          } as any,
          onProgress,
        )
        const settledWith = vi.fn()
        promise.catch(settledWith)

        await flushTicks()
        expect(scanWorker.postMessage).toHaveBeenCalled()

        vi.setSystemTime(Date.now() + SUSPENSION_MS)
        vi.advanceTimersByTime(60_000)
        await flushTicks()

        expect(settledWith).not.toHaveBeenCalled()
        expect(nextForwardedSuspensions(onProgress)).toMatchObject({
          count: 1,
        })

        controller.abort()
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      } finally {
        vi.useRealTimers()
      }
    })

    it('still recovers busy workers after ten silent minutes of on-time ticks', async () => {
      vi.useFakeTimers()
      try {
        const worker = stubPool({ busy: true })
        const controller = new AbortController()
        const onProgress = vi.fn<(msg: TProgressMessage) => void>()
        const promise = startHttpRun(controller.signal, onProgress)
        await flushAsyncSetup()

        vi.advanceTimersByTime(11 * 60_000)

        expect(worker.onerror).toHaveBeenCalledWith({
          message: 'Worker stalled (no response for 10 minutes)',
        })
        expect(nextForwardedSuspensions(onProgress)).toBeUndefined()

        controller.abort()
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not count a sleep too short to report as silence', async () => {
      vi.useFakeTimers()
      try {
        const worker = stubPool({ busy: true })
        const controller = new AbortController()
        const onProgress = vi.fn<(msg: TProgressMessage) => void>()
        const promise = startHttpRun(controller.signal, onProgress)
        await flushAsyncSetup()

        // 9 min of running plus a 90 s sleep: over the timeout by wall clock.
        vi.advanceTimersByTime(8 * 60_000)
        vi.setSystemTime(Date.now() + 90_000)
        vi.advanceTimersByTime(60_000)

        expect(worker.onerror).not.toHaveBeenCalled()
        expect(nextForwardedSuspensions(onProgress)).toBeUndefined()

        controller.abort()
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      } finally {
        vi.useRealTimers()
      }
    })

    it('still recovers a stuck worker when every tick arrives late', async () => {
      vi.useFakeTimers()
      try {
        const worker = stubPool({ busy: true })
        const controller = new AbortController()
        const promise = startHttpRun(controller.signal)
        await flushAsyncSetup()

        // Each tick: 4 min not running, then 1 min running.
        const lateTick = () => {
          vi.setSystemTime(Date.now() + 4 * 60_000)
          vi.advanceTimersByTime(60_000)
        }
        for (let tick = 0; tick < 10; tick++) lateTick()
        expect(worker.onerror).not.toHaveBeenCalled()

        lateTick()
        expect(worker.onerror).toHaveBeenCalledWith({
          message: 'Worker stalled (no response for 10 minutes)',
        })

        controller.abort()
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('stall timeout', () => {
    it('recovers a stuck worker at a shorter timeout', async () => {
      vi.useFakeTimers()
      try {
        const worker = stubPool({ busy: true })
        const controller = new AbortController()
        const promise = startHttpRun(controller.signal, undefined, {
          stallTimeoutMs: 20_000,
        })
        await flushAsyncSetup()

        vi.advanceTimersByTime(20_000)
        expect(worker.onerror).not.toHaveBeenCalled()

        vi.advanceTimersByTime(2_000)
        expect(worker.onerror).toHaveBeenCalledWith({
          message: 'Worker stalled (no response for 20 seconds)',
        })

        controller.abort()
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not report 1 s timer throttling in a hidden tab as suspensions', async () => {
      vi.useFakeTimers()
      try {
        stubPool({ busy: true })
        const controller = new AbortController()
        const onProgress = vi.fn<(msg: TProgressMessage) => void>()
        const promise = startHttpRun(controller.signal, onProgress, {
          stallTimeoutMs: 1_000,
        })
        await flushAsyncSetup()

        // Checks are due every 100 ms but arrive 1 s apart.
        for (let tick = 0; tick < 5; tick++) {
          vi.setSystemTime(Date.now() + 900)
          vi.advanceTimersByTime(100)
        }

        capturedProgressCallback!({ response: 'progress' })
        expect(onProgress.mock.lastCall![0].suspensions).toBeUndefined()

        controller.abort()
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      } finally {
        vi.useRealTimers()
      }
    })

    it('fails a silent scan at a shorter timeout', async () => {
      const scanWorker = makeMockScanWorker()
      ;(
        workerModule.createWorker as MockedFunction<
          typeof workerModule.createWorker
        >
      ).mockResolvedValueOnce(scanWorker as unknown as Worker)

      vi.useFakeTimers()
      try {
        stubPool({ busy: false })
        const promise = curateMany({
          inputType: 'path',
          inputDirectory: '/tmp/curate-many-test',
          curationSpec: 'none',
          stallTimeoutMs: 20_000,
        } as any)
        const settledWith = vi.fn()
        promise.catch(settledWith)
        await flushTicks()

        vi.advanceTimersByTime(20_000)
        await flushTicks()
        expect(settledWith).not.toHaveBeenCalled()

        vi.advanceTimersByTime(2_000)
        await expect(promise).rejects.toThrow(
          'Scan worker stopped reporting progress for 20 seconds',
        )
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([
      0,
      -1,
      999,
      1234.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ])('rejects a stall timeout of %s', async (stallTimeoutMs) => {
      await expect(
        startHttpRun(new AbortController().signal, undefined, {
          stallTimeoutMs,
        }),
      ).rejects.toThrow(
        `stallTimeoutMs must be an integer of at least 1000, received ${stallTimeoutMs}`,
      )
      expect(workerModule.createWorker).not.toHaveBeenCalled()
    })
  })
})
