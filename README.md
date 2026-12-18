# 西南大学通知索引 · SWU Notice Index

非官方项目。通知内容、资格和截止时间请以学校原文为准。仅采集有权访问的内容，遵守学校网络规范和各站点访问限制。默认间隔 30 分钟，遇到限流请延长间隔。请勿公开会话、群消息、数据库或个人配置。

Unofficial index. Verify dates and eligibility at the original source. Use authorized access only, respect campus policy and rate limits, and keep credentials and private data local.

```text
service (crawler → SQLite → personal mail)
                    ↓ sanitized static export
               public/ → Nginx → site + feeds
                    ↓ read only
                 agent → CLI / stdio MCP / optional HTTP MCP
```

公开通知包含摘要与日程，校内通知只提供索引和校内原链。站点另提供 `/competitions/` 学科竞赛专题（含 `/data/competitions.json` 与 `/data/competitions.ics` 订阅）。钉钉、飞书仅供本人使用。默认关闭私聊模型分析。不要把 service 的数据卷或配置目录挂载给 agent。

## Docker Compose

Linux 需要 Docker Compose、TUN 设备和经授权的校园接入。先检查 deploy/docker-compose.yaml 中 aTrust 所需的 NET_ADMIN 权限。只使用公开查询时可直接跳到 Agent。

```sh
cp deploy/.env.example deploy/.env
cp service/config/profile.example.yaml service/config/profile.yaml
sudo install -d -m 0755 -o 10001 /srv/swu-notice/public
```

在本地编辑 deploy/.env，设置 ATRUST_VNC_PASSWORD、WEMPRSS_SECRET_KEY、WEMPRSS_PASSWORD 和 PUBLIC_BASE_URL。VNC 密码最长 8 个字符，端口只绑定回环。生产环境用 SWU_NOTICE_CONFIG_DIR 指向仓库外配置副本，避免提交个人画像。按需配置 SMTP 和模型密钥。

```sh
cd deploy
docker compose up -d --build
docker compose --profile mcp up -d --build swu-notice-mcp
```

第二行启动采集，第三行可选。首次登录及认证需由本人完成。检查日志并确认 public 目录已生成 metadata.json。在 site/ 下运行 `npm ci && npm run check && npm run build`，将 dist/ 内容放到 /srv/swu-notice/site。按 deploy/nginx.conf.example 修改域名、证书及路径，未启用 MCP 时移除 /mcp 代理段。只公开示例中的文件白名单。确认本机 /healthz 与公网 MCP 可用后再启用 PUBLIC_MCP_ENABLED=true 并重新导出。

## systemd

使用 Python 3.12/3.13，在 service/ 创建虚拟环境并安装 requirements.txt。以独立用户 swu-notice 运行 `python -m swu_notice daemon`，工作目录为 service/，EnvironmentFile 指向权限 0600 的 /etc/swu-notice/env（按 service/.env.example 配置），DATA_DIR 指向 /var/lib/swu-notice/data，PUBLIC_DIR 指向 /srv/swu-notice/public。私有目录权限设为 0700。本机可运行 `python -m swu_notice local-query --days 7 --json` 或 `python -m swu_notice sync-competitions --no-mail` 手动刷新学科竞赛日程与导出。

可选远程服务使用独立无登录用户 swu-agent。将 agent 构建后的 dist/ 和 package.json 放在 /opt/swu-notice-agent/app/，确保该用户只能读取公开导出且不能读取采集配置或数据。核对 deploy/swu-notice-agent.service 的路径和 Node 版本后安装到 /etc/systemd/system，执行 daemon-reload 并启用该单元。默认监听 127.0.0.1:8765。

## Agent quickstart

Node.js >=22.22.0。公开演示实例默认使用 https://swu.matchall.online ，可用 SWU_NOTICE_BASE_URL 覆盖。先读取 /llms.txt，若列出远程地址，将该 /mcp URL 添加到支持 Streamable HTTP 的客户端。也可以本地运行：

```sh
git clone https://github.com/matchallcode/swu-notice.git
cd swu-notice/agent
npm ci && npm run build
node dist/cli.mjs search --query 选课 --json
node dist/cli.mjs deadlines --days 14 --json
node dist/cli.mjs competitions --json
node dist/cli.mjs mcp
```

最后一条启动 stdio MCP。离线查询使用 --public-dir 指向导出目录。参见 [SKILL.md](agent/skills/swu-notice/SKILL.md) 的画像、增量游标与权限说明。

[AGPL-3.0-only](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)。向网络用户提供修改版时，请提供对应源代码的获取方式。
