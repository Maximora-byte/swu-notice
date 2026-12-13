import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createPublicDirSource, createRemoteSource, validateBaseUrl } from '../src/source.ts';
import { canonicalCollege, matchNotice } from '../src/profile.ts';

const generated_at = '2026-12-11T00:00:00Z';
const item = {
  id: 'a',
  url: 'https://swu.edu.cn/a.jsp?token=secret&wbnewsid=1',
  title: '评教',
  visibility: 'campus_only',
  source_type: 'college',
  summary: 'secret',
};
const files = {
  metadata: { generated_at },
  sources: [{ id: 'im', type: 'feishu' }],
  notices: [item, { ...item, visibility: 'private_only' }, { ...item, source_type: 'dingtalk' }],
  'agent-index': { schema_version: 1, recent_notices: [{ id: 'a', indexed_at: generated_at }] },
};

test('canonical college and cohort', () => {
  assert.equal(canonicalCollege('计信学院'), '计算机与信息科学学院 / 软件学院');
  const profile = { role: 'undergrad', college: '软件学院', grade: '2', campus: 'beibei' };
  const notice = {
    college: '计信学院',
    audience_profile: { scope: 'college', roles: ['undergrad'], grades: ['2025'], campuses: ['beibei'] },
  };
  assert.equal(matchNotice(notice, profile, new Date(generated_at)).level, 'high');
  assert.ok(['low', 'conditional'].includes(matchNotice({ campus_only: true }, profile).level));
});

test('fixed regular files, visibility allowlist, cache invalidation', async (t) => {
  const publicDir = await mkdtemp(tmpdir() + '/swu-');
  t.after(() => rm(publicDir, { recursive: true }));
  for (const [k, v] of Object.entries(files))
    await writeFile(publicDir + '/' + k + '.json', JSON.stringify(v));
  const src = createPublicDirSource({ publicDir });
  const snap = await src.load();
  assert.equal(snap.notices.length, 1);
  assert.equal(snap.notices[0].indexed_at, generated_at);
  assert.equal(snap.sources.length, 0);
  assert.ok(!JSON.stringify(snap).includes('secret'));
  await writeFile(
    publicDir + '/metadata.json',
    JSON.stringify({ generated_at: '2026-12-12T00:00:00+08:00' }),
  );
  assert.notEqual(await src.load(), snap);
  await link(publicDir + '/notices.json', publicDir + '/other');
  await assert.rejects(src.load());
});

test('HTTP cache validators, streaming limits, malformed data and status', async (t) => {
  for (const url of ['file:///etc/passwd', 'ftp://example.org', 'https://u:p@example.org'])
    assert.throws(() => validateBaseUrl(url));
  let requests = 0,
    mode = 'ok';
  const server = createServer((req, res) => {
    requests++;
    if (mode === 'error') return res.writeHead(500).end();
    if (mode === 'large') {
      res.write('a'.repeat(257));
      return res.end();
    }
    if (mode === 'invalid') return res.end('<html>');
    if (req.headers['if-none-match'] === '"v1"') return res.writeHead(304).end();
    res.setHeader('ETag', '"v1"');
    res.end(JSON.stringify(files[req.url.slice(6, -5)]));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const src = createRemoteSource({ baseUrl });
  assert.equal(await src.load(), await src.load());
  assert.equal(requests, 4);
  const fresh = createRemoteSource({ baseUrl, ttlMs: 0 });
  assert.equal(await fresh.load(), await fresh.load());
  assert.equal(requests, 9);
  for (mode of ['large', 'invalid', 'error'])
    await assert.rejects(createRemoteSource({ baseUrl, maxBytes: 256 }).load());
});
