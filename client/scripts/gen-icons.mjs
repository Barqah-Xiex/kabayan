// Generates all app icons from the source artwork at repo root.
// Source: /icon simpel (utama).png (1254x1254, opaque)
// Run from client/: node scripts/gen-icons.mjs
import sharp from 'sharp'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = join(clientDir, '..')
const SRC = join(repoRoot, 'icon simpel (utama).png')
const BG = { r: 5, g: 11, b: 28 } // #050b1c theme background

const pwaDir = join(clientDir, 'public', 'icons')
const androidDir = join(repoRoot, 'build', 'android', 'app', 'src', 'main', 'res', 'drawable-nodpi')
const desktopDir = join(repoRoot, 'build', 'desktop', 'build')
for (const d of [pwaDir, androidDir, desktopDir]) mkdirSync(d, { recursive: true })

const render = (size, { pad = 0, bg = null } = {}) => {
  let img = sharp(SRC).resize(size, size, { fit: 'cover' })
  if (pad > 0) {
    const inner = Math.round(size * (1 - pad * 2))
    img = sharp(SRC)
      .resize(inner, inner, { fit: 'cover' })
      .extend({ top: Math.round((size - inner) / 2), bottom: Math.round((size - inner) / 2), left: Math.round((size - inner) / 2), right: Math.round((size - inner) / 2), background: bg ?? BG })
  }
  return img.png().toBuffer()
}

const jobs = [
  // PWA
  [join(pwaDir, 'icon-192.png'), () => render(192)],
  [join(pwaDir, 'icon-512.png'), () => render(512)],
  [join(pwaDir, 'maskable-512.png'), () => render(512, { pad: 0.1, bg: BG })],
  [join(pwaDir, 'apple-touch-icon.png'), () => render(180)],
  // Android launcher
  [join(androidDir, 'ic_launcher.png'), () => render(512)],
  // Desktop (electron-builder wants >=512, generates ico/icns from it)
  [join(desktopDir, 'icon.png'), () => render(1024)],
]

for (const [out, fn] of jobs) {
  const buf = await fn()
  await sharp(buf).toFile(out)
  console.log('wrote', out.replace(repoRoot, ''))
}
