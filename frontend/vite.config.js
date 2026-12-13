import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // changeOrigin sends Host: 127.0.0.1:3001, which the backend's Host check expects
      '/api': { target: 'http://127.0.0.1:3001', changeOrigin: true }
    }
  }
})
