import os
import stat
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import httpx

from swu_notice.fetcher import Fetcher, FetchResult
from swu_notice.keepalive import Keepalive
from swu_notice.session_store import SessionStore


class FakeFetcher(Fetcher):
    def __init__(self, store, handler, proxy_url="http://atrust:8888"):
        super().__init__(proxy_url, store)
        self.handler = handler

    def _client(self, proxy=None, jar=None):
        return httpx.Client(transport=httpx.MockTransport(self.handler), cookies=jar)


class KeepaliveTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.store = SessionStore(temporary.name)
        self.alerts = []
        self.cooldown = {}
        self.now = datetime(2026, 12, 7, tzinfo=timezone.utc)
        self.session = {"name": "portal", "keepalive_url": "https://portal.swu.edu.cn/ping", "proxy": "direct"}
        self.addCleanup(patch.stopall)
        patch("swu_notice.fetcher.random.uniform", return_value=0).start()

    def alert(self, key, subject, body):
        previous = self.cooldown.get(key)
        if previous is None or self.now - previous >= timedelta(hours=6):
            self.cooldown[key] = self.now
            self.alerts.append((key, subject, body))

    def keepalive(self, handler, **options):
        return Keepalive(FakeFetcher(self.store, handler), self.store, [self.session], self.alert, **options)

    def import_portal(self):
        self.store.import_cookies("portal", "Cookie: sid=initial", "portal.swu.edu.cn")

    def test_three_cookie_formats_and_permissions(self):
        tests = [
            ("header", "Cookie: sid=header; token=one=two", "portal.swu.edu.cn", "header"),
            ("json", '[{"name":"sid","value":"browser","domain":".swu.edu.cn","path":"/portal","secure":true,"httpOnly":true,"expirationDate":2524608000}]', None, "browser"),
            ("netscape", "# Netscape HTTP Cookie File\n#HttpOnly_.swu.edu.cn\tTRUE\t/portal\tTRUE\t2524608000\tsid\tfile", None, "file"),
        ]
        for name, text, domain, value in tests:
            with self.subTest(name=name):
                self.store.import_cookies(name, text, domain, format="auto")
                record = self.store.load(name)
                self.assertEqual("active", record["status"])
                row = record["cookies"][0]
                self.assertEqual(value, row["value"])
                self.assertEqual(name == "header", row["host_only"])
                self.assertEqual(name != "header", row["http_only"])
                if os.name != "nt":
                    file_mode = Path(self.store.directory, f"{name}.json").stat().st_mode
                    self.assertEqual(0o600, stat.S_IMODE(file_mode))

    def test_sliding_cookie_merge_and_delete(self):
        self.store.import_cookies("portal", "sid=initial; old=gone", "portal.swu.edu.cn")

        def handler(request):
            self.assertEqual("sid=initial; old=gone", request.headers["Cookie"])
            return httpx.Response(200, headers=[
                ("Set-Cookie", "sid=rotated; Path=/; Secure; HttpOnly"),
                ("Set-Cookie", "new=added; Path=/; Secure"),
                ("Set-Cookie", "old=; Path=/; Max-Age=0; Secure"),
            ])

        result = self.keepalive(handler).run(force=True)
        self.assertEqual("active", result["sessions"]["portal"]["status"])
        state = self.store.load("portal")
        self.assertTrue(state["last_keepalive_at"])
        self.assertEqual({"sid": "rotated", "new": "added"}, {row["name"]: row["value"] for row in state["cookies"]})
        self.assertTrue(next(row["http_only"] for row in state["cookies"] if row["name"] == "sid"))

    def test_cas_redirect_401_and_403_use_cooldown(self):
        self.import_portal()
        responses = iter([
            httpx.Response(302, headers={"Location": "https://uaaap.swu.edu.cn/cas/login"}),
            httpx.Response(401), httpx.Response(403),
        ])

        def handler(request):
            self.assertEqual("portal.swu.edu.cn", request.url.host)
            return next(responses)

        keepalive = self.keepalive(handler)
        for delay in (0, 1, 6):
            self.now += timedelta(hours=delay)
            self.assertEqual("expired", keepalive.run(force=True)["sessions"]["portal"]["status"])
            self.assertEqual("expired", self.store.load("portal")["status"])
        self.assertEqual(["session:portal", "session:portal"], [alert[0] for alert in self.alerts])
        self.import_portal()
        self.assertEqual("active", self.store.load("portal")["status"])
        self.assertIsNone(self.store.load("portal")["last_keepalive_at"])

    def test_atrust_two_consecutive_failures_and_recovery(self):
        self.session["enabled"] = False
        responses = iter([503, 200, 503, 503, 503])
        keepalive = self.keepalive(
            lambda request: httpx.Response(next(responses)), atrust_probe_url="https://www.swu.edu.cn/tzgg.htm",
        )
        self.assertEqual(1, keepalive.run(force=True)["atrust"]["fail_count"])
        self.assertEqual(0, keepalive.run(force=True)["atrust"]["fail_count"])
        self.assertEqual(1, keepalive.run(force=True)["atrust"]["fail_count"])
        self.assertEqual([], self.alerts)
        self.assertEqual(2, keepalive.run(force=True)["atrust"]["fail_count"])
        self.assertEqual(3, keepalive.run(force=True)["atrust"]["fail_count"])
        self.assertEqual(["atrust"], [alert[0] for alert in self.alerts])

    def test_atrust_detects_campus_auth_redirect_and_recovers_on_campus_content(self):
        self.session["enabled"] = False
        probe_url = "https://www.swu.edu.cn/content_tz.jsp?urltype=news.NewsContentUrl&wbtreeid=1066&wbnewsid=29484"
        state = {"online": False}

        def handler(request):
            if request.url.path == "/system/resource/code/auth/auth.htm":
                return httpx.Response(200, text="<html><title>系统提示</title><body>仅限校内访问，请使用校园网访问。</body></html>")
            if not state["online"]:
                return httpx.Response(302, headers={"Location": "/system/resource/code/auth/auth.htm"})
            return httpx.Response(200, text='<div>发布范围：校内可见</div><div id="vsb_content_1012">校内通知正文</div>')

        keepalive = self.keepalive(handler, atrust_probe_url=probe_url)
        first = keepalive.run(force=True)["atrust"]
        self.assertEqual("error", first["status"])
        self.assertEqual(1, first["fail_count"])
        self.assertEqual([], self.alerts)

        second = keepalive.run(force=True)["atrust"]
        self.assertEqual("error", second["status"])
        self.assertEqual(2, second["fail_count"])
        self.assertEqual(["atrust"], [alert[0] for alert in self.alerts])

        state["online"] = True
        recovered = keepalive.run(force=True)["atrust"]
        self.assertEqual("active", recovered["status"])
        self.assertIsNone(recovered["last_error"])
        self.assertEqual(0, recovered["fail_count"])

    def test_wechat_health_checks_feed_failures(self):
        self.session["enabled"] = False

        def handler(request):
            self.assertEqual("/rss", request.url.path)
            return httpx.Response(200, text='<rss version="2.0"><channel /></rss>')

        keepalive = self.keepalive(handler, wemprss_base_url="http://we-mp-rss:8001/")
        feed = {"type": "wechat", "id": "rss"}
        keepalive.observe_feed_results([FetchResult(feed, [], "HTTP 503")])
        self.assertEqual("active", keepalive.run(force=True)["wemprss"]["status"])
        keepalive.observe_feed_results([FetchResult(feed, [], "HTTP 503")])
        self.assertEqual("error", keepalive.run(force=True)["wemprss"]["status"])
        self.assertEqual(["wemprss"], [alert[0] for alert in self.alerts])
        keepalive.observe_feed_results([FetchResult(feed, [])])
        self.assertEqual("active", keepalive.run(force=True)["wemprss"]["status"])

    def test_wechat_health_rejects_router_fallback(self):
        self.session['enabled'] = False
        for body in ('', 'null', '<!doctype html><html>WeRSS</html>', '{"error":"Not Found"}'):
            with self.subTest(body=body):
                keepalive = self.keepalive(lambda _request: httpx.Response(200, text=body),
                                           wemprss_base_url='http://we-mp-rss:8001')
                self.assertEqual('error', keepalive.run(force=True)['wemprss']['status'])
        keepalive = self.keepalive(lambda _request: httpx.Response(200, json={'feeds': []}),
                                   wemprss_base_url='http://we-mp-rss:8001')
        self.assertEqual('active', keepalive.run(force=True)['wemprss']['status'])

    def test_wechat_health_supports_atom_and_fallback_to_feed_all_json(self):
        self.session['enabled'] = False
        atom_keepalive = self.keepalive(
            lambda _request: httpx.Response(200, text='<feed xmlns="http://www.w3.org/2005/Atom"></feed>'),
            wemprss_base_url='http://we-mp-rss:8001',
        )
        self.assertEqual('active', atom_keepalive.run(force=True)['wemprss']['status'])

        visited = []

        def fallback_handler(request):
            visited.append(request.url.path)
            if request.url.path == '/rss':
                return httpx.Response(404)
            return httpx.Response(200, json={'items': []})

        fallback_keepalive = self.keepalive(fallback_handler, wemprss_base_url='http://we-mp-rss:8001')
        self.assertEqual('active', fallback_keepalive.run(force=True)['wemprss']['status'])
        self.assertEqual(['/rss', '/feed/all.json'], visited)

    def test_host_only_cookie_is_not_shared_with_subdomains(self):
        self.import_portal()

        def handler(request):
            self.assertEqual("child.portal.swu.edu.cn", request.url.host)
            self.assertNotIn("Cookie", request.headers)
            return httpx.Response(200)

        FakeFetcher(self.store, handler).request("https://child.portal.swu.edu.cn/ping", session_name="portal")

    def test_atrust_multi_probe_failover_handles_502_and_vsb_system_error(self):
        self.session["enabled"] = False
        probes = (
            "https://www.swu.edu.cn/content_tz.jsp?urltype=news.NewsContentUrl&wbtreeid=1066&wbnewsid=29484,"
            "https://gjc.swu.edu.cn/wzc_nr.jsp?urltype=news.NewsContentUrl&wbtreeid=1114&wbnewsid=7240"
        )
        seen = []

        def handler(request):
            seen.append(request.url.host)
            if request.url.host == "www.swu.edu.cn":
                return httpx.Response(200, text="<html><title>系统提示</title><body>当前页面发生错误</body></html>")
            return httpx.Response(200, text='<div id="vsb_content_1">国际处通知</div>')

        keepalive = self.keepalive(handler, atrust_probe_url=probes, atrust_error_threshold=4)
        res1 = keepalive.run(force=True)["atrust"]
        self.assertEqual("active", res1["status"])
        self.assertEqual(0, res1["fail_count"])
        self.assertEqual("https://gjc.swu.edu.cn/wzc_nr.jsp?urltype=news.NewsContentUrl&wbtreeid=1114&wbnewsid=7240", res1["probe_url"])
        self.assertEqual(["www.swu.edu.cn", "gjc.swu.edu.cn"], seen)
        self.assertEqual([], self.alerts)

    def test_atrust_transient_threshold_vs_confirmed_expired_threshold(self):
        self.session["enabled"] = False
        probes = (
            "https://www.swu.edu.cn/content_tz.jsp?wbnewsid=1,"
            "https://nic.swu.edu.cn/cont.jsp?wbnewsid=2"
        )
        transient_ka = self.keepalive(
            lambda _req: httpx.Response(503), atrust_probe_url=probes, atrust_error_threshold=4,
        )
        for expected_fail in (1, 2, 3):
            res = transient_ka.run(force=True)["atrust"]
            self.assertEqual("error", res["status"])
            self.assertFalse(res["expired"])
            self.assertEqual(expected_fail, res["fail_count"])
            self.assertEqual([], self.alerts)
        res4 = transient_ka.run(force=True)["atrust"]
        self.assertEqual(4, res4["fail_count"])
        self.assertEqual(["西大通知 aTrust 代理连续探活失败"], [a[1] for a in self.alerts])

        self.alerts.clear()
        self.cooldown.clear()

        def expired_handler(request):
            if request.url.path == "/system/resource/code/auth/auth.htm":
                return httpx.Response(200, text="仅限校内访问")
            return httpx.Response(302, headers={"Location": "/system/resource/code/auth/auth.htm"})

        expired_ka = self.keepalive(expired_handler, atrust_probe_url=probes, atrust_error_threshold=4)
        e1 = expired_ka.run(force=True)["atrust"]
        self.assertTrue(e1["expired"])
        self.assertEqual(1, e1["fail_count"])
        self.assertEqual([], self.alerts)
        e2 = expired_ka.run(force=True)["atrust"]
        self.assertTrue(e2["expired"])
        self.assertEqual(2, e2["fail_count"])
        self.assertEqual(["西大通知 aTrust 登录已失效"], [a[1] for a in self.alerts])

    def test_wechat_probe_requires_consecutive_failures_before_alerting(self):
        self.session["enabled"] = False
        responses = iter([
            httpx.Response(503),
            httpx.Response(200, text='<rss version="2.0"><channel /></rss>'),
            httpx.Response(503),
            httpx.Response(503),
        ])
        keepalive = self.keepalive(
            lambda _request: next(responses),
            wemprss_base_url="http://we-mp-rss:8001",
            wemprss_error_threshold=2,
        )
        r1 = keepalive.run(force=True)["wemprss"]
        self.assertEqual("error", r1["status"])
        self.assertEqual(1, r1["fail_count"])
        self.assertEqual([], self.alerts)

        r2 = keepalive.run(force=True)["wemprss"]
        self.assertEqual("active", r2["status"])
        self.assertEqual(0, r2["fail_count"])
        self.assertEqual([], self.alerts)

        r3 = keepalive.run(force=True)["wemprss"]
        self.assertEqual("error", r3["status"])
        self.assertEqual(1, r3["fail_count"])
        self.assertEqual([], self.alerts)

        r4 = keepalive.run(force=True)["wemprss"]
        self.assertEqual("error", r4["status"])
        self.assertEqual(2, r4["fail_count"])
        self.assertEqual(["wemprss"], [alert[0] for alert in self.alerts])


if __name__ == "__main__":
    unittest.main()
