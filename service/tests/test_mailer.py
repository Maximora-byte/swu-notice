import os
import tempfile
import unittest
from datetime import time, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from swu_notice.analyzer import analysis
from swu_notice.cli import digest_due
from swu_notice.competitions import validate_catalog
from swu_notice.config import now
from swu_notice.mailer import Mailer, competition_matches_profile
from swu_notice.storage import Storage


SOURCE = {'id': 'cis-gztz', 'name': '学院工作通知', 'type': 'college', 'college': '计算机与信息科学学院'}
SMTP = {'SMTP_HOST': 'smtp.example.org', 'SMTP_USER': 'sender@example.org', 'SMTP_PASSWORD': 'fixture',
        'SMTP_TLS': 'ssl', 'SMTP_PORT': '465', 'MAIL_FROM': '', 'MAIL_TO': 'reader@example.org'}


@patch.dict(os.environ, SMTP)
class MailerTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.storage = Storage(Path(temporary.name))

    def record(self, number, title, relevance_score, **details):
        return {'title': title, 'url': f'https://cis.swu.edu.cn/info/1/{number}.htm',
                'published_at': now().date().isoformat(), **analysis(True, relevance_score), **details}

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    @patch.dict(os.environ, PUBLIC_BASE_URL='https://example.org')
    def test_editorial_digest_and_alert(self, smtp):
        mailer = Mailer(self.storage, {})
        day = (now().date() + timedelta(days=2)).isoformat()
        self.storage.record_source(SOURCE, [
            self.record(1, '公开课', 65, category='教务培养', event_date=day),
            self.record(2, '提交材料', 65, campus_only=True, deadline=day, body_text='第一行\n第二行')], stream=True)
        self.assertEqual(mailer.send_digest(), 2)
        send = smtp.return_value.send_message
        html = send.call_args.args[0].get_body('html').get_content()
        for token in ('#faf9f5', '#9f452f', '公开', '教务培养', '通知预告', '活动', day,
                      '校内限定', 'https://example.org', '<p>第二行</p>', '≤ 3 天'):
            self.assertIn(token, html)
        self.assertTrue(mailer.send_alert('vpn', '<过期>\r\nBcc: x', '<请登录>'))
        message = send.call_args.args[0]
        self.assertNotIn('\n', message['Subject'])
        self.assertIn('<请登录>', message.get_body('plain').get_content())
        for token in ('&lt;过期&gt;', '&lt;请登录&gt;'):
            self.assertIn(token, message.get_body('html').get_content())

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    @patch.dict(os.environ, PUBLIC_BASE_URL='javascript:bad')
    def test_private_card(self, smtp):
        self.storage.record_source(dict(SOURCE, type='feishu'), [
            self.record(1, '<script>x</script>\r\nBcc: x', 95, url='feishu://message/secret',
                        body_text='<b>xss</b>\n' + 'Z' * 600)], stream=True)
        self.assertEqual(Mailer(self.storage, {}).send_immediate(), 1)
        message = smtp.return_value.send_message.call_args.args[0]
        html = message.get_body('html').get_content()
        self.assertIn('仅本人', html)
        for token in ('<script>', '<b>xss', 'href=', 'feishu://', 'Z' * 490):
            self.assertNotIn(token, html)
        self.assertIn('&lt;b&gt;xss', html)
        self.assertNotIn('\n', message['Subject'])

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    def test_scheduled_digest_retries_within_window_and_only_completes_once(self, smtp_class):
        mailer = Mailer(self.storage, {})
        settings = SimpleNamespace(digest_times=[time(18, 30)])
        self.storage.record_source(SOURCE, [self.record(51, '创建历史基线', 30)])
        self.storage.record_source(SOURCE, [self.record(52, '今日日报活动', 60)])
        transport = smtp_class.return_value
        transport.send_message.side_effect = [TimeoutError(), None]
        slot = now().replace(hour=18, minute=30, second=0, microsecond=0)
        key = slot.isoformat(timespec='minutes')
        with patch('swu_notice.cli.now', return_value=slot + timedelta(minutes=2)), self.assertLogs(level='WARNING'):
            digest_due(settings, mailer)
        self.assertFalse(self.storage.digest_sent(key))
        with patch('swu_notice.cli.now', return_value=slot + timedelta(minutes=29, seconds=59)):
            digest_due(settings, mailer)
            digest_due(settings, mailer)
        self.assertTrue(self.storage.digest_sent(key))
        self.storage.record_source(SOURCE, [self.record(53, '下一班日报活动', 60)])
        with patch('swu_notice.cli.now', return_value=slot + timedelta(minutes=30)):
            digest_due(settings, mailer)
        self.assertEqual(transport.send_message.call_count, 2)

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    def test_baseline_thresholds_and_idempotency(self, smtp_class):
        mailer = Mailer(self.storage, {})
        transport = smtp_class.return_value
        self.storage.record_source(SOURCE, [self.record(10, '之前的即时公告', 100)])
        self.assertEqual(mailer.send_immediate(), 0)
        self.assertEqual(mailer.send_digest(), 0)
        transport.send_message.assert_not_called()

        deadline = (now() + timedelta(days=2)).strftime('%Y-%m-%d %H:%M')
        self.storage.record_source(SOURCE, [
            self.record(11, '通知：选课', 80),
            self.record(12, '下载校内表格', 79, campus_only=True, deadline=deadline,
                        summary='带上个人材料', body_text='校内内容 <须本人提交> ' + '字' * 501 + '超过五百字'),
            self.record(13, '报名活动', 50),
            self.record(14, '低分公告', 49),
        ])
        self.assertEqual(mailer.send_immediate(), 1)
        self.assertEqual(mailer.send_digest(slot='slot-a'), 2)
        self.assertEqual(mailer.send_digest(slot='slot-a'), 0)
        self.assertEqual(mailer.send_immediate(), 0)
        self.assertEqual(transport.send_message.call_count, 2)
        immediate, digest = [call.args[0] for call in transport.send_message.call_args_list]
        self.assertIn('通知：选课', immediate['Subject'])
        self.assertIn('通知日报', digest['Subject'])
        plain = digest.get_body(preferencelist=('plain',)).get_content()
        html = digest.get_body(preferencelist=('html',)).get_content()
        self.assertIn('近期截止', plain)
        self.assertIn('[校内限定] 下载校内表格', plain)
        self.assertIn('带上个人材料', plain)
        self.assertIn('校内内容 <须本人提交>', plain)
        self.assertIn('校内内容 &lt;须本人提交&gt;', html)
        self.assertIn('报名活动', html)
        self.assertNotIn('超过五百字', plain)
        self.assertNotIn('低分公告', plain)

        second_source = {**SOURCE, 'id': 'cis-hdyg'}
        self.storage.record_source(second_source, [self.record(15, '之前的另一个通知', 80)])
        self.storage.record_source(second_source, [self.record(16, '通知 选课！', 90)])
        self.assertEqual(mailer.send_immediate(), 0)
        self.assertEqual(transport.send_message.call_count, 2)

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    def test_combined_batch_retry_and_alert_cooldown(self, smtp_class):
        transport = smtp_class.return_value
        mailer = Mailer(self.storage, {})
        self.storage.record_source(SOURCE, [self.record(10, '创建基线', 20)])
        self.storage.record_source(SOURCE, [self.record(i, f'即时通知 {i}', 95) for i in range(11, 15)])
        transport.send_message.side_effect = [TimeoutError(), None, None, None]
        self.assertEqual(mailer.send_immediate(), 0)
        self.assertEqual(mailer.send_immediate(), 4)
        self.assertIn('紧急汇总', transport.send_message.call_args.args[0]['Subject'])
        self.assertTrue(mailer.send_alert('session:portal', '会话过期', '请重新登录'))
        self.assertFalse(mailer.send_alert('session:portal', '会话过期', '请重新登录'))
        self.storage.clear_alert('session:portal')
        self.assertTrue(mailer.send_alert('session:portal', '会话过期', '请重新登录'))
        with self.storage.connect() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM mail_log WHERE status = "sent"').fetchone()[0], 3)

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    def test_private_dingtalk_alerts_and_digest_reach_only_configured_inbox(self, smtp_class):
        dingtalk = {'id': 'dws', 'name': '钉钉', 'type': 'dingtalk'}
        mailer = Mailer(self.storage, {})
        transport = smtp_class.return_value
        deadline = (now() + timedelta(days=2)).strftime('%Y-%m-%d %H:%M')
        old = self.record(1, '历史钉钉通知', 95, url='dingtalk://message/old', deadline=deadline)
        self.storage.record_source(dingtalk, [old], cursor='2026-12-08 10:00:00')
        self.storage.record_source(SOURCE, [self.record(2, '官网基线', 30)])
        self.storage.record_source(SOURCE, [self.record(3, '评教通知', 85)])
        self.assertEqual(mailer.send_immediate(), 1)

        high = self.record(4, '评教通知', 90, url='dingtalk://message/high',
                           conversation_name='教学群', summary='今日完成评教', body_text='群消息原文')
        medium = self.record(5, '填表通知', 65, url='dingtalk://message/medium',
                             summary='提交期末表格', body_text='填表细节', deadline=deadline)
        self.storage.record_source(dingtalk, [high, medium], stream=True)
        self.assertEqual(mailer.send_immediate(), 1)
        self.storage.record_source(dingtalk, [high, medium], cursor='2026-12-08 13:00:00')
        self.assertEqual(mailer.send_immediate(), 0)
        self.assertEqual(mailer.send_digest(slot='private-digest'), 1)
        self.assertEqual(transport.send_message.call_count, 3)
        _, immediate, digest = [call.args[0] for call in transport.send_message.call_args_list]
        for message in (immediate, digest):
            self.assertEqual(message['To'], SMTP['MAIL_TO'])
            self.assertNotIn('dingtalk://message/', message.as_string())
        self.assertIn('[仅本人] 评教通知', immediate['Subject'])
        plain = immediate.get_body(preferencelist=('plain',)).get_content()
        self.assertIn('教学群', plain)
        self.assertIn('今日完成评教', plain)
        self.assertIn('群消息原文', plain)
        digest_text = digest.get_body(preferencelist=('plain',)).get_content()
        self.assertIn('提交期末表格', digest_text)
        self.assertIn('填表细节', digest_text)
        self.assertIn(f'{deadline}（剩余', digest_text)
        self.assertNotIn('历史钉钉通知', digest_text)

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    @patch.dict(os.environ, PUBLIC_BASE_URL='https://example.org')
    def test_external_competition_profile_matching_digest_and_deduped_alerts(self, smtp_class):
        catalog = validate_catalog({
            'competitions': [
                {
                    'id': 'mcm-icm', 'name': '美国大学生数学建模竞赛（MCM/ICM）', 'short_name': '美赛',
                    'track': 'math-data', 'organizer': 'COMAP', 'official_url': 'https://www.comap.com/contests/mcm-icm',
                    'tags': ['cis-ref'], 'audiences': ['undergrad'], 'colleges': [],
                    'team_size': '1–3人组队', 'typical_months': [1, 2], 'summary': '国际数学建模赛事',
                    'match_patterns': {'include': ['MCM/ICM'], 'exclude': []},
                },
                {
                    'id': 'cpipc-grad', 'name': '中国研究生创新实践系列大赛', 'short_name': '研创赛',
                    'track': 'general-academic', 'organizer': '中国学位与研究生教育学会',
                    'official_url': 'https://cpipc.acge.org.cn/',
                    'tags': ['grad-series'], 'audiences': ['master', 'phd'], 'colleges': [],
                    'team_size': '1–5人组队', 'typical_months': [5, 6], 'summary': '研究生系列赛事',
                    'match_patterns': {'include': ['研究生创新实践'], 'exclude': []},
                },
                {
                    'id': 'icpc', 'name': 'ICPC 国际大学生程序设计竞赛', 'short_name': 'ICPC',
                    'track': 'algorithm', 'organizer': 'ICPC', 'official_url': 'https://icpc.global/',
                    'tags': ['cahe-84', 'ceracu-28', 'cis-ref'], 'audiences': ['undergrad'],
                    'colleges': ['计算机与信息科学学院 / 软件学院'],
                    'team_size': '3人1机', 'typical_months': [10, 11], 'summary': '算法竞赛',
                    'match_patterns': {'include': ['ICPC'], 'exclude': []},
                },
            ]
        })
        cis_profile = {'身份': '西南大学本科生', '学院': '计算机与信息科学学院 / 软件学院'}
        self.assertTrue(competition_matches_profile(catalog[0], cis_profile))
        self.assertFalse(competition_matches_profile(catalog[1], cis_profile))
        self.assertTrue(competition_matches_profile(catalog[2], cis_profile))
        self.assertFalse(competition_matches_profile(catalog[0], {**cis_profile, 'competition_mail_enabled': False}))
        self.assertFalse(competition_matches_profile(catalog[0], {**cis_profile, 'competition_tracks': ['algorithm']}))
        self.assertTrue(competition_matches_profile(catalog[2], {**cis_profile, 'competition_tags': ['ceracu-28']}))

        transport = smtp_class.return_value
        mailer = Mailer(self.storage, cis_profile, catalog=catalog)
        ddl_10d = (now().date() + timedelta(days=10)).isoformat()
        ddl_2d = (now().date() + timedelta(days=2)).isoformat()
        evt_12d = (now().date() + timedelta(days=12)).isoformat()

        # 1) Uninitialized baseline row (initialized=0) with >3d deadline must NOT trigger comp-new alert
        self.storage.upsert_competition_state(
            'mcm-icm', registration_deadline=ddl_10d, competition_date=evt_12d,
            source_url='https://www.comap.com/contests/mcm-icm', confidence='official_site', initialized=0,
        )
        self.assertEqual(0, mailer.send_competition_alerts())
        transport.send_message.assert_not_called()

        # 2) Post-baseline discovery (initialized=1) triggers comp-new ONCE; urgent <=3d triggers comp-urgent ONCE
        self.storage.upsert_competition_state(
            'mcm-icm', registration_deadline=ddl_10d, competition_date=evt_12d,
            source_url='https://www.comap.com/contests/mcm-icm', confidence='official_site', initialized=1,
        )
        self.storage.upsert_competition_state(
            'icpc', registration_deadline=ddl_2d,
            source_url='https://icpc.global/', confidence='official_site', initialized=0,
        )
        self.storage.upsert_competition_state(
            'cpipc-grad', registration_deadline=ddl_2d,
            source_url='https://cpipc.acge.org.cn/', confidence='official_site', initialized=1,
        )
        self.assertEqual(2, mailer.send_competition_alerts())
        self.assertEqual(0, mailer.send_competition_alerts())
        self.assertEqual(1, transport.send_message.call_count)
        alert_msg = transport.send_message.call_args.args[0]
        self.assertEqual('[西大竞赛] 报名提醒 · 2 项', alert_msg['Subject'])
        alert_html = alert_msg.get_body('html').get_content()
        self.assertIn('https://example.org/competitions/', alert_html)
        self.assertIn('美国大学生数学建模竞赛', alert_html)
        self.assertIn('ICPC', alert_html)
        self.assertNotIn('中国研究生创新实践系列大赛', alert_html)

        with self.storage.connect() as db:
            keys = {row['dedupe_key'] for row in db.execute("SELECT dedupe_key FROM mail_log WHERE status = 'sent'")}
        self.assertIn(f'comp-new:mcm-icm:{ddl_10d}', keys)
        self.assertIn(f'comp-urgent:icpc:{ddl_2d}', keys)

        # 3) Daily digest merges 14-day upcoming competition schedule entries ([学科竞赛]) + newly discovered cards
        sent_digest = mailer.send_digest(slot='comp-digest-slot')
        self.assertEqual(1, sent_digest)
        digest_msg = transport.send_message.call_args.args[0]
        digest_html = digest_msg.get_body('html').get_content()
        self.assertIn('[学科竞赛]', digest_html)
        self.assertIn(ddl_10d, digest_html)
        self.assertIn(evt_12d, digest_html)
        self.assertIn(ddl_2d, digest_html)


if __name__ == '__main__':
    unittest.main()
