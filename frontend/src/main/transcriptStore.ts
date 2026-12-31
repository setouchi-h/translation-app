import { appendFile, mkdir } from 'fs/promises'
import { join } from 'path'

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function formatFileTimestamp(date: Date): string {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  return `${day}_${time}`
}

/**
 * Appends one JSON object per line to a per-session transcript file.
 *
 * The file is created with the header on the first record, so a session without any
 * speech leaves nothing behind. Writes are serialized and each record is appended as
 * soon as it is known, so a crash loses at most the utterance in progress.
 */
export class TranscriptRecorder {
  readonly filePath: string
  private queue: Promise<void> = Promise.resolve()
  private headerWritten = false
  private failed = false
  private readonly directory: string
  private readonly header: Record<string, unknown>
  private readonly onError: (message: string) => void

  constructor(
    directory: string,
    targetLanguage: string,
    header: Record<string, unknown>,
    onError: (message: string) => void
  ) {
    const language = targetLanguage.replace(/[^a-zA-Z0-9-]/g, '') || 'unknown'
    this.directory = directory
    this.filePath = join(directory, `${formatFileTimestamp(new Date())}_${language}.jsonl`)
    this.header = header
    this.onError = onError
  }

  write(record: Record<string, unknown>): void {
    const lines: string[] = []
    if (!this.headerWritten) {
      this.headerWritten = true
      lines.push(JSON.stringify(this.header))
    }
    lines.push(JSON.stringify(record))
    const data = `${lines.join('\n')}\n`
    const isFirstWrite = lines.length > 1

    this.queue = this.queue
      .then(async () => {
        if (isFirstWrite) {
          await mkdir(this.directory, { recursive: true })
        }
        await appendFile(this.filePath, data, 'utf8')
      })
      .catch((error: unknown) => {
        if (!this.failed) {
          this.failed = true
          this.onError(error instanceof Error ? error.message : String(error))
        }
      })
  }

  close(): Promise<void> {
    return this.queue
  }
}
