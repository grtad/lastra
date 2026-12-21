import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// La versione che il marchio scrive in barra (D10) si legge da package.json: scritta a mano si dimentica.
const appVersion: string = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')).version

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    base: './',
    define: { __APP_VERSION__: JSON.stringify(appVersion) },
    // dcmjs (via dicom-image-loader) usa events/url/buffer di Node
    plugins: [nodePolyfills({ include: ['events', 'url', 'buffer', 'stream', 'util'] })],
    optimizeDeps: {
      exclude: ['@cornerstonejs/dicom-image-loader'],
      include: ['dicom-parser']
    },
    worker: {
      format: 'es' as const
    },
    build: {
      chunkSizeWarningLimit: 10000
    }
  }
})
