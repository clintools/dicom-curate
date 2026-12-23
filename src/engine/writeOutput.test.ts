import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeOutput } from './writeOutput'

describe('writeOutput to a directory', () => {
  let root: string
  let outputDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'write-output-'))
    outputDir = join(root, 'out')
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const write = (dirPath: string, fileName: string) =>
    writeOutput(
      { outputFilePath: `${dirPath}/${fileName}` },
      {
        outputTarget: { directory: outputDir },
        dirPath,
        fileName,
        modifiedBlob: new Blob(['bytes']),
      },
    )

  it('writes under the output directory', async () => {
    expect(await write('a/b', 'c.txt')).toBe(true)
    expect(readFileSync(join(outputDir, 'a', 'b', 'c.txt'), 'utf8')).toBe(
      'bytes',
    )
  })

  it.each([
    ['..', 'escaped.txt'],
    ['a/../..', 'escaped.txt'],
    ['/tmp', 'escaped.txt'],
    ['', '../escaped.txt'],
  ])('writes nothing outside it for %j + %j', async (dirPath, fileName) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await write(dirPath, fileName)).toBe(false)
    expect(existsSync(join(root, 'escaped.txt'))).toBe(false)
    expect(existsSync(join(outputDir, 'tmp'))).toBe(false)
  })
})
