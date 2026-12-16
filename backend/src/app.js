import Fastify from 'fastify'
import taskRoutes from './routes/tasks.js'
import templateRoutes from './routes/templates.js'
import cardRoutes from './routes/cards.js'
import inboxRoutes from './routes/inbox.js'
import orchestratorRoutes from './routes/orchestrator.js'
// Registers the idle ladder's turn and tick hooks and its card effects
import './inbox/ladder.js'
import { isAllowedHost, isAllowedOrigin, uiOrigins } from './security.js'

export const DEFAULT_API_PORT = 3001

/**
 * Build the HTTP app without listening, so tests can use app.inject().
 * `port` is the port the API is reached on; requests whose Host header names
 * anything other than localhost/127.0.0.1 on that port are refused.
 */
export async function buildApp({ port = Number(process.env.PORT) || DEFAULT_API_PORT, origins = uiOrigins(), ...fastifyOpts } = {}) {
  const app = Fastify({ logger: { level: 'warn' }, ...fastifyOpts })

  app.addHook('onRequest', (req, reply, done) => {
    if (!isAllowedHost(req.headers.host, port)) {
      reply.code(403).send({ error: `Host not allowed: use http://127.0.0.1:${port} or http://localhost:${port}` })
      return
    }
    // Browsers send Origin on cross-origin and state-changing requests;
    // refuse any page that is not the UI. Requests without Origin (curl, the
    // Vite proxy for same-origin GETs) carry no browser page's authority.
    const origin = req.headers.origin
    if (origin && !isAllowedOrigin(origin, origins)) {
      reply.code(403).send({ error: `Origin not allowed: ${origin}` })
      return
    }

    if (origin) {
      reply.header('Access-Control-Allow-Origin', origin)
      reply.header('Vary', 'Origin')
    }
    reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS')
    reply.header('Access-Control-Allow-Headers', 'Content-Type')
    if (req.method === 'OPTIONS') {
      reply.code(204).send()
      return
    }
    done()
  })

  // Accept empty JSON bodies (e.g. POST without payload)
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (!body) return done(null, {})
    try { done(null, JSON.parse(body)) } catch (e) { done(e) }
  })

  await app.register(templateRoutes)
  await app.register(taskRoutes)
  await app.register(cardRoutes)
  await app.register(inboxRoutes)
  await app.register(orchestratorRoutes)
  return app
}
