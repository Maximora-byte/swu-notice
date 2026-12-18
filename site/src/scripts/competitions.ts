import { deadlineTime, eventTime, getShanghaiParts, parseLocalDateTime } from './notice-dates.ts';
import {
  PROFILE_STORAGE_KEY,
  canonicalCollege,
  hasProfile,
  parseProfile,
  profileLabel,
} from './profile.ts';
import type { UserProfile } from './profile.ts';

export type CompetitionStatus = 'open' | 'upcoming' | 'seasonal' | 'closed';
export type CompetitionConfidence = 'swu_official' | 'official_site' | 'catalog_fallback';
export type CompetitionAudience = 'undergrad' | 'master' | 'phd';
export type CompetitionSortMode = 'deadline' | 'swu' | 'recommended';
export type CompetitionStatusFilter = 'all' | 'open' | 'upcoming' | 'seasonal';
export type CompetitionViewMode = 'list' | 'calendar';
export type CompetitionScheduleFilter = 'all' | 'deadline' | 'event';

export type LabeledOption = {
  id: string;
  label: string;
};

export type SwuRestrictedNotice = {
  id: string;
  title: string;
  published_at?: string;
  source_name: string;
  college?: string;
  url: string;
  campus_only: true;
};

export type SwuPublicNotice = {
  id: string;
  title: string;
  published_at?: string;
  source_name: string;
  college?: string;
  url: string;
  campus_only: false;
  notice_kind: 'upcoming' | 'publicity' | 'report';
  deadline?: string;
  event_date?: string;
  summary?: string;
};

export type SwuLinkedNotice = SwuRestrictedNotice | SwuPublicNotice;

export type CompetitionItem = {
  id: string;
  name: string;
  short_name?: string;
  aliases: string[];
  track: string;
  organizer: string;
  official_url: string;
  tags: string[];
  audiences: CompetitionAudience[];
  colleges: string[];
  team_size?: string;
  typical_months: number[];
  summary: string;
  status: CompetitionStatus;
  registration_deadline?: string;
  competition_date?: string;
  season_label?: string;
  source_url?: string;
  summary_note?: string;
  swu_deadline?: string;
  swu_event_date?: string;
  effective_deadline?: string;
  confidence: CompetitionConfidence;
  official_checked_at?: string;
  swu_notices: SwuLinkedNotice[];
};

export type CampusExtraNotice = {
  id: string;
  title: string;
  published_at?: string;
  source_name: string;
  source_type?: string;
  college?: string;
  notice_kind: 'upcoming' | 'publicity' | 'report';
  deadline?: string;
  event_date?: string;
  summary?: string;
  url: string;
  campus_only: false;
};

export type CompetitionsStats = {
  total_catalog: number;
  open_or_upcoming: number;
  with_swu_notice: number;
  upcoming_deadlines_30d: number;
  campus_extras: number;
};

export type CompetitionsPayload = {
  schema_version: number;
  generated_at?: string;
  disclaimer: string;
  stats: CompetitionsStats;
  tracks: LabeledOption[];
  tags: LabeledOption[];
  competitions: CompetitionItem[];
  campus_extras: CampusExtraNotice[];
};

export type CompetitionProfileMatch = {
  level: 'high' | 'medium' | 'low' | 'neutral';
  relevant: boolean;
  score: number;
  reason: string;
};

export type CompetitionFilterState = {
  query: string;
  track: string;
  tag: string;
  status: CompetitionStatusFilter;
  hasSwuNotice: boolean;
  deadlineWithin30d: boolean;
  relatedOnly: boolean;
};

export type CompetitionCalendarEvent = {
  id: string;
  title: string;
  shortTitle: string;
  url: string;
  kind: 'swu_deadline' | 'registration_deadline' | 'competition_date' | 'extra_deadline' | 'extra_event';
  track: 'deadline' | 'event';
  badgeLabel: string;
  ts: number;
  dateKey: string;
  monthKey: string;
  timeText: string;
  dateOnly: boolean;
  sortMinutes: number;
  competition?: CompetitionItem;
  extra?: CampusExtraNotice;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const CIS_COLLEGE = '计算机与信息科学学院 / 软件学院';
const COMPUTING_TRACKS = new Set([
  'algorithm',
  'software',
  'ai-robotics',
  'systems-hardware',
  'security',
  'math-data',
  'innovation',
]);

export const DEFAULT_DISCLAIMER = '非官方学科竞赛索引，竞赛级别、保研/综测认定与最终时间请以学校、学院及赛事官网为准。';

export const DEFAULT_TRACKS: readonly LabeledOption[] = [
  { id: 'innovation', label: '创新创业' },
  { id: 'algorithm', label: '算法与程序设计' },
  { id: 'math-data', label: '数学建模与数据科学' },
  { id: 'software', label: '软件与计算机应用' },
  { id: 'ai-robotics', label: '人工智能与机器人' },
  { id: 'systems-hardware', label: '系统、硬件与物联网' },
  { id: 'security', label: '网络与信息安全' },
  { id: 'general-academic', label: '跨学科通用白名单' },
];

export const DEFAULT_TAGS: readonly LabeledOption[] = [
  { id: 'cahe-84', label: '高教学会白名单' },
  { id: 'ceracu-28', label: '计算机竞赛指数' },
  { id: 'cis-ref', label: '计信/软件参考' },
  { id: 'grad-series', label: '研究生创新实践' },
  { id: 'swu-campus', label: '西大校级赛事' },
  { id: 'beginner', label: '新手友好' },
];

export const STATUS_LABELS: Record<CompetitionStatus, string> = {
  open: '报名中',
  upcoming: '即将到来',
  seasonal: '往年周期',
  closed: '本季已截止',
};

export const CONFIDENCE_LABELS: Record<CompetitionConfidence, string> = {
  swu_official: '西大校内通知核验',
  official_site: '赛事官网核验',
  catalog_fallback: '往年周期参考',
};

export const AUDIENCE_LABELS: Record<CompetitionAudience, string> = {
  undergrad: '本科生',
  master: '硕士',
  phd: '博士',
};

const KIND_LABELS: Record<'upcoming' | 'publicity' | 'report', string> = {
  upcoming: '通知预告',
  publicity: '结果公示',
  report: '往期报道',
};

const WEEKDAY_SHORT = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function asText(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function safeExternalUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password) {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseLabeledOptions(raw: unknown, fallback: readonly LabeledOption[]): LabeledOption[] {
  if (!Array.isArray(raw)) return [...fallback];
  const out: LabeledOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const id = asText(rec, 'id');
    const label = asText(rec, 'label');
    if (id && label && !seen.has(id)) {
      seen.add(id);
      out.push({ id, label });
    }
  }
  return out.length > 0 ? out : [...fallback];
}

function parseSwuLinkedNotice(raw: unknown): SwuLinkedNotice | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const id = asText(rec, 'id') || asText(rec, 'url');
  const title = asText(rec, 'title');
  const source_name = asText(rec, 'source_name');
  const url = safeExternalUrl(rec.url);
  if (!id || !title || !source_name || !url) return undefined;
  const base = {
    id,
    title,
    published_at: asText(rec, 'published_at'),
    source_name,
    college: canonicalCollege(asText(rec, 'college')),
    url,
  };
  // Strict redaction boundary: only explicitly public notices (`campus_only === false`)
  // may carry notice_kind, deadline, event_date, or summary.
  if (rec.campus_only !== false || rec.visibility === 'campus_only' || rec.detail_pending === true) {
    return { ...base, campus_only: true };
  }
  const rawKind = asText(rec, 'notice_kind');
  const notice_kind: 'upcoming' | 'publicity' | 'report' =
    rawKind === 'publicity' || rawKind === 'report' || rawKind === 'upcoming' ? rawKind : 'upcoming';
  return {
    ...base,
    campus_only: false,
    notice_kind,
    deadline: asText(rec, 'deadline'),
    event_date: notice_kind === 'report' ? undefined : asText(rec, 'event_date'),
    summary: asText(rec, 'summary'),
  };
}

function parseCampusExtra(raw: unknown): CampusExtraNotice | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  if (rec.campus_only === true || rec.visibility === 'campus_only' || rec.visibility === 'private_only' || rec.detail_pending === true) {
    return undefined;
  }
  const id = asText(rec, 'id') || asText(rec, 'url');
  const title = asText(rec, 'title');
  const source_name = asText(rec, 'source_name');
  const url = safeExternalUrl(rec.url);
  if (!id || !title || !source_name || !url) return undefined;
  const rawKind = asText(rec, 'notice_kind');
  const notice_kind: 'upcoming' | 'publicity' | 'report' =
    rawKind === 'publicity' || rawKind === 'report' || rawKind === 'upcoming' ? rawKind : 'upcoming';
  return {
    id,
    title,
    published_at: asText(rec, 'published_at'),
    source_name,
    source_type: asText(rec, 'source_type'),
    college: canonicalCollege(asText(rec, 'college')),
    notice_kind,
    deadline: asText(rec, 'deadline'),
    event_date: notice_kind === 'report' ? undefined : asText(rec, 'event_date'),
    summary: asText(rec, 'summary'),
    url,
    campus_only: false,
  };
}

function parseCompetition(raw: unknown): CompetitionItem | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const id = asText(rec, 'id');
  const name = asText(rec, 'name');
  const track = asText(rec, 'track');
  const official_url = safeExternalUrl(rec.official_url);
  if (!id || !name || !track || !official_url) return undefined;

  const rawStatus = asText(rec, 'status');
  const status: CompetitionStatus =
    rawStatus === 'open' || rawStatus === 'upcoming' || rawStatus === 'seasonal' || rawStatus === 'closed'
      ? rawStatus
      : 'seasonal';

  const rawConfidence = asText(rec, 'confidence');
  const confidence: CompetitionConfidence =
    rawConfidence === 'swu_official' || rawConfidence === 'official_site' || rawConfidence === 'catalog_fallback'
      ? rawConfidence
      : 'catalog_fallback';

  const audiences = asStringArray(rec.audiences).filter(
    (item): item is CompetitionAudience => item === 'undergrad' || item === 'master' || item === 'phd',
  );

  const colleges = asStringArray(rec.colleges)
    .map((col) => canonicalCollege(col))
    .filter((col): col is string => Boolean(col));

  const typical_months = Array.isArray(rec.typical_months)
    ? [...new Set(rec.typical_months.map(Number).filter((m) => Number.isInteger(m) && m >= 1 && m <= 12))]
    : [];

  const swu_notices = Array.isArray(rec.swu_notices)
    ? rec.swu_notices.map(parseSwuLinkedNotice).filter((n): n is SwuLinkedNotice => n !== undefined)
    : [];

  return {
    id,
    name,
    short_name: asText(rec, 'short_name'),
    aliases: asStringArray(rec.aliases),
    track,
    organizer: asText(rec, 'organizer') || '官方组委会',
    official_url,
    tags: asStringArray(rec.tags),
    audiences,
    colleges,
    team_size: asText(rec, 'team_size'),
    typical_months,
    summary: asText(rec, 'summary') || '',
    status,
    registration_deadline: asText(rec, 'registration_deadline'),
    competition_date: asText(rec, 'competition_date'),
    season_label: asText(rec, 'season_label'),
    source_url: safeExternalUrl(rec.source_url),
    summary_note: asText(rec, 'summary_note'),
    swu_deadline: asText(rec, 'swu_deadline'),
    swu_event_date: asText(rec, 'swu_event_date'),
    effective_deadline: asText(rec, 'effective_deadline'),
    confidence,
    official_checked_at: asText(rec, 'official_checked_at'),
    swu_notices,
  };
}

export function utcEpochDays(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
}

export function formatDeadlineCountdown(raw: string, now: number) {
  const trimmed = raw.trim();
  const ts = deadlineTime(trimmed);
  if (!Number.isFinite(ts)) {
    return { remaining: NaN, countdown: '已截止', urgent: false, expired: true, daysLeft: -1 };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const todayYmd = getShanghaiParts(now).ymd;
    const diff = utcEpochDays(trimmed) - utcEpochDays(todayYmd);
    const expired = diff < 0;
    const urgent = diff >= 0 && diff <= 3;
    const countdown = expired ? '已截止' : diff === 0 ? '今天截止' : `剩 ${diff} 天`;
    return { remaining: ts - now, countdown, urgent, expired, daysLeft: diff };
  }
  const remaining = ts - now;
  const expired = remaining <= 0;
  const urgent = !expired && remaining <= 3 * DAY_MS;
  const hours = Math.ceil(remaining / 3_600_000);
  const daysLeft = Math.ceil(remaining / DAY_MS);
  const countdown = expired ? '已截止' : hours < 24 ? `剩 ${hours} 小时` : `剩 ${daysLeft} 天`;
  return { remaining, countdown, urgent, expired, daysLeft: expired ? -1 : daysLeft };
}

export function formatEventTiming(raw: string, now: number): string {
  const trimmed = raw.trim();
  const ts = eventTime(trimmed);
  if (!Number.isFinite(ts)) return '';
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const days = utcEpochDays(getShanghaiParts(ts).ymd) - utcEpochDays(getShanghaiParts(now).ymd);
  if (days < 0 || (!dateOnly && ts <= now)) return '已开始';
  if (days === 0) return '今天';
  return `${days} 天后`;
}

export function isDeadlineWithinDays(raw: string | undefined, days: number, now: number): boolean {
  if (!raw) return false;
  const info = formatDeadlineCountdown(raw, now);
  return !info.expired && Number.isFinite(info.remaining) && info.daysLeft >= 0 && info.daysLeft <= days;
}

export function hasUpcomingDeadlineWithinDays(comp: CompetitionItem, days: number, now: number): boolean {
  return (
    isDeadlineWithinDays(comp.swu_deadline, days, now)
    || isDeadlineWithinDays(comp.registration_deadline, days, now)
    || isDeadlineWithinDays(comp.effective_deadline, days, now)
  );
}

export function formatTypicalMonths(months: readonly number[]): string {
  const valid = [...new Set(months.filter((m) => Number.isInteger(m) && m >= 1 && m <= 12))];
  if (valid.length === 0) return '具体时间请关注官网';
  if (valid.length === 1) return `往年多在 ${valid[0]} 月`;
  // Group consecutive runs (preserving year-wrap if e.g. [11, 12, 1] or simple ascending)
  const sorted = [...valid].sort((a, b) => a - b);
  const runs: [number, number][] = [];
  for (const m of sorted) {
    const prev = runs[runs.length - 1];
    if (prev && prev[1] + 1 === m) {
      prev[1] = m;
    } else {
      runs.push([m, m]);
    }
  }
  const formatted = runs.map(([start, end]) => (start === end ? `${start}月` : `${start}–${end}月`));
  return `往年多在 ${formatted.join('、')}`;
}

export function parseCompetitionsPayload(raw: unknown, now = Date.now()): CompetitionsPayload {
  const rec = asRecord(raw);
  if (!rec) {
    throw new Error('Invalid competitions payload');
  }
  const tracks = parseLabeledOptions(rec.tracks, DEFAULT_TRACKS);
  const tags = parseLabeledOptions(rec.tags, DEFAULT_TAGS);
  const competitions = Array.isArray(rec.competitions)
    ? rec.competitions.map(parseCompetition).filter((c): c is CompetitionItem => c !== undefined)
    : [];
  const campus_extras = Array.isArray(rec.campus_extras)
    ? rec.campus_extras.map(parseCampusExtra).filter((n): n is CampusExtraNotice => n !== undefined)
    : [];

  const computedStats: CompetitionsStats = {
    total_catalog: competitions.length,
    open_or_upcoming: competitions.filter((c) => c.status === 'open' || c.status === 'upcoming').length,
    with_swu_notice: competitions.filter((c) => c.swu_notices.length > 0).length,
    upcoming_deadlines_30d: competitions.filter((c) => hasUpcomingDeadlineWithinDays(c, 30, now)).length,
    campus_extras: campus_extras.length,
  };

  const rawStats = asRecord(rec.stats);
  const pickNum = (key: keyof CompetitionsStats) => {
    const v = rawStats?.[key];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : computedStats[key];
  };

  return {
    schema_version: typeof rec.schema_version === 'number' ? rec.schema_version : 1,
    generated_at: asText(rec, 'generated_at'),
    disclaimer: asText(rec, 'disclaimer') || DEFAULT_DISCLAIMER,
    stats: {
      total_catalog: pickNum('total_catalog'),
      open_or_upcoming: pickNum('open_or_upcoming'),
      with_swu_notice: pickNum('with_swu_notice'),
      upcoming_deadlines_30d: pickNum('upcoming_deadlines_30d'),
      campus_extras: pickNum('campus_extras'),
    },
    tracks,
    tags,
    competitions,
    campus_extras,
  };
}

export function matchCompetitionProfile(comp: CompetitionItem, profile: UserProfile): CompetitionProfileMatch {
  if (!hasProfile(profile)) {
    return { level: 'neutral', relevant: true, score: 0, reason: '' };
  }

  const reasons: string[] = [];
  let score = 0;

  if (profile.role) {
    if (profile.role === 'undergrad' || profile.role === 'master' || profile.role === 'phd') {
      if (comp.audiences.length > 0 && !comp.audiences.includes(profile.role)) {
        const allowed = comp.audiences.map((aud) => AUDIENCE_LABELS[aud]).join('/');
        return { level: 'low', relevant: false, score: -10, reason: `限${allowed}` };
      }
      if (comp.audiences.includes(profile.role)) {
        score += 25;
        reasons.push(AUDIENCE_LABELS[profile.role]);
      }
      if ((profile.role === 'master' || profile.role === 'phd') && comp.tags.includes('grad-series')) {
        score += 35;
        reasons.push('研究生系列');
      }
    } else if (profile.role === 'faculty') {
      return { level: 'neutral', relevant: false, score: 0, reason: '学生竞赛' };
    }
  }

  const myCollege = canonicalCollege(profile.college);
  const isCis = myCollege === CIS_COLLEGE;
  if (myCollege) {
    if (comp.colleges.includes(myCollege)) {
      score += 40;
      reasons.push('本院重点');
    } else if (isCis && comp.tags.includes('cis-ref')) {
      score += 35;
      reasons.push('计信/软件参考');
    } else if (isCis && COMPUTING_TRACKS.has(comp.track)) {
      score += 15;
    } else if (comp.colleges.length === 0) {
      score += 12;
    }
  } else if (comp.colleges.length === 0) {
    score += 10;
  }

  if (profile.role === 'undergrad' && (profile.grade === '1' || profile.grade === '2') && comp.tags.includes('beginner')) {
    score += 15;
    reasons.push('低年级推荐');
  }

  if (profile.topics?.includes('学术科研') && (comp.tags.includes('cahe-84') || comp.tags.includes('ceracu-28'))) {
    score += 8;
  }

  if (score >= 55) {
    return { level: 'high', relevant: true, score, reason: reasons.join(' · ') || '高度相关' };
  }
  if (score >= 20) {
    return { level: 'medium', relevant: true, score, reason: reasons.join(' · ') || '全校可报' };
  }
  return { level: 'neutral', relevant: true, score, reason: reasons.join(' · ') };
}

export function matchesCompetitionSearch(
  comp: CompetitionItem,
  terms: readonly string[],
  trackLabels: ReadonlyMap<string, string>,
  tagLabels: ReadonlyMap<string, string>,
): boolean {
  if (terms.length === 0) return true;
  const parts: string[] = [
    comp.name,
    comp.short_name || '',
    ...comp.aliases,
    comp.organizer,
    comp.summary,
    comp.summary_note || '',
    trackLabels.get(comp.track) || comp.track,
    ...comp.tags.map((t) => tagLabels.get(t) || t),
    ...comp.colleges,
  ];
  for (const notice of comp.swu_notices) {
    parts.push(notice.title, notice.source_name);
    if (!notice.campus_only && notice.summary) {
      parts.push(notice.summary);
    }
  }
  const haystack = parts.join(' ').toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export type CompetitionFilterMask = {
  skipTrack?: boolean;
  skipTag?: boolean;
  skipStatus?: boolean;
  skipSwu?: boolean;
  skip30d?: boolean;
  skipRelated?: boolean;
};

export function matchesCompetitionFilters(
  comp: CompetitionItem,
  state: CompetitionFilterState,
  terms: readonly string[],
  profile: UserProfile,
  trackLabels: ReadonlyMap<string, string>,
  tagLabels: ReadonlyMap<string, string>,
  now: number,
  mask: CompetitionFilterMask = {},
): boolean {
  if (!mask.skipTrack && state.track !== 'all' && comp.track !== state.track) return false;
  if (!mask.skipTag && state.tag && !comp.tags.includes(state.tag)) return false;
  if (!mask.skipStatus && state.status !== 'all' && comp.status !== state.status) return false;
  if (!mask.skipSwu && state.hasSwuNotice && comp.swu_notices.length === 0) return false;
  if (!mask.skip30d && state.deadlineWithin30d && !hasUpcomingDeadlineWithinDays(comp, 30, now)) return false;
  if (!mask.skipRelated && state.relatedOnly && hasProfile(profile)) {
    const m = matchCompetitionProfile(comp, profile);
    if (!m.relevant) return false;
  }
  return matchesCompetitionSearch(comp, terms, trackLabels, tagLabels);
}

function nextActiveDeadlineTs(comp: CompetitionItem, now: number): number {
  const candidates = [comp.swu_deadline, comp.registration_deadline, comp.effective_deadline]
    .map((d) => deadlineTime(d))
    .filter((ts) => Number.isFinite(ts) && ts > now);
  if (candidates.length > 0) return Math.min(...candidates);
  return Infinity;
}

function nextActiveEventTs(comp: CompetitionItem, now: number): number {
  const candidates = [comp.swu_event_date, comp.competition_date]
    .map((d) => eventTime(d))
    .filter((ts) => Number.isFinite(ts) && ts >= now - DAY_MS);
  if (candidates.length > 0) return Math.min(...candidates);
  return Infinity;
}

const STATUS_PRIORITY: Record<CompetitionStatus, number> = {
  open: 0,
  upcoming: 1,
  seasonal: 2,
  closed: 3,
};

function latestSwuPublishedTs(comp: CompetitionItem): number {
  let latest = 0;
  for (const n of comp.swu_notices) {
    const ts = parseLocalDateTime(n.published_at, 'T00:00:00+08:00');
    if (Number.isFinite(ts) && ts > latest) latest = ts;
  }
  return latest;
}

export function sortCompetitions(
  items: readonly CompetitionItem[],
  mode: CompetitionSortMode,
  now: number,
  options: { preferRelated?: boolean; profile?: UserProfile; catalogOrder?: ReadonlyMap<string, number> } = {},
): CompetitionItem[] {
  const profile = options.profile;
  const useProfileTier = Boolean(options.preferRelated && profile && hasProfile(profile));
  const orderMap = options.catalogOrder;

  const baseCompare = (a: CompetitionItem, b: CompetitionItem): number => {
    if (mode === 'deadline') {
      const dlA = nextActiveDeadlineTs(a, now);
      const dlB = nextActiveDeadlineTs(b, now);
      if (dlA !== dlB) return dlA - dlB;
      const evA = nextActiveEventTs(a, now);
      const evB = nextActiveEventTs(b, now);
      if (evA !== evB) return evA - evB;
      const stDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
      if (stDiff !== 0) return stDiff;
    } else if (mode === 'swu') {
      const pubCountA = a.swu_notices.some((n) => !n.campus_only) ? 2 : a.swu_notices.length > 0 ? 1 : 0;
      const pubCountB = b.swu_notices.some((n) => !n.campus_only) ? 2 : b.swu_notices.length > 0 ? 1 : 0;
      if (pubCountA !== pubCountB) return pubCountB - pubCountA;
      const swuDlA = deadlineTime(a.swu_deadline);
      const swuDlB = deadlineTime(b.swu_deadline);
      const activeSwuA = Number.isFinite(swuDlA) && swuDlA > now ? swuDlA : Infinity;
      const activeSwuB = Number.isFinite(swuDlB) && swuDlB > now ? swuDlB : Infinity;
      if (activeSwuA !== activeSwuB) return activeSwuA - activeSwuB;
      const pubTsDiff = latestSwuPublishedTs(b) - latestSwuPublishedTs(a);
      if (pubTsDiff !== 0) return pubTsDiff;
      const dlDiff = nextActiveDeadlineTs(a, now) - nextActiveDeadlineTs(b, now);
      if (dlDiff !== 0) return dlDiff;
    } else {
      const stDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
      if (stDiff !== 0) return stDiff;
    }
    if (orderMap) {
      return (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0);
    }
    return a.name.localeCompare(b.name, 'zh-CN');
  };

  return [...items].sort((a, b) => {
    if (useProfileTier && profile) {
      const mA = matchCompetitionProfile(a, profile);
      const mB = matchCompetitionProfile(b, profile);
      if (mA.score !== mB.score) return mB.score - mA.score;
    }
    return baseCompare(a, b);
  });
}

function buildCalendarPoint(
  rawValue: string | undefined,
  track: 'deadline' | 'event',
): { ts: number; dateKey: string; monthKey: string; timeText: string; dateOnly: boolean; sortMinutes: number } | undefined {
  if (!rawValue) return undefined;
  const ts = track === 'deadline' ? deadlineTime(rawValue) : eventTime(rawValue);
  if (!Number.isFinite(ts)) return undefined;
  const trimmed = rawValue.trim();
  const localMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2})?)?$/);
  const sh = getShanghaiParts(ts);
  if (localMatch) {
    if (sh.ymd !== localMatch[1]) return undefined;
    const timeText = localMatch[2] ?? '';
    const sortMinutes = timeText
      ? Number(timeText.slice(0, 2)) * 60 + Number(timeText.slice(3, 5))
      : track === 'deadline' ? 24 * 60 : 0;
    return {
      ts,
      dateKey: localMatch[1],
      monthKey: localMatch[1].slice(0, 7),
      timeText,
      dateOnly: !localMatch[2],
      sortMinutes,
    };
  }
  return {
    ts,
    dateKey: sh.ymd,
    monthKey: sh.ym,
    timeText: sh.hm,
    dateOnly: false,
    sortMinutes: Number(sh.hm.slice(0, 2)) * 60 + Number(sh.hm.slice(3, 5)),
  };
}

export function extractCompetitionCalendarEvents(
  competitions: readonly CompetitionItem[],
  extras: readonly CampusExtraNotice[] = [],
  scheduleFilter: CompetitionScheduleFilter = 'all',
): CompetitionCalendarEvent[] {
  const events: CompetitionCalendarEvent[] = [];

  for (const comp of competitions) {
    const shortTitle = comp.short_name || comp.name;
    const swuDdl = buildCalendarPoint(comp.swu_deadline, 'deadline');
    const regDdl = buildCalendarPoint(comp.registration_deadline, 'deadline');
    const compEv = buildCalendarPoint(comp.competition_date, 'event');
    const swuEv = buildCalendarPoint(comp.swu_event_date, 'event');

    if (scheduleFilter !== 'event') {
      if (swuDdl) {
        events.push({
          id: `${comp.id}:swu-ddl`,
          title: comp.name,
          shortTitle,
          url: comp.swu_notices.find((n) => !n.campus_only)?.url || comp.official_url,
          kind: 'swu_deadline',
          track: 'deadline',
          badgeLabel: '西大截止',
          ...swuDdl,
          competition: comp,
        });
      }
      if (regDdl && (!swuDdl || regDdl.dateKey !== swuDdl.dateKey || regDdl.timeText !== swuDdl.timeText)) {
        events.push({
          id: `${comp.id}:reg-ddl`,
          title: comp.name,
          shortTitle,
          url: comp.source_url || comp.official_url,
          kind: 'registration_deadline',
          track: 'deadline',
          badgeLabel: '官网截止',
          ...regDdl,
          competition: comp,
        });
      }
    }

    if (scheduleFilter !== 'deadline') {
      if (compEv) {
        events.push({
          id: `${comp.id}:comp-date`,
          title: comp.name,
          shortTitle,
          url: comp.source_url || comp.official_url,
          kind: 'competition_date',
          track: 'event',
          badgeLabel: '比赛',
          ...compEv,
          competition: comp,
        });
      }
      if (swuEv && (!compEv || swuEv.dateKey !== compEv.dateKey)) {
        events.push({
          id: `${comp.id}:swu-event`,
          title: comp.name,
          shortTitle,
          url: comp.swu_notices.find((n) => !n.campus_only)?.url || comp.official_url,
          kind: 'competition_date',
          track: 'event',
          badgeLabel: '校内选拔',
          ...swuEv,
          competition: comp,
        });
      }
    }
  }

  for (const extra of extras) {
    if (extra.notice_kind === 'report') continue;
    const ddl = buildCalendarPoint(extra.deadline, 'deadline');
    const ev = buildCalendarPoint(extra.event_date, 'event');
    if (ddl && scheduleFilter !== 'event') {
      events.push({
        id: `extra:${extra.id}:ddl`,
        title: extra.title,
        shortTitle: extra.title,
        url: extra.url,
        kind: 'extra_deadline',
        track: 'deadline',
        badgeLabel: '校内截止',
        ...ddl,
        extra,
      });
    }
    if (ev && ev.dateKey !== ddl?.dateKey && scheduleFilter !== 'deadline') {
      events.push({
        id: `extra:${extra.id}:ev`,
        title: extra.title,
        shortTitle: extra.title,
        url: extra.url,
        kind: 'extra_event',
        track: 'event',
        badgeLabel: '校内赛事',
        ...ev,
        extra,
      });
    }
  }

  return events;
}

// ============================================================================
// Browser UI Controller (guarded so Node unit tests can import pure functions)
// ============================================================================

function parseYm(ym: string): { year: number; month: number } | undefined {
  const m = ym.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (year < 2020 || year > 2099) return undefined;
  return { year, month };
}

function shiftYm(ym: string, deltaMonths: number): string {
  const parsed = parseYm(ym);
  if (!parsed) return getShanghaiParts(Date.now()).ym;
  const d = new Date(Date.UTC(parsed.year, parsed.month - 1 + deltaMonths, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function formatUtcYmd(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function formatMonthHeading(ym: string): string {
  const parsed = parseYm(ym);
  return parsed ? `${parsed.year}年 ${parsed.month}月` : ym;
}

function formatDateLabel(ymd: string, todayYmd: string) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const weekday = WEEKDAY_SHORT[dt.getUTCDay()];
  const diff = utcEpochDays(ymd) - utcEpochDays(todayYmd);
  let rel = '';
  let relClass = 'is-upcoming';
  if (diff === 0) {
    rel = '今天';
    relClass = 'is-today';
  } else if (diff > 0) {
    rel = `剩 ${diff} 天`;
    relClass = diff <= 3 ? 'is-urgent' : 'is-upcoming';
  } else {
    rel = `已过 ${Math.abs(diff)} 天`;
    relClass = 'is-expired';
  }
  return {
    text: `${m}月${d}日 ${weekday}`,
    fullText: `${y}年${m}月${d}日 ${weekday}`,
    rel,
    relClass,
  };
}

function calEventStatus(
  ev: CompetitionCalendarEvent,
  now: number,
  todayYmd: string,
): 'urgent' | 'upcoming' | 'expired' {
  if (ev.dateOnly) {
    const diff = utcEpochDays(ev.dateKey) - utcEpochDays(todayYmd);
    if (diff < 0) return 'expired';
    if (diff <= 3) return 'urgent';
    return 'upcoming';
  }
  const remaining = ev.ts - now;
  if (remaining <= 0) return 'expired';
  if (remaining <= 3 * DAY_MS) return 'urgent';
  return 'upcoming';
}

function scheduleCounts(events: readonly CompetitionCalendarEvent[]): string {
  const deadlines = events.filter((e) => e.track === 'deadline').length;
  const activities = events.length - deadlines;
  return [
    deadlines ? `${deadlines} 项截止` : '',
    activities ? `${activities} 项比赛` : '',
  ].filter(Boolean).join(' · ') || '暂无日程';
}

function createLockIcon(): SVGSVGElement {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const rect = document.createElementNS(svgNs, 'rect');
  rect.setAttribute('x', '4');
  rect.setAttribute('y', '11');
  rect.setAttribute('width', '16');
  rect.setAttribute('height', '10');
  rect.setAttribute('rx', '2');

  const path = document.createElementNS(svgNs, 'path');
  path.setAttribute('d', 'M8 11V7a4 4 0 0 1 8 0v4');

  svg.append(rect, path);
  return svg;
}

function loadBrowserProfile(): UserProfile {
  try {
    return parseProfile(localStorage.getItem(PROFILE_STORAGE_KEY));
  } catch {
    return {};
  }
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function loadCompetitionsData(): Promise<{ payload: CompetitionsPayload; sample: boolean }> {
  try {
    const raw = await fetchJson('/data/competitions.json');
    return { payload: parseCompetitionsPayload(raw), sample: false };
  } catch (error) {
    const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
    if (!isLocal && !import.meta.env.DEV) throw error;
    const raw = await fetchJson('/data/competitions.sample.json');
    return { payload: parseCompetitionsPayload(raw), sample: true };
  }
}

function initCompetitionsPage() {
  const form = document.querySelector<HTMLFormElement>('#comp-filters')!;
  const searchInput = document.querySelector<HTMLInputElement>('#comp-search')!;
  const searchClear = document.querySelector<HTMLButtonElement>('#comp-search-clear')!;
  const searchHint = document.querySelector<HTMLElement>('#comp-search-hint')!;
  const statusButtons = [...document.querySelectorAll<HTMLButtonElement>('#comp-status-group [data-status]')];
  const sortButtons = [...document.querySelectorAll<HTMLButtonElement>('#comp-sort-group [data-sort]')];
  const trackPillsBox = document.querySelector<HTMLDivElement>('#comp-track-pills')!;
  const tagPillsBox = document.querySelector<HTMLDivElement>('#comp-tag-pills')!;
  const swuOnlyBtn = document.querySelector<HTMLButtonElement>('#comp-swu-only-btn')!;
  const swuOnlyCount = document.querySelector<HTMLSpanElement>('#comp-swu-only-count')!;
  const deadline30dBtn = document.querySelector<HTMLButtonElement>('#comp-30d-only-btn')!;
  const deadline30dCount = document.querySelector<HTMLSpanElement>('#comp-30d-only-count')!;
  const activeFiltersBar = document.querySelector<HTMLDivElement>('#comp-active-filters')!;
  const activeChips = document.querySelector<HTMLDivElement>('#comp-active-chips')!;
  const clearFiltersBtn = document.querySelector<HTMLButtonElement>('#comp-clear-filters')!;

  const profileEmpty = document.querySelector<HTMLDivElement>('#comp-profile-empty')!;
  const profileActive = document.querySelector<HTMLDivElement>('#comp-profile-active')!;
  const profileSummary = document.querySelector<HTMLParagraphElement>('#comp-profile-summary')!;
  const preferRelatedBtn = document.querySelector<HTMLButtonElement>('#comp-prefer-related')!;
  const relatedOnlyBtn = document.querySelector<HTMLButtonElement>('#comp-related-only')!;
  const relatedCountEl = document.querySelector<HTMLSpanElement>('#comp-related-count')!;

  const syncStatus = document.querySelector<HTMLElement>('#comp-sync-status')!;
  const disclaimerText = document.querySelector<HTMLParagraphElement>('#comp-disclaimer-text')!;
  const kpiTotalBtn = document.querySelector<HTMLButtonElement>('#kpi-total-btn')!;
  const kpiTotalVal = document.querySelector<HTMLElement>('#kpi-total-value')!;
  const kpi30dBtn = document.querySelector<HTMLButtonElement>('#kpi-30d-btn')!;
  const kpi30dVal = document.querySelector<HTMLElement>('#kpi-30d-value')!;
  const kpiSwuBtn = document.querySelector<HTMLButtonElement>('#kpi-swu-btn')!;
  const kpiSwuVal = document.querySelector<HTMLElement>('#kpi-swu-value')!;
  const kpiExtrasBtn = document.querySelector<HTMLButtonElement>('#kpi-extras-btn')!;
  const kpiExtrasVal = document.querySelector<HTMLElement>('#kpi-extras-value')!;
  const heroCalBtn = document.querySelector<HTMLButtonElement>('#comp-hero-cal-btn')!;
  const headerCalBtn = document.querySelector<HTMLButtonElement>('#header-calendar-btn');

  const boardSection = document.querySelector<HTMLElement>('#competitions-board')!;
  const resultsHeading = document.querySelector<HTMLHeadingElement>('#comp-results-heading')!;
  const listMessage = document.querySelector<HTMLParagraphElement>('#comp-list-message')!;
  const retryBtn = document.querySelector<HTMLButtonElement>('#comp-retry-load')!;
  const compListEl = document.querySelector<HTMLDivElement>('#comp-list')!;
  const viewButtons = [...document.querySelectorAll<HTMLButtonElement>('#comp-view-switcher [data-view]')];
  const calViewCount = document.querySelector<HTMLSpanElement>('#comp-cal-view-count')!;

  const calPanel = document.querySelector<HTMLDivElement>('#comp-calendar-panel')!;
  const calPrev = document.querySelector<HTMLButtonElement>('#comp-cal-prev')!;
  const calNext = document.querySelector<HTMLButtonElement>('#comp-cal-next')!;
  const calToday = document.querySelector<HTMLButtonElement>('#comp-cal-today')!;
  const calMonthTitle = document.querySelector<HTMLHeadingElement>('#comp-cal-month-title')!;
  const calMonthSummary = document.querySelector<HTMLSpanElement>('#comp-cal-month-summary')!;
  const calScheduleButtons = [...document.querySelectorAll<HTMLButtonElement>('#comp-cal-schedule [data-schedule]')];
  const calGrid = document.querySelector<HTMLDivElement>('#comp-cal-grid')!;
  const calDayDetail = document.querySelector<HTMLElement>('#comp-cal-day-detail')!;
  const calMonthList = document.querySelector<HTMLElement>('#comp-cal-month-list')!;

  const campusExtrasSection = document.querySelector<HTMLElement>('#campus-extras')!;
  const campusExtrasCount = document.querySelector<HTMLSpanElement>('#campus-extras-count')!;
  const campusExtrasEmpty = document.querySelector<HTMLParagraphElement>('#campus-extras-empty')!;
  const campusExtrasList = document.querySelector<HTMLUListElement>('#campus-extras-list')!;

  const themeButton = document.querySelector<HTMLButtonElement>('#theme-button');
  const moonIcon = themeButton?.querySelector<HTMLElement>('[data-theme-icon="moon"]');
  const sunIcon = themeButton?.querySelector<HTMLElement>('[data-theme-icon="sun"]');
  const colorPreference = matchMedia('(prefers-color-scheme: dark)');

  const updateFormat = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  // Wire dark/light theme button identically to homepage
  function isDarkTheme(): boolean {
    return document.documentElement.dataset.theme
      ? document.documentElement.dataset.theme === 'dark'
      : colorPreference.matches;
  }
  function updateThemeButton() {
    if (!themeButton || !moonIcon || !sunIcon) return;
    const dark = isDarkTheme();
    const label = dark ? '切换浅色模式' : '切换深色模式';
    themeButton.setAttribute('aria-label', label);
    themeButton.title = label;
    moonIcon.hidden = dark;
    sunIcon.hidden = !dark;
  }
  if (themeButton) {
    themeButton.hidden = false;
    updateThemeButton();
    themeButton.addEventListener('click', () => {
      const next = isDarkTheme() ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem('swu-notice-theme', next);
      } catch {}
      updateThemeButton();
    });
    colorPreference.addEventListener('change', updateThemeButton);
  }

  let payload: CompetitionsPayload | undefined;
  let trackLabels = new Map<string, string>(DEFAULT_TRACKS.map((t) => [t.id, t.label]));
  let tagLabels = new Map<string, string>(DEFAULT_TAGS.map((t) => [t.id, t.label]));
  let catalogOrder = new Map<string, number>();
  let profile = loadBrowserProfile();

  let selectedTrack = 'all';
  let selectedTag = '';
  let selectedStatus: CompetitionStatusFilter = 'all';
  let sortMode: CompetitionSortMode = 'deadline';
  let hasSwuOnly = false;
  let deadlineWithin30d = false;
  let preferRelated = hasProfile(profile);
  let relatedOnly = false;
  let viewMode: CompetitionViewMode = 'list';
  let scheduleFilter: CompetitionScheduleFilter = 'all';
  let calendarMonth = getShanghaiParts(Date.now()).ym;
  let selectedCalDate = '';
  let loading = true;

  function currentFilterState(): CompetitionFilterState {
    return {
      query: searchInput.value.trim(),
      track: selectedTrack,
      tag: selectedTag,
      status: selectedStatus,
      hasSwuNotice: hasSwuOnly,
      deadlineWithin30d,
      relatedOnly,
    };
  }

  function updateSearchUi() {
    const hasText = searchInput.value.length > 0;
    searchClear.hidden = !hasText;
    searchHint.hidden = hasText;
  }

  function renderProfileBanner(terms: string[], now: number) {
    const configured = hasProfile(profile);
    profileEmpty.hidden = configured;
    profileActive.hidden = !configured;
    if (!configured) {
      preferRelated = false;
      relatedOnly = false;
      return;
    }
    profileSummary.textContent = `已联动你的西大画像：${profileLabel(profile)}`;
    preferRelatedBtn.setAttribute('aria-pressed', String(preferRelated));
    relatedOnlyBtn.setAttribute('aria-pressed', String(relatedOnly));
    if (payload) {
      const state = currentFilterState();
      const count = payload.competitions.filter((comp) => (
        matchCompetitionProfile(comp, profile).relevant
        && matchesCompetitionFilters(comp, state, terms, profile, trackLabels, tagLabels, now, { skipRelated: true })
      )).length;
      relatedCountEl.textContent = String(count);
    }
  }

  function selectStatus(value: string) {
    selectedStatus = value === 'open' || value === 'upcoming' || value === 'seasonal' ? value : 'all';
    for (const btn of statusButtons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.status === selectedStatus));
    }
  }

  function selectSort(value: string) {
    sortMode = value === 'swu' || value === 'recommended' ? value : 'deadline';
    for (const btn of sortButtons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.sort === sortMode));
    }
  }

  function selectSchedule(value: string) {
    scheduleFilter = value === 'deadline' || value === 'event' ? value : 'all';
    for (const btn of calScheduleButtons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.schedule === scheduleFilter));
    }
  }

  function selectView(mode: CompetitionViewMode) {
    viewMode = mode;
    for (const btn of viewButtons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.view === viewMode));
    }
    if (headerCalBtn) {
      headerCalBtn.setAttribute('aria-pressed', String(viewMode === 'calendar'));
      headerCalBtn.classList.toggle('is-active', viewMode === 'calendar');
    }
  }

  function renderTrackPills(terms: string[], now: number) {
    if (!payload) return;
    const state = currentFilterState();
    const counts = new Map<string, number>();
    let total = 0;
    for (const comp of payload.competitions) {
      if (!matchesCompetitionFilters(comp, state, terms, profile, trackLabels, tagLabels, now, { skipTrack: true })) continue;
      total += 1;
      counts.set(comp.track, (counts.get(comp.track) ?? 0) + 1);
    }

    const buttons: HTMLButtonElement[] = [];
    const makeBtn = (id: string, label: string, count: number) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'category-chip';
      btn.dataset.track = id;
      const pressed = selectedTrack === id;
      btn.setAttribute('aria-pressed', String(pressed));
      if (!pressed && count === 0 && id !== 'all') btn.classList.add('is-empty');

      const labelSpan = document.createElement('span');
      labelSpan.textContent = label;
      const countSpan = document.createElement('span');
      countSpan.className = 'chip-count';
      countSpan.textContent = String(count);

      btn.append(labelSpan, countSpan);
      btn.addEventListener('click', () => {
        selectedTrack = selectedTrack === id && id !== 'all' ? 'all' : id;
        applyFilters();
      });
      return btn;
    };

    buttons.push(makeBtn('all', '全部赛道', total));
    for (const track of payload.tracks) {
      buttons.push(makeBtn(track.id, track.label, counts.get(track.id) ?? 0));
    }
    trackPillsBox.replaceChildren(...buttons);
  }

  function renderTagPills(terms: string[], now: number) {
    if (!payload) return;
    const state = currentFilterState();
    const counts = new Map<string, number>();
    for (const comp of payload.competitions) {
      if (!matchesCompetitionFilters(comp, state, terms, profile, trackLabels, tagLabels, now, { skipTag: true })) continue;
      for (const tag of comp.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }

    const buttons = payload.tags.map((tag) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `category-chip comp-tag-filter tag-tone-${tag.id}`;
      btn.dataset.tag = tag.id;
      const pressed = selectedTag === tag.id;
      btn.setAttribute('aria-pressed', String(pressed));
      const count = counts.get(tag.id) ?? 0;
      if (!pressed && count === 0) btn.classList.add('is-empty');

      const labelSpan = document.createElement('span');
      labelSpan.textContent = tag.label;
      const countSpan = document.createElement('span');
      countSpan.className = 'chip-count';
      countSpan.textContent = String(count);

      btn.append(labelSpan, countSpan);
      btn.addEventListener('click', () => {
        selectedTag = selectedTag === tag.id ? '' : tag.id;
        applyFilters();
      });
      return btn;
    });

    tagPillsBox.replaceChildren(...buttons);
  }

  function renderActionToggles(terms: string[], now: number) {
    if (!payload) return;
    const state = currentFilterState();
    let swuCount = 0;
    let d30Count = 0;
    for (const comp of payload.competitions) {
      if (comp.swu_notices.length > 0 && matchesCompetitionFilters(comp, state, terms, profile, trackLabels, tagLabels, now, { skipSwu: true })) {
        swuCount += 1;
      }
      if (hasUpcomingDeadlineWithinDays(comp, 30, now) && matchesCompetitionFilters(comp, state, terms, profile, trackLabels, tagLabels, now, { skip30d: true })) {
        d30Count += 1;
      }
    }
    swuOnlyCount.textContent = String(swuCount);
    swuOnlyBtn.setAttribute('aria-pressed', String(hasSwuOnly));
    kpiSwuBtn.setAttribute('aria-pressed', String(hasSwuOnly));

    deadline30dCount.textContent = String(d30Count);
    deadline30dBtn.setAttribute('aria-pressed', String(deadlineWithin30d));
    kpi30dBtn.setAttribute('aria-pressed', String(deadlineWithin30d));
  }

  function renderActiveFilters(rawQuery: string) {
    const chips: { label: string; clear: () => void }[] = [];
    if (selectedTrack !== 'all') {
      chips.push({ label: `赛道: ${trackLabels.get(selectedTrack) || selectedTrack}`, clear: () => { selectedTrack = 'all'; } });
    }
    if (selectedTag) {
      chips.push({ label: `标签: ${tagLabels.get(selectedTag) || selectedTag}`, clear: () => { selectedTag = ''; } });
    }
    if (selectedStatus !== 'all') {
      chips.push({ label: `状态: ${STATUS_LABELS[selectedStatus]}`, clear: () => selectStatus('all') });
    }
    if (hasSwuOnly) {
      chips.push({ label: '仅看有西大通知', clear: () => { hasSwuOnly = false; } });
    }
    if (deadlineWithin30d) {
      chips.push({ label: '30天内截止', clear: () => { deadlineWithin30d = false; } });
    }
    if (relatedOnly) {
      chips.push({ label: '仅看与我相关', clear: () => { relatedOnly = false; } });
    }
    if (viewMode === 'calendar' && scheduleFilter !== 'all') {
      chips.push({ label: scheduleFilter === 'event' ? '仅比赛' : '仅截止', clear: () => selectSchedule('all') });
    }
    if (rawQuery) {
      chips.push({ label: `关键词: "${rawQuery}"`, clear: () => { searchInput.value = ''; } });
    }

    const hasAny = chips.length > 0;
    activeFiltersBar.hidden = !hasAny;
    clearFiltersBtn.hidden = !hasAny;
    if (!hasAny) {
      activeChips.replaceChildren();
      return;
    }

    const nodes = chips.map(({ label, clear }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'active-chip';
      btn.setAttribute('aria-label', `移除筛选：${label}`);

      const textSpan = document.createElement('span');
      textSpan.textContent = label;
      const closeSpan = document.createElement('span');
      closeSpan.className = 'chip-remove';
      closeSpan.setAttribute('aria-hidden', 'true');
      closeSpan.textContent = '×';

      btn.append(textSpan, closeSpan);
      btn.addEventListener('click', () => {
        clear();
        applyFilters();
      });
      return btn;
    });
    activeChips.replaceChildren(...nodes);
  }

  function createSwuNoticeRow(notice: SwuLinkedNotice, now: number): HTMLLIElement {
    const li = document.createElement('li');
    li.className = notice.campus_only ? 'comp-swu-item is-campus-only' : 'comp-swu-item';

    const top = document.createElement('div');
    top.className = 'comp-swu-item-head';

    const link = document.createElement('a');
    link.className = 'comp-swu-link';
    link.href = notice.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    if (notice.campus_only) {
      link.append(createLockIcon(), ' ');
    }
    const titleSpan = document.createElement('span');
    titleSpan.textContent = notice.title;
    const arrow = document.createElement('span');
    arrow.className = 'ext-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = ' ↗';
    link.append(titleSpan, arrow);
    top.append(link);

    const meta = document.createElement('div');
    meta.className = 'comp-swu-meta';

    const src = document.createElement('span');
    src.className = 'notice-tag source-school';
    src.textContent = notice.source_name;
    meta.append(src);

    if (notice.published_at) {
      const pub = document.createElement('span');
      pub.className = 'comp-swu-date';
      pub.textContent = notice.published_at;
      meta.append(pub);
    }

    if (notice.campus_only) {
      const locked = document.createElement('span');
      locked.className = 'notice-tag campus-tag';
      const lockedText = document.createElement('span');
      lockedText.textContent = '校内限定 · 需校园网/VPN查看原文';
      locked.append(createLockIcon(), lockedText);
      meta.append(locked);
      li.append(top, meta);
      return li;
    }

    const kind = document.createElement('span');
    kind.className = `notice-tag kind-tag kind-${notice.notice_kind}`;
    kind.textContent = KIND_LABELS[notice.notice_kind];
    meta.append(kind);

    if (notice.deadline && Number.isFinite(deadlineTime(notice.deadline))) {
      const dlInfo = formatDeadlineCountdown(notice.deadline, now);
      const dlTag = document.createElement('span');
      dlTag.className = 'notice-tag notice-deadline';
      if (dlInfo.urgent) dlTag.classList.add('deadline-urgent');
      if (dlInfo.expired) dlTag.classList.add('deadline-expired');
      dlTag.textContent = `截止 ${notice.deadline} · ${dlInfo.countdown}`;
      meta.append(dlTag);
    }

    li.append(top, meta);

    if (notice.summary) {
      const summary = document.createElement('p');
      summary.className = 'comp-swu-summary';
      summary.textContent = notice.summary;
      li.append(summary);
    }

    return li;
  }

  function createSchedulePill(
    label: string,
    dateText: string,
    detail: string,
    tone: 'urgent' | 'swu' | 'official' | 'event' | 'seasonal' | 'expired',
  ): HTMLDivElement {
    const pill = document.createElement('div');
    pill.className = `comp-schedule-pill is-${tone}`;

    const k = document.createElement('span');
    k.className = 'comp-sched-k';
    k.textContent = label;

    const v = document.createElement('strong');
    v.className = 'comp-sched-v';
    v.textContent = dateText;

    pill.append(k, v);
    if (detail) {
      const d = document.createElement('span');
      d.className = 'comp-sched-d';
      d.textContent = detail;
      pill.append(d);
    }
    return pill;
  }

  function createCompetitionCard(comp: CompetitionItem, now: number): HTMLElement {
    const card = document.createElement('article');
    card.className = `comp-card status-${comp.status}`;
    card.setAttribute('role', 'listitem');

    const profileMatch = hasProfile(profile) ? matchCompetitionProfile(comp, profile) : undefined;
    if (profileMatch && profileMatch.level === 'low') {
      card.classList.add('is-match-low');
    }

    // Header badges row
    const topRow = document.createElement('div');
    topRow.className = 'comp-card-top';

    const statusBadge = document.createElement('span');
    statusBadge.className = `comp-status-badge is-${comp.status}`;
    statusBadge.textContent = STATUS_LABELS[comp.status];
    topRow.append(statusBadge);

    if (comp.short_name) {
      const shortBadge = document.createElement('span');
      shortBadge.className = 'comp-short-badge';
      shortBadge.textContent = comp.short_name;
      topRow.append(shortBadge);
    }

    const trackBtn = document.createElement('button');
    trackBtn.type = 'button';
    trackBtn.className = 'notice-tag category-tag';
    trackBtn.textContent = trackLabels.get(comp.track) || comp.track;
    trackBtn.setAttribute('aria-label', `按赛道筛选：${trackBtn.textContent}`);
    trackBtn.addEventListener('click', () => {
      selectedTrack = comp.track;
      applyFilters();
    });
    topRow.append(trackBtn);

    if (profileMatch && profileMatch.reason) {
      const matchTag = document.createElement('span');
      const levelClass = profileMatch.level === 'high'
        ? 'match-high'
        : profileMatch.level === 'medium'
          ? 'match-medium'
          : 'match-low';
      const prefix = profileMatch.level === 'high'
        ? '高度匹配'
        : profileMatch.level === 'medium'
          ? '适合你'
          : '对象参考';
      matchTag.className = `notice-tag ${levelClass}`;
      matchTag.textContent = `${prefix} · ${profileMatch.reason}`;
      topRow.append(matchTag);
    }

    card.append(topRow);

    // Title
    const heading = document.createElement('h3');
    heading.className = 'comp-card-title';
    const titleLink = document.createElement('a');
    titleLink.href = comp.official_url;
    titleLink.target = '_blank';
    titleLink.rel = 'noopener noreferrer';
    titleLink.textContent = comp.name;
    const arrow = document.createElement('span');
    arrow.className = 'ext-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = ' ↗';
    titleLink.append(arrow);
    heading.append(titleLink);
    card.append(heading);

    // Recognition tags row
    if (comp.tags.length > 0) {
      const tagRow = document.createElement('div');
      tagRow.className = 'comp-card-tags';
      for (const tagId of comp.tags) {
        const tagBtn = document.createElement('button');
        tagBtn.type = 'button';
        tagBtn.className = `comp-rec-tag tag-tone-${tagId}`;
        tagBtn.textContent = tagLabels.get(tagId) || tagId;
        tagBtn.setAttribute('aria-label', `按标签筛选：${tagBtn.textContent}`);
        tagBtn.addEventListener('click', () => {
          selectedTag = selectedTag === tagId ? '' : tagId;
          applyFilters();
        });
        tagRow.append(tagBtn);
      }
      card.append(tagRow);
    }

    // Schedule strip
    const scheduleStrip = document.createElement('div');
    scheduleStrip.className = 'comp-schedule-strip';
    let hasSchedulePill = false;

    if (comp.swu_deadline && Number.isFinite(deadlineTime(comp.swu_deadline))) {
      const info = formatDeadlineCountdown(comp.swu_deadline, now);
      const tone = info.expired ? 'expired' : info.urgent ? 'urgent' : 'swu';
      scheduleStrip.append(createSchedulePill('西大校内截止', comp.swu_deadline, info.countdown, tone));
      hasSchedulePill = true;
    }

    if (comp.registration_deadline && Number.isFinite(deadlineTime(comp.registration_deadline))) {
      const info = formatDeadlineCountdown(comp.registration_deadline, now);
      const tone = info.expired ? 'expired' : info.urgent ? 'urgent' : 'official';
      scheduleStrip.append(createSchedulePill('官网报名截止', comp.registration_deadline, info.countdown, tone));
      hasSchedulePill = true;
    }

    if (comp.competition_date && Number.isFinite(eventTime(comp.competition_date))) {
      const timing = formatEventTiming(comp.competition_date, now);
      scheduleStrip.append(createSchedulePill('比赛时间', comp.competition_date, timing, 'event'));
      hasSchedulePill = true;
    }

    if (comp.swu_event_date && comp.swu_event_date !== comp.competition_date && Number.isFinite(eventTime(comp.swu_event_date))) {
      const timing = formatEventTiming(comp.swu_event_date, now);
      scheduleStrip.append(createSchedulePill('校内选拔/培训', comp.swu_event_date, timing, 'event'));
      hasSchedulePill = true;
    }

    if (!hasSchedulePill) {
      const seasonalText = formatTypicalMonths(comp.typical_months);
      scheduleStrip.append(createSchedulePill('常规赛期', seasonalText, comp.season_label || '', 'seasonal'));
    } else if (comp.season_label) {
      const seasonChip = document.createElement('span');
      seasonChip.className = 'comp-season-tag';
      seasonChip.textContent = comp.season_label;
      scheduleStrip.append(seasonChip);
    }

    card.append(scheduleStrip);

    // Summary & optional live note
    if (comp.summary) {
      const summary = document.createElement('p');
      summary.className = 'comp-card-summary';
      summary.textContent = comp.summary;
      card.append(summary);
    }
    if (comp.summary_note) {
      const note = document.createElement('p');
      note.className = 'comp-card-note';
      const noteBadge = document.createElement('span');
      noteBadge.className = 'ai-badge';
      noteBadge.textContent = '赛程动态';
      const noteText = document.createElement('span');
      noteText.textContent = comp.summary_note;
      note.append(noteBadge, ' ', noteText);
      card.append(note);
    }

    // Linked SWU notices block
    if (comp.swu_notices.length > 0) {
      const swuBox = document.createElement('div');
      swuBox.className = 'comp-swu-box';

      const swuHead = document.createElement('div');
      swuHead.className = 'comp-swu-head';
      const swuTitle = document.createElement('strong');
      swuTitle.textContent = `西大校内动态（${comp.swu_notices.length} 条）`;
      swuHead.append(swuTitle);
      swuBox.append(swuHead);

      const visibleCount = 2;
      const initialList = document.createElement('ul');
      initialList.className = 'comp-swu-list';
      for (const n of comp.swu_notices.slice(0, visibleCount)) {
        initialList.append(createSwuNoticeRow(n, now));
      }
      swuBox.append(initialList);

      if (comp.swu_notices.length > visibleCount) {
        const moreDetails = document.createElement('details');
        moreDetails.className = 'comp-swu-more';
        const moreSummary = document.createElement('summary');
        moreSummary.textContent = `展开其余 ${comp.swu_notices.length - visibleCount} 条校内通知`;
        const extraList = document.createElement('ul');
        extraList.className = 'comp-swu-list';
        for (const n of comp.swu_notices.slice(visibleCount)) {
          extraList.append(createSwuNoticeRow(n, now));
        }
        moreDetails.append(moreSummary, extraList);
        swuBox.append(moreDetails);
      }

      card.append(swuBox);
    }

    // Meta + CTA footer
    const footer = document.createElement('div');
    footer.className = 'comp-card-footer';

    const metaList = document.createElement('div');
    metaList.className = 'comp-card-meta';

    const addMeta = (label: string, value: string) => {
      const item = document.createElement('span');
      item.className = 'comp-meta-item';
      const k = document.createElement('span');
      k.className = 'comp-meta-k';
      k.textContent = label;
      const v = document.createElement('span');
      v.textContent = value;
      item.append(k, v);
      metaList.append(item);
    };

    addMeta('主办：', comp.organizer);
    if (comp.team_size) addMeta('形式：', comp.team_size);
    if (comp.audiences.length > 0) {
      addMeta('对象：', comp.audiences.map((a) => AUDIENCE_LABELS[a]).join(' / '));
    }

    const confSpan = document.createElement('span');
    confSpan.className = `comp-confidence is-${comp.confidence}`;
    confSpan.textContent = CONFIDENCE_LABELS[comp.confidence];
    if (comp.official_checked_at) {
      const checkedTs = Date.parse(comp.official_checked_at);
      if (Number.isFinite(checkedTs)) {
        confSpan.title = `最近核验：${updateFormat.format(checkedTs)}（北京时间）`;
      }
    }
    metaList.append(confSpan);

    const actions = document.createElement('div');
    actions.className = 'comp-card-actions';

    if (comp.source_url && comp.source_url !== comp.official_url) {
      const srcLink = document.createElement('a');
      srcLink.className = 'comp-source-link';
      srcLink.href = comp.source_url;
      srcLink.target = '_blank';
      srcLink.rel = 'noopener noreferrer';
      srcLink.textContent = '赛程来源 ↗';
      actions.append(srcLink);
    }

    const cta = document.createElement('a');
    cta.className = 'comp-official-cta';
    cta.href = comp.official_url;
    cta.target = '_blank';
    cta.rel = 'noopener noreferrer';
    cta.textContent = '赛事官网 ↗';
    actions.append(cta);

    footer.append(metaList, actions);
    card.append(footer);

    return card;
  }

  function createCampusExtraRow(extra: CampusExtraNotice, now: number): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'notice';

    // Date card matching homepage
    const match = extra.published_at?.match(/^(\d{4})-(\d{2}-\d{2})/);
    const dateCard = document.createElement(extra.published_at ? 'time' : 'div');
    dateCard.className = extra.published_at ? 'notice-date-card' : 'notice-date-card is-missing';
    if (extra.published_at && dateCard instanceof HTMLTimeElement) {
      dateCard.dateTime = extra.published_at;
    }
    if (match) {
      const md = document.createElement('span');
      md.className = 'date-md';
      md.textContent = match[2];
      const yr = document.createElement('span');
      yr.className = 'date-year';
      yr.textContent = match[1];
      dateCard.append(md, yr);
    } else {
      const missing = document.createElement('span');
      missing.className = 'notice-date-missing';
      missing.textContent = extra.published_at ? extra.published_at.slice(0, 10) : '日期未标';
      dateCard.append(missing);
    }

    const body = document.createElement('div');
    body.className = 'notice-body';

    const title = document.createElement('h3');
    title.className = 'notice-title';
    const link = document.createElement('a');
    link.href = extra.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = extra.title;
    const arrow = document.createElement('span');
    arrow.className = 'ext-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = ' ↗';
    link.append(arrow);
    title.append(link);
    body.append(title);

    if (extra.summary) {
      const summary = document.createElement('p');
      summary.className = 'notice-summary';
      summary.textContent = extra.summary;
      body.append(summary);
    }

    const meta = document.createElement('div');
    meta.className = 'notice-meta';

    const sourceTag = document.createElement('span');
    sourceTag.className = `notice-tag ${extra.source_type === 'college' ? 'source-college' : 'source-school'}`;
    sourceTag.textContent = extra.source_name;
    meta.append(sourceTag);

    const kindTag = document.createElement('span');
    kindTag.className = `notice-tag kind-tag kind-${extra.notice_kind}`;
    kindTag.textContent = KIND_LABELS[extra.notice_kind];
    meta.append(kindTag);

    if (extra.deadline && Number.isFinite(deadlineTime(extra.deadline))) {
      const info = formatDeadlineCountdown(extra.deadline, now);
      const dl = document.createElement('span');
      dl.className = 'notice-tag notice-deadline';
      if (info.urgent) dl.classList.add('deadline-urgent');
      if (info.expired) dl.classList.add('deadline-expired');
      dl.textContent = `截止 ${extra.deadline} · ${info.countdown}`;
      meta.append(dl);
    }

    if (extra.event_date && Number.isFinite(eventTime(extra.event_date))) {
      const timing = formatEventTiming(extra.event_date, now);
      const ev = document.createElement('span');
      ev.className = 'notice-tag notice-activity';
      ev.textContent = `比赛/答辩 ${extra.event_date}${timing ? ' · ' + timing : ''}`;
      meta.append(ev);
    }

    body.append(meta);
    li.append(dateCard, body);
    return li;
  }

  function renderCampusExtras(terms: string[], now: number) {
    if (!payload) return;
    const extras = terms.length > 0
      ? payload.campus_extras.filter((item) => {
          const hay = [item.title, item.source_name, item.college || '', item.summary || ''].join(' ').toLowerCase();
          return terms.every((t) => hay.includes(t));
        })
      : payload.campus_extras;

    campusExtrasCount.textContent = `${extras.length} 项`;
    campusExtrasEmpty.hidden = extras.length > 0;
    campusExtrasList.hidden = extras.length === 0;
    campusExtrasList.replaceChildren(...extras.map((item) => createCampusExtraRow(item, now)));
  }

  function selectCalDay(ymd: string, opts: { scrollToAgenda?: boolean } = {}) {
    const targetYm = ymd.slice(0, 7);
    if (parseYm(targetYm) && targetYm !== calendarMonth) {
      calendarMonth = targetYm;
    }
    selectedCalDate = ymd;
    applyFilters();
    if (opts.scrollToAgenda) {
      calDayDetail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function renderCalendar(events: CompetitionCalendarEvent[], now: number) {
    const shToday = getShanghaiParts(now);
    const todayYmd = shToday.ymd;
    const todayYm = shToday.ym;

    if (!parseYm(calendarMonth)) {
      calendarMonth = todayYm;
    }

    const eventsByDate = new Map<string, CompetitionCalendarEvent[]>();
    for (const ev of events) {
      const bucket = eventsByDate.get(ev.dateKey);
      if (bucket) bucket.push(ev);
      else eventsByDate.set(ev.dateKey, [ev]);
    }
    for (const list of eventsByDate.values()) {
      list.sort((a, b) => (a.sortMinutes - b.sortMinutes) || a.title.localeCompare(b.title, 'zh-CN'));
    }

    const monthEventDates = [...eventsByDate.keys()]
      .filter((dk) => dk.startsWith(`${calendarMonth}-`))
      .sort();
    const monthEvents = monthEventDates.flatMap((dk) => eventsByDate.get(dk) ?? []);
    const monthTodo = monthEvents.filter((ev) => calEventStatus(ev, now, todayYmd) !== 'expired').length;

    if (!selectedCalDate || !selectedCalDate.startsWith(`${calendarMonth}-`)) {
      if (todayYmd.startsWith(`${calendarMonth}-`)) {
        selectedCalDate = monthEventDates.includes(todayYmd)
          ? todayYmd
          : monthEventDates.find((d) => d >= todayYmd) ?? todayYmd;
      } else {
        selectedCalDate = monthEventDates[0] ?? `${calendarMonth}-01`;
      }
    }

    calMonthTitle.textContent = formatMonthHeading(calendarMonth);
    calMonthSummary.textContent = monthEvents.length
      ? `本月 ${scheduleCounts(monthEvents)} · ${monthTodo} 项待办`
      : '本月 0 项日程';
    calToday.classList.toggle('is-current', calendarMonth === todayYm && selectedCalDate === todayYmd);

    // Grid
    const parsed = parseYm(calendarMonth) ?? parseYm(todayYm)!;
    const { year, month } = parsed;
    const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    const leadingDays = (firstDow + 6) % 7;
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const totalCells = Math.ceil((leadingDays + daysInMonth) / 7) * 7;

    const weekRows: HTMLDivElement[] = [];
    for (let rowStart = 0; rowStart < totalCells; rowStart += 7) {
      const weekRow = document.createElement('div');
      weekRow.className = 'cal-week-row';
      weekRow.setAttribute('role', 'row');

      for (let col = 0; col < 7; col += 1) {
        const cellDate = new Date(Date.UTC(year, month - 1, 1 - leadingDays + rowStart + col));
        const ymd = formatUtcYmd(cellDate);
        const inMonth = cellDate.getUTCFullYear() === year && cellDate.getUTCMonth() + 1 === month;
        const isWeekend = col >= 5;
        const isToday = ymd === todayYmd;
        const isSelected = ymd === selectedCalDate;
        const dayEvents = eventsByDate.get(ymd) ?? [];

        const cell = document.createElement('div');
        cell.className = 'cal-cell';
        cell.setAttribute('role', 'gridcell');
        if (!inMonth) cell.classList.add('is-outside');
        if (isWeekend) cell.classList.add('is-weekend');
        if (isToday) cell.classList.add('is-today');
        if (isSelected) cell.classList.add('is-selected');
        if (dayEvents.length > 0) cell.classList.add('has-events');

        const head = document.createElement('div');
        head.className = 'cal-cell-head';

        const dayBtn = document.createElement('button');
        dayBtn.type = 'button';
        dayBtn.className = 'cal-day-btn';
        dayBtn.setAttribute('aria-pressed', String(isSelected));
        dayBtn.setAttribute(
          'aria-label',
          `${cellDate.getUTCFullYear()}年${cellDate.getUTCMonth() + 1}月${cellDate.getUTCDate()}日，${scheduleCounts(dayEvents)}`,
        );

        const numSpan = document.createElement('span');
        numSpan.className = 'cal-day-num';
        numSpan.textContent = String(cellDate.getUTCDate());
        dayBtn.append(numSpan);

        if (isToday) {
          const todayBadge = document.createElement('span');
          todayBadge.className = 'cal-today-badge';
          todayBadge.textContent = '今';
          dayBtn.append(todayBadge);
        }

        dayBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          selectCalDay(ymd, { scrollToAgenda: window.innerWidth <= 680 && dayEvents.length > 0 });
        });
        head.append(dayBtn);

        if (dayEvents.length > 0) {
          let worst: 'urgent' | 'upcoming' | 'expired' = 'expired';
          const deadlines = dayEvents.filter((e) => e.track === 'deadline');
          for (const ev of deadlines) {
            const st = calEventStatus(ev, now, todayYmd);
            if (st === 'urgent') {
              worst = 'urgent';
              break;
            }
            if (st === 'upcoming') worst = 'upcoming';
          }
          const mobileMeta = document.createElement('span');
          mobileMeta.className = 'cal-mobile-meta';
          const dots = [
            ...(deadlines.length ? [worst] : []),
            ...(deadlines.length < dayEvents.length ? ['activity'] : []),
          ];
          for (const d of dots) {
            const dot = document.createElement('span');
            dot.className = `cal-mobile-dot is-${d}`;
            dot.setAttribute('aria-hidden', 'true');
            mobileMeta.append(dot);
          }
          const cnt = document.createElement('span');
          cnt.className = 'cal-mobile-count';
          cnt.textContent = `${dayEvents.length}项`;
          mobileMeta.append(cnt);
          head.append(mobileMeta);
        }
        cell.append(head);

        if (dayEvents.length > 0) {
          const box = document.createElement('div');
          box.className = 'cal-cell-events';
          for (const ev of dayEvents.slice(0, 3)) {
            const st = calEventStatus(ev, now, todayYmd);
            const chip = document.createElement('button');
            chip.type = 'button';
            const isEvent = ev.track === 'event';
            chip.className = `cal-event-chip is-${isEvent ? 'activity' : st}`;
            chip.title = `${ev.badgeLabel} ${ev.timeText ? ev.timeText + ' ' : ''}${ev.title}`;

            const lbl = document.createElement('span');
            lbl.className = 'cal-track-label';
            lbl.textContent = ev.badgeLabel;
            chip.append(lbl);

            const titleSpan = document.createElement('span');
            titleSpan.className = 'cal-chip-title';
            titleSpan.textContent = ev.shortTitle;
            chip.append(titleSpan);

            chip.addEventListener('click', (event) => {
              event.stopPropagation();
              selectCalDay(ymd, { scrollToAgenda: true });
            });
            box.append(chip);
          }
          if (dayEvents.length > 3) {
            const moreBtn = document.createElement('button');
            moreBtn.type = 'button';
            moreBtn.className = 'cal-more-btn';
            moreBtn.textContent = `+${dayEvents.length - 3} 项`;
            moreBtn.addEventListener('click', (event) => {
              event.stopPropagation();
              selectCalDay(ymd, { scrollToAgenda: true });
            });
            box.append(moreBtn);
          }
          cell.append(box);
        }

        cell.addEventListener('click', () => {
          selectCalDay(ymd, { scrollToAgenda: window.innerWidth <= 680 && dayEvents.length > 0 });
        });
        weekRow.append(cell);
      }
      weekRows.push(weekRow);
    }
    calGrid.replaceChildren(...weekRows);

    // Day Detail
    const selLabel = formatDateLabel(selectedCalDate, todayYmd);
    const selEvents = eventsByDate.get(selectedCalDate) ?? [];

    const detailHead = document.createElement('div');
    detailHead.className = 'cal-detail-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'cal-detail-title-wrap';
    const detailHeading = document.createElement('h4');
    detailHeading.className = 'cal-detail-title';
    detailHeading.textContent = selLabel.fullText;
    const relBadge = document.createElement('span');
    relBadge.className = `cal-rel-badge ${selLabel.relClass}`;
    relBadge.textContent = selLabel.rel;
    titleWrap.append(detailHeading, relBadge);

    const countBadge = document.createElement('span');
    countBadge.className = 'cal-detail-count';
    countBadge.textContent = scheduleCounts(selEvents);
    detailHead.append(titleWrap, countBadge);

    if (selEvents.length === 0) {
      const emptyBox = document.createElement('div');
      emptyBox.className = 'cal-empty-box';
      const emptyP = document.createElement('p');
      emptyP.className = 'cal-empty-day';
      emptyP.textContent = '当天暂无竞赛日程';
      emptyBox.append(emptyP);
      calDayDetail.replaceChildren(detailHead, emptyBox);
    } else {
      const ul = document.createElement('ul');
      ul.className = 'cal-month-items';
      for (const ev of selEvents) {
        ul.append(createCalendarAgendaItem(ev, now, todayYmd));
      }
      calDayDetail.replaceChildren(detailHead, ul);
    }

    // Month chronological list
    const mHead = document.createElement('div');
    mHead.className = 'cal-month-list-head';
    const mTitle = document.createElement('h4');
    mTitle.textContent = `${formatMonthHeading(calendarMonth)} 竞赛日程清单`;
    const mCount = document.createElement('span');
    mCount.className = 'cal-detail-count';
    mCount.textContent = `共 ${monthEvents.length} 项`;
    mHead.append(mTitle, mCount);

    if (monthEvents.length === 0) {
      const emptyBox = document.createElement('div');
      emptyBox.className = 'cal-empty-box';
      const emptyP = document.createElement('p');
      emptyP.className = 'cal-empty-day';
      emptyP.textContent = '本月暂无符合筛选条件的竞赛日程';
      emptyBox.append(emptyP);

      const nearestFuture = events.filter((ev) => ev.ts > now).sort((a, b) => a.ts - b.ts)[0];
      const fallback = [...events].sort((a, b) => b.ts - a.ts)[0];
      const target = nearestFuture ?? fallback;
      if (target && target.monthKey !== calendarMonth) {
        const targetCount = events.filter((ev) => ev.monthKey === target.monthKey).length;
        const jumpBtn = document.createElement('button');
        jumpBtn.type = 'button';
        jumpBtn.className = 'cal-jump-btn';
        jumpBtn.textContent = `跳转到 ${formatMonthHeading(target.monthKey)}（${targetCount} 项） →`;
        jumpBtn.addEventListener('click', () => {
          calendarMonth = target.monthKey;
          selectedCalDate = '';
          applyFilters();
        });
        emptyBox.append(jumpBtn);
      }
      calMonthList.replaceChildren(mHead, emptyBox);
      return;
    }

    const groupsWrap = document.createElement('div');
    groupsWrap.className = 'cal-month-groups';

    for (const dateKey of monthEventDates) {
      const dayEvents = eventsByDate.get(dateKey) ?? [];
      if (dayEvents.length === 0) continue;
      const dLabel = formatDateLabel(dateKey, todayYmd);

      const group = document.createElement('div');
      group.className = 'cal-month-group';
      if (dateKey === selectedCalDate) group.classList.add('is-selected');

      const gHead = document.createElement('button');
      gHead.type = 'button';
      gHead.className = 'cal-month-group-head';
      gHead.addEventListener('click', () => selectCalDay(dateKey, { scrollToAgenda: true }));

      const gDate = document.createElement('span');
      gDate.className = 'cal-group-date';
      gDate.textContent = `${dLabel.text} · ${dLabel.rel}`;
      const gPill = document.createElement('span');
      gPill.className = `cal-group-pill ${dLabel.relClass}`;
      gPill.textContent = `${dayEvents.length} 项`;
      gHead.append(gDate, gPill);

      const ul = document.createElement('ul');
      ul.className = 'cal-month-items';
      for (const ev of dayEvents) {
        ul.append(createCalendarAgendaItem(ev, now, todayYmd));
      }
      group.append(gHead, ul);
      groupsWrap.append(group);
    }

    calMonthList.replaceChildren(mHead, groupsWrap);
  }

  function createCalendarAgendaItem(ev: CompetitionCalendarEvent, now: number, todayYmd: string): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'cal-month-item';
    const st = calEventStatus(ev, now, todayYmd);

    const timeBadge = document.createElement('span');
    timeBadge.className = `cal-item-time is-${ev.track === 'event' ? 'activity' : st}`;
    timeBadge.textContent = `${ev.badgeLabel}${ev.timeText ? ' ' + ev.timeText : ''}`;

    const main = document.createElement('div');
    main.className = 'cal-item-main';

    const link = document.createElement('a');
    link.className = 'cal-item-link';
    link.href = ev.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = ev.title;
    const arrow = document.createElement('span');
    arrow.className = 'ext-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = ' ↗';
    link.append(arrow);

    const meta = document.createElement('div');
    meta.className = 'cal-item-meta';

    if (ev.competition) {
      const trackTag = document.createElement('span');
      trackTag.className = 'notice-tag';
      trackTag.textContent = trackLabels.get(ev.competition.track) || ev.competition.track;
      meta.append(trackTag);

      const orgTag = document.createElement('span');
      orgTag.className = 'notice-tag';
      orgTag.textContent = ev.competition.organizer;
      meta.append(orgTag);
    } else if (ev.extra) {
      const srcTag = document.createElement('span');
      srcTag.className = 'notice-tag source-college';
      srcTag.textContent = ev.extra.source_name;
      meta.append(srcTag);
    }

    main.append(link, meta);
    li.append(timeBadge, main);
    return li;
  }

  function syncUrl() {
    const params = new URLSearchParams();
    const q = searchInput.value.trim();
    if (q) params.set('q', q);
    if (selectedTrack !== 'all') params.set('track', selectedTrack);
    if (selectedTag) params.set('tag', selectedTag);
    if (selectedStatus !== 'all') params.set('status', selectedStatus);
    if (sortMode !== 'deadline') params.set('sort', sortMode);
    if (hasSwuOnly) params.set('swu', '1');
    if (deadlineWithin30d) params.set('d30', '1');
    if (relatedOnly) params.set('related', '1');
    if (viewMode === 'calendar') {
      params.set('view', 'calendar');
      if (scheduleFilter !== 'all') params.set('schedule', scheduleFilter);
      if (parseYm(calendarMonth)) params.set('month', calendarMonth);
    }

    const qs = params.toString();
    const nextUrl = window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash;
    const currentUrl = window.location.pathname + window.location.search + window.location.hash;
    if (nextUrl !== currentUrl) {
      try {
        history.replaceState(null, '', nextUrl);
      } catch {}
    }
  }

  function initStateFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const q = params.get('q');
    if (q) searchInput.value = q;
    const track = params.get('track');
    if (track) selectedTrack = track;
    const tag = params.get('tag');
    if (tag) selectedTag = tag;
    const status = params.get('status');
    if (status) selectStatus(status);
    const sort = params.get('sort');
    if (sort) selectSort(sort);
    if (params.get('swu') === '1') hasSwuOnly = true;
    if (params.get('d30') === '1') deadlineWithin30d = true;
    if (params.get('related') === '1' && hasProfile(profile)) relatedOnly = true;
    const sched = params.get('schedule');
    if (sched) selectSchedule(sched);
    const month = params.get('month');
    if (month && parseYm(month)) calendarMonth = month;
    const view = params.get('view');
    selectView(view === 'calendar' ? 'calendar' : 'list');
    updateSearchUi();
  }

  function applyFilters() {
    updateSearchUi();
    if (loading || !payload) return;

    const now = Date.now();
    const rawQuery = searchInput.value.trim();
    const terms = rawQuery ? rawQuery.toLowerCase().split(/\s+/) : [];
    const state = currentFilterState();

    renderProfileBanner(terms, now);
    renderTrackPills(terms, now);
    renderTagPills(terms, now);
    renderActionToggles(terms, now);
    renderActiveFilters(rawQuery);

    const matched = payload.competitions.filter((comp) =>
      matchesCompetitionFilters(comp, state, terms, profile, trackLabels, tagLabels, now),
    );
    const sorted = sortCompetitions(matched, sortMode, now, {
      preferRelated,
      profile,
      catalogOrder,
    });

    const includeExtrasInCalendar = selectedTrack === 'all' && !selectedTag && !relatedOnly && !hasSwuOnly;
    const filteredExtras = includeExtrasInCalendar
      ? payload.campus_extras.filter((extra) => {
          if (terms.length === 0) return true;
          const hay = [extra.title, extra.source_name, extra.college || '', extra.summary || ''].join(' ').toLowerCase();
          return terms.every((t) => hay.includes(t));
        })
      : [];

    const calEvents = extractCompetitionCalendarEvents(sorted, filteredExtras, scheduleFilter);
    calViewCount.textContent = String(calEvents.length);

    if (viewMode === 'calendar') {
      resultsHeading.textContent = '竞赛月历';
      listMessage.textContent = calEvents.length
        ? `共 ${calEvents.length} 项竞赛日程`
        : '当前筛选下暂无明确日期的竞赛日程';
      compListEl.hidden = true;
      compListEl.replaceChildren();
      calPanel.hidden = false;
      renderCalendar(calEvents, now);
    } else {
      resultsHeading.textContent = '权威竞赛目录';
      listMessage.textContent = sorted.length
        ? `共 ${sorted.length} 项赛事`
        : '没有符合筛选条件的学科竞赛，可尝试放宽条件或查看下方校内特色竞赛。';
      calPanel.hidden = true;
      compListEl.hidden = false;
      if (sorted.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'comp-empty-note';
        empty.textContent = '当前筛选下暂无匹配赛事。';
        compListEl.replaceChildren(empty);
      } else {
        compListEl.replaceChildren(...sorted.map((comp) => createCompetitionCard(comp, now)));
      }
    }

    renderCampusExtras(terms, now);
    syncUrl();
  }

  async function refresh() {
    loading = true;
    retryBtn.hidden = true;
    listMessage.textContent = '正在加载学科竞赛数据…';
    syncStatus.textContent = '';

    try {
      const result = await loadCompetitionsData();
      payload = result.payload;
      loading = false;

      trackLabels = new Map(payload.tracks.map((t) => [t.id, t.label]));
      tagLabels = new Map(payload.tags.map((t) => [t.id, t.label]));
      catalogOrder = new Map(payload.competitions.map((c, idx) => [c.id, idx]));

      disclaimerText.textContent = payload.disclaimer;
      kpiTotalVal.textContent = String(payload.stats.total_catalog);
      kpi30dVal.textContent = String(payload.stats.upcoming_deadlines_30d);
      kpiSwuVal.textContent = String(payload.stats.with_swu_notice);
      kpiExtrasVal.textContent = String(payload.stats.campus_extras);

      if (result.sample) {
        syncStatus.textContent = '本地示例数据';
      } else if (payload.generated_at) {
        const ts = Date.parse(payload.generated_at);
        if (Number.isFinite(ts)) {
          const timeEl = document.createElement('time');
          timeEl.dateTime = new Date(ts).toISOString();
          timeEl.textContent = `${updateFormat.format(ts)}（北京时间）`;
          syncStatus.replaceChildren('竞赛数据更新 ', timeEl);
        }
      }

      applyFilters();
    } catch {
      loading = false;
      listMessage.textContent = '竞赛数据加载失败，请稍后重试。';
      retryBtn.hidden = false;
    }
  }

  function resetAllFilters() {
    searchInput.value = '';
    selectedTrack = 'all';
    selectedTag = '';
    selectStatus('all');
    hasSwuOnly = false;
    deadlineWithin30d = false;
    relatedOnly = false;
    selectSchedule('all');
    applyFilters();
  }

  // Event listeners
  form.addEventListener('submit', (e) => e.preventDefault());
  searchInput.addEventListener('input', applyFilters);
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (searchInput.value) {
        searchInput.value = '';
        applyFilters();
      }
      searchInput.blur();
    }
  });
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    applyFilters();
    searchInput.focus();
  });

  for (const btn of statusButtons) {
    btn.addEventListener('click', () => {
      selectStatus(btn.dataset.status || 'all');
      applyFilters();
    });
  }

  for (const btn of sortButtons) {
    btn.addEventListener('click', () => {
      selectSort(btn.dataset.sort || 'deadline');
      applyFilters();
    });
  }

  for (const btn of viewButtons) {
    btn.addEventListener('click', () => {
      selectView(btn.dataset.view === 'calendar' ? 'calendar' : 'list');
      applyFilters();
    });
  }

  for (const btn of calScheduleButtons) {
    btn.addEventListener('click', () => {
      selectSchedule(btn.dataset.schedule || 'all');
      selectedCalDate = '';
      applyFilters();
    });
  }

  swuOnlyBtn.addEventListener('click', () => {
    hasSwuOnly = !hasSwuOnly;
    applyFilters();
  });

  deadline30dBtn.addEventListener('click', () => {
    deadlineWithin30d = !deadlineWithin30d;
    applyFilters();
  });

  preferRelatedBtn.addEventListener('click', () => {
    preferRelated = !preferRelated;
    applyFilters();
  });

  relatedOnlyBtn.addEventListener('click', () => {
    relatedOnly = !relatedOnly;
    applyFilters();
  });

  kpiTotalBtn.addEventListener('click', () => {
    resetAllFilters();
    selectView('list');
    applyFilters();
    boardSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  kpi30dBtn.addEventListener('click', () => {
    deadlineWithin30d = !deadlineWithin30d;
    if (deadlineWithin30d) {
      selectSort('deadline');
      if (viewMode !== 'list') selectView('list');
    }
    applyFilters();
    if (deadlineWithin30d) {
      boardSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  kpiSwuBtn.addEventListener('click', () => {
    hasSwuOnly = !hasSwuOnly;
    if (hasSwuOnly) {
      selectSort('swu');
      if (viewMode !== 'list') selectView('list');
    }
    applyFilters();
    if (hasSwuOnly) {
      boardSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  kpiExtrasBtn.addEventListener('click', () => {
    campusExtrasSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  heroCalBtn.addEventListener('click', () => {
    selectView('calendar');
    applyFilters();
    boardSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  if (headerCalBtn) {
    headerCalBtn.addEventListener('click', () => {
      if (viewMode === 'calendar') {
        selectView('list');
        applyFilters();
      } else {
        selectView('calendar');
        applyFilters();
        boardSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  }

  calPrev.addEventListener('click', () => {
    calendarMonth = shiftYm(calendarMonth, -1);
    selectedCalDate = '';
    applyFilters();
  });

  calNext.addEventListener('click', () => {
    calendarMonth = shiftYm(calendarMonth, 1);
    selectedCalDate = '';
    applyFilters();
  });

  calToday.addEventListener('click', () => {
    const today = getShanghaiParts(Date.now());
    calendarMonth = today.ym;
    selectedCalDate = today.ymd;
    applyFilters();
  });

  clearFiltersBtn.addEventListener('click', () => {
    resetAllFilters();
    if (window.matchMedia('(pointer: fine)').matches) searchInput.focus();
  });

  retryBtn.addEventListener('click', () => {
    void refresh();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const active = document.activeElement;
      const isEditable = active instanceof HTMLElement && (
        active.tagName === 'INPUT'
        || active.tagName === 'TEXTAREA'
        || active.tagName === 'SELECT'
        || active.isContentEditable
      );
      if (!isEditable) {
        event.preventDefault();
        searchInput.focus();
        searchInput.select();
      }
    }
  });

  window.addEventListener('storage', (event) => {
    if (event.key === PROFILE_STORAGE_KEY) {
      profile = loadBrowserProfile();
      if (!hasProfile(profile)) {
        preferRelated = false;
        relatedOnly = false;
      }
      applyFilters();
    }
  });

  initStateFromUrl();
  void refresh();
}

if (typeof document !== 'undefined' && document.querySelector('#competitions-board')) {
  initCompetitionsPage();
}
