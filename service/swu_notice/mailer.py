import logging
import os
import re
import smtplib
import ssl
import time
from contextlib import suppress
from datetime import datetime, timedelta
from email.message import EmailMessage
from hashlib import sha256
from html import escape
from uuid import uuid4

from .competitions import TRACKS, load_catalog, safe_https_url
from .config import SHANGHAI, now
from .exporter import local_time, safe_base_url
from .storage import CAMPUS_ONLY, PRIVATE_IM_SQL, PRIVATE_IM_TYPES, PRIVATE_ONLY, PUBLIC, is_private_im

VISIBILITY_PREFIX = {PUBLIC: '', CAMPUS_ONLY: '[校内限定] ', PRIVATE_ONLY: '[仅本人] '}


BADGES = {PUBLIC: '公开', CAMPUS_ONLY: '校内限定', PRIVATE_ONLY: '仅本人'}
KINDS = {'upcoming': '通知预告', 'publicity': '结果公示', 'report': '往期报道'}
TRACK_LABELS = {item['id']: item['label'] for item in TRACKS}
CIS_PROFILE_KEYWORDS = ('计算机与信息科学学院', '软件学院', '计信')
CIS_RELEVANT_TRACKS = frozenset({
    'innovation', 'algorithm', 'math-data', 'software', 'ai-robotics', 'systems-hardware', 'security',
})


def schedule(value, instant):
    if not value:
        return None
    try:
        target = local_time(value + 'T23:59:59' if len(value) == 10 else value)
    except ValueError:
        return None
    return target - instant if target >= instant else None


def format_notice(row, *, instant=None):
    instant = instant or now()
    title = VISIBILITY_PREFIX[row['visibility']] + row['title']
    meta = ' · '.join(str(v) for v in (row['source_name'], row['college'], row['published_at']) if v)
    score = f"相关度 {row['relevance_score']}"
    badges = ' · '.join(filter(None, (BADGES[row['visibility']], row['category'],
                                      KINDS.get(row['notice_kind']), score)))
    dates = []
    for key, label in [('deadline', '截止'), ('event_date', '活动')]:
        value = row[key]
        if value:
            left = schedule(value, instant)
            suffix = f' · 剩余 {left.days} 天 {left.seconds // 3600} 小时' if left is not None else ''
            dates.append(f'{label}（北京时间）{value}{suffix}')
    preview = (row['body_text'] or '')[:500] if row['visibility'] != PUBLIC else ''
    link = row['url'] or ''
    if is_private_im(row['source_type'], link) or not link.lower().startswith(('https://', 'http://')):
        link = ''
    lines = [title, f'{meta} · {score}', row['summary'], *dates, preview, link]
    heading = escape(title)
    if link:
        heading = f'<a style="color:#141413" href="{escape(link)}">{heading}</a>'
    dates_html = ''.join(f'<p style="padding:10px;background:#faf9f5;color:#9f452f">{escape(d)}</p>'
                         for d in dates)
    paragraphs = ''.join(f'<p>{escape(line)}</p>' for line in [row['summary'], *preview.splitlines()] if line)
    html = (f'<div style="color:#9f452f;font-size:13px">{escape(badges)}</div><h3>{heading}</h3>'
            f'<div style="color:#5e5d59">{escape(meta)}</div>{dates_html}{paragraphs}')
    return '\n'.join(filter(None, lines)), html


def upcoming_entries(db, instant, digest_score, *, include_events=False):
    rows = db.execute(f"""SELECT title, deadline, event_date, visibility FROM notices
                         WHERE is_notice AND NOT detail_pending AND relevance_score >= ?
                           AND NOT (source_type IN ({PRIVATE_IM_SQL}) AND notified_mode = 'baseline')
                           AND (deadline IS NOT NULL OR event_date IS NOT NULL)""",
                      (digest_score, *PRIVATE_IM_TYPES))
    entries = {}
    for row in rows:
        for key, label in [('deadline', ''), ('event_date', '活动 · ')]:
            if label and not include_events:
                continue
            value = row[key]
            left = schedule(value, instant)
            if left is None or left > timedelta(days=7):
                continue
            prefix = VISIBILITY_PREFIX[row['visibility']]
            text = f"{label}{value}（剩余 {left.days} 天 {left.seconds // 3600} 小时） · {prefix}{row['title']}"
            entries[text] = (left, text, BADGES[row['visibility']])
    return sorted(entries.values())


def upcoming(db, instant, digest_score):
    return [text for _, text, _ in upcoming_entries(db, instant, digest_score)]


def competition_matches_profile(comp, profile):
    """Return True if an external catalog competition matches the reader's profile.yaml preferences."""
    profile = profile or {}
    if profile.get('competition_mail_enabled') is False:
        return False

    identity = str(profile.get('身份') or '')
    is_undergrad = '本科' in identity
    is_grad = any(token in identity for token in ('研究生', '硕士', '博士'))
    audiences = set(comp.get('audiences') or ())
    if audiences:
        if is_undergrad and not is_grad and 'undergrad' not in audiences:
            return False
        if is_grad and not is_undergrad and not {'master', 'phd'}.intersection(audiences):
            return False

    tracks_override = [str(t).strip() for t in (profile.get('competition_tracks') or []) if str(t).strip()]
    tags_override = [str(t).strip() for t in (profile.get('competition_tags') or []) if str(t).strip()]
    comp_tags = set(comp.get('tags') or ())
    if tracks_override and comp.get('track') not in tracks_override:
        return False
    if tags_override and not comp_tags.intersection(tags_override):
        return False
    if tracks_override or tags_override:
        return True

    college_text = str(profile.get('学院') or '').strip()
    comp_colleges = [str(c).strip() for c in (comp.get('colleges') or []) if str(c).strip()]
    if college_text:
        tokens = [tok.strip() for tok in re.split(r'[/、，,\s]+', college_text) if tok.strip()]
        if any(
            tok in target or target in college_text
            for tok in tokens
            for target in comp_colleges
        ):
            return True
        if any(kw in college_text for kw in CIS_PROFILE_KEYWORDS):
            return comp.get('track') in CIS_RELEVANT_TRACKS or 'cis-ref' in comp_tags
        return (not comp_colleges) and ('cahe-84' in comp_tags or 'swu-campus' in comp_tags)
    return bool('cahe-84' in comp_tags or 'swu-campus' in comp_tags or not comp_colleges)


def upcoming_competition_entries(db, instant, catalog, profile, *, days=14):
    """Return profile-relevant external competition schedule items within the next 14 days."""
    if not catalog or (profile or {}).get('competition_mail_enabled') is False:
        return []
    states = {row['competition_id']: dict(row) for row in db.execute('SELECT * FROM competition_state')}
    entries = {}
    horizon = timedelta(days=days)
    for comp in catalog:
        if not competition_matches_profile(comp, profile):
            continue
        state = states.get(comp['id'])
        if not state:
            continue
        for key, label in (('registration_deadline', '官网报名截止 · '), ('competition_date', '比赛 · ')):
            value = state.get(key)
            left = schedule(value, instant)
            if left is None or left > horizon:
                continue
            text = f"{label}{value}（剩余 {left.days} 天 {left.seconds // 3600} 小时） · {comp['name']}"
            entries[text] = (left, text, '[学科竞赛]')
    return sorted(entries.values())


def format_competition(comp, state, *, reason='', instant=None):
    """Format a competition alert/digest card in both plain text and editorial HTML."""
    instant = instant or now()
    track_label = TRACK_LABELS.get(comp.get('track'), '学科竞赛')
    reason_label = {'urgent': '即将截止 ≤ 3 天', 'new': '新发现报名截止', 'digest': '官网赛程更新'}.get(reason, '')
    badges = ' · '.join(filter(None, ('学科竞赛', track_label, reason_label)))
    meta = ' · '.join(filter(None, (comp.get('organizer'), comp.get('team_size'), state.get('season_label'))))
    dates = []
    for key, label in (('registration_deadline', '官网报名截止'), ('competition_date', '比赛时间')):
        value = state.get(key)
        if value:
            left = schedule(value, instant)
            suffix = f' · 剩余 {left.days} 天 {left.seconds // 3600} 小时' if left is not None else ''
            dates.append(f'{label}（北京时间）{value}{suffix}')
    note = (state.get('summary_note') or comp.get('summary') or '').strip()
    link = safe_https_url(state.get('source_url')) or safe_https_url(comp.get('official_url')) or ''
    lines = [f"[学科竞赛] {comp['name']}", meta, note, *dates, link]
    heading = escape(comp['name'])
    if link:
        heading = f'<a style="color:#141413" href="{escape(link)}">{heading}</a>'
    dates_html = ''.join(
        f'<p style="padding:10px;background:#faf9f5;color:#9f452f">{escape(d)}</p>' for d in dates
    )
    note_html = f'<p>{escape(note)}</p>' if note else ''
    html = (
        f'<div style="color:#9f452f;font-size:13px">{escape(badges)}</div><h3>{heading}</h3>'
        f'<div style="color:#5e5d59">{escape(meta)}</div>{dates_html}{note_html}'
    )
    return '\n'.join(filter(None, lines)), html


def render_email_html(subject, *, kind, instant, cards, deadlines=None, public_base_url=''):
    base = safe_base_url(public_base_url)
    label = '即时通知' if len(cards) == 1 else f'紧急汇总 · {len(cards)} 条'
    schedule_html = ''
    if kind == 'digest':
        deadlines = deadlines or []
        label = f'日报 · {len(cards)} 条通知 · {len(deadlines)} 项日程'
        has_comp = any(badge == '[学科竞赛]' for _, _, badge in deadlines)
        heading_label = '近期截止与活动 · 7 天（含 14 天学科竞赛）' if has_comp else '近期截止与活动 · 7 天'
        schedule_html = f'<h3>{heading_label}</h3>'
        for left, text, badge in deadlines:
            urgent = left <= timedelta(days=3)
            color = '#9f452f' if urgent else '#5e5d59'
            tag = '≤ 3 天 · ' if urgent else ''
            schedule_html += f'<p style="color:{color}">{tag}{escape(badge)} · {escape(text)}</p>'
        if not deadlines:
            schedule_html += '<p>近 7 天暂无截止事项或活动</p>'
    elif kind == 'competition':
        label = '竞赛提醒' if len(cards) == 1 else f'竞赛提醒 · {len(cards)} 项'
    elif kind == 'alert':
        label = '运行告警'
    rows = ''.join(f'<tr><td style="padding:20px;background:#ffffff;border:1px solid #dedcd1">{c}</td></tr>'
                   for c in cards)
    footer = ''
    if base:
        if kind == 'competition':
            footer = (
                f'<a style="color:#9f452f" href="{escape(base)}/competitions/">查看学科竞赛索引</a>'
                f' · <a style="color:#5e5d59" href="{escape(base)}">打开通知索引</a>'
            )
        else:
            footer = (
                f'<a style="color:#9f452f" href="{escape(base)}">打开通知索引</a>'
                f' · <a style="color:#5e5d59" href="{escape(base)}/competitions/">学科竞赛</a>'
            )
    return ('<table role="presentation" width="100%" style="background:#faf9f5;color:#141413;line-height:1.65">'
            '<tr><td align="center"><table role="presentation" width="100%" style="max-width:640px">'
            f'<tr><td style="background:#9f452f;color:white;padding:14px">{label} · '
            f'{instant.astimezone(SHANGHAI):%Y-%m-%d %H:%M} 北京时间</td></tr>'
            f'<tr><td><h2>{escape(subject)}</h2>{schedule_html}</td></tr>{rows}'
            f'<tr><td style="padding:16px">{footer}</td></tr></table></td></tr></table>')


def render_alert_html(subject, body, *, instant, public_base_url=''):
    card = '<br>'.join(map(escape, body.splitlines())) + '<p>请检查服务状态及登录会话，处理后确认采集恢复。</p>'
    return render_email_html(subject, kind='alert', instant=instant, cards=[card], public_base_url=public_base_url)


class Mailer:
    def __init__(self, storage, profile, *, catalog=None):
        self.storage = storage
        self.profile = profile or {}
        self._catalog = catalog
        self.immediate_score = int(self.profile.get('immediate_score', 80))
        self.digest_score = int(self.profile.get('digest_score', 50))
        if not 0 <= self.digest_score < self.immediate_score <= 100:
            raise ValueError('邮件分数阈值必须满足 0 ≤ 日报 < 即时 ≤ 100')
        self.host = os.getenv('SMTP_HOST') or 'smtp.qiye.aliyun.com'
        self.tls = os.getenv('SMTP_TLS') or 'ssl'
        if self.tls not in ('ssl', 'starttls'):
            raise ValueError('SMTP_TLS 必须是 ssl 或 starttls')
        self.port = int(os.getenv('SMTP_PORT') or (465 if self.tls == 'ssl' else 587))
        self.user, self.password = os.getenv('SMTP_USER'), os.getenv('SMTP_PASSWORD')
        self.sender = os.getenv('MAIL_FROM') or self.user
        self.recipient = os.getenv('MAIL_TO')

    @property
    def configured(self):
        return bool(self.user and self.password and self.sender and self.recipient)

    def send(self, subject, text, html=None):
        message = EmailMessage()
        message['From'], message['To'] = self.sender, self.recipient
        message['Subject'] = ' '.join(subject.split())
        message.set_content(text)
        if html:
            message.add_alternative(html, subtype='html')
        context = ssl.create_default_context()
        smtp = (smtplib.SMTP_SSL(self.host, self.port, timeout=15, context=context) if self.tls == 'ssl'
                else smtplib.SMTP(self.host, self.port, timeout=15))
        try:
            if self.tls == 'starttls':
                smtp.starttls(context=context)
            smtp.login(self.user, self.password)
            smtp.send_message(message)
        finally:
            # Closing the connection does not change the SMTP submission result.
            with suppress(OSError):
                smtp.close()

    def deliver(self, db, kind, key, subject, text, html=None):
        if not self.configured:
            return False
        previous = db.execute('SELECT status FROM mail_log WHERE dedupe_key = ?', (key,)).fetchone()
        if previous and previous['status'] == 'sent':
            return True
        error = None
        try:
            self.send(subject, text, html)
        except (OSError, ValueError) as failure:
            error = type(failure).__name__
            logging.warning('SMTP 投递失败（%s）', error)
        db.execute("""INSERT INTO mail_log (kind, dedupe_key, subject, status, error, created_at)
                      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO UPDATE SET status = excluded.status,
                      error = excluded.error, created_at = excluded.created_at""",
                   (kind, key, subject, 'failed' if error else 'sent', error, now().isoformat(timespec='microseconds')))
        return error is None

    def send_alert(self, key, subject, body):
        if not self.configured:
            return False
        instant = now()
        with self.storage.connect(write=True) as db:
            prior = db.execute('SELECT last_sent_at FROM alert_cooldown WHERE alert_key = ?', (key,)).fetchone()
            if prior and datetime.fromisoformat(prior['last_sent_at']) > instant - timedelta(hours=6):
                return False
            html = render_alert_html(subject, body, instant=instant, public_base_url=os.getenv('PUBLIC_BASE_URL'))
            if not self.deliver(db, 'alert', uuid4().hex, subject, body, html):
                return False
            db.execute('INSERT OR REPLACE INTO alert_cooldown VALUES (?, ?)', (key, instant.isoformat()))
            return True

    def candidates(self, db, kind, instant):
        lower, upper = ((self.immediate_score, 101) if kind == 'immediate'
                        else (self.digest_score, self.immediate_score))
        rows = db.execute("""SELECT * FROM notices WHERE is_notice AND NOT detail_pending AND notified_mode = 'none'
                             AND relevance_score >= ? AND relevance_score < ?
                             ORDER BY relevance_score DESC, published_at DESC, id""", (lower, upper)).fetchall()
        cutoff = (instant - timedelta(days=7)).isoformat(timespec='seconds')
        groups = {}
        for row in rows:
            if is_private_im(row['source_type'], row['url']):
                # The conversation/message window identity already deduplicates poll and stream.
                groups[('im', row['id'])] = [row]
                continue
            is_private = row['visibility'] == PRIVATE_ONLY
            prior = db.execute(f"""SELECT notified_mode, notified_at FROM notices WHERE title_fingerprint = ?
                                  AND source_type NOT IN ({PRIVATE_IM_SQL}) AND (visibility = 'private_only') = ?
                                  AND notified_at >= ? ORDER BY notified_at LIMIT 1""",
                               (row['title_fingerprint'], *PRIVATE_IM_TYPES, is_private, cutoff)).fetchone()
            if prior:
                db.execute('UPDATE notices SET notified_mode = ?, notified_at = ? WHERE id = ?',
                           (prior['notified_mode'], prior['notified_at'], row['id']))
            else:
                groups.setdefault((is_private, row['title_fingerprint']), []).append(row)
        return list(groups.values())

    def _get_catalog(self, catalog=None):
        if catalog is not None:
            return catalog
        if self._catalog is not None:
            return self._catalog
        try:
            return load_catalog()
        except (OSError, ValueError):
            return []

    def _pending_competition_digest_items(self, db, instant, catalog):
        if not catalog or self.profile.get('competition_mail_enabled') is False:
            return []
        states = self.storage.competition_states(db)
        logged = {
            row['dedupe_key']: row['status']
            for row in db.execute("SELECT dedupe_key, status FROM mail_log WHERE dedupe_key LIKE 'comp-digest:%'")
        }
        items = []
        for comp in catalog:
            if not competition_matches_profile(comp, self.profile):
                continue
            state = states.get(comp['id'])
            if not state or not state.get('initialized'):
                continue
            reg_ddl = state.get('registration_deadline')
            left = schedule(reg_ddl, instant)
            if left is None:
                continue
            dedupe_key = f"comp-digest:{comp['id']}:{reg_ddl}"
            if logged.get(dedupe_key) in ('sent', 'baseline'):
                continue
            items.append((comp, state, dedupe_key))
        return items

    def send_batch(self, db, kind, groups, instant, slot=None, *, comp_items=None, catalog=None):
        rows = [group[0] for group in groups]
        ids = [row['id'] for group in groups for row in group]
        comp_items = comp_items or []
        comp_keys = [key for _, _, key in comp_items]
        key_seed = ' '.join(sorted([*ids, *comp_keys]))
        key = f'{kind}:' + (slot or sha256(key_seed.encode()).hexdigest())
        if kind == 'digest':
            subject = f'西大通知日报 · {instant:%m-%d %H:%M}'
        elif len(rows) == 1:
            subject = '[西大通知] ' + VISIBILITY_PREFIX[rows[0]['visibility']] + rows[0]['title']
        else:
            subject = f'[西大通知] 紧急汇总 · {len(rows)} 条'
        sections = [format_notice(row, instant=instant) for row in rows]
        sections.extend(
            format_competition(comp, state, reason='digest', instant=instant)
            for comp, state, _ in comp_items
        )
        text = [subject]
        entries = []
        if kind == 'digest':
            entries = upcoming_entries(db, instant, self.digest_score, include_events=True)
            comp_entries = upcoming_competition_entries(db, instant, catalog or [], self.profile, days=14)
            entries = sorted([*entries, *comp_entries], key=lambda item: (item[0], item[1]))
            text.extend(['近期截止（北京时间）', *([e[1] for e in entries] or ['近 7 天暂无截止事项'])])
        text.extend(section[0] for section in sections)
        html = render_email_html(subject, kind=kind, instant=instant, cards=[s[1] for s in sections],
                                 deadlines=entries, public_base_url=os.getenv('PUBLIC_BASE_URL'))
        if not self.deliver(db, kind, key, subject, '\n\n'.join(text), html):
            return False
        if ids:
            db.executemany('UPDATE notices SET notified_mode = ?, notified_at = ? WHERE id = ?',
                           [(kind, instant.isoformat(timespec='seconds'), identity) for identity in ids])
        if comp_keys:
            created = now().isoformat(timespec='microseconds')
            db.executemany("""INSERT INTO mail_log (kind, dedupe_key, subject, status, error, created_at)
                              VALUES ('competition-digest', ?, ?, 'sent', NULL, ?)
                              ON CONFLICT(dedupe_key) DO UPDATE SET status = 'sent', error = NULL,
                              created_at = excluded.created_at""",
                           [(ckey, subject, created) for ckey in comp_keys])
        return True

    def send_immediate(self):
        if not self.configured:
            return 0
        sent = 0
        for attempt in range(3):
            with self.storage.connect(write=True) as db:
                instant = now()
                groups = self.candidates(db, 'immediate', instant)
                if not groups:
                    break
                batch = groups if len(groups) > 3 else groups[:1]
                if not self.send_batch(db, 'immediate', batch, instant):
                    break
                sent += len(batch)
            if len(groups) == len(batch) or attempt == 2:
                break
            time.sleep(10)
        return sent

    def send_digest(self, slot=None, *, catalog=None):
        if not self.configured:
            return 0
        active_catalog = self._get_catalog(catalog)
        with self.storage.connect(write=True) as db:
            if slot and db.execute('SELECT 1 FROM digest_slots WHERE slot = ?', (slot,)).fetchone():
                return 0
            instant = now()
            groups = self.candidates(db, 'digest', instant)
            comp_items = self._pending_competition_digest_items(db, instant, active_catalog)
            if (groups or comp_items) and not self.send_batch(
                db, 'digest', groups, instant, slot, comp_items=comp_items, catalog=active_catalog
            ):
                return None
            if slot:
                db.execute('INSERT INTO digest_slots VALUES (?)', (slot,))
            return len(groups) + len(comp_items)

    def send_competition_alerts(self, *, catalog=None):
        """Send batched deduplicated immediate email for newly discovered or <=3d urgent competition deadlines."""
        if not self.configured or self.profile.get('competition_mail_enabled') is False:
            return 0
        active_catalog = self._get_catalog(catalog)
        if not active_catalog:
            return 0
        with self.storage.connect(write=True) as db:
            instant = now()
            states = self.storage.competition_states(db)
            logged = {
                row['dedupe_key']: row['status']
                for row in db.execute("SELECT dedupe_key, status FROM mail_log WHERE dedupe_key LIKE 'comp-%'")
            }
            alerts = []
            for comp in active_catalog:
                if not competition_matches_profile(comp, self.profile):
                    continue
                state = states.get(comp['id'])
                if not state:
                    continue
                reg_ddl = state.get('registration_deadline')
                left = schedule(reg_ddl, instant)
                if left is None:
                    continue
                if left <= timedelta(days=3):
                    urgent_key = f"comp-urgent:{comp['id']}:{reg_ddl}"
                    if logged.get(urgent_key) != 'sent':
                        alerts.append((comp, state, 'urgent', urgent_key))
                elif state.get('initialized'):
                    new_key = f"comp-new:{comp['id']}:{reg_ddl}"
                    if logged.get(new_key) not in ('sent', 'baseline'):
                        alerts.append((comp, state, 'new', new_key))
            if not alerts:
                return 0
            if len(alerts) == 1:
                subject = f"[西大竞赛] {alerts[0][0]['name']}"
            else:
                subject = f"[西大竞赛] 报名提醒 · {len(alerts)} 项"
            sections = [
                format_competition(comp, state, reason=reason, instant=instant)
                for comp, state, reason, _ in alerts
            ]
            plain = '\n\n'.join([subject, *(section[0] for section in sections)])
            html = render_email_html(
                subject,
                kind='competition',
                instant=instant,
                cards=[section[1] for section in sections],
                public_base_url=os.getenv('PUBLIC_BASE_URL'),
            )
            error = None
            try:
                self.send(subject, plain, html)
            except (OSError, ValueError) as failure:
                error = type(failure).__name__
                logging.warning('竞赛提醒 SMTP 投递失败（%s）', error)
            created = now().isoformat(timespec='microseconds')
            status = 'failed' if error else 'sent'
            db.executemany(
                """INSERT INTO mail_log (kind, dedupe_key, subject, status, error, created_at)
                   VALUES ('competition', ?, ?, ?, ?, ?)
                   ON CONFLICT(dedupe_key) DO UPDATE SET status = excluded.status,
                   error = excluded.error, created_at = excluded.created_at""",
                [(dedupe_key, subject, status, error, created) for _, _, _, dedupe_key in alerts],
            )
            return 0 if error else len(alerts)
