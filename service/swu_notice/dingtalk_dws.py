"""Read DingTalk notices via the official DWS CLI."""

import hashlib
import json
import logging
import os
import queue
import re
import signal
import subprocess
import threading
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta
from time import monotonic

from .config import SHANGHAI, now


DINGTALK_SOURCE = {"id": "dingtalk", "type": "dingtalk", "name": "钉钉", "visibility": "private_only"}
SWU_WORK_NOTICES = "工作通知:西南大学"
WORK_PREFIX = "工作通知:"
WINDOW_MINUTES = 5
WINDOW_GRACE = timedelta(seconds=2)
TIMESTAMP_FORMAT = "%Y-%m-%d %H:%M:%S"
PARTIAL_REASONS = {"page_limit", "result_limit", "local_limit", "pagination_error", "read_failure",
                   "delay_interrupted", "single_page", "timeout"}
AUTH_ERROR = re.compile(
    r"auth_required|auth_refresh_failed|login_required|oauth_required|not_authenticated|not_logged_in|token_expired|"
    r"invalid_grant|invalid_token|expired_token|login expired|login required|not logged in|"
    r"未登录|尚未登录|登录(?:已)?过期|重新登录|认证(?:已)?失效", re.IGNORECASE
)


class DwsError(Exception):
    def __init__(self, message, *, auth=False):
        super().__init__(message)
        self.auth = auth


@dataclass(frozen=True)
class Message:
    conversation_id: str
    group_name: str
    message_id: str
    sender_id: str
    timestamp: datetime
    text: str
    work_notice: bool


def parse_time(value):
    try:
        if (isinstance(value, (int, float)) and not isinstance(value, bool)) or (
                isinstance(value, str) and value.isdigit()):
            epoch = float(value)
            return datetime.fromtimestamp(epoch / 1000 if epoch >= 100_000_000_000 else epoch, SHANGHAI)
        if isinstance(value, str):
            parsed = datetime.fromisoformat(value)
            return parsed.astimezone(SHANGHAI) if parsed.tzinfo else parsed.replace(tzinfo=SHANGHAI)
    except (ValueError, OverflowError, OSError):
        pass
    return None


def window_start(instant):
    return instant.replace(minute=instant.minute // WINDOW_MINUTES * WINDOW_MINUTES, second=0, microsecond=0)


def is_work_notice(name):
    return name.replace("：", ":").startswith(WORK_PREFIX)


def matchers(values):
    if not isinstance(values, list) or any(not isinstance(value, str) or not value for value in values):
        raise DwsError("钉钉群筛选必须为非空字符串列表")
    try:
        return [(value, None if value.startswith("cid") else re.compile(value)) for value in values]
    except re.error:
        raise DwsError("钉钉群筛选存在无效正则") from None


def matches(rules, conversation_id, name):
    return any(conversation_id == identity or (pattern and pattern.search(name)) for identity, pattern in rules)


def partial_status(*views):
    for view in views:
        if (view.get("complete") is False or view.get("hasMore") is True or view.get("failures")
                or view.get("partial") is True or view.get("outcome") == "partial_failure"):
            # DWS stopReason is useful, but a subprocess response may also contain private data.
            reason = next((obj.get("stopReason") for obj in views
                           if isinstance(obj.get("stopReason"), str) and obj["stopReason"] in PARTIAL_REASONS),
                          "incomplete")
            raise DwsError(f"钉钉分页未完成 (stopReason={reason})")


def auth_failure(text):
    if AUTH_ERROR.search(text):
        return True
    try:
        error = json.loads(text)
    except ValueError:
        return False
    return isinstance(error, dict) and (
        error.get("category") == "auth"
        or (isinstance(error.get("error"), dict) and error["error"].get("category") == "auth")
    )


def message_for(conversation_id, name, message_id, sender_id, timestamp, content):
    if not isinstance(message_id, str) or not message_id or not isinstance(content, str) or not content.strip():
        return None
    instant = parse_time(timestamp)
    if instant is None:
        return None
    # Messages without an open sender ID cannot be safely grouped by display name.
    sender_key = sender_id if isinstance(sender_id, str) and sender_id else f"message:{message_id}"
    return Message(conversation_id, name, message_id, sender_key, instant, content.strip(), "工作通知" in name)


def message_text(message):
    text = message.get("text")
    return text if isinstance(text, str) and text.strip() else message.get("content")


def coalesce(messages, *, scheme="dingtalk"):
    buckets = defaultdict(dict)
    for message in messages:
        key = (message.conversation_id, message.sender_id, window_start(message.timestamp).isoformat())
        buckets[key].setdefault(message.message_id, message)

    notices = []
    for key, messages_by_id in sorted(buckets.items()):
        parts = sorted(messages_by_id.values(), key=lambda item: (item.timestamp, item.message_id))
        first = parts[0]
        identity = hashlib.sha256(json.dumps(key, ensure_ascii=False).encode("utf-8")).hexdigest()
        notices.append({
            "title": " ".join(first.text.split())[:100],
            "url": f"{scheme}://message/{identity}",
            "published_at": first.timestamp.date().isoformat(),
            "visibility": "private_only",
            "body_text": "\n".join(part.text for part in parts)[:3000],
            "work_notice": first.work_notice,
            "conversation_name": first.group_name,
        })
    return notices


class DingtalkDWS:
    def __init__(self, config, binary="dws", profile=None):
        self.command = [binary, "--profile", profile] if profile else [binary]
        self.include = matchers(config.get("include_groups", []))
        self.exclude = matchers(config.get("exclude_groups", []))
        self.include_work = config.get("include_work_notices", True) is True
        self.stream_kind = config.get("stream_kind", "all-group")
        if self.stream_kind not in ("all-group", "at-me"):
            raise DwsError("钉钉监听模式必须为 all-group 或 at-me")

    def _read(self, *arguments):
        try:
            result = subprocess.run([*self.command, *arguments, "--format", "json"],
                                    capture_output=True, encoding="utf-8", errors="replace", timeout=300)
        except FileNotFoundError:
            raise DwsError("找不到钉钉 DWS 二进制") from None
        except subprocess.TimeoutExpired:
            raise DwsError("钉钉 DWS 读取超时") from None
        except OSError:
            raise DwsError("无法启动钉钉 DWS") from None
        try:
            capsule = json.loads(result.stdout)
        except (ValueError, TypeError):
            capsule = {}
        if not isinstance(capsule, dict):
            capsule = {}
        if (result.returncode or capsule.get("success") is False or capsule.get("error")
                or capsule.get("outcome") in ("failure", "partial_failure")):
            diagnostics = {key: capsule[key] for key in ("error", "message", "reason", "category") if key in capsule}
            stdout_error = json.dumps(diagnostics, ensure_ascii=False) if capsule else result.stdout
            if auth_failure(result.stderr) or auth_failure(stdout_error):
                raise DwsError("钉钉 DWS 需要重新登录", auth=True)
            views = [capsule, *(capsule[key] for key in ("data", "result", "paging")
                                if isinstance(capsule.get(key), dict))]
            partial_status(*views)
            raise DwsError("钉钉 DWS 命令失败")
        if not capsule:
            raise DwsError("钉钉 DWS 返回无效 JSON")
        return capsule

    def groups(self):
        capsule = self._read("chat", "+my-groups", "--page-all")
        data = capsule.get("data", capsule)
        if not isinstance(data, dict) or not isinstance(data.get("groups"), list):
            raise DwsError("钉钉群列表返回结构无效")
        partial_status(capsule, data)
        if data.get("complete") is not True or data.get("hasMore") is not False:
            raise DwsError("钉钉群列表缺少完整性标志")
        return [{"conversationId": group["conversationId"],
                 "name": group["name"] if isinstance(group.get("name"), str) else "",
                 "type": group["type"] if isinstance(group.get("type"), str) else "",
                 "memberCount": group.get("memberCount") if isinstance(group.get("memberCount"), int) else None}
                for group in data["groups"] if isinstance(group, dict)
                and isinstance(group.get("conversationId"), str) and group["conversationId"]]

    def _allowed(self, conversation_id, name, group_type):
        if matches(self.exclude, conversation_id, name):
            return False
        if is_work_notice(name) and not self.include_work:
            return False
        if self.include:
            return matches(self.include, conversation_id, name)
        if is_work_notice(name):
            return name.replace("：", ":") == SWU_WORK_NOTICES
        return group_type == "INTERNAL_GROUP"

    def poll(self, last_cursor_ts=None):
        # Share window boundaries with streaming so a split notification is analyzed only once.
        end = window_start(now() - WINDOW_GRACE)
        start = parse_time(last_cursor_ts) if last_cursor_ts else end - timedelta(hours=24)
        if start is None:
            raise DwsError("钉钉采集时间游标无效")
        if start >= end:
            return [], last_cursor_ts
        groups = {row["conversationId"]: row for row in self.groups()}
        capsule = self._read("chat", "message", "list-all", "--start", start.strftime(TIMESTAMP_FORMAT),
                             "--end", end.strftime(TIMESTAMP_FORMAT), "--page-all", "--no-reactions")
        data = capsule.get("data", capsule)
        result = data.get("result") if isinstance(data, dict) else None
        if not isinstance(result, dict) or not isinstance(result.get("conversationMessagesList"), list):
            raise DwsError("钉钉消息返回结构无效")
        paging = data.get("paging")
        partial_status(capsule, data, result, paging if isinstance(paging, dict) else {})
        if result.get("hasMore") is not False:
            raise DwsError("钉钉消息缺少完整性标志")

        normalized = []
        for conversation in result["conversationMessagesList"]:
            if not isinstance(conversation, dict) or conversation.get("singleChat") not in (None, False):
                continue
            conversation_id = conversation.get("openConversationId")
            if not isinstance(conversation_id, str) or not conversation_id:
                continue
            group = groups.get(conversation_id, {})
            title = group.get("name") or conversation.get("title")
            if not isinstance(title, str):
                continue
            if not group and title.replace("：", ":") != SWU_WORK_NOTICES:
                continue
            if not self._allowed(conversation_id, title, group.get("type")):
                continue
            messages = conversation.get("messages")
            if not isinstance(messages, list):
                raise DwsError("钉钉群消息返回结构无效")
            for message in messages:
                if not isinstance(message, dict):
                    continue
                normalized_message = message_for(conversation_id, title,
                                                 message.get("openMessageId") or message.get("messageId"),
                                                 message.get("senderOpenDingTalkId") or message.get("senderId"),
                                                 message.get("createTime") or message.get("sendTime"),
                                                 message_text(message))
                if normalized_message and start <= normalized_message.timestamp < end:
                    normalized.append(normalized_message)
        return coalesce(normalized), end.strftime(TIMESTAMP_FORMAT)

    def stream(self):
        groups = {row["conversationId"]: row for row in self.groups()
                  if self._allowed(row["conversationId"], row["name"], row["type"])}
        stop = threading.Event()
        ready = threading.Event()
        auth_failed = threading.Event()
        lines = queue.Queue(maxsize=1024)
        try:
            process = subprocess.Popen([*self.command, "event", "+listen-im", "--kind", self.stream_kind],
                                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                       encoding="utf-8", errors="replace",
                                       creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0)
        except OSError:
            raise DwsError("无法启动钉钉 DWS 监听") from None

        def enqueue(value):
            while not stop.is_set():
                try:
                    lines.put(value, timeout=1)
                    return
                except queue.Full:
                    continue

        def read_events():
            with process.stdout:
                for line in process.stdout:
                    enqueue(line)
                    if stop.is_set():
                        break
            enqueue(None)

        def read_status():
            with process.stderr:
                for line in process.stderr:
                    if "[event] ready " in line:
                        ready.set()
                    if auth_failure(line):
                        auth_failed.set()

        def shutdown(_signum=None, _frame=None):
            if stop.is_set():
                return
            stop.set()
            if process.poll() is None:
                try:
                    process.send_signal(signal.CTRL_BREAK_EVENT if os.name == "nt" else signal.SIGTERM)
                except OSError:
                    if process.poll() is None:
                        logging.warning("钉钉 DWS 监听结束信号发送失败")

        signals = (signal.SIGINT, signal.SIGTERM)
        handlers = {signum: signal.signal(signum, shutdown) for signum in signals}
        events = threading.Thread(target=read_events, daemon=True)
        status = threading.Thread(target=read_status, daemon=True)
        events.start()
        status.start()
        pending = []
        flush_at = monotonic() + 1
        try:
            while not stop.is_set():
                try:
                    line = lines.get(timeout=1)
                except queue.Empty:
                    line = ""
                if line is None:
                    status.join(timeout=1)
                    if auth_failed.is_set():
                        raise DwsError("钉钉 DWS 需要重新登录", auth=True)
                    raise DwsError("钉钉 DWS 监听意外结束")
                if line:
                    try:
                        event = json.loads(line)
                    except ValueError:
                        logging.warning("钉钉监听忽略一条无效 NDJSON")
                        continue
                    if not isinstance(event, dict):
                        continue
                    identity = event.get("conversation_id")
                    group = groups.get(identity) if isinstance(identity, str) else None
                    if group:
                        message = message_for(identity, group["name"], event.get("message_id"),
                                              event.get("sender_open_dingtalk_id"),
                                              event.get("create_time") or event.get("event_time"), message_text(event))
                        if message:
                            pending.append(message)
                if ready.is_set() and lines.empty() and (not line or monotonic() >= flush_at):
                    flush_at = monotonic() + 1
                    boundary = window_start(now() - WINDOW_GRACE)
                    completed = [message for message in pending if message.timestamp < boundary]
                    if completed:
                        pending = [message for message in pending if message.timestamp >= boundary]
                        yield coalesce(completed)
        finally:
            shutdown()
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                logging.warning("钉钉 DWS 未在 30 秒内结束订阅")
            finally:
                for signum, handler in handlers.items():
                    signal.signal(signum, handler)
