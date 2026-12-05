import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { songApi } from './dev/songApi.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// base './' lets `npm run build` output be opened from any static folder.
// songApi (dev server only) lets the page add songs by running prep locally.
export default defineConfig({
  base: './',
  plugins: [react(), songApi({ root })],
})
