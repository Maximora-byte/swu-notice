import json
import os
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import Mock, patch

from swu_notice.analyzer import Analyzer, analysis
from swu_notice.cli import main, poll_feishu
from swu_notice.config import Settings, now
from swu_notice.exporter import export
from swu_notice.feishu_lark import FEISHU_SOURCE, FeishuLark
from swu_notice.keepalive import Keepalive
from swu_notice.mailer import Mailer
from swu_notice.storage import Storage


def group(identity, name, mode='group', status='normal', external=False):
    return {'chat_id': identity, 'name': name, 'chat_mode': mode, 'chat_status': status, 'external': external}


GROUPS = [group('oc_course', '课程事务'), group('oc_topic', '公开讲座', 'topic'),
          group('oc_external', '外部群', external=True), group('oc_muted', '静音闲聊'),
          group('oc_p2p', '私人会话', 'p2p'), group('oc_closed', '关闭群', status='closed')]
ENV = {'OPENAI_API_KEY': '', 'SMTP_HOST': 'smtp.example.org', 'SMTP_USER': 'sender@example.org',
       'SMTP_PASSWORD': 'fixture', 'SMTP_TLS': 'ssl', 'SMTP_PORT': '465', 'MAIL_FROM': '',
       'MAIL_TO': 'reader@example.org', 'LARK_BIN': 'lark-fixture', 'FEISHU_IDENTITY': 'user',
       'FEISHU_ENABLED': 'true', 'DWS_ENABLED': 'false'}


def message(identity, content, when, **more):
    return {'message_id': f'om_{identity}', 'sender': {'id': 'ou_teacher'},
            'create_time': str(int(when.timestamp() * 1000)), 'msg_type': 'text', 'content': content, **more}


class FeishuTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, ENV))
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.storage = Storage(self.root / 'private')
        self.settings = Settings()
        self.clock = now().replace(second=0, microsecond=0)
        self.clock += timedelta(minutes=2 - self.clock.minute % 5)
        self.payloads = {}
        self.calls = []
        self.token_status = 'valid'

    def reply(self, args, **_options):
        self.calls.append(args)
        if '+chat-list' in args:
            groups = [row for row in GROUPS if '--exclude-muted' not in args or row['chat_id'] != 'oc_muted']
            payload = {'data': {'chats': groups}, 'meta': {'pagination': {'complete': True}}}
        elif 'status' in args:
            payload = {'identities': {'user': {'available': True, 'tokenStatus': self.token_status},
                                      'bot': {'available': True}}}
        else:
            group_id = args[args.index('--chat-id') + 1]
            payload = self.payloads.get(group_id, {'data': {'messages': [], 'has_more': False}})
        return subprocess.CompletedProcess(args, 0, stdout=json.dumps(payload, ensure_ascii=False), stderr='')

    def poll(self, mailer, clock=None):
        with patch('swu_notice.feishu_lark.now', return_value=clock or self.clock), \
             patch('swu_notice.feishu_lark.subprocess.run', side_effect=self.reply):
            return poll_feishu(self.settings, self.storage, mailer, {})

    def test_null_chat_and_message_lists_advance_cursor(self):
        mailer = Mock()
        complete = {'pagination': {'complete': True}}
        for chat_rows in (None, [GROUPS[0]]):
            with self.subTest(chats=chat_rows):
                self.clock += timedelta(minutes=5)
                replies = [{'ok': True, 'data': {'chats': chat_rows, 'has_more': False}, 'meta': complete}]
                if chat_rows:
                    replies.append({'ok': True, 'data': {'messages': None, 'has_more': False}, 'meta': complete})
                commands = [subprocess.CompletedProcess([], 0, stdout=json.dumps(payload), stderr='')
                            for payload in replies]
                with patch('swu_notice.feishu_lark.now', return_value=self.clock), \
                     patch('swu_notice.feishu_lark.subprocess.run', side_effect=commands) as run:
                    self.assertFalse(poll_feishu(self.settings, self.storage, mailer, {}))
                self.assertEqual(run.call_count, len(replies))
                cursor = self.clock.replace(minute=self.clock.minute - self.clock.minute % 5)
                self.assertEqual(self.storage.last_cursor('feishu'), cursor.strftime('%Y-%m-%d %H:%M:%S'))
        self.assertEqual(self.storage.known_urls(), {})
        mailer.send_alert.assert_not_called()

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    def test_windows_filter_and_private_delivery(self, smtp_class):
        mailer, smtp = Mailer(self.storage, {}), smtp_class.return_value
        old = self.clock - timedelta(minutes=10)
        self.payloads['oc_course'] = {'messages': [message(1, '历史考试通知', old)], 'has_more': False}
        self.assertFalse(self.poll(mailer))
        smtp.send_message.assert_not_called()
        cursor = self.storage.last_cursor('feishu')
        self.assertTrue(cursor)
        first = next(args for args in self.calls if '+chat-messages-list' in args)
        start = datetime.fromisoformat(first[first.index('--start') + 1])
        end = datetime.fromisoformat(first[first.index('--end') + 1])
        self.assertEqual(end - start, timedelta(hours=24))
        self.assertEqual(end.utcoffset(), timedelta(hours=8))
        self.assertIn('--no-reactions', first)
        self.assertIn('--page-all', first)
        self.assertIn('--exclude-muted', self.calls[0])
        fetched = {args[args.index('--chat-id') + 1] for args in self.calls if '--chat-id' in args}
        self.assertEqual(fetched, {'oc_course', 'oc_topic', 'oc_external'})

        current = self.clock + timedelta(minutes=5)
        ddl = (now() + timedelta(days=1)).strftime('%Y年%m月%d日 17:00')
        self.payloads['oc_course'] = {'data': {'messages': [
            message(2, '{"text":"飞书私有标记考试通知"}', current),
            message(3, {'zh_cn': {'content': [[{'tag': 'text', 'text': f'截止 {ddl} 填表'}]]}}, current),
            message(4, '已删除私有标记', current, deleted=True),
            {**message(5, '系统私有标记', current), 'msg_type': 'system'},
            {**message(6, '收到', current), 'sender': 'ou_student'},
        ], 'has_more': False}}
        self.payloads['oc_topic'] = {'messages': [message(7, f'飞书讲座私有标记，报名截止 {ddl}', current)]}
        self.assertFalse(self.poll(mailer, self.clock + timedelta(minutes=15)))
        self.assertNotEqual(cursor, self.storage.last_cursor('feishu'))
        with self.storage.connect() as db:
            rows = db.execute('SELECT * FROM notices').fetchall()
        self.assertEqual(len(rows), 4)
        self.assertTrue(all(row['visibility'] == 'private_only' for row in rows))
        self.assertTrue(any(row['body_text'] == '收到' and not row['is_notice'] for row in rows))
        self.assertEqual(smtp.send_message.call_count, 1)
        self.assertEqual(mailer.send_digest(), 1)
        sent = [call.args[0] for call in smtp.send_message.call_args_list]
        self.assertEqual([email['To'] for email in sent], [ENV['MAIL_TO']] * 2)
        plain = sent[0].get_body(preferencelist=('plain',)).get_content()
        self.assertIn('飞书私有标记考试通知', plain)
        self.assertIn('填表', plain)
        digest = sent[1].get_body(preferencelist=('html',)).get_content()
        self.assertIn('飞书讲座私有标记', digest)
        self.assertIn('剩余', digest)
        self.assertNotIn('历史考试通知', digest)
        self.assertNotIn('feishu://', ''.join(email.as_string() for email in sent))

        self.storage.record_source(FEISHU_SOURCE, [{**analysis(True, 99), 'visibility': 'public',
            'title': '误标飞书私有', 'url': 'https://example.org/mislabelled-feishu'}], stream=True)
        output = self.root / 'public'
        export(self.storage, [{**FEISHU_SOURCE, 'visibility': 'public'}], output)
        self.assertEqual(json.loads((output / 'notices.json').read_bytes()), [])
        self.assertEqual(json.loads((output / 'sources.json').read_bytes()), [])
        self.assertNotIn(b'<item>', (output / 'rss.xml').read_bytes())
        self.assertNotIn(b'BEGIN:VEVENT', (output / 'ddl.ics').read_bytes())

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    def test_partial_group_preserves_cursor_and_expired_token_alert_cools_down(self, smtp_class):
        mailer = Mailer(self.storage, {})
        self.assertFalse(self.poll(mailer))
        baseline = self.storage.last_cursor('feishu')
        self.payloads['oc_topic'] = {'data': {'messages': [], 'has_more': True}}
        with self.assertLogs(level='WARNING'):
            self.assertTrue(self.poll(mailer, self.clock + timedelta(minutes=15)))
        self.assertEqual(baseline, self.storage.last_cursor('feishu'))
        self.token_status = 'expired'
        adapter = FeishuLark({}, binary='lark-fixture')
        keepalive = Keepalive(Mock(proxy_url=None), None, [], mailer.send_alert, feishu_auth=adapter.auth_status)
        with patch('swu_notice.feishu_lark.subprocess.run', side_effect=self.reply):
            self.assertEqual(keepalive.run(force=True)['feishu']['status'], 'expired')
            self.assertEqual(keepalive.run(force=True)['feishu']['status'], 'expired')
            self.assertEqual(self.calls[-1], ['lark-fixture', 'auth', 'status', '--json'])
        self.assertEqual(smtp_class.return_value.send_message.call_count, 1)
        self.assertIn('飞书需要重新授权', smtp_class.return_value.send_message.call_args.args[0]['Subject'])

    def test_group_filters_and_short_prefilter(self):
        adapter = FeishuLark({'include_groups': ['oc_course', '^公开'], 'exclude_groups': ['oc_topic'],
                             'include_external': False}, binary='lark-fixture', identity='bot')
        with patch('swu_notice.feishu_lark.subprocess.run', side_effect=self.reply):
            self.assertEqual([item['chat_id'] for item in adapter.groups()], ['oc_course'])
        self.assertNotIn('--exclude-muted', self.calls[0])
        client = Mock()
        result = Analyzer({}, client).analyze({'title': '收到', 'body_text': '收到'}, FEISHU_SOURCE)
        self.assertFalse(result['is_notice'])
        client.chat.completions.create.assert_not_called()
        notice = Analyzer({}).analyze({'title': '填表', 'body_text': '请填表'}, FEISHU_SOURCE)
        self.assertTrue(notice['is_notice'])

    def test_run_once_reports_either_private_failure_and_runs_both(self):
        env = {'DATA_DIR': str(self.root / 'private'), 'DWS_ENABLED': 'true'}
        with patch.dict(os.environ, env), patch('swu_notice.cli.collect', return_value=False), \
             patch('swu_notice.cli.poll_dingtalk', return_value=True) as ding, \
             patch('swu_notice.cli.poll_feishu', return_value=False) as fei:
            self.assertEqual(main(['run-once', '--no-mail']), 1)
            ding.assert_called_once()
            fei.assert_called_once()
            ding.return_value, fei.return_value = False, True
            self.assertEqual(main(['run-once', '--no-mail']), 1)
            fei.return_value = False
            self.assertEqual(main(['run-once', '--no-mail']), 0)


if __name__ == '__main__':
    unittest.main()
