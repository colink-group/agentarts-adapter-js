// Loopback only. Keep the stream intact. Record request timing and role,
// never prompts, authorization headers, model output or reasoning.
import { createServer, request } from 'node:http'
import { once } from 'node:events'

export async function startMagpieTiming() {
  const calls = []
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    const start = Date.now()
    const entry = { start }
    calls.push(entry)
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const data = Buffer.concat(chunks)
      entry.bytes = data.length
      try {
        const body = JSON.parse(data.toString())
        const tools = body.tools ?? []
        entry.messages = body.messages?.length
        entry.tools = tools.length
        entry.thinking = body.thinking?.type
        entry.effort = body.reasoning_effort
        entry.role = tools.some(t => t.function?.name === 'router_decide') ? 'router'
          : tools.some(t => t.function?.name === 'worker_report') ? 'worker' : 'other'
      } catch { entry.role = 'unknown' }
      chunks.length = 0
    })
    const upstream = request({
      hostname: '127.0.0.1', port: 3425, path: req.url, method: req.method,
      headers: { ...req.headers, host: '127.0.0.1:3425' },
    }, response => {
      entry.status = response.statusCode
      res.writeHead(response.statusCode, response.headers)
      response.once('data', () => { entry.firstByte = Date.now() - start })
      let tail = ''
      response.on('data', chunk => {
        const lines = (tail + chunk.toString()).split('\n')
        tail = lines.pop().slice(-65536)
        for (const line of lines) {
          if (!line.startsWith('data:') || line.includes('[DONE]')) continue
          try {
            const event = JSON.parse(line.slice(5))
            const delta = event.choices?.[0]?.delta
            if (delta?.tool_calls?.length) entry.firstTool ??= Date.now() - start
            if (Number.isFinite(event.usage?.completion_tokens)) entry.tokens = event.usage.completion_tokens
          } catch { /* Ignore non-JSON SSE keepalives. */ }
        }
      })
      response.once('end', () => { entry.ms = Date.now() - start })
      response.on('error', () => res.destroy())
      response.pipe(res)
    })
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    res.on('close', () => {
      // DSH may close an SSE response as soon as it receives [DONE].
      entry.ms ??= Date.now() - start
      upstream.destroy()
    })
    req.pipe(upstream)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/v1',
    take: started => calls.splice(0).map(({ start, ...entry }) => ({ at: start - started, ...entry })),
    close: () => server.close(),
  }
}
