/// <reference types="vitest" />
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  base: process.env.AMPLIFY_BUILD === 'true'
  ? '/'
  : '/aegis-gatekeeper/',
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/')) {
            return 'react-vendor';
          }
          if (id.includes('node_modules')) {
            return 'vendor';
          }
        }
      }
    }
  },
  test: {
    coverage: {
      thresholds: {
        statements: 80,
        branches: 75,
        functions: 75,
        lines: 80
      }
    }
  }
})
