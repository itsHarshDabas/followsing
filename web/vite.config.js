import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// base './' lets `npm run build` output be opened from any static folder.
export default defineConfig({
  base: './',
  plugins: [react()],
})
