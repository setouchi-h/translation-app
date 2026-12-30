// Builds the macOS helper that captures per-app audio into resources/bin.
// Does nothing on other platforms, where the app falls back to input devices.
//
// Usage: node scripts/build-native.mjs [--arch <arm64|x86_64|x64|universal>]
//
// The architecture comes from --arch, then from BUILD_NATIVE_ARCH, and is universal
// when neither is given. A universal build compiles both slices into a temporary
// directory and joins them with lipo.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

if (process.platform !== 'darwin') {
  console.log('build-native: skipped (macOS only)')
  process.exit(0)
}

/** The swiftc architectures behind each accepted name. */
const ARCHITECTURES = {
  arm64: ['arm64'],
  x86_64: ['x86_64'],
  x64: ['x86_64'],
  universal: ['arm64', 'x86_64']
}

let requested
try {
  const { values } = parseArgs({
    // pnpm forwards a literal `--`, which would otherwise end the options.
    args: process.argv.slice(2).filter((arg) => arg !== '--'),
    options: { arch: { type: 'string' } }
  })
  requested = values.arch ?? (process.env.BUILD_NATIVE_ARCH || 'universal')
} catch (error) {
  console.error(`build-native: ${error.message}`)
  process.exit(1)
}

if (!Object.hasOwn(ARCHITECTURES, requested)) {
  console.error(
    `build-native: unknown architecture "${requested}" (expected ${Object.keys(ARCHITECTURES).join(', ')})`
  )
  process.exit(1)
}

const architectures = ARCHITECTURES[requested]
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outputDirectory = join(root, 'resources', 'bin')
const output = join(outputDirectory, 'app-audio-tap')
// A single slice is the finished helper. Several are built aside and joined afterwards.
const sliceDirectory =
  architectures.length > 1 ? mkdtempSync(join(tmpdir(), 'app-audio-tap-')) : undefined

mkdirSync(outputDirectory, { recursive: true })

try {
  const slices = architectures.map((architecture) => {
    const slice = sliceDirectory ? join(sliceDirectory, `app-audio-tap-${architecture}`) : output

    execFileSync(
      'xcrun',
      [
        'swiftc',
        '-O',
        '-swift-version',
        '5',
        '-target',
        // Core Audio process taps arrived in macOS 14.2.
        `${architecture}-apple-macos14.2`,
        join(root, 'native', 'mac', 'AppAudioTap.swift'),
        '-o',
        slice
      ],
      { stdio: 'inherit' }
    )

    return slice
  })

  if (sliceDirectory) {
    execFileSync('xcrun', ['lipo', '-create', ...slices, '-output', output], { stdio: 'inherit' })
  }
} finally {
  if (sliceDirectory) {
    rmSync(sliceDirectory, { recursive: true, force: true })
  }
}

console.log(`build-native: built ${output} (${architectures.join(' ')})`)
