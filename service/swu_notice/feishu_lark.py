"""Read private Feishu notices using the official lark-cli."""

import json
import logging
import queue
import re
import shutil
import signal
import subprocess
import threading
from datetime import timedelta

from .config import now
from .dingtalk_dws import Message, TIMESTAMP_FORMAT, WINDOW_GRACE, coalesce, parse_time, window_start


FEISHU_SOURCE = {"id": "feishu", "type": "feishu", "name": "飞书", "visibility": "private_only"}
EVENT_KEY = "im.message.receive_v1"
CHAT_ID = re.compile(r"oc_[A-Za-z0-9_-]+\Z")
AUTH_ERRORS = {"auth", "authentication", "authorization", "token_missing", "token_invalid", "token_expired",
               "refresh_token_invalid", "refresh_token_expired", "refresh_token_revoked", "refresh_token_reused",
               "missing_scope", "user_unauthorized", "token_scope_insufficient", "login_required", "not_configured"}
TEXT_FIELDS = ("title", "text", "content", "elements", "header", "body", "markdown", "fields", "columns")
SYSTEM_MESSAGES = ("system", "system_message")


class FeishuError(Exception):
    def __init__(self, message, *, auth=False):
        super().__init__(message)
        self.auth = auth


def as_object(value):
    return value if isinstance(value, dict) else {}


def json_object(text):
    try:
        return as_object(json.loads(text))
    except (ValueError, TypeError):
        return {}


def auth_failure(payload):
    error = as_object(payload.get("error")) or payload
    return any(str(error.get(key)).lower() in AUTH_ERRORS for key in ("type", "subtype", "category", "reason"))


def response_array(payload, field, *, alternatives=()):
    data = as_object(payload.get("data"))
    for container in (payload, data):
        pagination = as_object(as_object(container.get("meta")).get("pagination"))
        if (container.get("has_more") is True or pagination.get("complete") is False
                or pagination.get("has_more") is True):
            raise FeishuError("飞书分页未完成")
    for name in (field, *alternatives):
        for container in (data, payload):
            if name in container:
                value = container[name]
                if value is None:
                    return []
                if isinstance(value, list):
                    return value
    raise FeishuError("飞书返回结构无效")


def group_rules(values):
    if not isinstance(values, list) or any(not isinstance(value, str) or not value for value in values):
        raise FeishuError("飞书群筛选必须为非空字符串列表")
    try:
        return tuple(value if CHAT_ID.fullmatch(value) else re.compile(value) for value in values)
    except re.error:
        raise FeishuError("飞书群筛选存在无效正则") from None


def group_matches(rules, identity, name):
    return any(rule == identity if isinstance(rule, str) else rule.search(name) for rule in rules)


def content_parts(value):
    if isinstance(value, str):
        if value.strip():
            yield value.strip()
    elif isinstance(value, list):
        for part in value:
            yield from content_parts(part)
    elif isinstance(value, dict):
        # Keep readable words, never serialize opaque fields such as file keys or card actions.
        localized = next((value[key] for key in ("zh_cn", "en_us", "ja_jp") if key in value), None)
        if localized is not None:
            yield from content_parts(localized)
        else:
            for key in TEXT_FIELDS:
                if key in value:
                    yield from content_parts(value[key])
            link = value.get("href")
            if value.get("tag") == "a" and isinstance(link, str) and link.startswith(("https://", "http://")):
                yield link
            if value.get("tag") == "at" and value.get("user_id") == "all":
                yield "@所有人"


def readable_content(content, mentions):
    if isinstance(content, str) and content.lstrip().startswith(("{", "[")):
        try:
            content = json.loads(content)
        except ValueError:
            pass
    text = "\n".join(content_parts(content))
    if isinstance(mentions, list):
        for mention in mentions:
            mention = as_object(mention)
            key, name = mention.get("key"), mention.get("name")
            if isinstance(key, str) and key and isinstance(name, str) and name:
                text = text.replace(key, "@" + name.lstrip("@"))
    return text


def normalized_message(group, raw):
    if raw.get("deleted") is True or (raw.get("msg_type") or raw.get("message_type")) in SYSTEM_MESSAGES:
        return None
    message_id = raw.get("message_id") or raw.get("id")
    instant = parse_time(raw.get("create_time"))
    if not isinstance(message_id, str) or not message_id or instant is None:
        return None
    text = readable_content(raw.get("content"), raw.get("mentions"))
    if not text:
        return None
    sender = raw.get("sender") or raw.get("sender_id")
    if isinstance(sender, dict):
        # Bot events use an open ID, while list results can use the app ID in sender.id.
        sender = sender.get("open_bot_id") or sender.get("open_id") or sender.get("id")
    sender_id = sender if isinstance(sender, str) and sender else f"message:{message_id}"
    return Message(group["chat_id"], group["name"], message_id, sender_id, instant, text, False)


class FeishuLark:
    def __init__(self, config, binary="lark-cli", identity="user"):
        if identity not in ("user", "bot"):
            raise FeishuError("飞书身份必须是 user 或 bot")
        self.binary = shutil.which(binary) or binary
        self.identity = identity
        self.include = group_rules(config.get("include_groups", []))
        self.exclude = group_rules(config.get("exclude_groups", []))
        self.exclude_muted = config.get("exclude_muted", True) is True
        self.include_external = config.get("include_external", True) is True

    def _read(self, *arguments):
        try:
            result = subprocess.run([self.binary, *arguments], stdin=subprocess.DEVNULL,
                                    capture_output=True, encoding="utf-8", errors="replace", timeout=300)
        except FileNotFoundError:
            raise FeishuError("找不到飞书 lark-cli 二进制") from None
        except subprocess.TimeoutExpired:
            raise FeishuError("飞书 lark-cli 读取超时") from None
        except OSError:
            raise FeishuError("无法启动飞书 lark-cli") from None
        payload = json_object(result.stdout)
        if result.returncode or payload.get("ok") is False or payload.get("error"):
            if result.returncode == 3 or auth_failure(json_object(result.stderr)) or auth_failure(payload):
                raise FeishuError("飞书 lark-cli 授权不可用", auth=True)
            raise FeishuError("飞书 lark-cli 命令失败")
        if not payload:
            raise FeishuError("飞书 lark-cli 返回无效 JSON")
        return payload

    def groups(self):
        flags = ["--exclude-muted"] if self.identity == "user" and self.exclude_muted else []
        payload = self._read("im", "+chat-list", "--as", self.identity, "--sort", "active_time",
                             "--page-all", "--format", "json", *flags)
        groups = {}
        for item in response_array(payload, "chats", alternatives=("items",)):
            item = as_object(item)
            identity, name = item.get("chat_id"), item.get("name")
            if (not isinstance(identity, str) or not CHAT_ID.fullmatch(identity)
                    or item.get("chat_mode") not in ("group", "topic") or item.get("chat_status") != "normal"):
                continue
            if not self.include_external and item.get("external") is not False:
                continue
            name = name if isinstance(name, str) else ""
            if group_matches(self.exclude, identity, name) or (self.include and not group_matches(self.include, identity, name)):
                continue
            groups.setdefault(identity, {"chat_id": identity, "name": name,
                                          "description": item.get("description"), "external": item.get("external"),
                                          "chat_status": item["chat_status"], "chat_mode": item["chat_mode"]})
        return list(groups.values())

    def poll(self, last_cursor_ts=None):
        end = window_start(now() - WINDOW_GRACE)
        start = parse_time(last_cursor_ts) if last_cursor_ts else end - timedelta(hours=24)
        if start is None:
            raise FeishuError("飞书采集时间游标无效")
        if start >= end:
            return [], last_cursor_ts

        messages = []
        for group in self.groups():
            payload = self._read("im", "+chat-messages-list", "--as", self.identity, "--chat-id", group["chat_id"],
                                 "--start", start.isoformat(timespec="seconds"), "--end", end.isoformat(timespec="seconds"),
                                 "--order", "asc", "--page-all", "--no-reactions", "--format", "json")
            for item in response_array(payload, "messages"):
                item = as_object(item)
                replies = item.get("thread_replies")
                for raw in [item, *(replies if isinstance(replies, list) else [])]:
                    message = normalized_message(group, as_object(raw))
                    if message and start <= message.timestamp < end:
                        messages.append(message)
        return coalesce(messages, scheme="feishu"), end.strftime(TIMESTAMP_FORMAT)

    def auth_status(self):
        payload = self._read("auth", "status", "--json")
        data = as_object(payload.get("data")) or payload
        identity = as_object(as_object(data.get("identities")).get(self.identity))
        if (identity.get("available") is not True
                or (self.identity == "user" and identity.get("tokenStatus") == "expired")):
            raise FeishuError("飞书 lark-cli 授权不可用", auth=True)
        return payload

    def stream(self):
        if self.identity != "bot":
            raise FeishuError("飞书实时监听需要 bot 身份")
        groups = {group["chat_id"]: group for group in self.groups()}
        try:
            # Unbounded lark-cli consumers exit when stdin is closed.
            process = subprocess.Popen([self.binary, "event", "consume", EVENT_KEY, "--as", "bot"],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                       encoding="utf-8", errors="replace")
        except OSError:
            raise FeishuError("无法启动飞书 lark-cli 监听") from None

        stop = threading.Event()
        ready = threading.Event()
        auth_failed = threading.Event()
        lines = queue.Queue(maxsize=1024)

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
                    if line.strip() == f"[event] ready event_key={EVENT_KEY}":
                        ready.set()
                    if auth_failure(json_object(line)):
                        auth_failed.set()

        def shutdown(_signum, _frame):
            stop.set()

        signals = (signal.SIGINT, signal.SIGTERM)
        handlers = {signum: signal.signal(signum, shutdown) for signum in signals}
        events = threading.Thread(target=read_events, daemon=True)
        status = threading.Thread(target=read_status, daemon=True)
        events.start()
        status.start()
        pending = []
        try:
            while not stop.is_set():
                try:
                    line = lines.get(timeout=1)
                except queue.Empty:
                    line = ""
                if line is None:
                    status.join(timeout=1)
                    if auth_failed.is_set() or process.poll() == 3:
                        raise FeishuError("飞书 lark-cli 授权不可用", auth=True)
                    raise FeishuError("飞书 lark-cli 监听意外结束")
                if line:
                    payload = json_object(line)
                    identity = payload.get("chat_id")
                    group = groups.get(identity) if isinstance(identity, str) else None
                    if payload.get("type") == EVENT_KEY and payload.get("chat_type") == "group" and group:
                        message = normalized_message(group, payload)
                        if message:
                            pending.append(message)
                if ready.is_set() and lines.empty():
                    boundary = window_start(now() - WINDOW_GRACE)
                    completed = [message for message in pending if message.timestamp < boundary]
                    if completed:
                        pending = [message for message in pending if message.timestamp >= boundary]
                        yield coalesce(completed, scheme="feishu")
        finally:
            stop.set()
            try:
                process.stdin.close()
                process.wait(timeout=30)
            except OSError:
                logging.warning("飞书 lark-cli 监听结束时出现进程错误")
            except subprocess.TimeoutExpired:
                logging.warning("飞书 lark-cli 未在 30 秒内结束订阅")
            finally:
                for signum, handler in handlers.items():
                    signal.signal(signum, handler)
