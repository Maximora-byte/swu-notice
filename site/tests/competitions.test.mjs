import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  buildSpotlightItems,
  extractCompetitionCalendarEvents,
  formatCompactMonths,
  formatDeadlineCountdown,
  formatTypicalMonths,
  getHistoricalSeasonOnset,
  hasUpcomingDeadlineWithinDays,
  historicalOnsetDistance,
  historicalSeasonBlocks,
  matchCompetitionProfile,
  matchesCompetitionFilters,
  matchesCompetitionSearch,
  parseCompetitionsPayload,
  resolvePrimarySchedule,
  safeExternalUrl,
  sortCompetitions,
} from '../src/scripts/competitions.ts';

const sampleRaw = JSON.parse(
  readFileSync(new URL('../public/data/competitions.sample.json', import.meta.url), 'utf8'),
);
const now = Date.parse('2026-12-18T10:00:00+08:00');
const sample = parseCompetitionsPayload(sampleRaw, now);
const trackLabels = new Map(sample.tracks.map((t) => [t.id, t.label]));
const tagLabels = new Map(sample.tags.map((t) => [t.id, t.label]));

test('sample competitions payload parses with all 8 tracks, 6 tags, statuses, confidences, and extras', () => {
  assert.equal(sample.schema_version, 1);
  assert.equal(sample.tracks.length, 8);
  assert.equal(sample.tags.length, 6);
  assert.equal(sample.competitions.length, sample.stats.total_catalog);
  assert.equal(sample.campus_extras.length, sample.stats.campus_extras);

  const statuses = new Set(sample.competitions.map((c) => c.status));
  assert.ok(statuses.has('open'));
  assert.ok(statuses.has('upcoming'));
  assert.ok(statuses.has('seasonal'));
  assert.ok(statuses.has('closed'));

  const confidences = new Set(sample.competitions.map((c) => c.confidence));
  assert.ok(confidences.has('swu_official'));
  assert.ok(confidences.has('official_site'));
  assert.ok(confidences.has('catalog_fallback'));

  const allSwu = sample.competitions.flatMap((c) => c.swu_notices);
  assert.ok(allSwu.some((n) => n.campus_only === false));
  assert.ok(allSwu.some((n) => n.campus_only === true));
});

test('safeExternalUrl accepts http/https without credentials and rejects unsafe schemes', () => {
  assert.equal(safeExternalUrl('https://www.comap.com/contests/mcm-icm'), 'https://www.comap.com/contests/mcm-icm');
  assert.equal(safeExternalUrl('http://example.edu.cn/notice'), 'http://example.edu.cn/notice');
  assert.equal(safeExternalUrl('javascript:alert(1)'), undefined);
  assert.equal(safeExternalUrl('data:text/html,<script>alert(1)</script>'), undefined);
  assert.equal(safeExternalUrl('file:///etc/passwd'), undefined);
  assert.equal(safeExternalUrl('https://user:pass@example.com/secret'), undefined);
  assert.equal(safeExternalUrl('not-a-url'), undefined);
});

test('strict redaction strips restricted fields from campus_only notices and rejects restricted campus_extras', () => {
  const crafted = parseCompetitionsPayload({
    schema_version: 1,
    competitions: [
      {
        id: 'bad-url-comp',
        name: 'Should Be Dropped',
        track: 'algorithm',
        organizer: 'Bad',
        official_url: 'javascript:alert(1)',
        summary: 'Should not survive',
      },
      {
        id: 'redaction-check',
        name: '红线测试赛',
        track: 'security',
        organizer: '组委会',
        official_url: 'https://example.org/contest',
        source_url: 'https://user:secret@example.org/leak',
        summary: '安全测试',
        status: 'seasonal',
        confidence: 'catalog_fallback',
        swu_notices: [
          {
            id: 'restricted-1',
            title: '校内限定竞赛说明',
            published_at: '2026-12-10',
            source_name: '校内办公网',
            url: 'https://www.swu.edu.cn/restricted',
            campus_only: true,
            // Maliciously attached restricted fields must be stripped completely
            notice_kind: 'upcoming',
            deadline: '2026-12-22',
            event_date: '2026-12-29',
            summary: 'INTERNAL_SECRET_BODY_DO_NOT_EXPOSE',
          },
          {
            id: 'missing-flag',
            title: '缺少公开标记的通知',
            source_name: '校内办公网',
            url: 'https://www.swu.edu.cn/unknown',
            summary: 'SHOULD_ALSO_BE_STRIPPED',
          },
          {
            id: 'bad-notice-url',
            title: '非法链接通知',
            source_name: '某学院',
            url: 'javascript:void(0)',
            campus_only: false,
          },
        ],
      },
    ],
    campus_extras: [
      {
        id: 'extra-restricted',
        title: '不应出现的校内限定竞赛',
        source_name: '融合门户',
        url: 'https://www.swu.edu.cn/x',
        campus_only: true,
      },
      {
        id: 'extra-private',
        title: '不应出现的私有通知',
        source_name: '内部群',
        visibility: 'private_only',
        url: 'https://www.swu.edu.cn/y',
        campus_only: false,
      },
      {
        id: 'extra-ok',
        title: '合规公开校内竞赛',
        source_name: '数学与统计学院',
        url: 'https://math.swu.edu.cn/ok',
        campus_only: false,
        notice_kind: 'upcoming',
      },
    ],
  }, now);

  assert.equal(crafted.competitions.length, 1);
  const comp = crafted.competitions[0];
  assert.equal(comp.source_url, undefined);
  assert.equal(comp.swu_notices.length, 2);

  for (const notice of comp.swu_notices) {
    assert.equal(notice.campus_only, true);
    assert.equal('summary' in notice, false);
    assert.equal('deadline' in notice, false);
    assert.equal('event_date' in notice, false);
    assert.equal('notice_kind' in notice, false);
  }

  assert.equal(
    matchesCompetitionSearch(comp, ['internal_secret_body_do_not_expose'], trackLabels, tagLabels),
    false,
  );
  assert.equal(crafted.campus_extras.length, 1);
  assert.equal(crafted.campus_extras[0].id, 'extra-ok');
});

test('profile matching prioritizes role, college, cis-ref, grad-series, and beginner tags', () => {
  const mcm = sample.competitions.find((c) => c.id === 'mcm-icm');
  const lanqiao = sample.competitions.find((c) => c.id === 'lanqiao-cup');
  const gradSeries = sample.competitions.find((c) => c.id === 'china-postgrad-innovation');
  assert.ok(mcm && lanqiao && gradSeries);

  const cisUndergrad = {
    role: 'undergrad',
    college: '软件学院',
    grade: '1',
    topics: ['学术科研'],
  };
  const lanqiaoMatch = matchCompetitionProfile(lanqiao, cisUndergrad);
  assert.equal(lanqiaoMatch.relevant, true);
  assert.equal(lanqiaoMatch.level, 'high');
  assert.match(lanqiaoMatch.reason, /本院重点/);
  assert.match(lanqiaoMatch.reason, /低年级推荐/);

  const mcmMatch = matchCompetitionProfile(mcm, cisUndergrad);
  assert.equal(mcmMatch.relevant, true);
  assert.equal(mcmMatch.level, 'high');
  assert.match(mcmMatch.reason, /计信\/软件参考/);

  const gradForUndergrad = matchCompetitionProfile(gradSeries, cisUndergrad);
  assert.equal(gradForUndergrad.relevant, false);
  assert.equal(gradForUndergrad.level, 'low');
  assert.match(gradForUndergrad.reason, /限硕士\/博士/);

  const masterProfile = { role: 'master', college: '经济管理学院' };
  const gradForMaster = matchCompetitionProfile(gradSeries, masterProfile);
  assert.equal(gradForMaster.relevant, true);
  assert.equal(gradForMaster.level, 'high');
  assert.match(gradForMaster.reason, /研究生系列/);

  const mcmForMaster = matchCompetitionProfile(mcm, masterProfile);
  assert.equal(mcmForMaster.relevant, false);
  assert.match(mcmForMaster.reason, /限本科生/);

  assert.equal(matchCompetitionProfile(mcm, {}).relevant, true);
});

test('filtering and sorting handle track, tag, status, SWU notice, 30d window, search, and preferRelated', () => {
  const baseState = {
    query: '',
    track: 'all',
    tag: '',
    status: 'all',
    hasSwuNotice: false,
    deadlineWithin30d: false,
    relatedOnly: false,
  };

  const algoOnly = sample.competitions.filter((c) =>
    matchesCompetitionFilters(c, { ...baseState, track: 'algorithm' }, [], {}, trackLabels, tagLabels, now),
  );
  assert.ok(algoOnly.length >= 2);
  assert.ok(algoOnly.every((c) => c.track === 'algorithm'));

  const beginnerOnly = sample.competitions.filter((c) =>
    matchesCompetitionFilters(c, { ...baseState, tag: 'beginner' }, [], {}, trackLabels, tagLabels, now),
  );
  assert.ok(beginnerOnly.length >= 2);
  assert.ok(beginnerOnly.every((c) => c.tags.includes('beginner')));

  const swuOnly = sample.competitions.filter((c) =>
    matchesCompetitionFilters(c, { ...baseState, hasSwuNotice: true }, [], {}, trackLabels, tagLabels, now),
  );
  assert.equal(swuOnly.length, sample.stats.with_swu_notice);

  const d30Only = sample.competitions.filter((c) =>
    matchesCompetitionFilters(c, { ...baseState, deadlineWithin30d: true }, [], {}, trackLabels, tagLabels, now),
  );
  assert.equal(d30Only.length, sample.stats.upcoming_deadlines_30d);
  assert.ok(d30Only.every((c) => hasUpcomingDeadlineWithinDays(c, 30, now)));

  const aliasHit = sample.competitions.filter((c) =>
    matchesCompetitionFilters(c, baseState, ['gplt'], {}, trackLabels, tagLabels, now),
  );
  assert.deepEqual(aliasHit.map((c) => c.id), ['gplt-ladder']);

  const byDeadline = sortCompetitions(sample.competitions, 'deadline', now);
  assert.equal(byDeadline[0].id, 'mcm-icm');
  assert.equal(byDeadline[1].id, 'lanqiao-cup');

  const bySwu = sortCompetitions(sample.competitions, 'swu', now);
  assert.ok(bySwu[0].swu_notices.some((n) => !n.campus_only));

  const masterPreferred = sortCompetitions(sample.competitions, 'recommended', now, {
    preferRelated: true,
    profile: { role: 'master' },
  });
  assert.equal(masterPreferred[0].id, 'china-postgrad-innovation');
});

test('calendar extraction, countdowns, and typical month formatting respect Shanghai time', () => {
  const mcm = sample.competitions.find((c) => c.id === 'mcm-icm');
  assert.ok(mcm);

  const events = extractCompetitionCalendarEvents([mcm], sample.campus_extras, 'all');
  const kinds = new Set(events.map((e) => e.kind));
  assert.ok(kinds.has('swu_deadline'));
  assert.ok(kinds.has('registration_deadline'));
  assert.ok(kinds.has('competition_date'));
  assert.ok(kinds.has('extra_deadline'));
  assert.ok(kinds.has('extra_event'));

  const deadlinesOnly = extractCompetitionCalendarEvents([mcm], [], 'deadline');
  assert.ok(deadlinesOnly.every((e) => e.track === 'deadline'));

  const urgentInfo = formatDeadlineCountdown('2026-12-20 17:00', now);
  assert.equal(urgentInfo.urgent, true);
  assert.equal(urgentInfo.expired, false);
  assert.equal(urgentInfo.countdown, '剩 3 天');

  const todayInfo = formatDeadlineCountdown('2026-12-18', now);
  assert.equal(todayInfo.urgent, true);
  assert.equal(todayInfo.countdown, '今天截止');

  const expiredInfo = formatDeadlineCountdown('2026-12-10', now);
  assert.equal(expiredInfo.expired, true);
  assert.equal(expiredInfo.countdown, '已截止');

  assert.equal(formatTypicalMonths([1, 2]), '往年多在 1–2月');
  assert.equal(formatTypicalMonths([3, 4, 5, 8]), '往年多在 3–5月、8月');
  assert.equal(formatTypicalMonths([]), '具体时间请关注官网');
});

test('active status filter and buildSpotlightItems prioritize open, SWU notices, and campus extras with redaction', () => {
  const activeOnly = sample.competitions.filter((c) =>
    matchesCompetitionFilters(
      c,
      {
        query: '',
        track: 'all',
        tag: '',
        status: 'active',
        hasSwuNotice: false,
        deadlineWithin30d: false,
        relatedOnly: false,
      },
      [],
      {},
      trackLabels,
      tagLabels,
      now,
    ),
  );
  assert.equal(activeOnly.length, sample.stats.open_or_upcoming);
  assert.ok(activeOnly.every((c) => c.status === 'open' || c.status === 'upcoming'));

  const spotlight = buildSpotlightItems(sample.competitions, sample.campus_extras, now);
  assert.ok(spotlight.length > 0);
  // No duplicate competition entries
  const ids = spotlight.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length);
  // Open items appear before campus extras
  const firstExtraIdx = spotlight.findIndex((item) => item.kind === 'campus_extra');
  const lastOpenIdx = spotlight.reduce((acc, item, idx) => (item.kind === 'open' ? idx : acc), -1);
  if (firstExtraIdx >= 0 && lastOpenIdx >= 0) {
    assert.ok(lastOpenIdx < firstExtraIdx);
  }

  // Strict campus_only redaction in spotlight items
  const restrictedPayload = parseCompetitionsPayload({
    schema_version: 1,
    competitions: [
      {
        id: 'campus-only-comp',
        name: '校内限定测试赛',
        track: 'security',
        organizer: '测试',
        official_url: 'https://example.org/test',
        status: 'upcoming',
        swu_notices: [
          {
            id: 'r1',
            title: '校内限定通知标题',
            published_at: '2026-12-15',
            source_name: '校内办公网',
            url: 'https://www.swu.edu.cn/r1',
            campus_only: true,
            deadline: '2026-12-25',
            summary: 'SECRET_SHOULD_NOT_APPEAR',
          },
        ],
      },
    ],
    campus_extras: [],
  }, now);
  const restrictedSpot = buildSpotlightItems(restrictedPayload.competitions, [], now);
  assert.equal(restrictedSpot.length, 1);
  assert.equal(restrictedSpot[0].campusOnly, true);
  assert.match(restrictedSpot[0].sourceText, /校内限定/);
  assert.doesNotMatch(restrictedSpot[0].sourceText, /2026-12-25|SECRET_SHOULD_NOT_APPEAR/);
  assert.doesNotMatch(restrictedSpot[0].dateText, /剩/);
});

test('historical season circular blocks, formatting, schedule cues, and monotonic sorting', () => {
  // Circular block merging and year-wrap formatting
  const fwwbBlocks = historicalSeasonBlocks([12, 1, 2, 3, 4, 5]);
  assert.equal(fwwbBlocks.length, 1);
  assert.equal(fwwbBlocks[0].start, 12);
  assert.equal(fwwbBlocks[0].end, 5);
  assert.equal(fwwbBlocks[0].wraps, true);

  assert.equal(formatTypicalMonths([12, 1, 2, 3, 4, 5]), '往年多在 12月–次年5月');
  assert.equal(formatCompactMonths([12, 1, 2, 3, 4, 5], 12), '往年 12月–次年5月');
  assert.equal(formatCompactMonths([3, 4, 11, 12], 12), '往年 3–4月、11–12月');
  assert.equal(formatCompactMonths([3, 4, 11, 12], 8), '往年 11–12月、3–4月');
  assert.equal(formatCompactMonths([10, 11, 12, 4, 5, 6], 12), '往年 4–6月、10–12月');
  assert.equal(formatCompactMonths([10, 11, 12, 4, 5, 6], 8), '往年 10–12月、4–6月');
  assert.equal(formatCompactMonths([9, 10, 11, 12], 12), '往年 9–12月');

  assert.deepEqual(
    { d: getHistoricalSeasonOnset([12, 1, 2, 3, 4, 5], 12)?.distance, s: getHistoricalSeasonOnset([12, 1, 2, 3, 4, 5], 12)?.startMonth },
    { d: 0, s: 12 },
  );
  assert.equal(historicalOnsetDistance([9, 10, 11, 12], 12), 9);
  assert.equal(historicalOnsetDistance([10, 11, 12, 4, 5, 6], 12), 4);
  assert.equal(historicalOnsetDistance([], 12), 12);

  // Build scrambled upcoming + seasonal fixture on 2026-12-18 (Dec)
  const makeComp = (id, status, typical_months, extra = {}) => ({
    id,
    name: id,
    aliases: [],
    track: 'algorithm',
    organizer: '组委会',
    official_url: `https://example.org/${id}`,
    tags: [],
    audiences: ['undergrad'],
    colleges: [],
    typical_months,
    summary: '',
    status,
    confidence: 'catalog_fallback',
    swu_notices: [],
    ...extra,
  });

  const decNow = Date.parse('2026-12-18T10:00:00+08:00');
  const upcomingScrambled = [
    makeComp('tipdm-teddy', 'upcoming', [2, 3, 4], { tags: ['ceracu-28'] }),
    makeComp('mcm-icm', 'upcoming', [1, 2], { tags: ['cis-ref'] }),
    makeComp('univ-ic', 'upcoming', [1, 2, 3, 4, 7, 8], { tags: ['cahe-84'] }),
    makeComp('fwwb', 'upcoming', [12, 1, 2, 3, 4, 5], { tags: ['cahe-84', 'ceracu-28'] }),
    makeComp('confirmed-event', 'upcoming', [5, 6], { competition_date: '2027-02-10', effective_deadline: '2027-02-10' }),
  ];
  const seasonalScrambled = [
    makeComp('icpc', 'seasonal', [9, 10, 11, 12], { tags: ['cahe-84', 'ceracu-28'] }),
    makeComp('cumcm', 'seasonal', [5, 6, 7, 9], { tags: ['cahe-84'] }),
    makeComp('lanqiao', 'seasonal', [10, 11, 12, 4, 5, 6], { tags: ['cahe-84', 'ceracu-28'] }),
    makeComp('sw-innovation', 'seasonal', [11, 12, 3, 4, 5], { tags: ['ceracu-28'] }),
    makeComp('swu-hanhong-cup', 'seasonal', [3, 4, 11, 12], {
      tags: ['swu-campus'],
      swu_notices: [{ id: 'n1', title: '含弘杯通知', published_at: '2026-10-31', source_name: '校团委', url: 'https://gqt.swu.edu.cn/1', campus_only: false, notice_kind: 'upcoming' }],
    }),
    makeComp('aic-global', 'seasonal', [6, 7, 8, 9, 10, 11], { tags: ['cahe-84', 'ceracu-28'] }),
  ];

  // Reverse catalogOrder to ensure sorting does NOT fall through to YAML order
  const all = [...seasonalScrambled, ...upcomingScrambled];
  const catalogOrder = new Map(all.map((c, idx) => [c.id, idx]));

  for (const mode of ['recommended', 'deadline']) {
    const sorted = sortCompetitions(all, mode, decNow, { catalogOrder });
    const sortedUpcoming = sorted.filter((c) => c.status === 'upcoming');
    const sortedSeasonal = sorted.filter((c) => c.status === 'seasonal');
    assert.deepEqual(
      sortedUpcoming.map((c) => c.id),
      ['confirmed-event', 'fwwb', 'univ-ic', 'mcm-icm', 'tipdm-teddy'],
      `mode=${mode} upcoming`,
    );
    assert.deepEqual(
      sortedSeasonal.map((c) => c.id),
      ['swu-hanhong-cup', 'sw-innovation', 'lanqiao', 'cumcm', 'aic-global', 'icpc'],
      `mode=${mode} seasonal`,
    );
  }

  // SWU mode puts SWU notice first, then sorts remaining dateless items chronologically
  const bySwu = sortCompetitions(all, 'swu', decNow, { catalogOrder });
  assert.equal(bySwu[0].id, 'swu-hanhong-cup');
  const bySwuDatelessSeasonal = bySwu.slice(1).filter((c) => c.status === 'seasonal');
  assert.deepEqual(
    bySwuDatelessSeasonal.map((c) => c.id),
    ['sw-innovation', 'lanqiao', 'cumcm', 'aic-global', 'icpc'],
  );

  // Mid-year (2026-06-15): June -> September -> December -> March -> May (single block [5..8] started last month)
  const junNow = Date.parse('2026-06-15T10:00:00+08:00');
  const midYearItems = [
    makeComp('m5', 'seasonal', [5, 6, 7, 8]),
    makeComp('m3', 'seasonal', [3, 4]),
    makeComp('m9', 'seasonal', [9, 10, 11, 12]),
    makeComp('m12', 'seasonal', [12, 1, 2, 3, 4, 5]),
    makeComp('m6', 'seasonal', [6, 7, 8]),
  ];
  assert.deepEqual(
    sortCompetitions(midYearItems, 'recommended', junNow).map((c) => c.id),
    ['m6', 'm9', 'm12', 'm3', 'm5'],
  );

  // Left timetable column cues reflect exact chronological onset
  assert.deepEqual(
    { main: resolvePrimarySchedule(upcomingScrambled[3], decNow).main, sub: resolvePrimarySchedule(upcomingScrambled[3], decNow).sub },
    { main: '预计本月启动', sub: '往年 12月–次年5月' },
  );
  assert.deepEqual(
    { main: resolvePrimarySchedule(upcomingScrambled[1], decNow).main, sub: resolvePrimarySchedule(upcomingScrambled[1], decNow).sub },
    { main: '预计 1月启动', sub: '往年 1–2月' },
  );
  assert.deepEqual(
    { main: resolvePrimarySchedule(upcomingScrambled[0], decNow).main, sub: resolvePrimarySchedule(upcomingScrambled[0], decNow).sub },
    { main: '预计 2月启动', sub: '往年 2–4月' },
  );
  assert.deepEqual(
    { main: resolvePrimarySchedule(seasonalScrambled[4], decNow).main, sub: resolvePrimarySchedule(seasonalScrambled[4], decNow).sub },
    { main: '往年 3月启动', sub: '赛期 3–4月、11–12月' },
  );
  assert.deepEqual(
    { main: resolvePrimarySchedule(seasonalScrambled[0], decNow).main, sub: resolvePrimarySchedule(seasonalScrambled[0], decNow).sub },
    { main: '往年 9月启动', sub: '赛期 9–12月' },
  );
});
