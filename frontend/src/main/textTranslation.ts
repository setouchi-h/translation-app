const TEXT_TRANSLATION_URL = 'https://api.openai.com/v1/responses'
const DEFAULT_TEXT_TRANSLATION_MODEL = 'gpt-6-luna'
const DEFAULT_TEXT_TRANSLATION_REASONING_EFFORT = 'none'

// The environment is read per request: .env and .env.local are loaded after this module
// is imported, so values captured at import time would miss them.
function getTextTranslationModel(): string {
  return process.env.OPENAI_TEXT_TRANSLATION_MODEL || DEFAULT_TEXT_TRANSLATION_MODEL
}

// Current OpenAI text models reason by default (effort "medium"), which delays the first
// token and spends max_output_tokens on reasoning. Translation does not need it. Set the
// variable to an empty string to omit the parameter for a model that rejects it.
function getTextTranslationReasoningEffort(): string {
  return (
    process.env.OPENAI_TEXT_TRANSLATION_REASONING_EFFORT ??
    DEFAULT_TEXT_TRANSLATION_REASONING_EFFORT
  )
}

export type TextTranslationRequest = {
  text: string
}

export type TextTranslationStreamRequest = TextTranslationRequest & {
  requestId: number
}

export type TextTranslationResult = {
  text: string
  model: string
}

export type TextTranslationStreamEvent =
  | { type: 'started'; requestId: number; model: string }
  | { type: 'delta'; requestId: number; delta: string }
  | { type: 'done'; requestId: number; text: string; model: string }
  | { type: 'error'; requestId: number; message: string }

type ResponsesApiContentItem = {
  type?: unknown
  text?: unknown
}

type ResponsesApiOutputItem = {
  content?: unknown
}

type ResponsesApiIncompleteDetails = {
  reason?: unknown
} | null

type ResponsesApiResponse = {
  status?: unknown
  incomplete_details?: ResponsesApiIncompleteDetails
  output_text?: unknown
  output?: unknown
  error?: {
    message?: unknown
  } | null
}

type ResponsesApiStreamEvent = {
  type?: unknown
  delta?: unknown
  text?: unknown
  output_index?: unknown
  content_index?: unknown
  response?: {
    model?: unknown
    incomplete_details?: ResponsesApiIncompleteDetails
    error?: {
      message?: unknown
    } | null
  }
  error?: {
    message?: unknown
  }
}

function buildTextTranslationBody(
  text: string,
  model: string,
  stream: boolean
): Record<string, unknown> {
  const reasoningEffort = getTextTranslationReasoningEffort()

  return {
    model,
    instructions:
      'Translate the user-provided Japanese text into natural English. Return only the English translation. Preserve line breaks when useful.',
    input: text,
    max_output_tokens: 1200,
    ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
    stream
  }
}

// A response that stops early (for example at max_output_tokens) is reported as
// "incomplete", not as an error, and may carry partial text or none at all.
function describeIncompleteResponse(details: ResponsesApiIncompleteDetails | undefined): string {
  const reason = details?.reason

  if (reason === 'max_output_tokens') {
    return 'The translation was cut off at the output limit. Try a shorter text.'
  }

  return typeof reason === 'string'
    ? `OpenAI stopped the translation before it finished (${reason}).`
    : 'OpenAI stopped the translation before it finished.'
}

function extractOutputText(payload: ResponsesApiResponse): string {
  if (typeof payload.output_text === 'string') {
    return payload.output_text.trim()
  }

  if (!Array.isArray(payload.output)) {
    return ''
  }

  return payload.output
    .flatMap((item: ResponsesApiOutputItem) => (Array.isArray(item.content) ? item.content : []))
    .map((content: ResponsesApiContentItem) =>
      typeof content.text === 'string' ? content.text : ''
    )
    .join('')
    .trim()
}

export async function translateJapaneseTextToEnglish(
  request: TextTranslationRequest
): Promise<TextTranslationResult> {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not set.')
  }

  const model = getTextTranslationModel()
  const text = request.text.trim()
  if (!text) {
    return {
      text: '',
      model
    }
  }

  const response = await fetch(TEXT_TRANSLATION_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(buildTextTranslationBody(text, model, false))
  })

  const payload = (await response.json().catch(() => ({}))) as ResponsesApiResponse

  if (!response.ok) {
    throw new Error(
      typeof payload.error?.message === 'string'
        ? payload.error.message
        : `OpenAI text translation failed (${response.status}).`
    )
  }

  if (payload.status === 'incomplete') {
    throw new Error(describeIncompleteResponse(payload.incomplete_details))
  }

  const translatedText = extractOutputText(payload)
  if (!translatedText) {
    throw new Error('OpenAI returned an empty translation.')
  }

  return {
    text: translatedText,
    model
  }
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}

function parseServerSentEvent(block: string): ResponsesApiStreamEvent | null {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')

  if (!data || data === '[DONE]') {
    return null
  }

  try {
    return JSON.parse(data) as ResponsesApiStreamEvent
  } catch {
    return null
  }
}

function readStreamError(event: ResponsesApiStreamEvent): string | null {
  if (typeof event.error?.message === 'string') {
    return event.error.message
  }

  if (typeof event.response?.error?.message === 'string') {
    return event.response.error.message
  }

  return null
}

export async function streamJapaneseTextToEnglish(
  request: TextTranslationStreamRequest,
  onEvent: (event: TextTranslationStreamEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not set.')
  }

  const model = getTextTranslationModel()
  const text = request.text.trim()
  if (!text) {
    onEvent({ type: 'done', requestId: request.requestId, text: '', model })
    return
  }

  onEvent({ type: 'started', requestId: request.requestId, model })

  const response = await fetch(TEXT_TRANSLATION_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(buildTextTranslationBody(text, model, true)),
    signal
  })

  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as ResponsesApiResponse
    throw new Error(
      typeof payload.error?.message === 'string'
        ? payload.error.message
        : `OpenAI text translation failed (${response.status}).`
    )
  }

  if (!response.body) {
    throw new Error('OpenAI returned an empty streaming response.')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  // Text arrives in parts, each identified by its output item and its position in that
  // item. Insertion order is arrival order, which is the order of the output.
  const textParts = new Map<string, string>()
  let completed = false

  const getTextPartKey = (event: ResponsesApiStreamEvent): string =>
    `${String(event.output_index)}:${String(event.content_index)}`

  const handleEvent = (event: ResponsesApiStreamEvent): void => {
    const streamError = readStreamError(event)
    if (event.type === 'error' || event.type === 'response.failed' || streamError) {
      throw new Error(streamError || 'OpenAI text translation failed while streaming.')
    }

    if (event.type === 'response.incomplete') {
      throw new Error(describeIncompleteResponse(event.response?.incomplete_details))
    }

    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      const key = getTextPartKey(event)
      textParts.set(key, (textParts.get(key) ?? '') + event.delta)
      onEvent({ type: 'delta', requestId: request.requestId, delta: event.delta })
      return
    }

    // Finalizes one text part, not the whole response.
    if (event.type === 'response.output_text.done' && typeof event.text === 'string') {
      textParts.set(getTextPartKey(event), event.text)
      return
    }

    if (event.type === 'response.completed') {
      completed = true
      onEvent({
        type: 'done',
        requestId: request.requestId,
        text: [...textParts.values()].join(''),
        model: typeof event.response?.model === 'string' ? event.response.model : model
      })
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }

      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split(/\r?\n\r?\n/)
      buffer = blocks.pop() ?? ''

      for (const block of blocks) {
        const event = parseServerSentEvent(block)
        if (event) {
          handleEvent(event)
        }
      }
    }

    buffer += decoder.decode()
    const finalEvent = parseServerSentEvent(buffer)
    if (finalEvent) {
      handleEvent(finalEvent)
    }

    // The stream can end without an exception while the response is unfinished, so only
    // response.completed confirms the translation.
    if (!completed) {
      throw new Error('The translation stream ended before it finished.')
    }
  } catch (error) {
    if (signal?.aborted) {
      return
    }

    onEvent({ type: 'error', requestId: request.requestId, message: getErrorMessage(error) })
  } finally {
    reader.releaseLock()
  }
}
