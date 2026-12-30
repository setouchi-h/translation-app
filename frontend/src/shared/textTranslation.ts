/** Text translation types shared by the main process, the preload bridge and the renderer. */

export type TextTranslationRequest = {
  text: string
}

export type TextTranslationStreamRequest = TextTranslationRequest & {
  requestId: number
}

export type TextTranslationCancelRequest = {
  /** Omit to cancel all active text translations for this renderer. */
  requestId?: number
}

export type TextTranslationResult = {
  text: string
  model: string
}

export type TextTranslationEvent =
  | { type: 'started'; requestId: number; model: string }
  | { type: 'delta'; requestId: number; delta: string }
  | { type: 'done'; requestId: number; text: string; model: string }
  | { type: 'error'; requestId: number; message: string }
