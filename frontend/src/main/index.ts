import { app, shell, BrowserWindow, ipcMain, session } from 'electron'
import { existsSync } from 'fs'
import { mkdir } from 'fs/promises'
import { join } from 'path'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { config as loadEnvFile } from 'dotenv'
import icon from '../../resources/icon.png?asset'
import type { AppAudioSelection, CaptureApp, CaptureEvent } from '../shared/capture'
import type { AudioChunk, CaptionOverlayState, CaptionStartRequest } from '../shared/captions'
import type {
  TextTranslationCancelRequest,
  TextTranslationRequest,
  TextTranslationStreamRequest
} from '../shared/textTranslation'
import { AppAudioCapture, isAppAudioCaptureSupported, listCaptureApps } from './appAudioCapture'
import { CaptionOverlay } from './captionOverlay'
import { CaptionSession, getCaptionProvider } from './captionSession'
import {
  isTrustedRendererFrame,
  isTrustedRendererUrl,
  loadRendererPage,
  PRELOAD_PATH
} from './rendererPage'
import { translateJapaneseTextToEnglish, streamJapaneseTextToEnglish } from './textTranslation'

let activeTranslation: CaptionSession | null = null
let activeCapture: AppAudioCapture | null = null
let stoppingSession: Promise<CaptionSession | null> | null = null
let isQuittingAfterStop = false
let mainWindow: BrowserWindow | null = null
let captionOverlay: CaptionOverlay | null = null
const activeTextTranslations = new Map<string, AbortController>()

function isTrustedMediaSource(
  webContents: Electron.WebContents | null,
  details: { isMainFrame: boolean; requestingUrl?: string; securityOrigin?: string },
  requestingOrigin?: string
): boolean {
  if (webContents !== mainWindow?.webContents || !details.isMainFrame) return false
  const { requestingUrl, securityOrigin } = details
  if (!requestingUrl || !isTrustedRendererUrl(requestingUrl)) return false

  // Chromium reports a pathless file origin. Only accept it after checking the exact page.
  return [requestingOrigin, securityOrigin].every(
    (origin) =>
      origin === undefined ||
      (requestingUrl.startsWith('file:') && (origin === 'file://' || origin === 'file:///')) ||
      isTrustedRendererUrl(origin)
  )
}

function isAuthorizedSender(
  event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent,
  allowed: 'main' | 'overlay' | 'either'
): boolean {
  if (!isTrustedRendererFrame(event.senderFrame)) return false
  return (
    (allowed !== 'overlay' && mainWindow?.webContents === event.sender) ||
    (allowed !== 'main' && captionOverlay?.isWebContents(event.sender) === true)
  )
}

function requireSender(event: Electron.IpcMainInvokeEvent, allowed: 'main' | 'overlay'): void {
  if (!isAuthorizedSender(event, allowed)) throw new Error('Unauthorized IPC sender')
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}

function getTextTranslationKey(webContentsId: number, requestId: number): string {
  return `${webContentsId}:${requestId}`
}

function cancelTextTranslations(webContentsId: number, requestId?: number): void {
  for (const [key, controller] of activeTextTranslations) {
    const [keyWebContentsId, keyRequestId] = key.split(':').map(Number)
    if (
      keyWebContentsId === webContentsId &&
      (requestId === undefined || keyRequestId === requestId)
    ) {
      controller.abort()
      activeTextTranslations.delete(key)
    }
  }
}

/** Stops the audio first so the session can deliver the tail of what was already sent. */
function stopActiveSession(): Promise<CaptionSession | null> {
  if (stoppingSession) return stoppingSession

  const capture = activeCapture
  const session = activeTranslation
  if (!capture && !session) return Promise.resolve(null)

  activeCapture = null
  activeTranslation = null

  // Keep the drain visible to before-quit even after detaching the active session.
  stoppingSession = (async () => {
    try {
      await capture?.stop()
    } finally {
      await session?.stop()
    }
    return session
  })().finally(() => {
    stoppingSession = null
  })

  return stoppingSession
}

function startAppAudioCapture(
  selection: AppAudioSelection,
  session: CaptionSession,
  renderer: Electron.WebContents
): AppAudioCapture {
  const send = (event: CaptureEvent): void => {
    if (!renderer.isDestroyed()) {
      renderer.send('capture:event', event)
    }
  }

  const capture = new AppAudioCapture(selection, {
    onAudio: (pcm16, level) => {
      session.sendAudio(pcm16)
      send({ type: 'level', level })
    },
    onStatus: send,
    onFailure: (message) => {
      if (activeCapture === capture) {
        activeCapture = null
      }
      // Reported like any other session error, so the renderer ends the session the same way.
      if (!renderer.isDestroyed()) {
        renderer.send('translation:event', { type: 'error', message })
      }
    }
  })

  capture.start()
  return capture
}

function getTranscriptsDirectory(): string {
  return join(app.getPath('userData'), 'transcripts')
}

function loadLocalEnv(): void {
  const envPath = join(process.cwd(), '.env')
  const localEnvPath = join(process.cwd(), '.env.local')

  if (existsSync(envPath)) {
    loadEnvFile({ path: envPath, override: false, quiet: true })
  }

  if (existsSync(localEnvPath)) {
    loadEnvFile({ path: localEnvPath, override: true, quiet: true })
  }
}

function createWindow(): void {
  // Create the browser window.
  const window = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: PRELOAD_PATH,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow = window
  const { webContents } = window
  const webContentsId = webContents.id

  window.on('ready-to-show', () => {
    window.show()
  })

  const stopWindowWork = (): void => {
    cancelTextTranslations(webContentsId)
    if (mainWindow === window && (activeTranslation || activeCapture)) {
      void stopActiveSession()
    }
  }
  webContents.on('render-process-gone', stopWindowWork)
  webContents.on('did-navigate', stopWindowWork)

  // The overlay and any active session go away with the window that drives them.
  window.on('closed', () => {
    stopWindowWork()
    if (mainWindow === window) {
      mainWindow = null
    }
    captionOverlay?.destroy()
  })

  loadRendererPage(window)
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  loadLocalEnv()

  session.defaultSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) =>
      permission === 'media' &&
      details.mediaType === 'audio' &&
      isTrustedMediaSource(webContents, details, requestingOrigin)
  )
  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      callback(
        permission === 'media' &&
          'mediaTypes' in details &&
          Array.isArray(details.mediaTypes) &&
          details.mediaTypes.length > 0 &&
          details.mediaTypes.every((type) => type === 'audio') &&
          isTrustedMediaSource(webContents, details)
      )
    }
  )

  // Set app user model id for windows
  electronApp.setAppUserModelId('com.kazuki-h.surtitle')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  ipcMain.handle('translation:start', async (event, request: CaptionStartRequest) => {
    requireSender(event, 'main')
    const isWindowOpen = (): boolean =>
      !event.sender.isDestroyed() &&
      mainWindow?.webContents === event.sender &&
      !isQuittingAfterStop

    await stopActiveSession()
    if (!isWindowOpen()) {
      throw new Error('Translation start canceled.')
    }

    const { appAudio } = request
    if (appAudio && !isAppAudioCaptureSupported()) {
      throw new Error('App audio capture is not available on this system.')
    }

    const session = new CaptionSession(request, event.sender, getTranscriptsDirectory())
    activeTranslation = session

    try {
      const info = await session.start()

      // Another start, a stop, or closing the window may have ended this session while connecting.
      if (!isWindowOpen() || activeTranslation !== session) {
        throw new Error('Translation start canceled.')
      }
      if (appAudio) {
        activeCapture = startAppAudioCapture(appAudio, session, event.sender)
      }

      return info
    } catch (error) {
      if (activeTranslation === session) {
        await stopActiveSession()
      } else {
        await session.stop()
      }
      throw error
    }
  })

  ipcMain.handle(
    'capture:list-apps',
    async (event): Promise<{ supported: boolean; apps: CaptureApp[] }> => {
      requireSender(event, 'main')
      if (!isAppAudioCaptureSupported()) {
        return { supported: false, apps: [] }
      }

      return { supported: true, apps: await listCaptureApps() }
    }
  )

  ipcMain.on('translation:audio-chunk', (event, chunk: AudioChunk) => {
    if (!isAuthorizedSender(event, 'main')) return
    activeTranslation?.sendAudio(Buffer.from(chunk.pcm16Base64, 'base64'))
  })

  ipcMain.on('translation:mic-audio-chunk', (event, chunk: AudioChunk) => {
    if (!isAuthorizedSender(event, 'main')) return
    activeTranslation?.sendMicAudio(Buffer.from(chunk.pcm16Base64, 'base64'))
  })

  ipcMain.handle('translation:provider', (event) => {
    requireSender(event, 'main')
    return getCaptionProvider()
  })

  ipcMain.handle('translation:stop', async (event) => {
    requireSender(event, 'main')
    const session = await stopActiveSession()

    return {
      stopped: session !== null,
      stoppedAt: new Date().toISOString()
    }
  })

  ipcMain.handle('transcripts:open-folder', async (event) => {
    requireSender(event, 'main')
    const directory = getTranscriptsDirectory()
    await mkdir(directory, { recursive: true })
    return shell.openPath(directory)
  })

  ipcMain.handle('translation:translate-text', (event, request: TextTranslationRequest) => {
    requireSender(event, 'main')
    return translateJapaneseTextToEnglish(request)
  })

  ipcMain.on(
    'translation:translate-text-stream',
    (event, request: TextTranslationStreamRequest) => {
      if (!isAuthorizedSender(event, 'main')) return
      cancelTextTranslations(event.sender.id)

      const controller = new AbortController()
      const key = getTextTranslationKey(event.sender.id, request.requestId)
      activeTextTranslations.set(key, controller)

      void streamJapaneseTextToEnglish(
        request,
        (payload) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send('translation:text-event', payload)
          }
        },
        controller.signal
      )
        .catch((error) => {
          if (!controller.signal.aborted && !event.sender.isDestroyed()) {
            event.sender.send('translation:text-event', {
              type: 'error',
              requestId: request.requestId,
              message: getErrorMessage(error)
            })
          }
        })
        .finally(() => {
          activeTextTranslations.delete(key)
        })
    }
  )

  ipcMain.on(
    'translation:cancel-text-translation',
    (event, request?: TextTranslationCancelRequest) => {
      if (!isAuthorizedSender(event, 'main')) return
      cancelTextTranslations(event.sender.id, request?.requestId)
    }
  )

  captionOverlay = new CaptionOverlay(
    join(app.getPath('userData'), 'caption-overlay.json'),
    (visible) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('overlay:visibility', visible)
      }
    }
  )

  ipcMain.on('overlay:set-visible', (event, visible: boolean) => {
    if (!isAuthorizedSender(event, 'either') || typeof visible !== 'boolean') return
    captionOverlay?.setVisible(visible)
  })

  ipcMain.on('overlay:push-state', (event, state: CaptionOverlayState) => {
    if (!isAuthorizedSender(event, 'main')) return
    captionOverlay?.setState(state)
  })

  ipcMain.on('overlay:drag-start', (event) => {
    if (!isAuthorizedSender(event, 'overlay')) return
    captionOverlay?.beginDrag()
  })

  ipcMain.on('overlay:drag-move', (event, offset: { x: number; y: number }) => {
    if (!isAuthorizedSender(event, 'overlay')) return
    if (!Number.isFinite(offset?.x) || !Number.isFinite(offset?.y)) return
    captionOverlay?.dragBy(offset.x, offset.y)
  })

  ipcMain.handle('overlay:get-state', (event) => {
    requireSender(event, 'overlay')
    return captionOverlay?.getState() ?? null
  })

  createWindow()

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Let a running session flush its transcript before the app exits.
app.on('before-quit', (event) => {
  if (!activeTranslation && !activeCapture && !stoppingSession) {
    return
  }

  event.preventDefault()
  if (isQuittingAfterStop) return
  isQuittingAfterStop = true

  void stopActiveSession().finally(() => app.quit())
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
