import { z } from 'zod';
export type { UserProfile, NoticeMatch } from './profile.ts';

export const sourceType = z.enum(['school', 'college', 'wechat', 'campus']);
const optional = z.string().nullish();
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
  audience_profile: z
    .object({
      scope: z.string(),
      roles: z.string().array(),
      grades: z.string().array(),
      campuses: z.string().array(),
    })
    .nullish(),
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
export type SnapshotSource = { load(): Promise<PublicSnapshot> };
