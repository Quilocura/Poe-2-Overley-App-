import { packager } from '@electron/packager'
import path from 'node:path'
import fs from 'node:fs'

const appName = 'PoE2 Companion'
const outDir = path.resolve('release')
const arch = 'x64'
const platform = 'win32'

console.log(`Empacotando Electron (pode levar 1-2 minutos)...`)

async function build() {
  // Ignore node_modules that aren't needed, release folder, etc.
  const ignore = [
    /node_modules\/(?!(@electron|ws)\/)/,
    /release/,
    /\.git/,
    /scripts/,
    /android/,
    /dist/,
    /\.build/,
    /teste-no-pc\.html/,
    /vite\.config\.js/,
    /capacitor\.config\.json/,
  ]

  const paths = await packager({
    dir: path.resolve('.'),
    name: appName,
    platform,
    arch,
    out: outDir,
    overwrite: true,
    asar: true,
    prune: true,
    ignore,
    executableName: appName,
    buildVersion: '1.3.1',
    appVersion: '1.3.1',
    'app-copyright': 'Copyright © 2026',
  })

  console.log('Pronto:', paths.map(p => path.join(outDir, p, `${appName}.exe`)).join(', '))
}

build().catch((error) => {
  console.error(error)
  process.exit(1)
})
