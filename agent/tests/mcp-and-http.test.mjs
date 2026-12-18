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
  const generated_at = '2026-12-01T01:00:00Z';
  const notices = [
    { title: '校内', id: '1', visibility: 'campus_only', source_type: 'campus', summary: 'secret' },
  ];
  const competitions = {
    schema_version: 1,
    generated_at,
    disclaimer: '非官方学科竞赛索引，请以学校、学院及赛事官网为准。',
    stats: {
      total_catalog: 1,
      open_or_upcoming: 1,
      with_swu_notice: 1,
      upcoming_deadlines_30d: 1,
      campus_extras: 1,
    },
    tracks: [{ id: 'algorithm', label: '算法与程序设计' }],
    tags: [{ id: 'cis-ref', label: '计信/软件学院参考' }],
    competitions: [
      {
        id: 'icpc',
        name: 'ACM-ICPC 国际大学生程序设计竞赛',
        short_name: 'ICPC',
        aliases: ['ACM-ICPC'],
        track: 'algorithm',
        organizer: 'ICPC Foundation',
        official_url: 'https://icpc.global/',
        tags: ['cis-ref'],
        audiences: ['undergrad'],
        colleges: ['计算机与信息科学学院 / 软件学院'],
        team_size: '3人组队',
        typical_months: [9, 10, 11],
        summary: '国际权威算法竞赛。',
        status: 'open',
        registration_deadline: '2026-12-20',
        competition_date: '2026-12-28',
        season_label: '2026 赛季',
        source_url: 'https://icpc.global/',
        summary_note: null,
        swu_deadline: '2026-12-15',
        swu_event_date: null,
        effective_deadline: '2026-12-15',
        confidence: 'swu_official',
        official_checked_at: generated_at,
        swu_notices: [
          {
            id: 'swu-r1',
            title: '关于组织 ICPC 校内选拔的通知',
            published_at: '2026-12-01',
            source_name: '计信学院',
            college: '计算机与信息科学学院',
            url: 'https://swu.edu.cn/a.jsp?token=secret&wbnewsid=7',
            campus_only: true,
            summary: 'secret',
            deadline: '2026-12-12',
          },
        ],
      },
    ],
    campus_extras: [
      {
        id: 'extra-1',
        title: '西南大学经管杯竞赛通知',
        published_at: '2026-12-01',
        source_name: '经济管理学院',
        college: '经济管理学院',
        deadline: '2026-12-18',
        event_date: null,
        summary: '校内经管类学科竞赛。',
        notice_kind: 'upcoming',
        url: 'https://www.swu.edu.cn/info/1001/2002.htm',
        campus_only: false,
      },
    ],
  };
  for (const [name, value] of Object.entries({
    metadata: { generated_at },
    notices,
    sources: [],
    competitions,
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
  assert.equal(tools.length, 6);
  assert.equal((await client.listResources()).resources.length, 3);
  for (const name of [
    'search_notices',
    'get_notice',
    'watch_notices',
    'list_upcoming_deadlines',
    'list_sources',
    'list_competitions',
  ]) {
    const tool = tools.find((item) => item.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.idempotentHint, true);
    assert.equal(tool.annotations.openWorldHint, false);
    const result = await client.callTool({ name, arguments: name === 'get_notice' ? { id: '1' } : {} });
    assert.ok(result.structuredContent.generated_at);
    assert.ok(!JSON.stringify(result).includes('secret'));
    if (name === 'get_notice') assert.ok(result.structuredContent.item.campus_only_note);
    if (name === 'list_competitions') {
      assert.equal(result.structuredContent.total, 1);
      assert.equal(result.structuredContent.campus_extras.length, 1);
      const linked = result.structuredContent.items[0].swu_notices[0];
      assert.equal(linked.campus_only, true);
      assert.ok(linked.campus_only_note);
      assert.ok(!('summary' in linked));
      assert.ok(!('deadline' in linked));
      assert.equal(linked.url, 'https://swu.edu.cn/a.jsp?wbnewsid=7');
    }
  }
  const compResource = await client.readResource({ uri: 'swu-notice://competitions' });
  const compPayload = JSON.parse(compResource.contents[0].text);
  assert.equal(compPayload.total, 1);
  assert.ok(!JSON.stringify(compPayload).includes('secret'));
  assert.ok(compPayload.items[0].swu_notices[0].campus_only_note);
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
  const compOutput = execFileSync(process.execPath, [
    host + '/app/cli.mjs',
    'competitions',
    '--public-dir',
    dir,
    '--json',
  ]);
  assert.equal(JSON.parse(compOutput).total, 1);
});
