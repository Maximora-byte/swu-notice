import json
import os
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import Mock, patch

from swu_notice.analyzer import Analyzer, analysis
from swu_notice.cli import poll_dingtalk
from swu_notice.config import Settings, now
from swu_notice.dingtalk_dws import DINGTALK_SOURCE, DingtalkDWS
from swu_notice.exporter import export
from swu_notice.mailer import Mailer
from swu_notice.storage import Storage

GROUPS = [
    {'conversationId': 'fixture-class', 'name': '课务群', 'type': 'INTERNAL_GROUP', 'memberCount': 10},
    {'conversationId': 'fixture-work', 'name': '工作通知:西南大学', 'type': 'WORK_NOTICE', 'memberCount': 0},
    {'conversationId': 'fixture-org', 'name': '工作通知:测试组织', 'type': 'INTERNAL_GROUP', 'memberCount': 0},
    {'conversationId': 'fixture-ext', 'name': '外部群', 'type': 'GROUP', 'memberCount': 20},
    {'conversationId': 'fixture-noise', 'name': '闲聊群', 'type': 'INTERNAL_GROUP', 'memberCount': 20},
]
ENV = {'OPENAI_API_KEY': '', 'SMTP_HOST': 'smtp.example.org', 'SMTP_USER': 'sender@example.org',
       'SMTP_PASSWORD': 'fixture', 'SMTP_TLS': 'ssl', 'SMTP_PORT': '465', 'MAIL_FROM': '',
       'MAIL_TO': 'reader@example.org', 'DWS_BIN': 'fixture-dws', 'DWS_PROFILE': 'fixture-profile'}


def message(number, text, timestamp, sender='fixture-teacher'):
    return {'openMessageId': str(number), 'content': text, 'senderOpenDingTalkId': sender,
            'sender': '测试发送人', 'createTime': int(timestamp.timestamp() * 1000)}


def conversation(index, *messages, single=False):
    group = GROUPS[index]
    return {'openConversationId': group['conversationId'], 'title': group['name'],
            'singleChat': single, 'messages': list(messages)}


def response(*conversations, has_more=False):
    return {'success': True, 'result': {'conversationMessagesList': list(conversations),
                                       'hasMore': has_more, 'nextCursor': 'fixture-cursor' if has_more else ''},
            **({'complete': False, 'stopReason': 'page_limit'} if has_more else {})}


class DingtalkTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, ENV))
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.storage = Storage(self.root / 'private')
        self.settings = Settings()
        self.clock = now().replace(second=0, microsecond=0)
        self.clock += timedelta(minutes=2 - self.clock.minute % 5)
        self.payload = response()
        self.command_args = []

    def subprocess_reply(self, args, **_options):
        self.command_args.append(args)
        if '+my-groups' in args:
            payload = {'complete': True, 'hasMore': False, 'count': len(GROUPS), 'groups': GROUPS}
        else:
            payload = self.payload
        if isinstance(payload, subprocess.CompletedProcess):
            return payload
        return subprocess.CompletedProcess(args, 0, stdout=json.dumps(payload, ensure_ascii=False), stderr='')

    def poll(self, mailer, clock=None):
        with patch('swu_notice.dingtalk_dws.now', return_value=clock or self.clock), \
             patch('swu_notice.dingtalk_dws.subprocess.run', side_effect=self.subprocess_reply):
            poll_dingtalk(self.settings, self.storage, mailer, {})

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    def test_baseline_cursor_merging_and_private_delivery(self, smtp_class):
        mailer = Mailer(self.storage, {})
        smtp = smtp_class.return_value
        old = self.clock - timedelta(minutes=12)
        self.payload = response(conversation(0, message(1, '历史考试通知', old)))
        self.poll(mailer)
        cursor = self.storage.last_cursor('dingtalk')
        self.assertIsNotNone(cursor)
        args = next(args for args in self.command_args if 'list-all' in args)
        self.assertEqual(args[args.index('--profile') + 1], 'fixture-profile')
        self.assertEqual(args[0], 'fixture-dws')
        self.assertIn('--page-all', args)
        self.assertIn('--no-reactions', args)
        start = datetime.fromisoformat(args[args.index('--start') + 1])
        end = datetime.fromisoformat(args[args.index('--end') + 1])
        self.assertEqual(end - start, timedelta(hours=24))
        self.assertIn('--page-all', next(args for args in self.command_args if '+my-groups' in args))
        smtp.send_message.assert_not_called()

        current = self.clock + timedelta(minutes=5)
        ddl = (now() + timedelta(days=1)).strftime('%Y年%m月%d日 17:00')
        self.payload = response(
            conversation(0, message(2, '测试群私有标记：考试通知', current),
                         message(3, f'请在 {ddl} 前填表', current + timedelta(seconds=30)),
                         message(4, '收到', current, sender='fixture-student')),
            conversation(1, message(5, f'测试工作私有标记：材料确认截至 {ddl}', current)),
            conversation(2, message(6, '其他组织私有标记：考试通知', current)),
            conversation(3, message(7, '外部群私有标记：考试通知', current)),
            conversation(0, message(8, '单聊私有标记：考试通知', current), single=True),
        )
        self.poll(mailer, self.clock + timedelta(minutes=15))
        self.assertNotEqual(cursor, self.storage.last_cursor('dingtalk'))
        with self.storage.connect() as db:
            rows = db.execute('SELECT * FROM notices ORDER BY relevance_score').fetchall()
        self.assertEqual(len(rows), 4)
        self.assertTrue(all(row['visibility'] == 'private_only' for row in rows))
        self.assertTrue(any('考试通知' in row['body_text'] and '填表' in row['body_text'] for row in rows))
        self.assertTrue(any(not row['is_notice'] and row['body_text'] == '收到' for row in rows))
        self.assertEqual(smtp.send_message.call_count, 1)
        immediate = smtp.send_message.call_args.args[0].get_body(preferencelist=('plain',)).get_content()
        self.assertIn('测试群私有标记', immediate)
        self.assertIn('填表', immediate)
        self.assertEqual(mailer.send_digest(), 1)
        digest = smtp.send_message.call_args.args[0].get_body(preferencelist=('plain',)).get_content()
        self.assertIn('测试工作私有标记', digest)
        self.assertIn('近期截止', digest)
        self.assertIn('剩余', digest)

        public = self.root / 'public'
        self.storage.record_source(DINGTALK_SOURCE, [{
            **analysis(True, 80, deadline=(now() + timedelta(days=1)).date().isoformat()),
            'title': '误标公开的私有标题', 'visibility': 'public', 'url': 'dingtalk://message/fixture-forced',
            'body_text': '误标公开的私有正文',
        }], stream=True)
        export(self.storage, [DINGTALK_SOURCE], public)
        self.assertEqual(json.loads((public / 'notices.json').read_bytes()), [])
        self.assertEqual(json.loads((public / 'sources.json').read_bytes()), [])
        self.assertNotIn(b'<item>', (public / 'rss.xml').read_bytes())
        self.assertNotIn(b'BEGIN:VEVENT', (public / 'ddl.ics').read_bytes())
        for path in public.iterdir():
            text = path.read_text(encoding='utf-8')
            self.assertNotIn('私有标记', text)
            self.assertNotIn('误标公开', text)
            self.assertNotIn('fixture-', text)

    @patch('swu_notice.mailer.smtplib.SMTP_SSL')
    def test_partial_and_auth_failures_preserve_cursor(self, smtp_class):
        mailer = Mailer(self.storage, {})
        self.poll(mailer)
        baseline = self.storage.last_cursor('dingtalk')
        self.assertIsNotNone(baseline)
        self.payload = response(has_more=True)
        with self.assertLogs(level='WARNING'):
            self.poll(mailer, self.clock + timedelta(minutes=15))
        self.assertEqual(baseline, self.storage.last_cursor('dingtalk'))
        smtp = smtp_class.return_value
        smtp.send_message.assert_not_called()

        self.payload = subprocess.CompletedProcess([], 1, stdout='', stderr=json.dumps(
            {'category': 'auth', 'reason': 'auth_refresh_failed', 'message': '无效凭据 fixture-sensitive'}))
        with self.assertLogs(level='WARNING') as capture:
            self.poll(mailer, self.clock + timedelta(minutes=15))
            self.poll(mailer, self.clock + timedelta(minutes=16))
        self.assertNotIn('fixture-sensitive', '\n'.join(capture.output))
        self.assertEqual(baseline, self.storage.last_cursor('dingtalk'))
        self.assertEqual(smtp.send_message.call_count, 1)
        self.assertIn('重新登录', smtp.send_message.call_args.args[0]['Subject'])

    def test_short_message_prefilter_and_work_notice_analysis(self):
        client = Mock()
        create = client.chat.completions.create
        create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'is_notice': True, 'relevance_score': 85, 'audience': '本科生', 'category': '教务培养',
            'notice_kind': 'upcoming', 'deadline': None, 'summary': '登记考试信息', 'reason': '有明确待办',
        })))]
        # By default, private IM messages stay local and never call the external LLM API.
        with patch.dict(os.environ, {'OPENAI_ALLOW_PRIVATE_IM': ''}):
            local_analyzer = Analyzer({}, client)
            for text in ('收到', '好的', '谢谢老师', '1', '[图片]'):
                self.assertFalse(local_analyzer.analyze({'title': '课务群', 'body_text': text}, DINGTALK_SOURCE)['is_notice'])
            for text, work in (('请填表', False), ('@所有人', False), ('https://t.cn/x', False), ('已开放', True)):
                self.assertTrue(local_analyzer.analyze({'title': '钉钉消息', 'body_text': text, 'work_notice': work},
                                                       DINGTALK_SOURCE)['is_notice'])
        create.assert_not_called()

        with patch.dict(os.environ, {'OPENAI_ALLOW_PRIVATE_IM': 'true'}):
            analyzer = Analyzer({}, client)
            for text in ('收到', '好的', '谢谢老师', '1', '[图片]'):
                self.assertFalse(analyzer.analyze({'title': '课务群', 'body_text': text}, DINGTALK_SOURCE)['is_notice'])
            create.assert_not_called()
            for text, work in (('请填表', False), ('@所有人', False), ('https://t.cn/x', False), ('已开放', True), ('请按附件中的操作顺序办理，在下列时段到相应办公室领取并核对个人材料。' * 2, False)):
                self.assertTrue(analyzer.analyze({'title': '钉钉消息', 'body_text': text, 'work_notice': work},
                                                 DINGTALK_SOURCE)['is_notice'])
            self.assertEqual(create.call_count, 5)

    def test_explicit_group_regex_and_exclusion(self):
        when = self.clock - timedelta(minutes=10)
        self.payload = response(*(conversation(index, message(index, '考试通知', when))
                                  for index in range(len(GROUPS))))
        adapter = DingtalkDWS({'include_groups': ['fixture-ext', '^闲聊', '^工作通知:'],
                               'exclude_groups': ['fixture-noise'], 'include_work_notices': False})
        with patch('swu_notice.dingtalk_dws.now', return_value=self.clock), \
             patch('swu_notice.dingtalk_dws.subprocess.run', side_effect=self.subprocess_reply):
            records, _cursor = adapter.poll(None)
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]['visibility'], 'private_only')

    def test_poll_prefers_nonempty_text_to_content_wrapper(self):
        when = self.clock - timedelta(minutes=10)
        rich = message(1, '{"fileId":"private-wrapper","text":"考试填表通知"}', when)
        rich['text'] = '考试填表通知'
        plain = message(2, '请今天填表', when + timedelta(seconds=10))
        plain['text'] = '   '
        self.payload = response(conversation(0, rich, plain))
        with patch('swu_notice.dingtalk_dws.now', return_value=self.clock), \
             patch('swu_notice.dingtalk_dws.subprocess.run', side_effect=self.subprocess_reply):
            [record], _cursor = DingtalkDWS({}).poll()
        self.assertEqual(record['title'], '考试填表通知')
        self.assertEqual(record['body_text'], '考试填表通知\n请今天填表')


if __name__ == '__main__':
    unittest.main()
