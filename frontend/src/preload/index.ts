import { contextBridge, ipcRenderer } from 'electron'
import type { AudioChunk, CaptionStartRequest } from '../shared/captions'
import type {
  TextTranslationCancelRequest,
  TextTranslationRequest,
  TextTranslationStreamRequest
} from '../shared/textTranslation'

/** Listens to a channel from the main process. Calling the result stops listening. */
function subscribe(channel: string): (callback: (payload: unknown) => void) => () => void {
  return (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown): void => {
      callback(payload)
    }

    ipcRenderer.on(channel, listener)

    return () => {
      ipcRenderer.removeListener(channel, listener)
    }
  }
}

// Custom APIs for renderer
const api = {
  translation: {
    start: (request: CaptionStartRequest) => ipcRenderer.invoke('translation:start', request),
    sendAudioChunk: (chunk: AudioChunk) => ipcRenderer.send('translation:audio-chunk', chunk),
    sendMicAudioChunk: (chunk: AudioChunk) =>
      ipcRenderer.send('translation:mic-audio-chunk', chunk),
    getProvider: () => ipcRenderer.invoke('translation:provider'),
    onEvent: subscribe('translation:event'),
    translateText: (request: TextTranslationRequest) =>
      ipcRenderer.invoke('translation:translate-text', request),
    streamText: (request: TextTranslationStreamRequest) =>
      ipcRenderer.send('translation:translate-text-stream', request),
    cancelText: (request?: TextTranslationCancelRequest) =>
      ipcRenderer.send('translation:cancel-text-translation', request),
    onTextEvent: subscribe('translation:text-event'),
    stop: () => ipcRenderer.invoke('translation:stop')
  },
  capture: {
    listApps: () => ipcRenderer.invoke('capture:list-apps'),
    onEvent: subscribe('capture:event')
  },
  transcripts: {
    openFolder: () => ipcRenderer.invoke('transcripts:open-folder')
  },
  overlay: {
    setVisible: (visible: boolean) => ipcRenderer.send('overlay:set-visible', visible),
    onVisibility: subscribe('overlay:visibility'),
    pushState: (state: unknown) => ipcRenderer.send('overlay:push-state', state),
    getState: () => ipcRenderer.invoke('overlay:get-state'),
    startDrag: () => ipcRenderer.send('overlay:drag-start'),
    dragBy: (offset: { x: number; y: number }) => ipcRenderer.send('overlay:drag-move', offset),
    onState: subscribe('overlay:state')
  }
}

contextBridge.exposeInMainWorld('api', api)
