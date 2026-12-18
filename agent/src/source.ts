import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  campusExtraNoticeSchema,
  competitionItemSchema,
  competitionOptionSchema,
  competitionStatsSchema,
  indexFields,
  publicCompetitionNoticeSchema,
  publicFields,
  restrictedCompetitionNoticeSchema,
  sanitizeCampusOnlyUrl,
  sourceSchema,
  type CampusExtraNotice,
  type CompetitionItem,
  type CompetitionSwuNotice,
  type CompetitionsSnapshot,
  type PublicSnapshot,
  type SnapshotSource,
} from './types.ts';

export const DEFAULT_COMPETITION_DISCLAIMER =
  '非官方学科竞赛索引，竞赛级别、保研/综测认定与最终时间请以学校、学院及赛事官网为准。';

const timestamp = z.iso.datetime({ offset: true });
const metadata = z.object({ generated_at: timestamp });
const recent = z.object({
  schema_version: z.literal(1),
  recent_notices: z.array(z.object({ id: z.string(), indexed_at: timestamp })),
});
const competitionsEnvelope = z.object({
  schema_version: z.literal(1),
  generated_at: timestamp,
  disclaimer: z.string(),
  stats: competitionStatsSchema,
  tracks: z.array(competitionOptionSchema),
  tags: z.array(competitionOptionSchema),
  competitions: z.array(z.unknown()),
  campus_extras: z.array(z.unknown()),
});
const maxSize = 10 * 1024 * 1024;
type NoticeFileName = 'metadata.json' | 'notices.json' | 'sources.json' | 'agent-index.json';
type FileName = NoticeFileName | 'competitions.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function emptyCompetitionsSnapshot(source: PublicSnapshot['source']): CompetitionsSnapshot {
  return {
    schema_version: 1,
    generated_at: '',
    disclaimer: DEFAULT_COMPETITION_DISCLAIMER,
    stats: {
      total_catalog: 0,
      open_or_upcoming: 0,
      with_swu_notice: 0,
      upcoming_deadlines_30d: 0,
      campus_extras: 0,
    },
    tracks: [],
    tags: [],
    competitions: [],
    campus_extras: [],
    source,
  };
}

function sanitizeCompetitionSwuNotice(row: unknown): CompetitionSwuNotice | undefined {
  if (!isRecord(row)) return;
  if (row.visibility === 'private_only' || row.source_type === 'dingtalk' || row.source_type === 'feishu') return;
  const restricted = row.campus_only === true || row.visibility === 'campus_only';
  if (restricted) {
    const parsed = restrictedCompetitionNoticeSchema.safeParse({ ...row, campus_only: true });
    if (!parsed.success) return;
    const item = parsed.data;
    if (item.url) {
      const cleanUrl = sanitizeCampusOnlyUrl(item.url);
      if (!cleanUrl) return;
      item.url = cleanUrl;
    }
    return { ...item, campus_only: true };
  }
  const parsed = publicCompetitionNoticeSchema.safeParse(row);
  if (!parsed.success) return;
  return { ...parsed.data, campus_only: false };
}

function parseCompetitionsSnapshot(source: PublicSnapshot['source'], raw: unknown): CompetitionsSnapshot {
  const envelope = competitionsEnvelope.safeParse(raw);
  if (!envelope.success) throw Error('Invalid public snapshot');
  const competitions: CompetitionItem[] = [];
  for (const row of envelope.data.competitions) {
    if (!isRecord(row)) continue;
    const swuNotices = Array.isArray(row.swu_notices)
      ? row.swu_notices.flatMap((notice) => {
          const clean = sanitizeCompetitionSwuNotice(notice);
          return clean ? [clean] : [];
        })
      : [];
    const parsed = competitionItemSchema.safeParse({ ...row, swu_notices: swuNotices });
    if (parsed.success) competitions.push(parsed.data);
  }
  const campus_extras: CampusExtraNotice[] = [];
  for (const row of envelope.data.campus_extras) {
    if (!isRecord(row)) continue;
    if (
      row.campus_only === true ||
      row.visibility === 'campus_only' ||
      row.visibility === 'private_only' ||
      row.source_type === 'dingtalk' ||
      row.source_type === 'feishu'
    )
      continue;
    const parsed = campusExtraNoticeSchema.safeParse(row);
    if (parsed.success) campus_extras.push({ ...parsed.data, campus_only: false });
  }
  return {
    ...envelope.data,
    competitions,
    campus_extras,
    source,
  };
}

export function validateBaseUrl(rawUrl: string) {
  const url = new URL(rawUrl);
  if (
    !/^https?:\/\//i.test(rawUrl) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[\s\\]/.test(rawUrl) ||
    rawUrl.split('/')[2].includes('@')
  )
    throw Error('Invalid public URL');
  return url.href.replace(/\/+$/, '');
}

async function snapshot(
  source: PublicSnapshot['source'],
  generated_at: string,
  read: (file: NoticeFileName) => Promise<unknown>,
): Promise<PublicSnapshot> {
  const [rows, sources, index] = await Promise.all([
    read('notices.json'),
    read('sources.json'),
    read('agent-index.json'),
  ]);
  if (!Array.isArray(rows) || !Array.isArray(sources)) throw Error('Invalid public snapshot');
  const times = new Map(recent.safeParse(index).data?.recent_notices.map((r) => [r.id, r.indexed_at]));
  const notices = rows.flatMap((row) => {
    const restricted = row?.visibility === 'campus_only' || row?.campus_only === true;
    const parsed = (restricted ? indexFields : publicFields).safeParse(row);
    if (!parsed.success) return [];
    const item = parsed.data;
    if (restricted && item.url) {
      const cleanUrl = sanitizeCampusOnlyUrl(item.url);
      if (!cleanUrl) return [];
      item.url = cleanUrl;
    }
    return [
      {
        ...item,
        visibility: restricted ? ('campus_only' as const) : ('public' as const),
        campus_only: restricted,
        indexed_at: times.get(item.id),
      },
    ];
  });
  return {
    generated_at,
    source,
    notices,
    sources: sources.flatMap((row) => sourceSchema.safeParse(row).data ?? []),
  };
}

function serialized(
  load: SnapshotSource['load'],
  loadCompetitions: NonNullable<SnapshotSource['loadCompetitions']>,
): Required<SnapshotSource> {
  let pending: Promise<PublicSnapshot> | undefined;
  let pendingCompetitions: Promise<CompetitionsSnapshot> | undefined;
  return {
    load: () =>
      (pending ??= load().finally(() => {
        pending = undefined;
      })),
    loadCompetitions: () =>
      (pendingCompetitions ??= loadCompetitions().finally(() => {
        pendingCompetitions = undefined;
      })),
  };
}

export function createPublicDirSource({ publicDir }: { publicDir: string }): Required<SnapshotSource> {
  const root = resolve(publicDir);
  let cached: PublicSnapshot | undefined,
    version = '';
  let cachedCompetitions: CompetitionsSnapshot | undefined,
    competitionsVersion = '';
  async function check(name: FileName) {
    const info = await lstat(join(root, name));
    if (!info.isFile() || info.nlink !== 1 || info.size > maxSize) throw Error('Invalid public file');
    return info;
  }
  async function read(name: NoticeFileName) {
    try {
      await check(name);
      return JSON.parse(await readFile(join(root, name), 'utf8'));
    } catch (err) {
      if (name === 'agent-index.json' && (err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw Error('Public snapshot unavailable');
    }
  }
  return serialized(
    async () => {
      const dirInfo = await lstat(root);
      if (!dirInfo.isDirectory()) throw Error('Invalid public directory');
      const info = await check('metadata.json');
      await Promise.all([check('notices.json'), check('sources.json')]);
      const stamp = [info.mtimeMs, info.size, info.ino].join(':');
      if (cached && version === stamp) return cached;
      const { generated_at } = metadata.parse(await read('metadata.json'));
      cached = await snapshot('public_dir', generated_at, read);
      version = stamp;
      return cached;
    },
    async () => {
      const dirInfo = await lstat(root);
      if (!dirInfo.isDirectory()) throw Error('Invalid public directory');
      let info;
      try {
        info = await check('competitions.json');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          cachedCompetitions = undefined;
          competitionsVersion = '';
          return emptyCompetitionsSnapshot('public_dir');
        }
        throw err;
      }
      const stamp = [info.mtimeMs, info.size, info.ino].join(':');
      if (cachedCompetitions && competitionsVersion === stamp) return cachedCompetitions;
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(join(root, 'competitions.json'), 'utf8'));
      } catch {
        throw Error('Invalid public JSON');
      }
      cachedCompetitions = parseCompetitionsSnapshot('public_dir', raw);
      competitionsVersion = stamp;
      return cachedCompetitions;
    },
  );
}

type Options = {
  baseUrl: string;
  ttlMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
};
export function createRemoteSource({
  baseUrl,
  ttlMs = 60000,
  timeoutMs = 15000,
  maxBytes = maxSize,
  fetchImpl = fetch,
}: Options): Required<SnapshotSource> {
  const base = validateBaseUrl(baseUrl);
  let cached: PublicSnapshot | undefined,
    expires = 0,
    etag = '';
  let cachedCompetitions: CompetitionsSnapshot | undefined,
    competitionsExpires = 0,
    competitionsEtag = '';
  async function request(
    file: FileName,
    ifNoneMatch?: string,
    hasCached?: boolean,
  ): Promise<{ unchanged?: boolean; missing?: boolean; value?: unknown; tag?: string | null }> {
    const headers = ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : undefined;
    const response = await fetchImpl(base + '/data/' + file, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(timeoutMs, 15000)),
    });
    if (response.status === 304 && hasCached) return { unchanged: true };
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if ((file === 'agent-index.json' || file === 'competitions.json') && response.status === 404)
        return { missing: true };
      throw Error('Public snapshot unavailable');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > Math.min(maxBytes, maxSize)) {
        await reader.cancel();
        throw Error('Public file too large');
      }
      chunks.push(value);
    }
    try {
      return { value: JSON.parse(Buffer.concat(chunks).toString()), tag: response.headers.get('etag') };
    } catch {
      throw Error('Invalid public JSON');
    }
  }
  return serialized(
    async () => {
      if (cached && Date.now() < expires) return cached;
      const result = await request('metadata.json', etag || undefined, Boolean(cached));
      if (!result.unchanged) {
        const { generated_at } = metadata.parse(result.value);
        if (cached?.generated_at !== generated_at)
          cached = await snapshot('base_url', generated_at, async (file) => (await request(file)).value);
        etag = result.tag ?? '';
      }
      expires = Date.now() + ttlMs;
      return cached!;
    },
    async () => {
      if (cachedCompetitions && Date.now() < competitionsExpires) return cachedCompetitions;
      const result = await request(
        'competitions.json',
        competitionsEtag || undefined,
        Boolean(cachedCompetitions && cachedCompetitions.generated_at),
      );
      if (result.missing) {
        cachedCompetitions = emptyCompetitionsSnapshot('base_url');
        competitionsEtag = '';
        competitionsExpires = Date.now() + ttlMs;
        return cachedCompetitions;
      }
      if (!result.unchanged) {
        cachedCompetitions = parseCompetitionsSnapshot('base_url', result.value);
        competitionsEtag = result.tag ?? '';
      }
      competitionsExpires = Date.now() + ttlMs;
      return cachedCompetitions!;
    },
  );
}
