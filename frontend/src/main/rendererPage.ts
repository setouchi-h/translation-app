import { shell, type BrowserWindow, type WebFrameMain } from 'electron'
import { join } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { is } from '@electron-toolkit/utils'

export const PRELOAD_PATH = join(__dirname, '../preload/index.js')
const RENDERER_FILE_PATH = join(__dirname, '../renderer/index.html')
const RENDERER_FILE_URL = pathToFileURL(RENDERER_FILE_PATH)

function getDevRendererUrl(): string | undefined {
  return is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
}

function parseURL(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

function isAllowedDevNavigation(url: string, devUrl: string | undefined): boolean {
  const server = devUrl ? parseURL(devUrl) : undefined
  if (server?.protocol !== 'http:' && server?.protocol !== 'https:') return false

  const target = parseURL(url)
  return target?.protocol === server.protocol && target.origin === server.origin
}

export function isTrustedRendererUrl(url: string): boolean {
  const devUrl = getDevRendererUrl()
  if (devUrl) return isAllowedDevNavigation(url, devUrl)

  const target = parseURL(url)
  if (target?.protocol !== RENDERER_FILE_URL.protocol) return false
  if (target.search || target.username || target.password || target.host) return false

  try {
    // fileURLToPath decodes the native path and ignores the overlay fragment.
    return fileURLToPath(target) === RENDERER_FILE_PATH
  } catch {
    return false
  }
}

export function isTrustedRendererFrame(frame: WebFrameMain | null): boolean {
  return frame !== null && frame.top === frame && isTrustedRendererUrl(frame.url)
}

/**
 * Loads the renderer into a window: the dev server while developing (for HMR), the built
 * file otherwise. Every window shows the same page, and the hash picks what it renders.
 */
export function loadRendererPage(window: BrowserWindow, hash?: string): void {
  const devUrl = getDevRendererUrl()

  window.webContents.setWindowOpenHandler((details) => {
    if (parseURL(details.url)?.protocol === 'https:') {
      void shell.openExternal(details.url).catch(console.error)
    }
    return { action: 'deny' }
  })

  window.webContents.on('will-navigate', (event) => {
    if (!isAllowedDevNavigation(event.url, devUrl)) {
      event.preventDefault()
    }
  })

  window.webContents.on('will-redirect', (event) => {
    if (event.isMainFrame && !isAllowedDevNavigation(event.url, devUrl)) {
      event.preventDefault()
    }
  })

  if (devUrl) {
    window.loadURL(hash ? `${devUrl}#${hash}` : devUrl)
  } else {
    // Keep literal percent signs in the installation path encoded as %25.
    const url = new URL(RENDERER_FILE_URL.href)
    if (hash) url.hash = hash
    window.loadURL(url.href)
  }
}
