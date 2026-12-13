import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createNoticeMcpServer } from './mcp.ts';
import type { SnapshotSource } from './types.ts';
export { createNoticeMcpServer };

type Options = {
  source: SnapshotSource;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  maxSessions?: number;
};
type Session = { transport: StreamableHTTPServerTransport; last: number };
export function createRemoteMcpHttpServer({
  source,
  host = '127.0.0.1',
  port = 8765,
  maxBodyBytes = 65536,
  maxSessions = 64,
}: Options) {
  const sessions = new Map<string, Session>();
  const timer = setInterval(() => {
    for (const [id, session] of sessions)
      if (Date.now() - session.last > 900000) {
        sessions.delete(id);
        void session.transport.close();
      }
  }, 60000).unref();
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const reply = (status: number, value: unknown = { ok: false }) => {
      if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.url !== '/healthz' && req.url !== '/mcp') return reply(404);
      if (req.headers.origin) return reply(403);
      const cap = Math.min(maxBodyBytes, 65536);
      if (Number(req.headers['content-length']) > cap) return reply(413);
      if (req.method !== 'POST' && (req.headers['transfer-encoding'] || Number(req.headers['content-length'])))
        return reply(400);
      if (req.url === '/healthz') {
        if (req.method !== 'GET') return reply(405);
        const data = await source.load();
        return reply(200, { ok: true, generated_at: data.generated_at, notice_count: data.notices.length });
      }
      if (!['GET', 'POST', 'DELETE'].includes(req.method!)) return reply(405);
      let body: unknown;
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > cap) return reply(413);
          chunks.push(chunk);
        }
        try {
          body = JSON.parse(Buffer.concat(chunks).toString());
        } catch {
          return reply(400);
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400);
      }
      const id = req.headers['mcp-session-id'];
      let session = typeof id === 'string' ? sessions.get(id) : undefined;
      if (!session) {
        if (id) return reply(404);
        if (!isInitializeRequest(body)) return reply(400);
        if (sessions.size >= maxSessions) return reply(429);
        const key = randomUUID();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => key,
          enableJsonResponse: true,
        });
        session = { transport, last: Date.now() };
        sessions.set(key, session);
        transport.onclose = () => {
          sessions.delete(key);
        };
        res.once('close', () => {
          if (!transport.sessionId || res.statusCode >= 400) {
            sessions.delete(key);
            void transport.close();
          }
        });
        await createNoticeMcpServer(source).connect(transport);
      }
      session.last = Date.now();
      await session.transport.handleRequest(req, res, body);
    } catch {
      reply(503);
    }
  });
  return {
    server,
    async start() {
      server.listen(port, host);
      await once(server, 'listening');
    },
    async close() {
      clearInterval(timer);
      await Promise.all([...sessions.values()].map((s) => s.transport.close()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
