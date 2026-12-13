import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { SnapshotSource } from './types.ts';
import { query, schemas, listSources } from './query.ts';

const tools = [
  ['search_notices', 'search', '按关键词、学院、身份和时间筛选通知'],
  ['list_upcoming_deadlines', 'deadlines', '查询北京时间的公开截止日期和活动'],
  ['get_notice', 'get', '按 ID 获取公开记录或校内索引'],
  ['watch_notices', 'watch', '增量查询，保存返回的 since 和 seen_ids 用于下一次轮询'],
  ['list_sources', 'sources', '列出公开来源、学院和最后成功时间'],
] as const;

export function createNoticeMcpServer(source: SnapshotSource) {
  const server = new McpServer({ name: 'swu-notice', version: '1.0.0' });
  for (const [name, command, description] of tools) {
    server.registerTool(
      name,
      {
        description,
        inputSchema: schemas[command],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args: unknown) => {
        try {
          const result = query(await source.load(), command, args);
          return {
            structuredContent: result,
            content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          };
        } catch {
          return { isError: true, content: [{ type: 'text' as const, text: 'Public data unavailable' }] };
        }
      },
    );
  }
  for (const name of ['metadata', 'sources']) {
    server.registerResource(name, 'swu-notice://' + name, { mimeType: 'application/json' }, async (uri) => {
      const data = await source.load().catch(() => {
        throw Error('Public data unavailable');
      });
      const value =
        name === 'metadata' ? { generated_at: data.generated_at, source: data.source } : listSources(data);
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(value) }] };
    });
  }
  return server;
}

export async function startStdioMcp(source: SnapshotSource) {
  await createNoticeMcpServer(source).connect(new StdioServerTransport());
}
