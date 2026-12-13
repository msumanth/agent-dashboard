import Fastify from 'fastify'
import taskRoutes from './routes/tasks.js'

/**
 * Build the HTTP app without listening, so tests can use app.inject().
 */
export async function buildApp(opts = {}) {
  const app = Fastify({ logger: { level: 'warn' }, ...opts })

  // CORS for local dev
  app.addHook('onRequest', (req, reply, done) => {
    reply.header('Access-Control-Allow-Origin', 'http://localhost:5173')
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

  await app.register(taskRoutes)
  return app
}
