import { startStdioMcp } from './mcp.ts';
import { createRemoteMcpHttpServer } from './http-server.ts';
import { parseArgs } from 'node:util';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createPublicDirSource, createRemoteSource } from './source.ts';
import { schemas, query } from './query.ts';

export async function runCli([command, ...args]: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      'public-dir': { type: 'string' },
      'base-url': { type: 'string' },
      ...Object.fromEntries(
        [
          'role',
          'grade',
          'campus',
          'college',
          'profile-college',
          'query',
          'days',
          'limit',
          'offset',
          'urgent-within-days',
          'visibility',
          'min-match',
          'source-type',
          'type',
          'category',
          'notice-kind',
          'sort',
          'schedule-type',
          'since',
          'id',
        ].map((key) => [key, { type: 'string' as const }]),
      ),
      json: { type: 'boolean' },
      'has-deadline': { type: 'boolean' },
      'ai-only': { type: 'boolean' },
      topic: { type: 'string', multiple: true },
      'seen-ids': { type: 'string', multiple: true },
    },
  });
  const dir = values['public-dir'] ?? (!values['base-url'] && process.env.SWU_PUBLIC_DIR);
  const source = dir
    ? createPublicDirSource({ publicDir: String(dir) })
    : createRemoteSource({
        baseUrl: String(
          values['base-url'] ?? process.env.SWU_NOTICE_BASE_URL ?? 'https://swu.matchall.online',
        ),
      });
  if (command === 'mcp') return startStdioMcp(source);
  if (command === 'serve')
    return createRemoteMcpHttpServer({
      source,
      host: values.host,
      port: Number(values.port ?? 8765),
    }).start();
  if (!Object.hasOwn(schemas, command)) throw Error('Unknown command');
  const params: Record<string, unknown> = {};
  const profile: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (['json', 'base-url', 'public-dir'].includes(key)) continue;
    if (['role', 'grade', 'campus', 'topic', 'profile-college'].includes(key))
      profile[key === 'topic' ? 'topics' : key === 'profile-college' ? 'college' : key] = value;
    else if (key === 'seen-ids') params.seen_ids = (value as string[]).flatMap((s) => s.split(','));
    else
      params[key.replaceAll('-', '_')] = ['days', 'limit', 'offset', 'urgent-within-days'].includes(key)
        ? Number(value)
        : value;
  }
  if (command === 'get' && positionals.length) params.id = positionals.shift();
  if (positionals.length) throw Error('Unexpected argument');
  if (command === 'watch' && params.college) {
    if (!profile.college) profile.college = params.college;
    delete params.college;
  }
  if (Object.keys(profile).length) params.profile = profile;
  const result = query(await source.load(), command as keyof typeof schemas, params);
  console.log(JSON.stringify(result, null, values.json ? undefined : 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  runCli(process.argv.slice(2)).catch(() => {
    console.error(JSON.stringify({ error: 'Invalid arguments or public snapshot unavailable' }));
    process.exitCode = 1;
  });
