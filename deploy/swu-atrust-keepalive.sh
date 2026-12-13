#!/usr/bin/env bash
set -euo pipefail

unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy

CONTAINER_NAME="${CONTAINER_NAME:-swu-atrust}"
SOCKS_PROXY="${SOCKS_PROXY:-socks5h://127.0.0.1:1080}"
HTTP_PROXY_ADDR="${HTTP_PROXY_ADDR:-http://127.0.0.1:8888}"
WARMUP_URL="${WARMUP_URL:-https://ywtb.swu.edu.cn/}"
CAMPUS_PROBES="${CAMPUS_PROBES:-${ATRUST_PROBE_URL:-https://gjc.swu.edu.cn/wzc_nr.jsp?urltype=news.NewsContentUrl&wbtreeid=1114&wbnewsid=7240,https://www.swu.edu.cn/content_tz.jsp?urltype=news.NewsContentUrl&wbtreeid=1066&wbnewsid=29484,https://nic.swu.edu.cn/cont.jsp?urltype=news.NewsContentUrl&wbtreeid=1042&wbnewsid=2237,https://jw.swu.edu.cn/}}"
STATE_FILE="${STATE_FILE:-/var/lib/swu-notice/atrust-keepalive.json}"
UA="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

container_started=false
running="$(docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null || echo false)"
if [[ "$running" != "true" ]]; then
  echo "INFO starting container $CONTAINER_NAME"
  docker start "$CONTAINER_NAME" >/dev/null
  container_started=true
  sleep 8
fi

xtunnel_ok=true
xtunnel_restarted=false
if ! docker exec "$CONTAINER_NAME" pgrep -f "aTrustXtunnel" >/dev/null 2>&1; then
  echo "WARN aTrustXtunnel missing inside $CONTAINER_NAME; restarting container"
  docker restart "$CONTAINER_NAME" >/dev/null
  xtunnel_restarted=true
  sleep 10
  if ! docker exec "$CONTAINER_NAME" pgrep -f "aTrustXtunnel" >/dev/null 2>&1; then
    xtunnel_ok=false
  fi
fi

probe_proxy_alive() {
  local proxy_url="$1"
  local http_code
  http_code="$(curl -sS -m 8 --proxy "$proxy_url" -A "$UA" -o /dev/null -w "%{http_code}" "$WARMUP_URL" 2>/dev/null || true)"
  [[ "$http_code" =~ ^[2345][0-9][0-9]$ ]]
}

socks_ok=false
socks_healed=false
if probe_proxy_alive "$SOCKS_PROXY"; then
  socks_ok=true
else
  echo "WARN SOCKS5 proxy probe failed; restarting danted only"
  docker exec "$CONTAINER_NAME" sh -c 'pkill -x danted || true; sleep 0.5; /usr/sbin/danted -D -f /run/danted.conf' || true
  sleep 1
  if probe_proxy_alive "$SOCKS_PROXY"; then
    socks_ok=true
    socks_healed=true
  fi
fi

http_ok=false
http_healed=false
if probe_proxy_alive "$HTTP_PROXY_ADDR"; then
  http_ok=true
elif [[ "$xtunnel_ok" == "true" ]]; then
  echo "WARN HTTP proxy probe failed; restarting tinyproxy only"
  docker exec "$CONTAINER_NAME" sh -c 'pkill -x tinyproxy || true; sleep 0.5; tinyproxy -c /etc/tinyproxy.conf' || true
  sleep 1
  if probe_proxy_alive "$HTTP_PROXY_ADDR"; then
    http_ok=true
    http_healed=true
  fi
fi

campus_status="upstream_slow"
active_probe=""
last_http_code="000"
saw_expired=false

IFS=',' read -r -a probe_list <<< "$CAMPUS_PROBES"
for raw_probe in "${probe_list[@]}"; do
  probe="$(printf '%s' "$raw_probe" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  [[ -n "$probe" ]] || continue
  hdr_file="$tmp_dir/headers.txt"
  body_file="$tmp_dir/body.html"
  : > "$hdr_file"
  : > "$body_file"
  code="$(curl -sS -m 15 --proxy "$SOCKS_PROXY" -A "$UA" -D "$hdr_file" -o "$body_file" -w "%{http_code}" "$probe" 2>/dev/null || true)"
  code="${code:-000}"
  last_http_code="$code"
  location="$(grep -i '^location:' "$hdr_file" 2>/dev/null | head -n 1 || true)"

  if [[ "$code" == "401" || "$code" == "403" ]] \
     || grep -qiE 'auth\.htm|uaaap\.swu\.edu\.cn|/cas/login' <<< "$location" \
     || grep -qE '仅限校内访问|统一身份认证' "$body_file"; then
    saw_expired=true
    continue
  fi

  if [[ "$code" == "200" ]] && ! grep -qE '当前页面发生错误|系统发生错误' "$body_file"; then
    campus_status="active"
    active_probe="$probe"
    break
  fi
done

if [[ "$campus_status" != "active" ]]; then
  if [[ "$saw_expired" == "true" ]]; then
    campus_status="expired"
    echo "WARN aTrust campus session appears expired (re-login required via GUI/VNC)"
  else
    echo "WARN campus keepalive probes hit transient error (last_http_code=$last_http_code)"
  fi
fi

checked_at="$(date --iso-8601=seconds)"
mkdir -p "$(dirname "$STATE_FILE")"
state_tmp="${STATE_FILE}.tmp.$$"
python3 - "$state_tmp" "$checked_at" "$campus_status" "$active_probe" "$last_http_code" \
  "$container_started" "$xtunnel_ok" "$xtunnel_restarted" \
  "$socks_ok" "$socks_healed" "$http_ok" "$http_healed" <<'PY'
import json, sys

(
    out_path, checked_at, campus_status, active_probe, last_http_code,
    container_started, xtunnel_ok, xtunnel_restarted,
    socks_ok, socks_healed, http_ok, http_healed,
) = sys.argv[1:13]

def as_bool(v):
    return v == "true"

payload = {
    "checked_at": checked_at,
    "campus_status": campus_status,
    "active_probe": active_probe or None,
    "last_http_code": last_http_code,
    "container_started": as_bool(container_started),
    "xtunnel_ok": as_bool(xtunnel_ok),
    "xtunnel_restarted": as_bool(xtunnel_restarted),
    "socks_ok": as_bool(socks_ok),
    "socks_healed": as_bool(socks_healed),
    "http_ok": as_bool(http_ok),
    "http_healed": as_bool(http_healed),
}
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(payload, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
PY
mv -f "$state_tmp" "$STATE_FILE"
chmod 644 "$STATE_FILE"
exit 0
