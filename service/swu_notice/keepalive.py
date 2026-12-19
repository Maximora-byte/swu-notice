import threading
import time
from urllib.parse import urlsplit
from xml.etree import ElementTree

from .feishu_lark import FeishuError
from .fetcher import FetchError, is_cas, redirected_to, response_error
from .session_store import timestamp


DEFAULT_INDICATORS = {
    "statuses": [401, 403],
    "url_contains": ["login"],
    "body_contains": ["统一身份认证"],
}
ATRUST_INDICATORS = {
    "url_contains": [*DEFAULT_INDICATORS["url_contains"], "auth.htm"],
    "body_contains": [*DEFAULT_INDICATORS["body_contains"], "仅限校内访问"],
}
ATRUST_TRANSIENT_BODY = ("当前页面发生错误", "系统发生错误")


def _parse_probe_urls(value) -> list[str]:
    if not value:
        return []
    if isinstance(value, str):
        items = value.split(",")
    else:
        items = value
    return [str(item).strip() for item in items if str(item).strip()]


def _session_status(response, config):
    indicators = DEFAULT_INDICATORS | (config.get("expired_indicators") or {})
    target = redirected_to(response)
    target_path = urlsplit(target).path.casefold()
    if (response.status_code in indicators["statuses"] or is_cas(target)
            or any(value.casefold() in target_path for value in indicators["url_contains"])
            or any(value in response.text for value in indicators["body_contains"])):
        return "expired", "学校会话需要重新登录"
    if response.status_code == 200:
        return "active", None
    return "error", response_error(response)


def _valid_rss_list(response):
    try:
        channel = ElementTree.fromstring(response.content)
    except ElementTree.ParseError:
        try:
            data = response.json()
        except ValueError:
            return False
        return isinstance(data, list) or (isinstance(data, dict) and not data.get('error') and any(
            isinstance(data.get(key), (list, dict)) for key in ('items', 'feeds', 'data')
        ))
    if channel.tag == 'feed' or channel.tag.endswith('}feed'):
        return True
    return channel.tag == 'rss' and channel.find('channel') is not None


def send_feishu_auth_alert(send_alert):
    return send_alert('feishu:auth', '西大通知 · 飞书需要重新授权',
                      '用户身份请运行 lark-cli auth login --domain im。机器人身份请检查应用配置和权限。')


class Keepalive:
    def __init__(self, fetcher, session_store, sessions, send_alert, atrust_probe_url=None,
                 wemprss_base_url=None, interval_seconds=600, feishu_auth=None,
                 atrust_error_threshold=2, wemprss_error_threshold=2):
        self.fetcher = fetcher
        self.session_store = session_store
        self.sessions = sessions
        self.send_alert = send_alert
        self.atrust_probe_urls = _parse_probe_urls(atrust_probe_url)
        self.atrust_probe_url = self.atrust_probe_urls[0] if self.atrust_probe_urls else None
        self.wemprss_base_url = wemprss_base_url
        self.interval_seconds = interval_seconds
        self.feishu_auth = feishu_auth
        self.atrust_error_threshold = max(2, int(atrust_error_threshold))
        self.wemprss_error_threshold = max(2, int(wemprss_error_threshold))
        self.next_run = {}
        self.atrust_failures = 0
        self.wemprss_failures = 0
        self.feed_failures = {}
        self.feed_lock = threading.Lock()

    def _due(self, key, interval, force):
        now = time.monotonic()
        if force or self.next_run.get(key, 0) <= now:
            self.next_run[key] = now + interval
            return True
        return False

    def _session(self, session):
        name = session["name"]
        result = {"status": "error", "last_error": None}

        def update(state, response):
            status, error = _session_status(response, session)
            result.update(status=status, last_error=error)
            state.update(result, last_keepalive_at=timestamp())

        try:
            self.fetcher.request(session["keepalive_url"], session.get("proxy", "atrust"), name, update)
        except FetchError as exc:
            result["last_error"] = str(exc)
            with self.session_store.edit(name) as state:
                if state is not None:
                    state.update(result, last_keepalive_at=timestamp())
        if result["status"] == "expired":
            self.send_alert(f"session:{name}", f"西大通知会话已过期 · {name}",
                            "请通过学校官方登录页重新登录，再使用 import-cookie 导入该会话。")
        return result

    def _atrust(self):
        saw_expired = False
        last_error = None
        for probe_url in self.atrust_probe_urls:
            try:
                response = self.fetcher.request(probe_url, "atrust")
                status, error = _session_status(response, {"expired_indicators": ATRUST_INDICATORS})
                if status == "active":
                    if any(marker in response.text for marker in ATRUST_TRANSIENT_BODY):
                        last_error = "校内目标页返回系统错误"
                        continue
                    self.atrust_failures = 0
                    return {"status": "active", "last_error": None, "fail_count": 0, "probe_url": probe_url}
                if status == "expired":
                    saw_expired = True
                last_error = error
            except FetchError as exc:
                last_error = str(exc)

        self.atrust_failures += 1
        threshold = 2 if saw_expired else self.atrust_error_threshold
        if self.atrust_failures >= threshold:
            if saw_expired:
                self.send_alert(
                    "atrust",
                    "西大通知 aTrust 登录已失效",
                    "校内探活已被拦截（仅限校内访问/登录跳转），请检查 aTrust 容器并通过 aTrust VNC 重新完成登录。",
                )
            else:
                self.send_alert(
                    "atrust",
                    "西大通知 aTrust 代理连续探活失败",
                    f"所有探活目标连续 {self.atrust_failures} 次异常（最后错误：{last_error}）。请检查 aTrust 容器代理或学校内网服务状态。",
                )
        return {"status": "error", "expired": saw_expired, "last_error": last_error, "fail_count": self.atrust_failures}

    def observe_feed_results(self, results):
        with self.feed_lock:
            for result in results:
                if result.source.get("type") == "wechat":
                    source_id = result.source["id"]
                    self.feed_failures[source_id] = self.feed_failures.get(source_id, 0) + 1 if result.error else 0

    def _wemprss(self):
        base = self.wemprss_base_url.rstrip("/")
        feed_failed = False
        try:
            last_error = None
            for path in ("/rss", "/feed/all.json"):
                response = self.fetcher.request(f"{base}{path}")
                if response.status_code == 200 and _valid_rss_list(response):
                    break
                last_error = response_error(response) if response.status_code != 200 else "公众号订阅列表返回无效内容"
                if path == "/rss" and response.status_code not in (200, 404):
                    raise FetchError(last_error)
            else:
                raise FetchError(last_error or "公众号订阅列表返回无效内容")
            with self.feed_lock:
                if any(count >= 2 for count in self.feed_failures.values()):
                    feed_failed = True
                    raise FetchError("公众号订阅源连续拉取失败")
        except FetchError as exc:
            self.wemprss_failures += 1
            if feed_failed or self.wemprss_failures >= self.wemprss_error_threshold:
                self.send_alert("wemprss", "西大通知公众号订阅源异常",
                                "请检查 we-mp-rss 容器和订阅源状态。若授权已过期，请打开管理页面扫码续期。")
            else:
                retry_delay = min(300, self.interval_seconds)
                self.next_run["wemprss"] = min(
                    self.next_run.get("wemprss", float("inf")),
                    time.monotonic() + retry_delay,
                )
            return {"status": "error", "last_error": str(exc), "fail_count": self.wemprss_failures}
        self.wemprss_failures = 0
        return {"status": "active", "last_error": None, "fail_count": 0}

    def _feishu(self):
        try:
            self.feishu_auth()
        except FeishuError as error:
            if error.auth:
                send_feishu_auth_alert(self.send_alert)
            return {'status': 'expired' if error.auth else 'error', 'last_error': str(error)}
        return {'status': 'active', 'last_error': None}

    def run(self, force=False):
        result = {"sessions": {}}
        for session in self.sessions:
            if session.get("enabled", True) and self._due(
                f"session:{session['name']}", session.get("interval_seconds", self.interval_seconds), force,
            ):
                result["sessions"][session["name"]] = self._session(session)
        if self.fetcher.proxy_url and self.atrust_probe_urls and self._due("atrust", self.interval_seconds, force):
            result["atrust"] = self._atrust()
        if self.wemprss_base_url and self._due("wemprss", 1800, force):
            result["wemprss"] = self._wemprss()
        if self.feishu_auth and self._due('feishu', self.interval_seconds, force):
            result['feishu'] = self._feishu()
        return result
