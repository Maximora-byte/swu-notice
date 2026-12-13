import io
import json
import signal
import subprocess
import threading
import unittest
from datetime import datetime
from unittest.mock import Mock, patch

from swu_notice.config import SHANGHAI
from swu_notice.feishu_lark import EVENT_KEY, FeishuError, FeishuLark


GROUP = {"chat_id": "oc_group_fixture", "name": "合成课程群", "external": False,
         "chat_status": "normal", "chat_mode": "group"}


def event(message_id, minute, text, **fields):
    timestamp = datetime(2026, 12, 8, 12, minute, tzinfo=SHANGHAI)
    return {"type": EVENT_KEY, "chat_id": GROUP["chat_id"], "chat_type": "group", "message_type": "text",
            "message_id": message_id, "create_time": str(int(timestamp.timestamp() * 1000)),
            "content": text, "sender_id": "ou_bot_fixture", **fields}


class EventPipe:
    def __init__(self, values, closed):
        self.values = values
        self.closed = closed

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        pass

    def __iter__(self):
        yield from (json.dumps(value, ensure_ascii=False) + "\n" for value in self.values)
        self.closed.wait(timeout=10)


class FeishuStreamTest(unittest.TestCase):
    def test_bot_events_follow_group_window_and_exit_on_closed_stdin(self):
        adapter = FeishuLark({}, binary="lark-fixture", identity="bot")
        clock = datetime(2026, 12, 8, 12, 8, tzinfo=SHANGHAI)
        events = [event("om_1", 1, '{"text":"考试通知"}'),
                  event("om_2", 2, "请在截止日期前填写"),
                  event("om_2", 2, "请在截止日期前填写"),
                  event("om_single", 2, "私聊必须跳过", chat_type="p2p"),
                  event("om_other", 2, "不在允许群中", chat_id="oc_other_fixture"),
                  event("om_system", 2, "系统提示", message_type="system"),
                  event("om_open", 7, "未结束窗口不能发送")]
        stopped = threading.Event()
        child = Mock(stdout=EventPipe(events, stopped), stderr=io.StringIO(f"[event] ready event_key={EVENT_KEY}\n"))
        child.stdin.close.side_effect = stopped.set

        with patch.object(adapter, "groups", return_value=[GROUP]), \
             patch("swu_notice.feishu_lark.now", return_value=clock), \
             patch("swu_notice.feishu_lark.subprocess.Popen", return_value=child) as popen, \
             patch("swu_notice.feishu_lark.signal.signal", return_value=signal.SIG_DFL) as handlers:
            stream = adapter.stream()
            self.addCleanup(stream.close)
            [record] = next(stream)
            self.assertTrue(record["url"].startswith("feishu://message/"))
            self.assertEqual(record["visibility"], "private_only")
            self.assertEqual(record["body_text"], "考试通知\n请在截止日期前填写")
            self.assertEqual(record["conversation_name"], GROUP["name"])
            popen.assert_called_once()
            self.assertEqual(popen.call_args.args[0], ["lark-fixture", "event", "consume", EVENT_KEY, "--as", "bot"])
            self.assertIs(popen.call_args.kwargs["stdin"], subprocess.PIPE)
            child.stdin.close.assert_not_called()

            handler = handlers.call_args_list[1].args[1]
            handler(signal.SIGTERM, None)
            with self.assertRaises(StopIteration):
                next(stream)
            child.stdin.close.assert_called_once()
            child.wait.assert_called_once_with(timeout=30)
            handlers.assert_any_call(signal.SIGTERM, signal.SIG_DFL)

            listed = {"messages": [{**events[0], "sender": {"id": "cli_fixture", "open_bot_id": "ou_bot_fixture"}}]}
            with patch.object(adapter, "_read", return_value=listed):
                [polled], _ = adapter.poll()
            self.assertEqual(polled["url"], record["url"])

    def test_user_cannot_start_event_consumer(self):
        adapter = FeishuLark({}, identity="user")
        with patch.object(adapter, "groups") as groups, patch("swu_notice.feishu_lark.subprocess.Popen") as popen:
            with self.assertRaises(FeishuError):
                next(adapter.stream())
            groups.assert_not_called()
            popen.assert_not_called()

    def test_structured_listener_auth_error_is_safe(self):
        child = Mock(stdout=io.StringIO(), stdin=io.StringIO(), stderr=io.StringIO(json.dumps({
            "ok": False, "error": {"type": "authorization", "subtype": "missing_scope",
                                    "message": "private-token-fixture"},
        })))
        adapter = FeishuLark({}, identity="bot")
        with patch.object(adapter, "groups", return_value=[GROUP]), \
             patch("swu_notice.feishu_lark.subprocess.Popen", return_value=child), \
             patch("swu_notice.feishu_lark.signal.signal", return_value=signal.SIG_DFL):
            with self.assertRaises(FeishuError) as caught:
                next(adapter.stream())
        self.assertTrue(caught.exception.auth)
        self.assertNotIn("private-token-fixture", str(caught.exception))
        self.assertTrue(child.stdin.closed)


if __name__ == "__main__":
    unittest.main()
