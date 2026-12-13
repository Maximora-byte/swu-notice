import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import timedelta
from pathlib import Path

from swu_notice.analyzer import analysis
from swu_notice.config import now
from swu_notice.exporter import calendar, export
from swu_notice.mailer import upcoming
from swu_notice.storage import SCHEMA, Storage


SOURCE = {'id': 'swu-test', 'name': '西南大学', 'type': 'school'}
AUDIENCE = {'scope': 'school', 'roles': ['master'], 'grades': ['2024'], 'campuses': ['beibei']}


class CalendarProfileTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.directory = Path(self.tmp.name)
        self.storage = Storage(self.directory / 'private')
        self.output = self.directory / 'public'

    def record(self, number, title, **details):
        return {
            **analysis(True, 85),
            'title': title,
            'url': f'https://www.swu.edu.cn/info/1/{number}.htm',
            'published_at': now().date().isoformat(),
            **details,
        }

    def row(self, title):
        with self.storage.connect() as db:
            return dict(db.execute('SELECT * FROM notices WHERE title = ?', (title,)).fetchone())

    def test_migration_is_nullable_idempotent_and_preserves_legacy_rows(self):
        legacy = self.directory / 'legacy'
        legacy.mkdir()
        with closing(sqlite3.connect(legacy / 'swu_notice.db')) as db, db:
            db.executescript(SCHEMA.replace('event_date TEXT,', '').replace('audience_profile TEXT,', ''))
            db.execute("""
                INSERT INTO notices (id, source_id, source_name, source_type, title, url,
                    published_at, fetched_at, visibility, detail_pending, is_notice,
                    relevance_score, deadline, title_fingerprint, notified_mode)
                VALUES ('old', 'swu-test', '西南大学', 'school', '旧通知', 'https://www.swu.edu.cn/old',
                    ?, ?, 'public', 0, 1, 89, '2099-03-01', '旧通知', 'baseline')
            """, (now().date().isoformat(), now().isoformat()))
        Storage(legacy)
        migrated = Storage(legacy)
        with migrated.connect() as db:
            fields = {record['name']: record for record in db.execute('PRAGMA table_info(notices)')}
            for name in ('event_date', 'audience_profile'):
                self.assertEqual('TEXT', fields[name]['type'])
                self.assertFalse(fields[name]['notnull'])
            row = db.execute("SELECT * FROM notices WHERE id = 'old'").fetchone()
            self.assertIsNone(row['event_date'])
            self.assertIsNone(row['audience_profile'])
            self.assertEqual('2099-03-01', row['deadline'])
            self.assertEqual(89, row['relevance_score'])
            self.assertEqual('baseline', row['notified_mode'])

    def test_insert_pending_upgrade_reclassification_and_ai_update_persist_fields(self):
        record = self.record(1, '开放选课', detail_pending=True)
        self.storage.record_source(SOURCE, [record])
        self.storage.record_source(SOURCE, [{
            **record, 'detail_pending': False, 'event_date': '2099-05-01', 'audience_profile': AUDIENCE,
        }])
        row = self.row(record['title'])
        self.assertEqual('2099-05-01', row['event_date'])
        self.assertEqual(AUDIENCE, json.loads(row['audience_profile']))
        second = {**AUDIENCE, 'roles': ['phd']}
        self.storage.reclassify_public_rows(lambda record, source: {
            **analysis(True, 60), 'event_date': '2099-05-02', 'audience_profile': second,
        })
        row = self.row(record['title'])
        self.assertEqual('2099-05-02', row['event_date'])
        self.assertEqual(second, json.loads(row['audience_profile']))
        self.storage.update_ai_analysis(row['id'], {
            **analysis(True, 66, notice_kind='report'), 'event_date': '2099-05-03',
            'audience_profile': AUDIENCE, 'summary_source': 'ai',
        })
        row = self.row(record['title'])
        self.assertIsNone(row['event_date'])
        self.assertEqual(AUDIENCE, json.loads(row['audience_profile']))

    def test_public_exports_both_tracks_without_leaking_pending_campus_or_private_fields(self):
        record = self.record(1, '面试及报名', event_date='2099-04-05', deadline='2099-04-01 14:30',
                             audience_profile=AUDIENCE)
        campus = self.record(2, '校内索引', campus_only=True, event_date='2099-05-01',
                             audience_profile=AUDIENCE)
        pending = self.record(3, '待确认索引', detail_pending=True, event_date='2099-05-02',
                              audience_profile=AUDIENCE)
        same_day = self.record(4, '同日报名与面试', event_date='2099-04-05 20:00', deadline='2099-04-05',
                               audience_profile=AUDIENCE)
        event_only = self.record(5, '讲座', event_date='2099-04-07', audience_profile=AUDIENCE)
        feishu = {'id': 'private-feishu', 'name': '飞书', 'type': 'feishu'}
        private = self.record(6, '私有消息', event_date='2099-05-03', audience_profile=AUDIENCE)
        self.storage.record_source(SOURCE, [record, campus, pending, same_day, event_only])
        self.storage.record_source(feishu, [private])
        # Even a malformed stored object must not introduce private score or free text keys.
        with self.storage.connect(write=True) as db:
            db.execute('UPDATE notices SET audience_profile = ? WHERE title = ?', (
                json.dumps({**AUDIENCE, 'relevance_score': 99, 'private_note': 'private profile'}),
                record['title'],
            ))
            # Exercise the export boundary even when legacy restricted rows hold derived fields.
            db.execute("UPDATE notices SET event_date = ?, audience_profile = ? "
                       "WHERE title IN (?, ?, ?)",
                       ('2099-05-04', json.dumps(AUDIENCE), campus['title'], pending['title'], private['title']))
        export(self.storage, [SOURCE, feishu], self.output)
        notices = {notice['title']: notice for notice in json.loads((self.output / 'notices.json').read_bytes())}
        public = notices[record['title']]
        self.assertEqual('2099-04-05', public['event_date'])
        self.assertEqual(AUDIENCE, public['audience_profile'])
        for notice in notices.values():
            self.assertNotIn('relevance_score', notice)
        for title in ('校内索引', '待确认索引'):
            self.assertTrue(notices[title]['campus_only'])
            self.assertNotIn('event_date', notices[title])
            self.assertNotIn('audience_profile', notices[title])
        self.assertNotIn('私有消息', notices)
        ics = (self.output / 'ddl.ics').read_bytes().decode().replace('\r\n ', '')
        self.assertEqual(4, ics.count('BEGIN:VEVENT\r\n'))
        self.assertIn(f"UID:{public['id']}@swu-notice", ics)
        self.assertIn(f"UID:{public['id']}-event@swu-notice", ics)
        self.assertIn('DTSTART:20990401T063000Z', ics)
        self.assertIn('CATEGORIES:截止', ics)
        self.assertIn('CATEGORIES:活动日程', ics)
        self.assertIn('SUMMARY:[活动] 讲座', ics)
        self.assertNotIn('209905', ics)

    def test_calendar_excludes_restricted_and_report_inputs_even_without_public_projection(self):
        base = {'id': 'x', 'title': '活动', 'url': 'https://www.swu.edu.cn/info/1/1.htm',
                'campus_only': False, 'event_date': '2099-03-02'}
        blocked = [
            {**base, 'detail_pending': True},
            {**base, 'visibility': 'campus_only'},
            {**base, 'visibility': 'private_only'},
            {**base, 'source_type': 'dingtalk'},
            {**base, 'notice_kind': 'report'},
        ]
        output = calendar([*blocked, {**base, 'id': 'valid'}, {**base, 'event_date': 'invalid'}]).decode()
        self.assertEqual(1, output.count('BEGIN:VEVENT'))
        self.assertIn('UID:valid-event@swu-notice', output)

    def test_malformed_legacy_audience_json_is_ignored(self):
        self.storage.record_source(SOURCE, [self.record(1, '活动', audience_profile=AUDIENCE)])
        with self.storage.connect(write=True) as db:
            db.execute("UPDATE notices SET audience_profile = 'not json'")
        export(self.storage, [SOURCE], self.output)
        [notice] = json.loads((self.output / 'notices.json').read_bytes())
        self.assertIsNone(notice.get('audience_profile'))

    def test_seven_day_mail_section_counts_only_hard_deadlines(self):
        instant = now().replace(hour=12, minute=0, second=0, microsecond=0)
        tomorrow = (instant.date() + timedelta(days=1)).isoformat()
        self.storage.record_source(SOURCE, [
            self.record(1, '活动无硬截止', event_date=tomorrow),
            self.record(2, '报名确有截止', deadline=tomorrow, event_date=tomorrow),
        ])
        with self.storage.connect() as db:
            reminders = upcoming(db, instant, 50)
        self.assertEqual(1, len(reminders))
        self.assertIn('报名确有截止', reminders[0])


if __name__ == '__main__':
    unittest.main()
