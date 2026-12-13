import { z } from 'zod';
import { canonicalCollege, hasProfile, matchNotice, parseProfile, type NoticeMatch } from './profile.ts';
import { deadlineTime, eventTime, formatCountdown, getShanghaiParts } from './dates.ts';
import { sourceType, type PublicNotice, type PublicSnapshot } from './types.ts';

export const CAMPUS_ONLY_NOTE = '校内限定通知，仅提供标题与校内原链，请经校园网或 aTrust VPN 查看正文';
const day = 86400000;
const levels = ['low', 'conditional', 'medium', 'high'] as const;
const visibility = z.enum(['all', 'public', 'campus_only']).optional();
const type = z.union([sourceType, z.literal('all')]).optional();
const text = z.string().optional();
const count = z.number().int().optional();
const profile = z
  .object({
    role: z.enum(['undergrad', 'master', 'phd', 'preparatory', 'faculty']).optional(),
    grade: text,
    college: text,
    campus: z.enum(['beibei', 'rongchang']).optional(),
    topics: z.array(z.string()).optional(),
  })
  .optional();
const common = { profile, min_match: z.enum(levels).optional(), limit: count };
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
type Item = PublicNotice & { match?: NoticeMatch; campus_only_note?: string };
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
