import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  indexFields,
  publicFields,
  sourceSchema,
  type PublicSnapshot,
  type SnapshotSource,
} from './types.ts';

const timestamp = z.iso.datetime({ offset: true });
const metadata = z.object({ generated_at: timestamp });
const recent = z.object({
  schema_version: z.literal(1),
  recent_notices: z.array(z.object({ id: z.string(), indexed_at: timestamp })),
});
const maxSize = 10 * 1024 * 1024;
type FileName = 'metadata.json' | 'notices.json' | 'sources.json' | 'agent-index.json';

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
  read: (file: FileName) => Promise<unknown>,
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
      const url = new URL(item.url);
      if (!/(^|\.)swu\.edu\.cn$/i.test(url.hostname) || url.username || url.password) return [];
      url.hash = '';
      if (!url.pathname.toLowerCase().endsWith('.jsp')) url.search = '';
      for (const [key, value] of [...url.searchParams]) {
        if (key === 'urltype' && value === 'news.NewsContentUrl') continue;
        if (/^(wbtreeid2?|wbnewsid2?|wbcontentid)$/.test(key) && /^\d{1,20}$/.test(value)) continue;
        url.searchParams.delete(key, value);
      }
      item.url = url.href;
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

function serialized(load: SnapshotSource['load']): SnapshotSource {
  let pending: Promise<PublicSnapshot> | undefined;
  return {
    load: () =>
      (pending ??= load().finally(() => {
        pending = undefined;
      })),
  };
}

export function createPublicDirSource({ publicDir }: { publicDir: string }): SnapshotSource {
  const root = resolve(publicDir);
  let cached: PublicSnapshot | undefined,
    version = '';
  async function check(name: FileName) {
    const info = await lstat(join(root, name));
    if (!info.isFile() || info.nlink !== 1 || info.size > maxSize) throw Error('Invalid public file');
    return info;
  }
  async function read(name: FileName) {
    try {
      await check(name);
      return JSON.parse(await readFile(join(root, name), 'utf8'));
    } catch (err) {
      if (name === 'agent-index.json' && (err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw Error('Public snapshot unavailable');
    }
  }
  return serialized(async () => {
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
  });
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
}: Options): SnapshotSource {
  const base = validateBaseUrl(baseUrl);
  let cached: PublicSnapshot | undefined,
    expires = 0,
    etag = '';
  async function request(file: FileName) {
    const headers = file === 'metadata.json' && etag ? { 'If-None-Match': etag } : undefined;
    const response = await fetchImpl(base + '/data/' + file, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(timeoutMs, 15000)),
    });
    if (file === 'metadata.json' && response.status === 304 && cached) return { unchanged: true };
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (file === 'agent-index.json' && response.status === 404) return {};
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
  return serialized(async () => {
    if (cached && Date.now() < expires) return cached;
    const result = await request('metadata.json');
    if (!result.unchanged) {
      const { generated_at } = metadata.parse(result.value);
      if (cached?.generated_at !== generated_at)
        cached = await snapshot('base_url', generated_at, async (file) => (await request(file)).value);
      etag = result.tag ?? '';
    }
    expires = Date.now() + ttlMs;
    return cached!;
  });
}
