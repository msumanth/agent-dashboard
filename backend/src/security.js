// Local-only access rules shared by the HTTP API and the WebSocket server.
//
// The backend runs agents with the user's credentials, so only the local UI may
// talk to it. Binding to 127.0.0.1 keeps other machines out; checking Host
// blocks DNS-rebinding pages (a remote site whose name resolves to 127.0.0.1);
// checking Origin blocks other web pages open in the user's browser.

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']

export const DEFAULT_UI_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173']

/** UI origins allowed to call the backend. TASKBOARD_UI_ORIGINS (comma-separated) overrides. */
export function uiOrigins() {
  const fromEnv = process.env.TASKBOARD_UI_ORIGINS
  if (!fromEnv) return DEFAULT_UI_ORIGINS
  return fromEnv.split(',').map(s => s.trim()).filter(Boolean)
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
