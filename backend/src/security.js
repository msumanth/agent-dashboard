// Local-only access rules shared by the HTTP API and the WebSocket server.
//
// The backend runs agents with the user's credentials, so only the local UI may
// talk to it. Binding to 127.0.0.1 keeps other machines out; checking Host
// blocks DNS-rebinding pages (a remote site whose name resolves to 127.0.0.1);
// checking Origin blocks other web pages open in the user's browser.

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']

// Not Vite's usual 5173, which other projects' dev servers tend to hold.
export const DEFAULT_UI_PORT = 5310

/** Port the UI dev server runs on (TASKBOARD_UI_PORT, shared with vite.config.js). */
export function uiPort() {
  return Number(process.env.TASKBOARD_UI_PORT) || DEFAULT_UI_PORT
}

/**
 * UI origins allowed to call the backend: localhost and 127.0.0.1 on the UI
 * port. TASKBOARD_UI_ORIGINS (comma-separated) replaces the list entirely.
 */
export function uiOrigins() {
  const fromEnv = process.env.TASKBOARD_UI_ORIGINS
  if (fromEnv) return fromEnv.split(',').map(s => s.trim()).filter(Boolean)
  const port = uiPort()
  return [`http://localhost:${port}`, `http://127.0.0.1:${port}`]
}

/** True if a Host header names this machine's loopback address on the expected port. */
export function isAllowedHost(hostHeader, port) {
  if (!hostHeader) return false
  const host = hostHeader.trim().toLowerCase()
  return LOOPBACK_HOSTS.some(name => host === `${name}:${port}`)
}

/** True if an Origin header is one of the allowed UI origins. */
export function isAllowedOrigin(origin, allowed = uiOrigins()) {
  if (!origin) return false
  return allowed.includes(origin.trim().toLowerCase().replace(/\/$/, ''))
}
