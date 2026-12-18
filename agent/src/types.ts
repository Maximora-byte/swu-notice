import { z } from 'zod';
export type { UserProfile, NoticeMatch } from './profile.ts';

export const sourceType = z.enum(['school', 'college', 'wechat', 'campus']);
const optional = z.string().nullish();
const timestamp = z.iso.datetime({ offset: true });
const safeHttpUrl = z.httpUrl().refine((raw) => {
  try {
    const url = new URL(raw);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}, 'Invalid URL');

export function sanitizeCampusOnlyUrl(rawUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return;
  }
  if (!/(^|\.)swu\.edu\.cn$/i.test(url.hostname) || url.username || url.password) return;
  url.hash = '';
  if (!url.pathname.toLowerCase().endsWith('.jsp')) url.search = '';
  for (const [key, value] of [...url.searchParams]) {
    if (key === 'urltype' && value === 'news.NewsContentUrl') continue;
    if (/^(wbtreeid2?|wbnewsid2?|wbcontentid)$/.test(key) && /^\d{1,20}$/.test(value)) continue;
    url.searchParams.delete(key, value);
  }
  return url.href;
}

export const audienceProfileSchema = z.object({
  scope: z.string(),
  roles: z.string().array(),
  grades: z.string().array(),
  campuses: z.string().array(),
});

export const sourceSchema = z.object({
  id: z.string(),
  name: optional,
  type: sourceType,
  college: optional,
  last_ok_at: optional,
  visibility: z.enum(['public', 'campus_only']).optional(),
  enabled: z.literal(true).optional(),
});
export const indexFields = z.object({
  id: z.string(),
  title: z.string(),
  published_at: optional,
  source_id: optional,
  source_name: optional,
  source_type: sourceType,
  college: optional,
  url: z.httpUrl().optional(),
  campus_only: z.boolean().optional(),
  visibility: z.enum(['public', 'campus_only']),
});
export const publicFields = indexFields.extend({
  category: optional,
  audience: optional,
  deadline: optional,
  event_date: optional,
  summary: optional,
  notice_kind: optional,
  ai_summary: z.boolean().optional(),
  audience_profile: audienceProfileSchema.nullish(),
});

export const competitionStatusSchema = z.enum(['open', 'upcoming', 'seasonal', 'closed']);
export const competitionConfidenceSchema = z.enum(['swu_official', 'official_site', 'catalog_fallback']);
export const competitionAudienceSchema = z.enum(['undergrad', 'master', 'phd', 'preparatory', 'faculty']);
export const competitionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
});
export const competitionStatsSchema = z.object({
  total_catalog: z.number().int().nonnegative(),
  open_or_upcoming: z.number().int().nonnegative(),
  with_swu_notice: z.number().int().nonnegative(),
  upcoming_deadlines_30d: z.number().int().nonnegative(),
  campus_extras: z.number().int().nonnegative(),
});
export const restrictedCompetitionNoticeSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  published_at: optional,
  source_name: optional,
  college: optional,
  url: safeHttpUrl.nullish(),
  campus_only: z.literal(true),
});
export const publicCompetitionNoticeSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  published_at: optional,
  source_id: optional,
  source_name: optional,
  source_type: sourceType.optional(),
  college: optional,
  url: safeHttpUrl.nullish(),
  campus_only: z.literal(false).optional(),
  notice_kind: optional,
  deadline: optional,
  event_date: optional,
  summary: optional,
});
export const competitionSwuNoticeSchema = z.union([
  restrictedCompetitionNoticeSchema,
  publicCompetitionNoticeSchema,
]);
export const competitionItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  short_name: optional,
  aliases: z.array(z.string()).default([]),
  track: z.string().min(1),
  organizer: optional,
  official_url: safeHttpUrl,
  tags: z.array(z.string().min(1)).default([]),
  audiences: z.array(competitionAudienceSchema).default([]),
  colleges: z.array(z.string().min(1)).default([]),
  team_size: optional,
  typical_months: z.array(z.number().int().min(1).max(12)).default([]),
  summary: optional,
  status: competitionStatusSchema,
  registration_deadline: optional,
  competition_date: optional,
  season_label: optional,
  source_url: safeHttpUrl.nullish(),
  summary_note: optional,
  swu_deadline: optional,
  swu_event_date: optional,
  effective_deadline: optional,
  confidence: competitionConfidenceSchema,
  official_checked_at: optional,
  swu_notices: z.array(competitionSwuNoticeSchema).default([]),
});
export const campusExtraNoticeSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  published_at: optional,
  source_id: optional,
  source_name: optional,
  source_type: sourceType.optional(),
  college: optional,
  category: optional,
  audience: optional,
  deadline: optional,
  event_date: optional,
  summary: optional,
  notice_kind: optional,
  ai_summary: z.boolean().optional(),
  audience_profile: audienceProfileSchema.nullish(),
  url: safeHttpUrl.nullish(),
  campus_only: z.literal(false).optional(),
  visibility: z.literal('public').optional(),
});
export const competitionsPayloadSchema = z.object({
  schema_version: z.literal(1),
  generated_at: timestamp,
  disclaimer: z.string(),
  stats: competitionStatsSchema,
  tracks: z.array(competitionOptionSchema),
  tags: z.array(competitionOptionSchema),
  competitions: z.array(competitionItemSchema),
  campus_extras: z.array(campusExtraNoticeSchema),
});

export type PublicNotice = z.infer<typeof publicFields> & { indexed_at?: string };
export type PublicSource = z.infer<typeof sourceSchema>;
export type AgentIndexSnapshot = { schema_version: 1; recent_notices: { id: string; indexed_at: string }[] };
export type PublicSnapshot = {
  generated_at: string;
  source: 'base_url' | 'public_dir';
  notices: PublicNotice[];
  sources: PublicSource[];
};
export type RestrictedCompetitionNotice = z.infer<typeof restrictedCompetitionNoticeSchema>;
export type PublicCompetitionNotice = z.infer<typeof publicCompetitionNoticeSchema>;
export type CompetitionSwuNotice = z.infer<typeof competitionSwuNoticeSchema>;
export type CompetitionItem = z.infer<typeof competitionItemSchema>;
export type CampusExtraNotice = z.infer<typeof campusExtraNoticeSchema>;
export type CompetitionsPayload = z.infer<typeof competitionsPayloadSchema>;
export type CompetitionsSnapshot = CompetitionsPayload & {
  source: PublicSnapshot['source'];
};
export type SnapshotSource = {
  load(): Promise<PublicSnapshot>;
  loadCompetitions?(): Promise<CompetitionsSnapshot>;
};
