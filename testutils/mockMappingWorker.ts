/**
 * Mock mapping worker for testing worker crash recovery.
 *
 * Provides configurable MockWorker instances that simulate normal operation,
 * crashes (onerror/exit), or hangs. Used with vi.doMock (Vitest) to
 * replace the real engine/worker.ts module in tests.
 */

export type MockWorkerBehavior =
  | 'normal'
  | 'crash-onerror'
  | 'crash-exit'
  | 'crash-onerror-and-exit'
  // Fires onerror with a plain Event, as a browser does when the worker
  // script fails to fetch or parse.
  | 'load-failure'
  | 'hang'
  | 'unknown-response'
  // Emits an unrecognised message while sitting idle in the pool, before it
  // has been given any file.
  | 'unknown-response-idle'
  // Emits 'initError' shortly after creation, while idle in the pool.
  | 'init-error'
  // Emits 'initError' as the pool attaches its message listener, i.e. while
  // initializeMappingWorkers is still assembling the pool.
  | 'init-error-immediate'
  // Emits 'initError' in response to the first file it is given.
  | 'init-error-on-apply'

let mockBehaviors: MockWorkerBehavior[] = []
let mockWorkerIndex = 0
let mockWorkersCreated: MockWorker[] = []

export function configureMockMappingWorkers(
  behaviors: MockWorkerBehavior[],
): void {
  mockBehaviors = [...behaviors]
  mockWorkerIndex = 0
  mockWorkersCreated = []
}

export function getMockWorkersCreated(): MockWorker[] {
  return mockWorkersCreated
}

export function resetMockWorkers(): void {
  mockBehaviors = []
  mockWorkerIndex = 0
  mockWorkersCreated = []
}

export class MockWorker {
  public onerror: ((event: any) => void) | null = null
  public behavior: MockWorkerBehavior
  public terminated = false
  public messagesReceived: any[] = []

  private messageListeners: ((event: { data: any }) => void)[] = []
  private exitListeners: ((code: number) => void)[] = []

  constructor(behavior: MockWorkerBehavior) {
    this.behavior = behavior

    if (behavior === 'unknown-response-idle') {
      // Same setTimeout(0) reason as 'init-error' below: the pool attaches its
      // message listener synchronously inside createMappingWorker.
      setTimeout(() => {
        if (!this.terminated) {
          this.emitMessage({ response: 'heartbeat' })
        }
      }, 0)
    }

    if (behavior === 'init-error') {
      // setTimeout(0) so the pool has attached its message listener (that
      // happens synchronously within createMappingWorker) before this fires.
      setTimeout(() => {
        if (!this.terminated) {
          this.emitMessage({
            response: 'initError',
            error: 'Simulated worker init failure',
          })
        }
      }, 0)
    }
  }

  addEventListener(event: string, listener: any): void {
    if (event === 'message') {
      this.messageListeners.push(listener)
      if (this.behavior === 'init-error-immediate') {
        listener({
          data: {
            response: 'initError',
            error: 'Simulated worker init failure',
          },
        })
      }
    }
  }

  on(event: string, listener: any): void {
    if (event === 'exit') {
      this.exitListeners.push(listener)
    } else if (event === 'message') {
      this.messageListeners.push(listener)
    }
  }

  postMessage(data: any): void {
    if (this.terminated) return
    this.messagesReceived.push(data)

    if (data.request === 'fileInfoIndex') return
    if (data.request !== 'apply') return

    const fileInfo = data.fileInfo

    switch (this.behavior) {
      case 'normal': {
        const mapResults = {
          sourceInstanceUID: fileInfo?.name || 'unknown',
          outputFilePath: `output/${fileInfo?.name || 'unknown'}`,
          mappings: {},
          anomalies: [],
          errors: [],
          quarantine: {},
          fileInfo,
        }
        setTimeout(() => {
          if (!this.terminated) {
            this.emitMessage({ response: 'finished', mapResults })
          }
        }, 0)
        break
      }
      case 'crash-onerror': {
        setTimeout(() => {
          if (!this.terminated && this.onerror) {
            this.onerror({
              message: 'Simulated worker crash (onerror)',
            } as unknown as Event)
          }
        }, 0)
        break
      }
      case 'load-failure': {
        setTimeout(() => {
          if (!this.terminated && this.onerror) {
            this.onerror(new Event('error'))
          }
        }, 0)
        break
      }
      case 'crash-exit': {
        setTimeout(() => {
          if (!this.terminated) {
            for (const listener of this.exitListeners) {
              listener(1)
            }
          }
        }, 0)
        break
      }
      case 'crash-onerror-and-exit': {
        setTimeout(() => {
          if (!this.terminated) {
            if (this.onerror) {
              this.onerror({
                message: 'Simulated worker crash (double)',
              } as unknown as Event)
            }
            for (const listener of this.exitListeners) {
              listener(1)
            }
          }
        }, 0)
        break
      }
      // Replies with a message the pool has no case for, then finishes the
      // file normally. Models a worker that is still busy when the unknown
      // message arrives, so returning it to the pool would double-count.
      case 'unknown-response': {
        const mapResults = {
          sourceInstanceUID: fileInfo?.name || 'unknown',
          outputFilePath: `output/${fileInfo?.name || 'unknown'}`,
          mappings: {},
          anomalies: [],
          errors: [],
          quarantine: {},
          fileInfo,
        }
        setTimeout(() => {
          if (this.terminated) return
          this.emitMessage({ response: 'heartbeat' })
          // Emitted even though the pool has terminated this worker by now:
          // models a reply already queued on the parent's port when terminate
          // landed, which is what the pool's completion guards exist for.
          setTimeout(() => {
            this.emitMessage({ response: 'finished', mapResults })
          }, 0)
        }, 0)
        break
      }
      case 'init-error-on-apply': {
        setTimeout(() => {
          if (!this.terminated) {
            this.emitMessage({
              response: 'initError',
              error: 'Simulated worker init failure',
            })
          }
        }, 0)
        break
      }
      case 'hang': {
        break
      }
    }
  }

  terminate(): void {
    this.terminated = true
  }

  private emitMessage(data: any): void {
    for (const listener of this.messageListeners) {
      listener({ data })
    }
  }
}

export function getNextMockBehavior(): MockWorkerBehavior {
  const behavior: MockWorkerBehavior =
    mockWorkerIndex < mockBehaviors.length
      ? mockBehaviors[mockWorkerIndex]
      : 'normal'
  mockWorkerIndex++
  return behavior
}

export function registerMockWorker(mock: MockWorker): void {
  mockWorkersCreated.push(mock)
}
