import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Keep in step with DEFAULT_UI_PORT in backend/src/security.js: the backend
// only accepts requests from the UI on this port.
const UI_PORT = Number(process.env.TASKBOARD_UI_PORT) || 5310

export default defineConfig({
  plugins: [react()],
  server: {
    port: UI_PORT,
    // Fail instead of drifting to another port the backend would refuse
    strictPort: true,
    proxy: {
      // changeOrigin sends Host: 127.0.0.1:3001, which the backend's Host check expects
      '/api': { target: 'http://127.0.0.1:3001', changeOrigin: true }
    }
  }
})
