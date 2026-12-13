import { request } from 'node:http';
import { symlink } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mkdtemp, rm, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createPublicDirSource } from '../src/source.ts';
import { createRemoteMcpHttpServer } from '../src/http-server.ts';

async function fixture(t) {
  const publicDir = await mkdtemp(tmpdir() + '/swu-http-');
  t.after(() => rm(publicDir, { recursive: true }));
  const notices = [
    { title: '校内', id: '1', visibility: 'campus_only', source_type: 'campus', summary: 'secret' },
  ];
  for (const [name, value] of Object.entries({
    metadata: { generated_at: '2026-12-01T01:00:00Z' },
    notices,
    sources: [],
  }))
    await writeFile(publicDir + '/' + name + '.json', JSON.stringify(value));
  return publicDir;
}

test('MCP transport, resources, bounded requests, sanitized errors', async (t) => {
  const publicDir = await fixture(t);
  const api = createRemoteMcpHttpServer({
    maxSessions: 1,
    source: createPublicDirSource({ publicDir }),
    port: 0,
  });
  await api.start();
  t.after(() => api.close());
  const base = 'http://127.0.0.1:' + api.server.address().port;
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp')));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 5);
  assert.equal((await client.listResources()).resources.length, 2);
  for (const name of [
    'search_notices',
    'get_notice',
    'watch_notices',
    'list_upcoming_deadlines',
    'list_sources',
  ]) {
    assert.equal(tools.find((tool) => tool.name === name).annotations.readOnlyHint, true);
    const result = await client.callTool({ name, arguments: name === 'get_notice' ? { id: '1' } : {} });
    assert.ok(result.structuredContent.generated_at);
    assert.ok(!JSON.stringify(result).includes('secret'));
    if (name === 'get_notice') assert.ok(result.structuredContent.item.campus_only_note);
  }
  const extra = await fetch(base + '/mcp', {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1' }, capabilities: {} },
    }),
  });
  assert.equal(extra.status, 429);
  await client.close();
  const health = await fetch(base + '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, generated_at: '2026-12-01T01:00:00Z', notice_count: 1 });
  for (const [body, status] of [
    ['{', 400],
    ['x'.repeat(65537), 413],
  ]) {
    const res = await fetch(base + '/mcp', { method: 'POST', body });
    assert.equal(res.status, status);
    assert.ok(!(await res.text()).includes(publicDir));
  }
  assert.equal((await fetch(base + '/etc/passwd')).status, 404);
  const status = await new Promise((resolve, reject) => {
    const req = request(base + '/healthz', { headers: { 'transfer-encoding': 'chunked' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end('x'.repeat(65537));
  });
  assert.equal(status, 400);
  await rm(publicDir + '/notices.json');
  const failed = await fetch(base + '/healthz');
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { ok: false });
});

test('standalone ESM files outside the package', async (t) => {
  const dir = await fixture(t);
  for (const file of ['server.mjs', 'cli.mjs']) await copyFile('dist/' + file, dir + '/' + file);
  const server = await import(pathToFileURL(dir + '/server.mjs').href);
  assert.ok(server.createNoticeMcpServer && server.createRemoteMcpHttpServer);
  const host = await mkdtemp(tmpdir() + '/swu-host-');
  t.after(() => rm(host, { recursive: true }));
  await symlink(dir, host + '/app', 'junction');
  const output = execFileSync(process.execPath, [
    host + '/app/cli.mjs',
    'sources',
    '--public-dir',
    dir,
    '--json',
  ]);
  assert.deepEqual(JSON.parse(output).sources, []);
});
