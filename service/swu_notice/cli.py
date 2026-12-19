import argparse
import json
import logging
import os
import signal
import sqlite3
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
from threading import Event, Thread
from time import monotonic

from bs4 import BeautifulSoup

from .analyzer import CATEGORIES, PROCUREMENT, Analyzer, analysis, analyze_rules, classify_category, classify_notice_kind
from .audience import extract_audience_profile, normalize_audience_profile
from .competition_fetcher import CompetitionFetcher
from .competitions import load_catalog
from .config import Settings, now
from .dingtalk_dws import DINGTALK_SOURCE, DingtalkDWS, DwsError
from .exporter import export
from .feishu_lark import FEISHU_SOURCE, FeishuError, FeishuLark
from .fetcher import (
    FetchError, Fetcher, STATIC_NAV_TITLES, extract_detail_title,
    is_auth_wall, is_cas, is_missing_response, is_noise_title, prefer_full_title, response_url,
)
from .keepalive import Keepalive, send_feishu_auth_alert
from .mailer import Mailer
from .session_store import SessionStore
from .storage import PRIVATE_IM_TYPES, Storage, is_private_im


def active_sources(settings):
    """Return enabled sources whose required environment variables are configured."""
    sources = []
    for source in settings.load('sources')['sources']:
        if not source.get('enabled', True):
            continue
        env_name = source.get('requires_env')
        if env_name and not os.getenv(env_name, '').strip():
            continue
        sources.append(source)
    return sources


def backfill_summaries(settings, storage, profile, *, limit=100, days=30, analyzer=None):
    """Backfill AI summaries for recent public notices without AI summaries."""
    if limit <= 0:
        return 0
    owns_analyzer = analyzer is None
    if analyzer is None:
        analyzer = Analyzer(profile, status_dir=storage.path.parent)
    try:
        if analyzer.client is None:
            return 0
        rows = storage.pending_ai_summaries(limit=limit, days=days)
        source_configs = _source_map(settings)
        updated = 0
        for row in rows:
            if monotonic() < analyzer.retry_after:
                break
            source = {
                **source_configs.get(row['source_id'], {}),
                'id': row['source_id'],
                'name': row['source_name'],
                'type': row['source_type'],
                'college': row['college'],
                'visibility': 'public',
            }
            record = {
                'title': row['title'],
                'body_text': row['body_text'] or '',
                'published_at': row['published_at'],
                'visibility': 'public',
                'detail_pending': False,
            }
            result = analyzer.analyze(record, source)
            if monotonic() < analyzer.retry_after:
                break
            if result.get('summary_source') == 'ai' or not result.get('is_notice'):
                storage.update_ai_analysis(row['id'], result)
                updated += 1
        return updated
    finally:
        if owns_analyzer:
            analyzer.close()


def _configured_fetcher(settings, fetcher):
    if fetcher is not None:
        return fetcher
    proxy_url = getattr(settings, 'proxy_url', None) or os.getenv('ATRUST_PROXY_URL') or None
    return Fetcher(proxy_url, SessionStore(settings.data_dir))


def _source_map(settings):
    try:
        return {source['id']: source for source in (settings.load('sources').get('sources') or [])}
    except OSError:
        return {}


def _fetch_detail_page(fetcher, row, source):
    has_proxy = bool(getattr(fetcher, 'proxy_url', None))
    use_atrust = has_proxy and (row['visibility'] == 'campus_only' or source.get('proxy') == 'atrust')
    route = 'atrust' if use_atrust else 'direct'
    session_name = source.get('session_name') if getattr(fetcher, 'session_store', None) is not None else None
    kwargs = {'session_name': session_name} if session_name else {}
    response = fetcher.request(row['url'], route=route, **kwargs)
    if route == 'direct' and has_proxy and Fetcher._restricted_response(response):
        response = fetcher.request(row['url'], route='atrust', **kwargs)
    return response


def repair_titles(settings, storage, fetcher=None):
    """Hide static nav/dead links and repair noise or truncated titles across public and campus_only notices."""
    rows = storage.corrupted_title_rows()
    repaired = 0
    hidden = 0
    fetcher = _configured_fetcher(settings, fetcher)
    sources = _source_map(settings)
    for row in rows:
        title = (row['title'] or '').strip()
        if not row['published_at'] and title in STATIC_NAV_TITLES:
            storage.repair_notice_title(row['id'], is_notice=False)
            hidden += 1
            continue
        source = sources.get(row.get('source_id'), {})
        body_selector = source.get('body_selector')
        try:
            response = _fetch_detail_page(fetcher, row, source)
        except FetchError:
            continue
        if is_cas(response_url(response)):
            continue
        if is_missing_response(response, body_selector=body_selector):
            storage.repair_notice_title(
                row['id'], is_notice=False, ai_reason='原文不存在或已删除', detail_pending=False,
            )
            hidden += 1
            continue
        if response.status_code == 200:
            soup = BeautifulSoup(response.content, 'html.parser')
            if is_auth_wall(response, soup=soup, body_selector=body_selector):
                continue
            new_title = extract_detail_title(soup)
            upgraded = prefer_full_title(title, new_title)
            if (upgraded and upgraded != title
                    and not is_noise_title(upgraded)
                    and upgraded not in STATIC_NAV_TITLES):
                storage.repair_notice_title(row['id'], title=upgraded)
                repaired += 1
                continue
            if is_noise_title(title):
                storage.repair_notice_title(row['id'], is_notice=False)
                hidden += 1
    export(storage, active_sources(settings), settings.public_dir)
    return {'repaired': repaired, 'hidden': hidden, 'remaining': len(storage.corrupted_title_rows())}


def prune_dead_links(settings, storage, fetcher=None):
    """Concurrently check active public and campus_only links and hide confirmed missing pages."""
    rows = storage.active_link_rows()
    fetcher = _configured_fetcher(settings, fetcher)
    sources = _source_map(settings)

    def check_row(row):
        source = sources.get(row.get('source_id'), {})
        try:
            response = _fetch_detail_page(fetcher, row, source)
        except FetchError:
            return row['id'], False
        return row['id'], is_missing_response(response, body_selector=source.get('body_selector'))

    dead_ids = []
    if rows:
        with ThreadPoolExecutor(max_workers=6) as executor:
            for notice_id, missing in executor.map(check_row, rows):
                if missing:
                    dead_ids.append(notice_id)
    pruned = storage.mark_notices_missing(dead_ids)
    export(storage, active_sources(settings), settings.public_dir)
    return {'checked': len(rows), 'pruned': pruned}


def reclassify_public_notices(settings, storage, profile=None):
    """Reclassify non-AI public notices using local rule taxonomy and re-export public outputs."""
    source_configs = _source_map(settings)

    def rule_classifier(record, source):
        if source.get('type') not in PRIVATE_IM_TYPES and PROCUREMENT.search(record['title']):
            return analysis(
                True, 10, '行政人事',
                notice_kind=classify_notice_kind(
                    record['title'], record.get('body_text', ''), source, None,
                    published_at=record.get('published_at'),
                ),
                ai_reason='招采预筛',
            )
        return analyze_rules(record, source, profile)

    updated, categories, kinds = storage.reclassify_public_rows(rule_classifier, source_configs=source_configs)
    # Migrate any pre-existing AI rows whose category predates the 9-category enum without overwriting AI summaries.
    with storage.connect(write=True) as db:
        placeholders = ', '.join('?' for _ in CATEGORIES)
        legacy_ai = db.execute(f"""
            SELECT id, source_id, source_name, source_type, college, title, body_text, deadline, event_date, published_at
            FROM notices
            WHERE visibility = 'public' AND is_notice = 1 AND summary_source = 'ai'
              AND coalesce(category, '') NOT IN ({placeholders})
        """, CATEGORIES).fetchall()
        for row in legacy_ai:
            source = {
                **source_configs.get(row['source_id'], {}),
                'id': row['source_id'], 'name': row['source_name'],
                'type': row['source_type'], 'college': row['college'],
            }
            new_cat = classify_category(row['title'], row['body_text'] or '', source)
            new_kind = classify_notice_kind(
                row['title'], row['body_text'] or '', source, row['deadline'],
                published_at=row['published_at'],
            )
            new_deadline = None if new_kind == 'report' else row['deadline']
            new_event_date = None if new_kind == 'report' else row['event_date']
            db.execute(
                "UPDATE notices SET category = ?, notice_kind = ?, deadline = ?, event_date = ? "
                "WHERE id = ? AND visibility = 'public'",
                (new_cat, new_kind, new_deadline, new_event_date, row['id']),
            )
            categories[new_cat] = categories.get(new_cat, 0) + 1
            kinds[new_kind] = kinds.get(new_kind, 0) + 1
            updated += 1

    # Idempotently refresh audience_profile for public rows from sources declaring school_scope_title_pattern,
    # never overwriting AI summary/summary_source or triggering historical emails.
    scoped_sources = {
        sid: cfg for sid, cfg in source_configs.items()
        if (cfg.get('school_scope_title_pattern') or '').strip()
    }
    audience_refreshed = 0
    if scoped_sources:
        scoped_placeholders = ', '.join('?' for _ in scoped_sources)
        with storage.connect(write=True) as db:
            scoped_rows = db.execute(f"""
                SELECT id, source_id, source_name, source_type, college, title, body_text, audience_profile
                FROM notices
                WHERE visibility = 'public' AND is_notice = 1 AND detail_pending = 0
                  AND source_id IN ({scoped_placeholders})
            """, tuple(scoped_sources)).fetchall()
            for row in scoped_rows:
                source = {
                    **scoped_sources[row['source_id']],
                    'id': row['source_id'],
                    'name': row['source_name'],
                    'type': row['source_type'],
                    'college': row['college'],
                    'visibility': 'public',
                }
                try:
                    existing_profile = normalize_audience_profile(json.loads(row['audience_profile'] or 'null'))
                except (ValueError, TypeError):
                    existing_profile = None
                refreshed = extract_audience_profile(row['title'], row['body_text'] or '', source, existing_profile)
                new_json = json.dumps(refreshed, separators=(',', ':')) if refreshed is not None else None
                if new_json != row['audience_profile']:
                    db.execute(
                        "UPDATE notices SET audience_profile = ? "
                        "WHERE id = ? AND visibility = 'public' AND detail_pending = 0",
                        (new_json, row['id']),
                    )
                    audience_refreshed += 1

    export(storage, active_sources(settings), settings.public_dir)
    return {
        'updated': updated,
        'categories': categories,
        'kinds': kinds,
        'audience_refreshed': audience_refreshed,
    }


def sync_competitions(
    settings,
    storage=None,
    mailer=None,
    *,
    export_feed=None,
    seed_feed=None,
    no_mail=False,
    fetcher=None,
    catalog=None,
):
    """Sync external competition schedules (feed or direct mode), re-export, and send alerts."""
    active_catalog = catalog if catalog is not None else load_catalog(config_dir=settings.config_dir)
    comp_fetcher = fetcher if fetcher is not None else CompetitionFetcher.from_settings(settings)
    if export_feed is not None:
        return comp_fetcher.export_feed(active_catalog, export_feed, seed_feed=seed_feed)
    if storage is None:
        raise ValueError('storage is required when export_feed is not set')
    result = comp_fetcher.sync(storage, active_catalog)
    export(storage, active_sources(settings), settings.public_dir, catalog=active_catalog)
    alerts_sent = 0
    if not no_mail and mailer is not None:
        alerts_sent = mailer.send_competition_alerts(catalog=active_catalog)
    return {**result, 'alerts_sent': alerts_sent}


def collect(settings, storage, fetcher, mailer, profile, no_mail, keepalive=None):
    sources = active_sources(settings)
    if len({source['id'] for source in sources}) != len(sources):
        raise ValueError('采集源 ID 必须唯一')
    analyzer = Analyzer(profile, status_dir=storage.path.parent)
    failures = 0
    try:
        results = fetcher.fetch_all(sources, storage.known_urls())
        if keepalive:
            keepalive.observe_feed_results(results)
        for result in results:
            records = result.records
            for record in records:
                if not record.get('metadata_only'):
                    record.update(analyzer.analyze(record, result.source))
            storage.record_source(result.source, records, result.error)
            if result.error:
                failures += 1
                logging.warning('采集源 %s 未完整更新', result.source['id'])
        if analyzer.client is not None and settings.ai_backfill_batch > 0:
            backfill_summaries(settings, storage, profile, limit=settings.ai_backfill_batch, analyzer=analyzer)
        export(storage, sources, settings.public_dir)
    finally:
        analyzer.log_cache_stats()
        analyzer.close()
    if not no_mail:
        mailer.send_immediate()
    logging.info('采集结束，已更新公开数据，未完整采集的来源 %s/%s', failures, len(sources))
    return len(sources) > 0 and failures == len(sources)


def dws_adapter(settings):
    return DingtalkDWS(settings.load('sources').get('dingtalk') or {},
                       binary=settings.dws_bin, profile=settings.dws_profile)


def feishu_adapter(settings):
    return FeishuLark(settings.load('sources').get('feishu') or {},
                      binary=settings.lark_bin, identity=settings.feishu_identity)


def analyze_private(storage, profile, source, records):
    known = storage.known_urls()
    pending = [record for record in records if record['url'] not in known]
    if not pending:
        return []
    analyzer = Analyzer(profile, status_dir=storage.path.parent)
    try:
        return [{**record, **analyzer.analyze(record, source)} for record in pending]
    finally:
        analyzer.log_cache_stats()
        analyzer.close()


def private_failed(storage, mailer, source, error, no_mail=False, stream=False):
    storage.record_source(source, [], str(error), stream=stream)
    logging.warning('%s采集未完成：%s', source['name'], error)
    if error.auth and not no_mail:
        if source == FEISHU_SOURCE:
            send_feishu_auth_alert(mailer.send_alert)
        else:
            mailer.send_alert('dingtalk:auth', '西大通知 · 钉钉需要重新登录',
                              '请运行 dws auth login --device，并选择西南大学组织。')


def poll_dingtalk(settings, storage, mailer, profile, no_mail=False):
    return poll_private(settings, storage, mailer, profile, DINGTALK_SOURCE, dws_adapter, no_mail)


def poll_feishu(settings, storage, mailer, profile, no_mail=False):
    return poll_private(settings, storage, mailer, profile, FEISHU_SOURCE, feishu_adapter, no_mail)


def poll_private(settings, storage, mailer, profile, source, adapter, no_mail):
    last_cursor = storage.last_cursor(source['id'])
    try:
        records, cursor = adapter(settings).poll(last_cursor)
    except (DwsError, FeishuError) as error:
        private_failed(storage, mailer, source, error, no_mail)
        return True
    records = analyze_private(storage, profile, source, records)
    storage.record_source(source, records, cursor=cursor)
    if not no_mail:
        mailer.send_immediate()
    return False


def stream_private(settings, storage, mailer, profile, source, adapter):
    try:
        with closing(adapter(settings).stream()) as batches:
            for batch in batches:
                records = analyze_private(storage, profile, source, batch)
                if records:
                    storage.record_source(source, records, stream=True)
                    mailer.send_immediate()
    except (DwsError, FeishuError) as error:
        private_failed(storage, mailer, source, error, stream=True)
        return 1
    return 0


def periodic(stop, name, seconds, task):
    while not stop.is_set():
        start = monotonic()
        try:
            task()
        except Exception as error:
            logging.error('%s失败（%s），下个周期重试', name, type(error).__name__)
        stop.wait(max(1, seconds - (monotonic() - start)))


def digest_due(settings, mailer):
    instant = now()
    for slot_time in settings.digest_times:
        slot_dt = datetime.combine(instant.date(), slot_time, tzinfo=instant.tzinfo)
        if slot_dt <= instant < slot_dt + timedelta(minutes=30):
            slot = slot_dt.isoformat(timespec='minutes')
            if not mailer.storage.digest_sent(slot):
                mailer.send_digest(slot=slot)


def daemon(settings, keepalive, mailer, collect_once, private_tasks=(), competition_task=None):
    stop = Event()

    def handle_stop(_signum, _frame):
        stop.set()

    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, handle_stop)

    # Each keepalive target enforces its own configured interval.
    tasks = [('保活', 5, keepalive.run), ('日报', 10, lambda: digest_due(settings, mailer)),
             *((name, settings.fetch_minutes * 60, task) for name, task in private_tasks)]
    if competition_task is not None and getattr(settings, 'competition_fetch_hours', 0) > 0:
        tasks.append(('竞赛采集', settings.competition_fetch_hours * 3600, competition_task))
    for name, every, task in tasks:
        Thread(target=periodic, args=(stop, name, every, task), daemon=True).start()
    periodic(stop, '采集', settings.fetch_minutes * 60, collect_once)


def local_query(db_path, *, query='', visibility='all', days=30, has_deadline=False, limit=20):
    path = Path(db_path).resolve()
    if not path.is_file():
        return {'db_path_exists': False, 'total': 0, 'items': []}
    where = ['is_notice']
    params = []
    if visibility != 'all':
        where.append('visibility = ?')
        params.append(visibility)
    if days > 0:
        where.append('coalesce(published_at, substr(fetched_at,1,10)) >= ?')
        params.append((now().date() - timedelta(days=min(days, 365000) - 1)).isoformat())
    if has_deadline:
        where.append("deadline IS NOT NULL AND deadline != ''")
    if query:
        fields = ('title', 'summary', 'body_text', 'source_name', 'college')
        where.append('(' + ' OR '.join(f'instr(lower({f}), lower(?))' for f in fields) + ')')
        params.extend([query] * len(fields))
    # Avoid creating SQLite sidecars on a quiescent database. Respect an active WAL.
    uri = path.as_uri() + '?mode=ro'
    if not path.with_name(path.name + '-wal').exists():
        uri += '&immutable=1'
    with closing(sqlite3.connect(uri, uri=True, timeout=2)) as db:
        db.row_factory = sqlite3.Row
        rows = db.execute(f"""SELECT id, title, visibility, source_name, source_type, college,
                           published_at, deadline, event_date, relevance_score, summary, url,
                           substr(coalesce(body_text,''),1,300) AS body_preview, count(*) OVER () AS total
                           FROM notices WHERE {' AND '.join(where)}
                           ORDER BY coalesce(published_at, fetched_at) DESC, id LIMIT ?""",
                          [*params, max(1, min(limit, 100))])
        items, total = [], 0
        for row in rows:
            item = dict(row)
            total = item.pop('total')
            if is_private_im(item['source_type'], item['url']):
                item['url'] = None
            items.append(item)
    return {'db_path_exists': True, 'total': total, 'items': items}


def parse_args(argv):
    parser = argparse.ArgumentParser(description='西南大学通知采集与邮件推送')
    commands = parser.add_subparsers(dest='command', required=True)
    local = commands.add_parser('local-query')
    local.add_argument('--query', default='')
    local.add_argument('--visibility', choices=('all', 'public', 'campus_only', 'private_only'), default='all')
    local.add_argument('--days', type=int, default=30)
    local.add_argument('--has-deadline', action='store_true')
    local.add_argument('--limit', type=int, default=20)
    local.add_argument('--json', action='store_true')
    for name in ('daemon', 'send-digest', 'keepalive-once', 'test-mail', 'repair-titles', 'prune-dead',
                 'reclassify', 'dingtalk-groups', 'dingtalk-stream', 'feishu-groups', 'feishu-stream'):
        commands.add_parser(name)
    backfill = commands.add_parser('backfill-summaries')
    backfill.add_argument('--limit', type=int, default=100)
    backfill.add_argument('--days', type=int, default=30)
    commands.add_parser('run-once').add_argument('--no-mail', action='store_true')
    sync_comp = commands.add_parser('sync-competitions')
    sync_comp.add_argument('--export-feed', dest='export_feed', type=Path, default=None)
    sync_comp.add_argument('--seed-feed', dest='seed_feed', type=Path, default=None)
    sync_comp.add_argument('--no-mail', action='store_true')
    importer = commands.add_parser('import-cookie')
    importer.add_argument('--name', required=True)
    importer.add_argument('--domain')
    importer.add_argument('--file', default='-')
    importer.add_argument('--format', choices=('auto', 'header', 'json', 'netscape'), default='auto')
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s')
    for library in ('httpx', 'httpcore', 'openai'):
        logging.getLogger(library).setLevel(logging.WARNING)
    settings = Settings()
    if args.command == 'local-query':
        try:
            result = local_query(settings.data_dir / 'swu_notice.db', query=args.query, visibility=args.visibility,
                                 days=args.days, has_deadline=args.has_deadline, limit=args.limit)
        except (OSError, sqlite3.Error):
            logging.error('无法只读查询数据库')
            return 1
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        elif result['db_path_exists']:
            for item in result['items']:
                print(f"[{item['visibility']}] {item['published_at']} {item['title']} · {item['source_name']}")
        else:
            logging.error('数据库不存在')
        return 0 if result['db_path_exists'] else 1
    if args.command in ('dingtalk-groups', 'feishu-groups'):
        adapter, name = (dws_adapter, '钉钉') if args.command == 'dingtalk-groups' else (feishu_adapter, '飞书')
        try:
            print(json.dumps(adapter(settings).groups(), ensure_ascii=False, indent=2))
        except (DwsError, FeishuError) as error:
            logging.error('无法列出%s群：%s', name, error)
            return 1
        return 0
    if args.command == 'sync-competitions' and args.export_feed is not None:
        result = sync_competitions(settings, export_feed=args.export_feed, seed_feed=args.seed_feed, no_mail=True)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    storage = Storage(settings.data_dir)
    sessions = SessionStore(settings.data_dir)
    if args.command == 'import-cookie':
        try:
            text = sys.stdin.read() if args.file == '-' else Path(args.file).read_text(encoding='utf-8-sig')
            sessions.import_cookies(args.name, text, domain=args.domain, format=args.format)
        except (OSError, ValueError):
            logging.error('Cookie 导入失败，请检查文件、会话名、域名和输入格式')
            return 1
        storage.clear_alert(f'session:{args.name}')
        print('Cookie 导入完成')
        return 0

    profile = settings.load('profile')
    mailer = Mailer(storage, profile)
    if args.command == 'dingtalk-stream':
        if not settings.dws_enabled:
            logging.error('请先设置 DWS_ENABLED=true')
            return 1
        return stream_private(settings, storage, mailer, profile, DINGTALK_SOURCE, dws_adapter)
    if args.command == 'feishu-stream':
        if not settings.feishu_enabled or settings.feishu_identity != 'bot':
            logging.error('飞书监听需要 FEISHU_ENABLED=true 和 FEISHU_IDENTITY=bot')
            return 1
        return stream_private(settings, storage, mailer, profile, FEISHU_SOURCE, feishu_adapter)
    if args.command == 'test-mail':
        if not mailer.configured:
            logging.error('请先配置 SMTP_USER、SMTP_PASSWORD 和 MAIL_TO')
            return 1
        try:
            mailer.send('西大通知 · 邮件连通性测试', '阿里云企业邮箱 SMTP 配置可以正常投递。')
        except (OSError, ValueError) as error:
            logging.error('测试邮件发送失败（%s）', type(error).__name__)
            return 1
        print('测试邮件已发送')
        return 0
    if args.command == 'send-digest':
        if not mailer.configured:
            logging.error('请先配置 SMTP_USER、SMTP_PASSWORD 和 MAIL_TO')
            return 1
        count = mailer.send_digest()
        if count is None:
            return 1
        print(json.dumps({'notices_sent': count}))
        return 0

    if args.command == 'backfill-summaries':
        analyzer = Analyzer(profile, status_dir=storage.path.parent)
        try:
            if analyzer.client is None:
                logging.error('请先配置 OPENAI_API_KEY 后再执行摘要补全')
                return 1
            updated = backfill_summaries(settings, storage, profile, limit=args.limit, days=args.days, analyzer=analyzer)
        finally:
            analyzer.log_cache_stats()
            analyzer.close()
        export(storage, active_sources(settings), settings.public_dir)
        print(json.dumps({'updated': updated}))
        return 0

    if args.command == 'reclassify':
        print(json.dumps(reclassify_public_notices(settings, storage, profile), ensure_ascii=False))
        return 0
    if args.command == 'sync-competitions':
        result = sync_competitions(
            settings, storage, mailer,
            export_feed=args.export_feed, seed_feed=args.seed_feed, no_mail=args.no_mail,
        )
        print(json.dumps(result, ensure_ascii=False))
        return 0

    fetcher = Fetcher(getattr(settings, 'proxy_url', None) or os.getenv('ATRUST_PROXY_URL') or None, sessions)
    if args.command == 'repair-titles':
        print(json.dumps(repair_titles(settings, storage, fetcher), ensure_ascii=False))
        return 0
    if args.command == 'prune-dead':
        print(json.dumps(prune_dead_links(settings, storage, fetcher), ensure_ascii=False))
        return 0
    if args.command == 'run-once':
        web_failed = collect(settings, storage, fetcher, mailer, profile, args.no_mail)
        dws_failed = settings.dws_enabled and poll_dingtalk(settings, storage, mailer, profile, args.no_mail)
        feishu_failed = settings.feishu_enabled and poll_feishu(settings, storage, mailer, profile, args.no_mail)
        return int(web_failed or dws_failed or feishu_failed)

    keepalive = Keepalive(fetcher, sessions, settings.load('sessions')['sessions'], mailer.send_alert,
                          atrust_probe_url=os.getenv('ATRUST_PROBE_URL') or 'https://www.swu.edu.cn/tzgg.htm',
                          wemprss_base_url=os.getenv('WEMPRSS_BASE_URL') or None,
                          interval_seconds=settings.keepalive_seconds,
                          feishu_auth=(lambda: feishu_adapter(settings).auth_status()) if settings.feishu_enabled else None,
                          atrust_error_threshold=settings.atrust_error_threshold,
                          wemprss_error_threshold=settings.wemprss_error_threshold)
    if args.command == 'keepalive-once':
        print(json.dumps(keepalive.run(force=True), ensure_ascii=False, indent=2))
        return 0
    private_tasks = []
    if settings.dws_enabled:
        private_tasks.append(('钉钉采集', lambda: poll_dingtalk(settings, storage, mailer, profile)))
    if settings.feishu_enabled:
        private_tasks.append(('飞书采集', lambda: poll_feishu(settings, storage, mailer, profile)))
    competition_task = (
        (lambda: sync_competitions(settings, storage, mailer))
        if settings.competition_fetch_hours > 0
        else None
    )
    daemon(settings, keepalive, mailer, lambda: collect(settings, storage, fetcher, mailer, profile, False, keepalive),
           private_tasks, competition_task=competition_task)
    return 0
