import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { searchNotices, listUpcomingDeadlines, getNotice, watchNotices, listSources } from '../src/query.ts';

const generated_at = '2026-12-10T08:00:00Z',
  now = Date.parse(generated_at);
const a = {
  id: 'a',
  title: '评教',
  college: '计信学院',
  source_id: 's',
  source_type: 'college',
  category: '教务培养',
  ai_summary: true,
  visibility: 'public',
  notice_kind: 'upcoming',
  deadline: '2026-12-12',
  published_at: '2026-12-10',
};
const data = {
  generated_at,
  source: 'public_dir',
  sources: [{ id: 's', type: 'college', college: a.college }],
  notices: [
    a,
    { ...a, id: 'b', deadline: null, event_date: '2026-12-11' },
    { ...a, id: 'c', notice_kind: 'report', published_at: null },
    { id: 'd', source_type: 'campus', visibility: 'campus_only', campus_only: true, title: '校内' },
  ],
};
test('filters, pagination, matches and details', () => {
  const params = {
    query: '评',
    college: '软件学院',
    category: a.category,
    notice_kind: 'upcoming',
    visibility: 'public',
    source_type: 'college',
    days: 2,
    has_deadline: true,
    ai_only: true,
    profile: { college: '软件学院' },
    min_match: 'low',
    sort: 'match',
  };
  const found = searchNotices(data, params, now);
  assert.equal(found.total, 1);
  assert.ok(found.items[0].match.reason);
  assert.equal(searchNotices(data, { ...params, offset: 1 }, now).returned, 0);
  assert.equal(searchNotices({ ...data, notices: Array(60).fill(a) }, { limit: 60 }).returned, 50);
  const restricted = getNotice(data, 'd').item;
  assert.ok(restricted.campus_only_note);
  assert.ok(!('summary' in restricted));
  assert.ok(getNotice(data, 'missing').error);
  assert.equal(listSources(data, { college: '软件学院' }).sources[0].notice_count, 3);
});
test('dual schedule and report exclusion', () => {
  assert.deepEqual(
    listUpcomingDeadlines(data, {}, now).items.map((n) => n.id),
    ['b', 'a'],
  );
  assert.equal(listUpcomingDeadlines(data, { schedule_type: 'event' }, now).items.length, 1);
});
test('indexed cursors, inclusive same day, dateless, urgent even if seen', () => {
  const result = watchNotices(data, { since: generated_at, seen_ids: ['a'] }, now);
  assert.deepEqual(result.new_notices.map((n) => n.id).sort(), ['b', 'c', 'd']);
  assert.ok(result.urgent_deadlines.some((n) => n.id === 'a'));
  const indexed = {
    ...data,
    notices: [
      { ...a, indexed_at: generated_at },
      { ...a, id: 'e', published_at: null, indexed_at: '2026-12-10T08:00:01Z' },
    ],
  };
  const next = watchNotices(
    indexed,
    { since: generated_at, seen_ids: Array.from({ length: 500 }, (_, i) => String(i)) },
    now,
  );
  assert.deepEqual(
    next.new_notices.map((n) => n.id),
    ['e'],
  );
  assert.equal(next.cursor.seen_ids.length, 500);
  const page = watchNotices(data, { limit: 1 }, now);
  assert.equal(watchNotices(data, page.cursor, now).new_count, 3);
});
test('all CLI commands return JSON', async (t) => {
  const dir = await mkdtemp(tmpdir() + '/swu-');
  t.after(() => rm(dir, { recursive: true }));
  for (const [name, value] of Object.entries({
    metadata: { generated_at },
    sources: data.sources,
    notices: data.notices,
  }))
    await writeFile(dir + '/' + name + '.json', JSON.stringify(value));
  for (const command of ['search', 'get', 'watch', 'deadlines', 'sources']) {
    const output = execFileSync(process.execPath, [
      'src/cli.ts',
      command,
      '--public-dir',
      dir,
      '--json',
      ...(command === 'get' ? ['--id', 'a'] : []),
    ]);
    assert.equal(JSON.parse(output).generated_at, generated_at);
  }
});

test('watch advances across more than 500 records without replay', () => {
  const notices = Array.from({ length: 650 }, (_, i) => ({
    ...a,
    id: String(i),
    published_at: new Date(now - Math.floor(i / 10) * 86400000).toISOString().slice(0, 10),
  }));
  const history = { ...data, notices };
  let cursor = {};
  const ids = [];
  for (let i = 0; i < 8; i++) {
    const page = watchNotices(history, { ...cursor, limit: 100 }, now);
    ids.push(...page.new_notices.map((n) => n.id));
    cursor = page.cursor;
  }
  assert.equal(ids.length, 650);
  assert.equal(new Set(ids).size, 650);
});

test('large single-day page and backdated indexed notice', () => {
  const notices = Array.from({ length: 650 }, (_, i) => ({
    ...a,
    id: String(i),
    published_at: '2026-12-08',
  }));
  notices.push({ ...a, id: 'backdated', published_at: '2026-10-01', indexed_at: generated_at });
  const history = { ...data, notices };
  let cursor = { since: '2026-12-07T00:00:00Z' };
  const ids = [];
  for (let i = 0; i < 8; i++) {
    const page = watchNotices(history, { ...cursor, limit: 100 }, now);
    ids.push(...page.new_notices.map((n) => n.id));
    cursor = page.cursor;
  }
  assert.equal(ids.length, 651);
  assert.equal(new Set(ids).size, 651);
});

test('empty profile object does not trigger match filtering and CLI distinguishes --college vs --profile-college', async (t) => {
  const emptyProfileWatch = watchNotices(data, { profile: {} }, now);
  assert.equal(emptyProfileWatch.new_count, 4);
  assert.ok(!emptyProfileWatch.new_notices.some((n) => 'match' in n));

  const dir = await mkdtemp(tmpdir() + '/swu-cli-');
  t.after(() => rm(dir, { recursive: true }));
  const schoolNotice = {
    ...a,
    id: 'school-1',
    college: null,
    source_type: 'school',
    title: '全校选课通知',
  };
  for (const [name, value] of Object.entries({
    metadata: { generated_at },
    sources: data.sources,
    notices: [a, schoolNotice],
  }))
    await writeFile(dir + '/' + name + '.json', JSON.stringify(value));

  const hardFiltered = JSON.parse(
    execFileSync(process.execPath, [
      'src/cli.ts',
      'search',
      '--public-dir',
      dir,
      '--role',
      'undergrad',
      '--college',
      '软件学院',
      '--json',
    ]).toString(),
  );
  assert.deepEqual(
    hardFiltered.items.map((n) => n.id),
    ['a'],
  );

  const profileScored = JSON.parse(
    execFileSync(process.execPath, [
      'src/cli.ts',
      'search',
      '--public-dir',
      dir,
      '--role',
      'undergrad',
      '--profile-college',
      '软件学院',
      '--json',
    ]).toString(),
  );
  assert.equal(profileScored.total, 2);
});
