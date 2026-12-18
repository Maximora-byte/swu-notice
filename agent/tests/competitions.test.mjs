import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { competitionsPayloadSchema } from '../src/types.ts';
import { createPublicDirSource, createRemoteSource } from '../src/source.ts';
import { CAMPUS_ONLY_NOTE, competitionsSchema, listCompetitions } from '../src/query.ts';
import { createRemoteMcpHttpServer } from '../src/http-server.ts';

const generated_at = '2026-12-18T12:00:00+08:00';
const now = Date.parse(generated_at);

function samplePayload() {
  return {
    schema_version: 1,
    generated_at,
    disclaimer: '非官方学科竞赛索引，竞赛级别、保研/综测认定与最终时间请以学校、学院及赛事官网为准。',
    stats: {
      total_catalog: 4,
      open_or_upcoming: 2,
      with_swu_notice: 2,
      upcoming_deadlines_30d: 2,
      campus_extras: 2,
    },
    tracks: [
      { id: 'algorithm', label: '算法与程序设计' },
      { id: 'math-data', label: '数学建模与数据科学' },
      { id: 'general-academic', label: '跨学科通用白名单' },
    ],
    tags: [
      { id: 'cahe-84', label: '高教学会白名单' },
      { id: 'ceracu-28', label: '计算机竞赛指数' },
      { id: 'cis-ref', label: '计信/软件学院参考' },
      { id: 'grad-series', label: '研究生创新实践' },
      { id: 'beginner', label: '新手友好' },
    ],
    competitions: [
      {
        id: 'lanqiao',
        name: '蓝桥杯全国软件和信息技术专业人才大赛',
        short_name: '蓝桥杯',
        aliases: ['蓝桥杯大赛', 'LANQIAO'],
        track: 'algorithm',
        organizer: '工业和信息化部人才交流中心',
        official_url: 'https://dasai.lanqiao.cn/',
        tags: ['cahe-84', 'ceracu-28', 'cis-ref', 'beginner'],
        audiences: ['undergrad'],
        colleges: ['计算机与信息科学学院'],
        team_size: '个人赛',
        typical_months: [10, 11, 12, 4],
        summary: '适合本科低年级起步的算法与软件开发赛事。',
        status: 'open',
        registration_deadline: '2026-12-25',
        competition_date: '2027-04-12',
        season_label: '第十八届',
        source_url: 'https://dasai.lanqiao.cn/',
        summary_note: '省赛报名开放中',
        swu_deadline: '2026-12-20',
        swu_event_date: null,
        effective_deadline: '2026-12-20',
        confidence: 'swu_official',
        official_checked_at: generated_at,
        swu_notices: [
          {
            id: 'pub-1',
            title: '关于组织第十八届蓝桥杯校内报名的通知',
            published_at: '2026-12-10',
            source_name: '计信学院',
            college: '计算机与信息科学学院',
            url: 'https://cis.swu.edu.cn/info/1001/2001.htm',
            campus_only: false,
            notice_kind: 'upcoming',
            deadline: '2026-12-20',
            event_date: null,
            summary: '请本科生按时报名。',
          },
          {
            id: 'res-1',
            title: '蓝桥杯校内集训名单与报名指引',
            published_at: '2026-12-12',
            source_name: '计信学院',
            college: '计算机与信息科学学院',
            url: 'https://cis.swu.edu.cn/a.jsp?token=secret&wbnewsid=99#frag',
            campus_only: true,
            summary: 'secret-summary',
            deadline: '2026-12-19',
            event_date: '2026-12-21',
            notice_kind: 'upcoming',
          },
          {
            id: 'priv-1',
            title: '内部群消息',
            visibility: 'private_only',
            source_type: 'dingtalk',
            campus_only: false,
          },
        ],
      },
      {
        id: 'mcm-icm',
        name: '美国大学生数学建模竞赛（MCM/ICM）',
        short_name: '美赛 MCM/ICM',
        aliases: ['MCM', 'ICM', '美赛'],
        track: 'math-data',
        organizer: 'COMAP',
        official_url: 'https://www.comap.com/contests/mcm-icm',
        tags: ['cis-ref'],
        audiences: ['undergrad'],
        colleges: [],
        team_size: '1–3人组队',
        typical_months: [1, 2],
        summary: '国际数学建模赛事。',
        status: 'upcoming',
        registration_deadline: null,
        competition_date: '2027-01-29',
        season_label: '2027 MCM/ICM',
        source_url: 'https://www.comap.com/contests/mcm-icm',
        summary_note: null,
        swu_deadline: null,
        swu_event_date: null,
        effective_deadline: '2027-01-29',
        confidence: 'official_site',
        official_checked_at: generated_at,
        swu_notices: [],
      },
      {
        id: 'grad-innovation',
        name: '中国研究生创新实践系列大赛',
        short_name: '研究生创新实践大赛',
        aliases: ['研创赛'],
        track: 'general-academic',
        organizer: '中国学位与研究生教育学会',
        official_url: 'https://cpipc.acge.org.cn/',
        tags: ['grad-series'],
        audiences: ['master', 'phd'],
        colleges: [],
        team_size: '团队赛',
        typical_months: [6, 7, 8, 9],
        summary: '面向硕士与博士研究生的系列创新竞赛。',
        status: 'open',
        registration_deadline: '2026-12-22',
        competition_date: '2027-01-10',
        season_label: '2026–2027 赛季',
        source_url: 'https://cpipc.acge.org.cn/',
        summary_note: null,
        swu_deadline: null,
        swu_event_date: null,
        effective_deadline: '2026-12-22',
        confidence: 'official_site',
        official_checked_at: generated_at,
        swu_notices: [
          {
            id: 'grad-pub-1',
            title: '研究生创新实践系列大赛校内动员通知',
            published_at: '2026-12-11',
            source_name: '研究生院',
            college: null,
            url: 'https://yjsy.swu.edu.cn/info/1001/1002.htm',
            campus_only: false,
            notice_kind: 'upcoming',
            deadline: '2026-12-22',
            event_date: null,
            summary: '面向全校研究生开放。',
          },
        ],
      },
      {
        id: 'closed-contest',
        name: '全国大学生外语能力大赛',
        short_name: '外研社·国才杯',
        aliases: ['国才杯'],
        track: 'general-academic',
        organizer: '外研社',
        official_url: 'https://ucc.fltrp.com/',
        tags: ['cahe-84'],
        audiences: ['undergrad'],
        colleges: ['外国语学院'],
        team_size: '个人赛',
        typical_months: [9, 10],
        summary: '全国外语能力综合赛事。',
        status: 'closed',
        registration_deadline: '2026-12-10',
        competition_date: '2026-12-15',
        season_label: '2026 赛季',
        source_url: 'https://ucc.fltrp.com/',
        summary_note: null,
        swu_deadline: null,
        swu_event_date: null,
        effective_deadline: '2026-12-10',
        confidence: 'official_site',
        official_checked_at: generated_at,
        swu_notices: [],
      },
    ],
    campus_extras: [
      {
        id: 'extra-jg',
        title: '关于举办西南大学“经管杯”创新案例大赛的通知',
        published_at: '2026-12-15',
        source_name: '经济管理学院',
        source_type: 'college',
        college: '经济管理学院',
        deadline: '2026-12-24',
        event_date: null,
        summary: '面向全校本科生和研究生开放报名。',
        audience: '面向全校学生',
        notice_kind: 'upcoming',
        url: 'https://cem.swu.edu.cn/info/1001/3001.htm',
        campus_only: false,
        visibility: 'public',
      },
      {
        id: 'extra-restricted',
        title: '不应泄露的校内限定竞赛',
        published_at: '2026-12-16',
        source_name: '某学院',
        college: '某学院',
        summary: 'secret-extra',
        campus_only: true,
        visibility: 'campus_only',
      },
    ],
  };
}

test('competitionsPayloadSchema enforces strict top-level and item validation', () => {
  const valid = samplePayload();
  valid.competitions[0].swu_notices = valid.competitions[0].swu_notices.slice(0, 2);
  valid.campus_extras = valid.campus_extras.slice(0, 1);
  const parsed = competitionsPayloadSchema.parse(valid);
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.competitions.length, 4);
  // Restricted swu_notices item must have leaked fields stripped by restrictedCompetitionNoticeSchema.
  const restricted = parsed.competitions[0].swu_notices[1];
  assert.equal(restricted.campus_only, true);
  assert.ok(!('summary' in restricted));
  assert.ok(!('deadline' in restricted));

  assert.throws(() => competitionsPayloadSchema.parse({ ...valid, schema_version: 2 }));
  assert.throws(() =>
    competitionsPayloadSchema.parse({
      ...valid,
      competitions: [{ ...valid.competitions[0], official_url: 'https://user:pass@example.org/' }],
    }),
  );
  assert.throws(() =>
    competitionsPayloadSchema.parse({
      ...valid,
      competitions: [{ ...valid.competitions[0], status: 'invalid' }],
    }),
  );
  assert.throws(() =>
    competitionsPayloadSchema.parse({
      ...valid,
      competitions: [{ ...valid.competitions[0], typical_months: [13] }],
    }),
  );
});

test('publicDir loadCompetitions is lazy, handles ENOENT, sanitizes restricted data, and rejects links', async (t) => {
  const publicDir = await mkdtemp(tmpdir() + '/swu-comp-dir-');
  t.after(() => rm(publicDir, { recursive: true }));

  const src = createPublicDirSource({ publicDir });
  // Graceful empty fallback when competitions.json does not exist yet.
  const missing = await src.loadCompetitions();
  assert.equal(missing.source, 'public_dir');
  assert.equal(missing.generated_at, '');
  assert.deepEqual(missing.competitions, []);
  assert.deepEqual(missing.campus_extras, []);

  // Write competitions.json and verify sanitization + cache hit + invalidation.
  const file = publicDir + '/competitions.json';
  await writeFile(file, JSON.stringify(samplePayload()));
  const snap1 = await src.loadCompetitions();
  assert.equal(await src.loadCompetitions(), snap1);
  assert.equal(snap1.competitions.length, 4);
  assert.equal(snap1.campus_extras.length, 1);
  assert.ok(!JSON.stringify(snap1).includes('secret'));
  const restricted = snap1.competitions[0].swu_notices[1];
  assert.equal(restricted.campus_only, true);
  assert.equal(restricted.url, 'https://cis.swu.edu.cn/a.jsp?wbnewsid=99');
  assert.ok(!('summary' in restricted));
  assert.ok(!('deadline' in restricted));

  // Hardlink rejection.
  await link(file, publicDir + '/hardlink.json');
  await assert.rejects(src.loadCompetitions());
  await rm(publicDir + '/hardlink.json');

  // Non-regular entry (junction/symlink) rejection.
  await rm(file);
  const targetDir = publicDir + '/linked-dir';
  await mkdir(targetDir);
  await symlink(targetDir, file, 'junction');
  await assert.rejects(src.loadCompetitions());
  await rm(file);
  if (process.platform !== 'win32') {
    const target = publicDir + '/real.json';
    await writeFile(target, JSON.stringify(samplePayload()));
    await symlink(target, file);
    await assert.rejects(src.loadCompetitions());
    await rm(file);
  }

  // Removing competitions.json returns empty fallback again.
  const afterDelete = await src.loadCompetitions();
  assert.equal(afterDelete.competitions.length, 0);
});

test('remote loadCompetitions uses independent ETag/TTL cache, 404 fallback, and does not affect load()', async (t) => {
  let noticeRequests = 0;
  let compRequests = 0;
  let compMode = 'ok';
  const baseFiles = {
    metadata: { generated_at },
    sources: [],
    notices: [],
    'agent-index': { schema_version: 1, recent_notices: [] },
  };
  const payload = samplePayload();
  const server = createServer((req, res) => {
    if (req.url === '/data/competitions.json') {
      compRequests++;
      if (compMode === '404') return res.writeHead(404).end();
      if (compMode === '500') return res.writeHead(500).end();
      if (compMode === 'redirect') return res.writeHead(302, { Location: 'https://example.org/' }).end();
      if (compMode === 'large') return res.end('x'.repeat(300));
      if (compMode === 'invalid') return res.end('not-json');
      if (req.headers['if-none-match'] === '"c1"') return res.writeHead(304).end();
      res.setHeader('ETag', '"c1"');
      return res.end(JSON.stringify(payload));
    }
    noticeRequests++;
    res.setHeader('ETag', '"v1"');
    res.end(JSON.stringify(baseFiles[req.url.slice(6, -5)]));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const src = createRemoteSource({ baseUrl, ttlMs: 60000 });
  await src.load();
  assert.equal(noticeRequests, 4);
  assert.equal(compRequests, 0);

  const c1 = await src.loadCompetitions();
  assert.equal(await src.loadCompetitions(), c1);
  assert.equal(compRequests, 1);
  assert.ok(!JSON.stringify(c1).includes('secret'));

  // ttlMs: 0 validates ETag with 304 and preserves cached object.
  const fresh = createRemoteSource({ baseUrl, ttlMs: 0 });
  const f1 = await fresh.loadCompetitions();
  const f2 = await fresh.loadCompetitions();
  assert.equal(f1, f2);
  assert.equal(compRequests, 3);

  // 404 graceful empty fallback for older deployments.
  compMode = '404';
  const older = await createRemoteSource({ baseUrl }).loadCompetitions();
  assert.equal(older.source, 'base_url');
  assert.equal(older.generated_at, '');
  assert.deepEqual(older.competitions, []);
  assert.deepEqual(older.campus_extras, []);

  for (compMode of ['500', 'redirect', 'large', 'invalid']) {
    await assert.rejects(createRemoteSource({ baseUrl, maxBytes: 256 }).loadCompetitions());
  }
});

test('listCompetitions filters, scores by profile, formats Shanghai countdowns, and redacts campus_only notices', () => {
  const snapshot = { ...samplePayload(), source: 'public_dir' };
  const all = listCompetitions(snapshot, {}, now);
  assert.equal(all.generated_at, generated_at);
  assert.equal(all.source, 'public_dir');
  assert.equal(all.total, 4);
  assert.equal(all.returned, 4);
  assert.equal(all.campus_extras.length, 1);
  assert.ok(!JSON.stringify(all).includes('secret'));

  // Default ordering: open earliest deadline first -> open later -> upcoming -> closed.
  assert.deepEqual(
    all.items.map((item) => item.id),
    ['lanqiao', 'grad-innovation', 'mcm-icm', 'closed-contest'],
  );
  // Shanghai countdown labels: 2026-12-18 12:00+08 -> 2026-12-20 23:59:59+08 = 2 days 11 hours.
  assert.equal(all.items[0].countdown, '剩余 2 天 11 小时');
  assert.equal(all.items[3].countdown, '已截止');
  assert.equal(all.campus_extras[0].countdown, '剩余 6 天 11 小时');

  // Restricted linked SWU notice gets campus_only_note and never keeps leaked fields.
  const restricted = all.items[0].swu_notices.find((n) => n.id === 'res-1');
  assert.equal(restricted.campus_only, true);
  assert.equal(restricted.campus_only_note, CAMPUS_ONLY_NOTE);
  assert.ok(!('summary' in restricted));
  assert.ok(!('deadline' in restricted));
  assert.ok(!('event_date' in restricted));
  assert.ok(!('notice_kind' in restricted));
  assert.ok(!('countdown' in restricted));

  // Public linked notice keeps countdown.
  const pubNotice = all.items[0].swu_notices.find((n) => n.id === 'pub-1');
  assert.equal(pubNotice.campus_only, false);
  assert.equal(pubNotice.countdown, '剩余 2 天 11 小时');

  // Track, tag, status, has_swu_notice, query, upcoming_days, include_campus_extras, pagination.
  assert.deepEqual(
    listCompetitions(snapshot, { track: 'math-data' }, now).items.map((i) => i.id),
    ['mcm-icm'],
  );
  assert.deepEqual(
    listCompetitions(snapshot, { tag: 'ceracu-28' }, now).items.map((i) => i.id),
    ['lanqiao'],
  );
  assert.deepEqual(
    listCompetitions(snapshot, { status: 'closed' }, now).items.map((i) => i.id),
    ['closed-contest'],
  );
  assert.deepEqual(
    listCompetitions(snapshot, { has_swu_notice: true }, now).items.map((i) => i.id),
    ['lanqiao', 'grad-innovation'],
  );
  assert.deepEqual(
    listCompetitions(snapshot, { upcoming_days: 7 }, now).items.map((i) => i.id),
    ['lanqiao', 'grad-innovation'],
  );
  assert.equal(listCompetitions(snapshot, { upcoming_days: 7 }, now).campus_extras.length, 1);
  assert.equal(listCompetitions(snapshot, { query: '经管杯' }, now).campus_extras.length, 1);
  assert.equal(listCompetitions(snapshot, { include_campus_extras: false }, now).campus_extras.length, 0);
  assert.equal(listCompetitions(snapshot, { limit: 2, offset: 1 }, now).returned, 2);
  assert.equal(
    listCompetitions(
      { ...snapshot, competitions: Array(120).fill(snapshot.competitions[0]) },
      { limit: 150 },
      now,
    ).returned,
    100,
  );

  // Empty profile does not filter or attach match.
  const emptyProfile = listCompetitions(snapshot, { profile: {} }, now);
  assert.equal(emptyProfile.total, 4);
  assert.ok(!emptyProfile.items.some((i) => 'match' in i));

  // Undergrad CIS/SE profile filters out grad-only contest and ranks CIS/beginner highest.
  const cisUndergrad = listCompetitions(
    snapshot,
    { profile: { role: 'undergrad', grade: '1', college: '软件学院' } },
    now,
  );
  assert.ok(!cisUndergrad.items.some((i) => i.id === 'grad-innovation'));
  assert.equal(cisUndergrad.items[0].id, 'lanqiao');
  assert.equal(cisUndergrad.items[0].match.level, 'high');
  assert.ok(cisUndergrad.items[0].match.score > cisUndergrad.items[1].match.score);

  // Master profile filters out undergrad-only contests and boosts grad-series.
  const master = listCompetitions(snapshot, { profile: { role: 'master' } }, now);
  assert.deepEqual(
    master.items.map((i) => i.id),
    ['grad-innovation'],
  );
  assert.equal(master.items[0].match.level, 'high');

  // Strict input schema rejects unknown keys.
  assert.throws(() => competitionsSchema.parse({ unknown_key: true }));
});

test('CLI competitions subcommand works lazily without notices.json and supports filters & empty fallback', async (t) => {
  const dir = await mkdtemp(tmpdir() + '/swu-comp-cli-');
  t.after(() => rm(dir, { recursive: true }));

  // Missing competitions.json returns graceful empty payload even without metadata.json/notices.json.
  const emptyOut = JSON.parse(
    execFileSync(process.execPath, ['src/cli.ts', 'competitions', '--public-dir', dir, '--json']).toString(),
  );
  assert.equal(emptyOut.total, 0);
  assert.deepEqual(emptyOut.items, []);
  assert.deepEqual(emptyOut.campus_extras, []);

  await writeFile(dir + '/competitions.json', JSON.stringify(samplePayload()));
  const filtered = JSON.parse(
    execFileSync(process.execPath, [
      'src/cli.ts',
      'competitions',
      '--public-dir',
      dir,
      '--track',
      'algorithm',
      '--tag',
      'ceracu-28',
      '--status',
      'open',
      '--has-swu-notice',
      '--role',
      'undergrad',
      '--profile-college',
      '软件学院',
      '--no-include-campus-extras',
      '--limit',
      '10',
      '--json',
    ]).toString(),
  );
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].id, 'lanqiao');
  assert.equal(filtered.campus_extras.length, 0);
  assert.ok(!JSON.stringify(filtered).includes('secret'));
  assert.equal(filtered.items[0].swu_notices[1].campus_only_note, CAMPUS_ONLY_NOTE);

  // Also test --profile JSON option.
  const byProfileJson = JSON.parse(
    execFileSync(process.execPath, [
      'src/cli.ts',
      'competitions',
      '--public-dir',
      dir,
      '--profile',
      '{"role":"master"}',
      '--json',
    ]).toString(),
  );
  assert.deepEqual(
    byProfileJson.items.map((i) => i.id),
    ['grad-innovation'],
  );
});

test('HTTP MCP list_competitions gracefully handles missing competitions.json', async (t) => {
  const publicDir = await mkdtemp(tmpdir() + '/swu-comp-empty-mcp-');
  t.after(() => rm(publicDir, { recursive: true }));
  await writeFile(publicDir + '/metadata.json', JSON.stringify({ generated_at }));
  await writeFile(publicDir + '/notices.json', JSON.stringify([]));
  await writeFile(publicDir + '/sources.json', JSON.stringify([]));

  const api = createRemoteMcpHttpServer({
    source: createPublicDirSource({ publicDir }),
    port: 0,
  });
  await api.start();
  t.after(() => api.close());
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + api.server.address().port + '/mcp')),
  );
  t.after(() => client.close());

  const result = await client.callTool({ name: 'list_competitions', arguments: {} });
  assert.ok(!result.isError);
  assert.equal(result.structuredContent.total, 0);
  assert.deepEqual(result.structuredContent.items, []);
  assert.deepEqual(result.structuredContent.campus_extras, []);
});

test('listCompetitions sorts dateless upcoming and seasonal competitions monotonically by historical onset', () => {
  const base = samplePayload();
  const makeDateless = (id, status, typical_months, tags = []) => ({
    id,
    name: id,
    short_name: id,
    aliases: [],
    track: 'algorithm',
    organizer: '组委会',
    official_url: `https://example.org/${id}`,
    tags,
    audiences: ['undergrad'],
    colleges: [],
    team_size: '个人赛',
    typical_months,
    summary: '说明',
    status,
    registration_deadline: null,
    competition_date: null,
    season_label: null,
    source_url: null,
    summary_note: null,
    swu_deadline: null,
    swu_event_date: null,
    effective_deadline: null,
    confidence: 'catalog_fallback',
    official_checked_at: generated_at,
    swu_notices: [],
  });

  const snapshot = {
    ...base,
    source: 'public_dir',
    competitions: [
      makeDateless('icpc', 'seasonal', [9, 10, 11, 12], ['cahe-84', 'ceracu-28']),
      makeDateless('lanqiao', 'seasonal', [10, 11, 12, 4, 5, 6], ['cahe-84', 'ceracu-28']),
      makeDateless('sw-innovation', 'seasonal', [11, 12, 3, 4, 5], ['ceracu-28']),
      makeDateless('tipdm-teddy', 'upcoming', [2, 3, 4], ['ceracu-28']),
      makeDateless('mcm-icm', 'upcoming', [1, 2], ['cis-ref']),
      makeDateless('univ-ic', 'upcoming', [1, 2, 3, 4, 7, 8], ['cahe-84']),
      makeDateless('fwwb', 'upcoming', [12, 1, 2, 3, 4, 5], ['cahe-84', 'ceracu-28']),
    ],
    campus_extras: [],
  };

  // December (2026-12-18): upcoming Dec -> Jan (CAHE-84 -> cis-ref) -> Feb; seasonal Mar -> Apr -> Sep
  const decResult = listCompetitions(snapshot, { include_campus_extras: false }, now);
  assert.deepEqual(
    decResult.items.map((i) => i.id),
    ['fwwb', 'univ-ic', 'mcm-icm', 'tipdm-teddy', 'sw-innovation', 'lanqiao', 'icpc'],
  );

  // Mid-year (2026-06-15): seasonal order rotates to Sep (icpc, dist 3) -> Oct (lanqiao, dist 4) -> Nov (sw-innovation, dist 5)
  const junNow = Date.parse('2026-06-15T10:00:00+08:00');
  const junSeasonal = listCompetitions(snapshot, { status: 'seasonal', include_campus_extras: false }, junNow);
  assert.deepEqual(
    junSeasonal.items.map((i) => i.id),
    ['icpc', 'lanqiao', 'sw-innovation'],
  );
});
