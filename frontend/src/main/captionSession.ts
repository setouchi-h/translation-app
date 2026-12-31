import type { WebContents } from 'electron'
import type {
  CaptionChannel,
  CaptionSessionEvent,
  CaptionSessionInfo,
  CaptionStartRequest
} from '../shared/captions'
import { SonioxTranscriptionSession, type SourceUtterance } from './sonioxTranscription'
import { TranscriptRecorder } from './transcriptStore'

function formatSonioxError(message: string): string {
  return /\bsoniox\b/i.test(message) || message.includes('SONIOX_') ? message : `Soniox: ${message}`
}

/**
 * One listening session: original transcript and translated captions from Soniox, plus
 * an optional transcript file.
 *
 * Soniox delivers the transcript and its translation in one stream, already split into
 * utterances. It needs `SONIOX_API_KEY`.
 *
 * The user's own microphone can be transcribed alongside, in a second Soniox stream
 * without translation. Its captions and transcript records are marked as channel `me`.
 */
export class CaptionSession {
  private readonly info: CaptionSessionInfo
  private readonly soniox: SonioxTranscriptionSession
  private readonly microphone: SonioxTranscriptionSession | null = null
  private readonly recorder: TranscriptRecorder | null
  private readonly renderer: WebContents
  private stopResult: Promise<void> | null = null

  constructor(request: CaptionStartRequest, renderer: WebContents, transcriptsDirectory: string) {
    this.renderer = renderer

    const startedAt = new Date().toISOString()

    this.recorder = request.saveTranscript
      ? new TranscriptRecorder(
          transcriptsDirectory,
          request.targetLanguage,
          // `provider` is kept so the header matches transcripts written by earlier versions.
          {
            type: 'session',
            startedAt,
            targetLanguage: request.targetLanguage,
            provider: 'soniox'
          },
          (message) => this.emit({ type: 'warning', message: `Transcript not saved: ${message}` })
        )
      : null

    this.info = {
      id: crypto.randomUUID(),
      targetLanguage: request.targetLanguage,
      startedAt,
      transcriptPath: this.recorder?.filePath ?? null
    }

    if (request.microphone) {
      this.microphone = new SonioxTranscriptionSession(
        {
          targetLanguage: null,
          speakerDiarization: false,
          language: request.microphone.language
        },
        {
          onLiveText: (text, utterance) =>
            this.emit({
              type: 'input-transcript-snapshot',
              text,
              utteranceId: utterance.id,
              speaker: null,
              channel: 'me'
            }),
          // The microphone is only transcribed, so no translation arrives.
          onLiveTranslation: () => {},
          onUtterance: (utterance) => this.recordUtterance(utterance, 'me'),
          onError: (message) =>
            this.emit({ type: 'error', message: `Soniox (microphone): ${message}` }),
          onClosed: (reason) =>
            this.emit({ type: 'closed', reason: `Soniox (microphone) ${reason}` })
        }
      )
    }

    const options = {
      targetLanguage: request.targetLanguage,
      speakerDiarization: true,
      language: null
    }
    this.soniox = new SonioxTranscriptionSession(options, {
      onLiveText: (text, utterance) =>
        this.emit({
          type: 'input-transcript-snapshot',
          text,
          utteranceId: utterance.id,
          speaker: utterance.speaker
        }),
      onLiveTranslation: (text, utterance) =>
        this.emit({
          type: 'output-transcript-snapshot',
          text,
          utteranceId: utterance.id,
          speaker: utterance.speaker
        }),
      onUtterance: (utterance) => this.recordUtterance(utterance, 'them'),
      onError: (message) => this.emit({ type: 'error', message: formatSonioxError(message) }),
      onClosed: (reason) => this.emit({ type: 'closed', reason: `Soniox ${reason}` })
    })
  }

  async start(): Promise<CaptionSessionInfo> {
    try {
      await Promise.all([this.soniox.start(), this.microphone?.start()])
      this.emit({ type: 'connected', sessionId: this.info.id })

      return this.info
    } catch (error) {
      await this.stop()

      const message = error instanceof Error ? error.message : String(error)
      throw new Error(formatSonioxError(message))
    }
  }

  /** Takes 24 kHz mono PCM16. */
  sendAudio(pcm16: Buffer): void {
    this.soniox.sendAudio(pcm16)
  }

  /** Takes 24 kHz mono PCM16 from the user's microphone. */
  sendMicAudio(pcm16: Buffer): void {
    this.microphone?.sendAudio(pcm16)
  }

  stop(): Promise<void> {
    this.stopResult ??= this.stopOnce()
    return this.stopResult
  }

  private async stopOnce(): Promise<void> {
    await Promise.all([this.soniox.stop(), this.microphone?.stop()])
    await this.recorder?.close()
  }

  private recordUtterance(utterance: SourceUtterance, channel: CaptionChannel): void {
    this.recorder?.write({
      type: 'utterance',
      t: utterance.startedAt,
      channel,
      speaker: utterance.speaker,
      language: utterance.language,
      startMs: utterance.startMs,
      endMs: utterance.endMs,
      source: utterance.source,
      translation: utterance.translation
    })
  }

  private emit(event: CaptionSessionEvent): void {
    if (!this.renderer.isDestroyed()) {
      this.renderer.send('translation:event', event)
    }
  }
}
