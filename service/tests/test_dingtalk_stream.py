import json
import os
import signal
import threading
import unittest
from datetime import datetime
from unittest.mock import patch

from swu_notice.config import SHANGHAI
from swu_notice.dingtalk_dws import DingtalkDWS, coalesce, message_for


class FixturePipe:
    def __init__(self, lines, stopped):
        self.lines = lines
        self.stopped = stopped

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def __iter__(self):
        yield from self.lines
        self.stopped.wait(timeout=5)


class FixtureStreamProcess:
    def __init__(self, events):
        self.stopped = threading.Event()
        self.signals = []
        self.waited = False
        self.stdout = FixturePipe(events, self.stopped)
        self.stderr = FixturePipe(['[event] ready event_key=fixture bus_pid=100 subscribe_id=fixture'], self.stopped)

    def poll(self):
        return 0 if self.stopped.is_set() else None

    def send_signal(self, signum):
        self.signals.append(signum)
        self.stopped.set()

    def wait(self, timeout):
        self.waited = True
        return self.poll()


def event(group, identity, clock, text):
    return json.dumps({'type': 'user_im_message_receive_group_all', 'message_id': identity,
                       'conversation_id': group, 'sender_open_dingtalk_id': 'fixture-sender',
                       'create_time': clock, 'content': text})


class DingtalkStreamTest(unittest.TestCase):
    def test_flat_ndjson_coalescing_and_signal_cleanup(self):
        config = {'stream_kind': 'at-me'}
        adapter = DingtalkDWS(config, binary='dws-fixture', profile='fixture-profile')
        clock = datetime(2026, 12, 8, 12, 8, tzinfo=SHANGHAI)
        groups = [{'conversationId': 'fixture-course', 'name': '课务群', 'type': 'INTERNAL_GROUP'},
                  {'conversationId': 'fixture-external', 'name': '外部群', 'type': 'GROUP'}]
        events = ['not-json',
                  event('fixture-external', 'external', '2026-12-08 12:00:43', '外部群私有正文'),
                  event('fixture-course', '1', '2026-12-08 12:01:00', '考试通知'),
                  event('fixture-course', '2', '2026-12-08 12:01:21', '请在截止日期前填表'),
                  event('fixture-course', '2', '2026-12-08 12:01:21', '请在截止日期前填表'),
                  event('fixture-course', '3', '2026-12-08 12:07:30', '窗口尚未结束')]
        child = FixtureStreamProcess(events)

        with patch.object(adapter, 'groups', return_value=groups), \
             patch('swu_notice.dingtalk_dws.now', return_value=clock), \
             patch('swu_notice.dingtalk_dws.subprocess.Popen', return_value=child) as start, \
             patch('swu_notice.dingtalk_dws.signal.signal', return_value=signal.SIG_DFL) as handle:
            records = adapter.stream()
            self.addCleanup(records.close)
            with self.assertLogs(level='WARNING'):
                [record] = next(records)
            self.assertEqual(record['visibility'], 'private_only')
            self.assertEqual(record['conversation_name'], '课务群')
            self.assertEqual(record['body_text'], '考试通知\n请在截止日期前填表')
            [polled] = coalesce([message_for('fixture-course', '课务群', '1', 'fixture-sender',
                                             '2026-12-08 12:01:00', '考试通知')])
            self.assertEqual(record['url'], polled['url'])
            self.assertEqual(start.call_args.args[0], ['dws-fixture', '--profile', 'fixture-profile',
                                                       'event', '+listen-im', '--kind', 'at-me'])

            sigterm_handler = handle.call_args_list[1].args[1]
            sigterm_handler(signal.SIGTERM, None)
            with self.assertRaises(StopIteration):
                next(records)
            self.assertEqual(child.signals, [signal.CTRL_BREAK_EVENT if os.name == 'nt' else signal.SIGTERM])
            self.assertTrue(child.waited)
            handle.assert_any_call(signal.SIGTERM, signal.SIG_DFL)


if __name__ == '__main__':
    unittest.main()
