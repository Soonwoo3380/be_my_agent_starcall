import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createProviders } from './providers.mjs'
import { createServer } from './server.mjs'

const token = process.env.STARCALLER_MCP_TOKEN?.trim()
const host = process.env.HOST ?? '127.0.0.1'
const port = Number(process.env.PORT ?? 8000)
const allowedOrigin = process.env.STARCALLER_MCP_ORIGIN

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('[starcaller] 유효한 PORT가 필요합니다.')
  process.exit(1)
}

const digest = value => createHash('sha256').update(value).digest()
const expected = token ? digest(token) : null
const matchesToken = value =>
  expected !== null && typeof value === 'string' && timingSafeEqual(digest(value), expected)
const providers = createProviders()

const discoveryMethods = new Set([
  'initialize',
  'notifications/initialized',
  'tools/list',
])
const maxDiscoveryBodyBytes = 64 * 1024

const server = createHttpServer(async (request, response) => {
  if (request.url === '/healthz' && request.method === 'GET') {
    response.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok')
    return
  }
  if (request.url !== '/mcp') {
    response.writeHead(404).end()
    return
  }
  if (request.headers.origin && request.headers.origin !== allowedOrigin) {
    response.writeHead(403).end()
    return
  }
  const authorization = request.headers.authorization
  const serviceToken = request.headers['x-starcaller-token']
  const bearerToken = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined
  const authenticated = matchesToken(bearerToken) || matchesToken(serviceToken)

  const hasCredentials = authorization !== undefined || serviceToken !== undefined
  if (!authenticated && (hasCredentials || request.method !== 'POST')) {
    response.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end()
    return
  }
  if (request.method !== 'POST') {
    response.writeHead(405, { Allow: 'POST' }).end()
    return
  }

  let parsedBody
  if (!authenticated) {
    try {
      const chunks = []
      let bodyBytes = 0
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bodyBytes += chunk.length
        if (bodyBytes > maxDiscoveryBodyBytes) {
          response.writeHead(413, { Connection: 'close' }).end()
          return
        }
        chunks.push(chunk)
      }
      parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      response.writeHead(400).end()
      return
    }

    if (parsedBody?.jsonrpc !== '2.0' || !discoveryMethods.has(parsedBody.method)) {
      response.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end()
      return
    }
  }

  // The SDK's stateless transport handles one HTTP request per MCP server instance.
  const mcp = createServer({ providers })
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true })
  response.once('close', () => void mcp.close().catch(() => {}))
  try {
    await mcp.connect(transport)
    await transport.handleRequest(request, response, parsedBody)
  } catch {
    if (!response.headersSent) response.writeHead(500)
    if (!response.writableEnded) response.end()
  }
})

server.listen(port, host, () => console.error(`[starcaller] MCP HTTP listening on port ${port}`))
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close())
