import { z } from 'zod';
import {
  ROLE_LABELS,
  canonicalCollege,
  hasProfile,
  matchNotice,
  parseProfile,
  type NoticeMatch,
  type UserProfile,
} from './profile.ts';
import { deadlineTime, eventTime, formatCountdown, getShanghaiParts } from './dates.ts';
import {
  sanitizeCampusOnlyUrl,
  sourceType,
  type CampusExtraNotice,
  type CompetitionItem,
  type CompetitionSwuNotice,
  type CompetitionsSnapshot,
  type PublicNotice,
  type PublicSnapshot,
} from './types.ts';

export const CAMPUS_ONLY_NOTE = '校内限定通知，仅提供标题与校内原链，请经校园网或 aTrust VPN 查看正文';
const day = 86400000;
const levels = ['low', 'conditional', 'medium', 'high'] as const;
const visibility = z.enum(['all', 'public', 'campus_only']).optional();
const type = z.union([sourceType, z.literal('all')]).optional();
const text = z.string().optional();
const count = z.number().int().optional();
export const profileSchema = z
  .object({
    role: z.enum(['undergrad', 'master', 'phd', 'preparatory', 'faculty']).optional(),
    grade: text,
    college: text,
    campus: z.enum(['beibei', 'rongchang']).optional(),
    topics: z.array(z.string()).optional(),
  })
  .optional();
const common = { profile: profileSchema, min_match: z.enum(levels).optional(), limit: count };
export const competitionsSchema = z.strictObject({
  query: text,
  track: text,
  tag: text,
  status: z.enum(['all', 'open', 'upcoming', 'seasonal', 'closed']).optional(),
  has_swu_notice: z.boolean().optional(),
  upcoming_days: count,
  profile: profileSchema,
  include_campus_extras: z.boolean().optional(),
  limit: count,
  offset: count,
});
export const schemas = {
  search: z.strictObject({
    ...common,
    visibility,
    college: text,
    category: text,
    source_type: type,
    query: text,
    days: count,
    notice_kind: z.enum(['all', 'upcoming', 'publicity', 'report']).optional(),
    offset: count,
    has_deadline: z.boolean().optional(),
    ai_only: z.boolean().optional(),
    sort: z.enum(['latest', 'deadline', 'match']).optional(),
  }),
  deadlines: z.strictObject({
    ...common,
    college: text,
    category: text,
    days: count,
    schedule_type: z.enum(['all', 'deadline', 'event']).optional(),
  }),
  get: z.strictObject({ id: z.string().min(1) }),
  watch: z.strictObject({
    ...common,
    visibility,
    since: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
    seen_ids: z.array(z.string()).max(500).optional(),
    urgent_within_days: count,
  }),
  sources: z.strictObject({ type, college: text }),
};
type Search = z.infer<typeof schemas.search>;
type Watch = z.infer<typeof schemas.watch>;
type Deadlines = z.infer<typeof schemas.deadlines>;
type CompetitionsQuery = z.infer<typeof competitionsSchema>;
type Item = PublicNotice & { match?: NoticeMatch; campus_only_note?: string };
type OutputSwuNotice =
  | {
      id: string;
      title: string;
      published_at: string | null;
      source_name: string | null;
      college: string | null;
      url: string | null;
      campus_only: true;
      campus_only_note: string;
    }
  | (Exclude<CompetitionSwuNotice, { campus_only: true }> & { campus_only: false; countdown?: string });
type CompetitionResultItem = Omit<CompetitionItem, 'swu_notices'> & {
  swu_notices: OutputSwuNotice[];
  countdown?: string;
  match?: NoticeMatch;
};
type CampusExtraResultItem = CampusExtraNotice & {
  countdown?: string;
  match?: NoticeMatch;
};
const CIS_COLLEGE = '计算机与信息科学学院 / 软件学院';
const CS_TRACKS = new Set(['algorithm', 'software', 'ai-robotics', 'systems-hardware', 'security']);
const STATUS_RANK: Record<CompetitionItem['status'], number> = { open: 0, upcoming: 1, seasonal: 2, closed: 3 };
const CONFIDENCE_RANK: Record<CompetitionItem['confidence'], number> = {
  swu_official: 0,
  official_site: 1,
  catalog_fallback: 2,
};
const header = ({ generated_at, source }: PublicSnapshot) => ({ generated_at, source });
const bound = (value: number, max: number) => Math.max(1, Math.min(max, value));
const accepts = (wanted?: string, actual?: string | null) => !wanted || wanted === 'all' || wanted === actual;

function select(data: PublicSnapshot, p: Search, now: number) {
  const items: Item[] = [];
  const parsedProfile = p.profile ? parseProfile(p.profile) : undefined;
  const user = parsedProfile && hasProfile(parsedProfile) ? parsedProfile : undefined;
  const cutoff = p.days && p.days > 0 ? getShanghaiParts(now - (Math.min(p.days, 365000) - 1) * day).ymd : '';
  for (const n of data.notices) {
    if (
      !accepts(p.visibility, n.visibility) ||
      !accepts(p.source_type, n.source_type) ||
      !accepts(p.notice_kind, n.notice_kind) ||
      !accepts(p.category, n.category) ||
      (p.college && canonicalCollege(p.college) !== canonicalCollege(n.college ?? undefined)) ||
      (cutoff && (n.published_at ?? '') < cutoff) ||
      (p.has_deadline !== undefined && !!n.deadline !== p.has_deadline) ||
      (p.ai_only && !n.ai_summary)
    )
      continue;
    if (
      p.query &&
      ![n.title, n.summary, n.source_name, n.college, n.category, n.audience]
        .join(' ')
        .toLowerCase()
        .includes(p.query.toLowerCase())
    )
      continue;
    const item: Item = { ...n };
    if (n.campus_only) item.campus_only_note = CAMPUS_ONLY_NOTE;
    if (user) {
      const match = matchNotice(
        {
          ...n,
          summary: n.summary ?? '',
          audience: n.audience ?? '',
          college: n.college ?? '',
          source_name: n.source_name ?? '',
          category: n.category ?? '',
          notice_kind: n.notice_kind ?? '',
        },
        user,
        new Date(now),
      );
      if (p.min_match && levels.indexOf(match.level) < levels.indexOf(p.min_match)) continue;
      item.match = match;
    }
    items.push(item);
  }
  return items;
}

export function searchNotices(data: PublicSnapshot, p: Search = {}, now = Date.now()) {
  const rows = select(data, p, now);
  rows.sort((a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? ''));
  if (p.sort === 'match') rows.sort((a, b) => (b.match?.score ?? 0) - (a.match?.score ?? 0));
  if (p.sort === 'deadline')
    rows.sort(
      (a, b) => (deadlineTime(a.deadline ?? '') || Infinity) - (deadlineTime(b.deadline ?? '') || Infinity),
    );
  const offset = Math.max(0, p.offset ?? 0);
  const items = rows.slice(offset, offset + bound(p.limit ?? 20, 50));
  return { ...header(data), total: rows.length, returned: items.length, items };
}

export function listUpcomingDeadlines(data: PublicSnapshot, p: Deadlines = {}, now = Date.now()) {
  const end = now + bound(p.days ?? 14, 90) * day;
  const rows = select(data, { ...p, days: 0, visibility: 'public' }, now)
    .flatMap((n) => {
      if (n.notice_kind === 'report') return [];
      const deadline = deadlineTime(n.deadline ?? ''),
        event = eventTime(n.event_date ?? '');
      return (
        [
          ['deadline', deadline],
          ['event', event],
        ] as const
      ).flatMap(([schedule_type, target]) => {
        if (!accepts(p.schedule_type, schedule_type) || !(target >= now && target <= end)) return [];
        if (
          schedule_type === 'event' &&
          deadline >= now &&
          p.schedule_type !== 'event' &&
          getShanghaiParts(deadline).ymd === getShanghaiParts(event).ymd
        )
          return [];
        return [
          {
            ...n,
            schedule_type,
            scheduled_at: new Date(target).toISOString(),
            countdown: formatCountdown(target, now),
          },
        ];
      });
    })
    .sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at));
  const items = rows.slice(0, bound(p.limit ?? 30, 100));
  return { ...header(data), total: rows.length, returned: items.length, items };
}

export function getNotice(data: PublicSnapshot, id: string) {
  const item = select(data, {}, Date.now()).find((n) => n.id === id);
  return item ? { ...header(data), item } : { ...header(data), error: 'Notice not found' };
}

export function watchNotices(data: PublicSnapshot, p: Watch = {}, now = Date.now()) {
  const seen = new Set(p.seen_ids?.slice(-500));
  const since = p.since ?? '';
  const precise = since.includes('T');
  const date = precise ? getShanghaiParts(Date.parse(since)).ymd : since;
  const filter = { profile: p.profile, min_match: p.min_match ?? 'medium' };
  const effectiveDay = (n: Item) =>
    n.indexed_at
      ? getShanghaiParts(Date.parse(n.indexed_at)).ymd
      : n.published_at?.slice(0, 10) || '9999-12-31';
  // Drain older dates first. Dateless items come last so their IDs survive a long initial poll.
  const eligible = select(data, { ...filter, visibility: p.visibility }, now)
    .filter((n) => {
      if (precise && n.indexed_at) return Date.parse(n.indexed_at) > Date.parse(since);
      return !n.published_at || n.published_at >= date || (!!n.indexed_at && effectiveDay(n) >= date);
    })
    .sort((a, b) => effectiveDay(a).localeCompare(effectiveDay(b)) || a.id.localeCompare(b.id));
  // A single day can itself exceed the 500-ID window. Resume after the last
  // returned record while draining that page, even if earlier IDs have expired.
  const anchor = seen.size === 500 && !precise ? p.seen_ids?.at(-1) : undefined;
  const start = anchor ? eligible.findIndex((n) => n.id === anchor) + 1 : 0;
  const rows = eligible.slice(start).filter((n) => !seen.has(n.id));
  const new_notices = rows.slice(0, bound(p.limit ?? 30, 100));
  for (const n of new_notices) seen.add(n.id);
  const pending = rows[new_notices.length];
  const snapshotDay = getShanghaiParts(Date.parse(data.generated_at)).ymd;
  const cursor = {
    since: pending ? [effectiveDay(pending), snapshotDay].sort()[0] : data.generated_at,
    seen_ids: [...seen].slice(-500),
  };
  const urgent_deadlines =
    p.visibility === 'campus_only'
      ? []
      : listUpcomingDeadlines(
          data,
          {
            ...filter,
            days: bound(p.urgent_within_days ?? 3, 14),
            limit: 100,
          },
          now,
        ).items;
  return { ...header(data), cursor, new_count: new_notices.length, new_notices, urgent_deadlines };
}

export function listSources(data: PublicSnapshot, p: z.infer<typeof schemas.sources> = {}) {
  const counts = new Map<string, number>();
  for (const n of data.notices) if (n.source_id) counts.set(n.source_id, (counts.get(n.source_id) ?? 0) + 1);
  const sources = data.sources
    .filter(
      (s) =>
        accepts(p.type, s.type) &&
        (!p.college || canonicalCollege(p.college) === canonicalCollege(s.college ?? undefined)),
    )
    .map((s) => ({ ...s, notice_count: counts.get(s.id) ?? 0 }));
  return {
    ...header(data),
    sources,
    colleges: [...new Set(sources.flatMap((s) => canonicalCollege(s.college ?? undefined) ?? []))].sort(),
  };
}

export function query(data: PublicSnapshot, command: keyof typeof schemas, input: unknown) {
  switch (command) {
    case 'search':
      return searchNotices(data, schemas.search.parse(input));
    case 'deadlines':
      return listUpcomingDeadlines(data, schemas.deadlines.parse(input));
    case 'get':
      return getNotice(data, schemas.get.parse(input).id);
    case 'watch':
      return watchNotices(data, schemas.watch.parse(input));
    case 'sources':
      return listSources(data, schemas.sources.parse(input));
  }
}

function sanitizeOutputSwuNotice(notice: CompetitionSwuNotice, now: number): OutputSwuNotice | undefined {
  const raw = notice as Record<string, unknown>;
  if (raw.visibility === 'private_only' || raw.source_type === 'dingtalk' || raw.source_type === 'feishu') return;
  if (notice.campus_only === true || raw.visibility === 'campus_only') {
    let url: string | null = null;
    if (notice.url) {
      const cleanUrl = sanitizeCampusOnlyUrl(notice.url);
      if (!cleanUrl) return;
      url = cleanUrl;
    }
    return {
      id: notice.id,
      title: notice.title,
      published_at: notice.published_at ?? null,
      source_name: notice.source_name ?? null,
      college: notice.college ?? null,
      url,
      campus_only: true,
      campus_only_note: CAMPUS_ONLY_NOTE,
    };
  }
  const pub = notice as Exclude<CompetitionSwuNotice, { campus_only: true }>;
  const ddl = deadlineTime(pub.deadline ?? undefined);
  const out: Exclude<OutputSwuNotice, { campus_only: true }> = {
    ...pub,
    campus_only: false,
  };
  if (Number.isFinite(ddl) && ddl >= now) out.countdown = formatCountdown(ddl, now);
  return out;
}

function historicalOnsetDistance(months: readonly number[], currentMonth: number): number {
  if (!Number.isInteger(currentMonth) || currentMonth < 1 || currentMonth > 12) return 12;
  const valid = [...new Set(months.filter((m) => Number.isInteger(m) && m >= 1 && m <= 12))].sort((a, b) => a - b);
  if (valid.length === 0) return 12;
  if (valid.length === 12) return 0;
  const runs: number[][] = [];
  for (const m of valid) {
    const prev = runs[runs.length - 1];
    if (prev && prev[prev.length - 1] + 1 === m) prev.push(m);
    else runs.push([m]);
  }
  const starts =
    runs.length > 1 && runs[0][0] === 1 && runs[runs.length - 1][runs[runs.length - 1].length - 1] === 12
      ? [runs[runs.length - 1][0], ...runs.slice(1, -1).map((r) => r[0])]
      : runs.map((r) => r[0]);
  return Math.min(...starts.map((start) => (start - currentMonth + 12) % 12));
}

function competitionSwuTier(item: CompetitionResultItem): number {
  if (item.swu_notices.some((n) => !n.campus_only)) return 2;
  return item.swu_notices.length > 0 ? 1 : 0;
}

function competitionAuthorityRank(tags: readonly string[]): number {
  const hasCahe = tags.includes('cahe-84');
  const hasCeracu = tags.includes('ceracu-28');
  if (hasCahe && hasCeracu) return 0;
  if (hasCahe) return 1;
  if (hasCeracu) return 2;
  if (tags.includes('swu-campus') || tags.includes('cis-ref') || tags.includes('grad-series')) return 3;
  return 4;
}

function competitionSchedule(item: CompetitionItem, now: number): { target?: number; countdown?: string } {
  const effective = deadlineTime(item.effective_deadline ?? undefined);
  if (Number.isFinite(effective) && effective >= now) {
    return { target: effective, countdown: formatCountdown(effective, now) };
  }
  const futureCandidates = [
    deadlineTime(item.swu_deadline ?? undefined),
    deadlineTime(item.registration_deadline ?? undefined),
    eventTime(item.swu_event_date ?? undefined),
    eventTime(item.competition_date ?? undefined),
  ].filter((ts) => Number.isFinite(ts) && ts >= now);
  if (futureCandidates.length) {
    const earliest = Math.min(...futureCandidates);
    return { target: earliest, countdown: formatCountdown(earliest, now) };
  }
  if (Number.isFinite(effective) && effective < now) return { countdown: '已截止' };
  const pastCandidates = [
    deadlineTime(item.swu_deadline ?? undefined),
    deadlineTime(item.registration_deadline ?? undefined),
    eventTime(item.swu_event_date ?? undefined),
    eventTime(item.competition_date ?? undefined),
  ].filter((ts) => Number.isFinite(ts) && ts < now);
  if (pastCandidates.length) return { countdown: '已截止' };
  return {};
}

function matchCompetition(item: CompetitionItem, user: UserProfile, now: number): NoticeMatch {
  if (user.role && item.audiences.length > 0 && !item.audiences.includes(user.role)) {
    return {
      level: 'low',
      score: 0,
      reason: '限' + item.audiences.map((role) => ROLE_LABELS[role]).join('、'),
    };
  }
  const myCollege = canonicalCollege(user.college);
  const itemColleges = item.colleges.map((c) => canonicalCollege(c)).filter(Boolean);
  const isCis = myCollege === CIS_COLLEGE;
  const matchedCollege = Boolean(myCollege && itemColleges.includes(myCollege));
  const matchedCisRef = Boolean(isCis && !matchedCollege && item.tags.includes('cis-ref'));
  const matchedCsTrack = Boolean(isCis && !matchedCollege && !matchedCisRef && CS_TRACKS.has(item.track));
  const openCollege = itemColleges.length === 0;
  const matchedRole = Boolean(user.role && item.audiences.includes(user.role));
  const gradBoost = Boolean(
    (user.role === 'master' || user.role === 'phd') && item.tags.includes('grad-series'),
  );
  const { year, month } = getShanghaiParts(now);
  const schoolYear = month >= 9 ? year : year - 1;
  const undergradStage = !user.grade
    ? undefined
    : /^20\d{2}$/.test(user.grade)
      ? schoolYear - Number(user.grade) + 1
      : Number(user.grade);
  const beginnerBoost = Boolean(
    user.role === 'undergrad' &&
      undergradStage !== undefined &&
      undergradStage >= 1 &&
      undergradStage <= 2 &&
      item.tags.includes('beginner'),
  );
  const openRole = item.audiences.length === 0;

  let score = 0;
  const reasons: string[] = [];
  if (matchedCollege) {
    score += 40;
    reasons.push('匹配本院');
  } else if (matchedCisRef) {
    score += 35;
    reasons.push('计信/软件参考');
  } else if (matchedCsTrack) {
    score += 20;
    reasons.push('计算机相关赛道');
  } else if (openCollege) {
    score += 15;
    reasons.push('不限学院');
  } else if (myCollege) {
    reasons.push('其他学院推荐');
  }

  if (matchedRole && user.role) {
    score += 25;
    reasons.push(ROLE_LABELS[user.role]);
  } else if (openRole) {
    score += 10;
    reasons.push('不限身份');
  }

  if (gradBoost) {
    score += 20;
    reasons.push('研究生系列');
  }
  if (beginnerBoost) {
    score += 15;
    reasons.push('适合低年级起步');
  }

  const level = score >= 55 ? 'high' : score >= 30 ? 'medium' : 'conditional';
  return { level, score, reason: reasons.join(' · ') || '全国/校级赛事' };
}

export function listCompetitions(data: CompetitionsSnapshot, p: CompetitionsQuery = {}, now = Date.now()) {
  const parsedProfile = p.profile ? parseProfile(p.profile) : undefined;
  const user = parsedProfile && hasProfile(parsedProfile) ? parsedProfile : undefined;
  const needle = p.query?.trim().toLowerCase() || '';
  const upcomingEnd =
    p.upcoming_days !== undefined && p.upcoming_days > 0
      ? now + Math.min(p.upcoming_days, 365) * day
      : undefined;

  const ranked: { item: CompetitionResultItem; target?: number; index: number }[] = [];
  for (const [index, comp] of data.competitions.entries()) {
    const swu_notices = comp.swu_notices.flatMap((notice) => {
      const clean = sanitizeOutputSwuNotice(notice, now);
      return clean ? [clean] : [];
    });
    if (
      !accepts(p.track, comp.track) ||
      (p.tag && p.tag !== 'all' && !comp.tags.includes(p.tag)) ||
      !accepts(p.status, comp.status) ||
      (p.has_swu_notice !== undefined && swu_notices.length > 0 !== p.has_swu_notice)
    )
      continue;
    if (needle) {
      const haystack = [
        comp.id,
        comp.name,
        comp.short_name,
        ...comp.aliases,
        comp.organizer,
        comp.summary,
        comp.summary_note,
        comp.track,
        ...comp.tags,
        ...comp.colleges,
        ...swu_notices.map((n) => n.title),
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(needle)) continue;
    }
    const schedule = competitionSchedule(comp, now);
    if (upcomingEnd !== undefined && !(schedule.target !== undefined && schedule.target >= now && schedule.target <= upcomingEnd))
      continue;
    let match: NoticeMatch | undefined;
    if (user) {
      match = matchCompetition(comp, user, now);
      if (match.level === 'low') continue;
    }
    const resultItem: CompetitionResultItem = {
      ...comp,
      swu_notices,
      ...(schedule.countdown ? { countdown: schedule.countdown } : {}),
      ...(match ? { match } : {}),
    };
    ranked.push({ item: resultItem, target: schedule.target, index });
  }

  const currentMonth = getShanghaiParts(now).month;
  ranked.sort((a, b) => {
    if (user) {
      const scoreDiff = (b.item.match?.score ?? 0) - (a.item.match?.score ?? 0);
      if (scoreDiff !== 0) return scoreDiff;
    }
    const statusDiff = STATUS_RANK[a.item.status] - STATUS_RANK[b.item.status];
    if (statusDiff !== 0) return statusDiff;
    const targetA = a.target ?? Infinity;
    const targetB = b.target ?? Infinity;
    if (targetA !== targetB) return targetA - targetB;
    const onsetDiff =
      historicalOnsetDistance(a.item.typical_months, currentMonth) -
      historicalOnsetDistance(b.item.typical_months, currentMonth);
    if (onsetDiff !== 0) return onsetDiff;
    const swuDiff = competitionSwuTier(b.item) - competitionSwuTier(a.item);
    if (swuDiff !== 0) return swuDiff;
    const authDiff = competitionAuthorityRank(a.item.tags) - competitionAuthorityRank(b.item.tags);
    if (authDiff !== 0) return authDiff;
    const confDiff = CONFIDENCE_RANK[a.item.confidence] - CONFIDENCE_RANK[b.item.confidence];
    if (confDiff !== 0) return confDiff;
    return a.index - b.index;
  });

  const offset = Math.max(0, p.offset ?? 0);
  const items = ranked.slice(offset, offset + bound(p.limit ?? 30, 100)).map((entry) => entry.item);

  const includeExtras =
    p.include_campus_extras !== false &&
    (!p.track || p.track === 'all') &&
    (!p.tag || p.tag === 'all') &&
    p.has_swu_notice !== false &&
    p.status !== 'closed' &&
    p.status !== 'seasonal';

  const extrasRanked: { item: CampusExtraResultItem; target?: number }[] = [];
  if (includeExtras) {
    for (const extra of data.campus_extras) {
      const raw = extra as Record<string, unknown>;
      if (
        raw.campus_only === true ||
        raw.visibility === 'campus_only' ||
        raw.visibility === 'private_only' ||
        raw.source_type === 'dingtalk' ||
        raw.source_type === 'feishu'
      )
        continue;
      if (needle) {
        const haystack = [extra.title, extra.summary, extra.source_name, extra.college, extra.category, extra.audience]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(needle)) continue;
      }
      const ddl = deadlineTime(extra.deadline ?? undefined);
      const evt = eventTime(extra.event_date ?? undefined);
      const target =
        Number.isFinite(ddl) && ddl >= now
          ? ddl
          : Number.isFinite(evt) && evt >= now
            ? evt
            : undefined;
      if (upcomingEnd !== undefined && !(target !== undefined && target >= now && target <= upcomingEnd)) continue;
      let match: NoticeMatch | undefined;
      if (user) {
        match = matchNotice(
          {
            ...extra,
            summary: extra.summary ?? '',
            audience: extra.audience ?? '',
            college: extra.college ?? '',
            source_name: extra.source_name ?? '',
            category: extra.category ?? '',
            notice_kind: extra.notice_kind ?? '',
          },
          user,
          new Date(now),
        );
        if (match.level === 'low') continue;
      }
      const countdown =
        target !== undefined
          ? formatCountdown(target, now)
          : (Number.isFinite(ddl) && ddl < now) || (Number.isFinite(evt) && evt < now)
            ? '已截止'
            : undefined;
      extrasRanked.push({
        item: {
          ...extra,
          ...(countdown ? { countdown } : {}),
          ...(match ? { match } : {}),
        },
        target,
      });
    }
    extrasRanked.sort((a, b) => {
      if (user) {
        const scoreDiff = (b.item.match?.score ?? 0) - (a.item.match?.score ?? 0);
        if (scoreDiff !== 0) return scoreDiff;
      }
      const targetA = a.target ?? Infinity;
      const targetB = b.target ?? Infinity;
      if (targetA !== targetB) return targetA - targetB;
      return (b.item.published_at ?? '').localeCompare(a.item.published_at ?? '');
    });
  }

  return {
    generated_at: data.generated_at,
    source: data.source,
    disclaimer: data.disclaimer,
    total: ranked.length,
    returned: items.length,
    items,
    campus_extras: extrasRanked.map((entry) => entry.item),
  };
}
