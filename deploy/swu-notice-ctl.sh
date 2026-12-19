#!/usr/bin/env bash
set -euo pipefail

SERVICE_NAME="${SERVICE_NAME:-swu-notice}"
SERVICE_USER="${SERVICE_USER:-swu-notice}"
APP_DIR="${APP_DIR:-/opt/swu-notice}"
PYTHON_BIN="${PYTHON_BIN:-/opt/swu-notice/.venv/bin/python}"
ENV_FILE="${ENV_FILE:-/etc/swu-notice/env}"
CONFIG_DIR="${CONFIG_DIR:-/etc/swu-notice}"
DATA_DIR="${DATA_DIR:-/var/lib/swu-notice/data}"
DB_PATH="${DB_PATH:-/var/lib/swu-notice/data/swu_notice.db}"
PUBLIC_DIR="${PUBLIC_DIR:-/srv/swu-notice/public}"
WEMPRSS_COMPOSE="${WEMPRSS_COMPOSE:-/opt/we-mp-rss/docker-compose.yaml}"
ATRUST_COMPOSE="${ATRUST_COMPOSE:-/opt/swu-atrust/docker-compose.yaml}"
ATRUST_CONTAINER="${ATRUST_CONTAINER:-swu-atrust}"
ATRUST_STATE_FILE="${ATRUST_STATE_FILE:-/var/lib/swu-notice/atrust-keepalive.json}"
DWS_HOME="${DWS_HOME:-/var/lib/swu-notice}"
DWS_CONFIG_DIR="${DWS_CONFIG_DIR:-/var/lib/swu-notice/dws/config}"
DWS_KEYCHAIN_DIR="${DWS_KEYCHAIN_DIR:-/var/lib/swu-notice/dws/keychain}"

require_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    echo "错误: 此操作需要 root 权限，请使用 sudo 运行。" >&2
    exit 1
  fi
}

python_bin() {
  if [[ -x "${PYTHON_BIN}" ]]; then
    printf '%s\n' "${PYTHON_BIN}"
  elif command -v python3 >/dev/null 2>&1; then
    printf '%s\n' "python3"
  else
    echo "错误: 未找到 Python 运行环境 (${PYTHON_BIN} 或 python3)。" >&2
    exit 1
  fi
}

run_py_module() {
  require_root
  if [[ ! -x "${PYTHON_BIN}" ]]; then
    echo "错误: 未找到后端虚拟环境 Python: ${PYTHON_BIN}" >&2
    exit 1
  fi
  cd "${APP_DIR}"
  sudo -H -u "${SERVICE_USER}" bash -euo pipefail -c '
    env_file="$1"
    config_dir="$2"
    data_dir="$3"
    public_dir="$4"
    dws_home="$5"
    dws_cfg="$6"
    dws_keychain="$7"
    app_dir="$8"
    py_bin="$9"
    shift 9
    if [[ -f "$env_file" ]]; then
      set -a
      # shellcheck disable=SC1090
      source "$env_file"
      set +a
    fi
    export SWU_NOTICE_CONFIG_DIR="$config_dir"
    export DATA_DIR="$data_dir"
    export PUBLIC_DIR="$public_dir"
    export HOME="$dws_home"
    export DWS_CONFIG_DIR="$dws_cfg"
    export DWS_KEYCHAIN_DIR="$dws_keychain"
    cd "$app_dir"
    exec "$py_bin" -m swu_notice "$@"
  ' _ "${ENV_FILE}" "${CONFIG_DIR}" "${DATA_DIR}" "${PUBLIC_DIR}" \
      "${DWS_HOME}" "${DWS_CONFIG_DIR}" "${DWS_KEYCHAIN_DIR}" \
      "${APP_DIR}" "${PYTHON_BIN}" "$@"
}

print_db_summary() {
  local py
  py="$(python_bin)"
  if [[ ! -f "${DB_PATH}" ]]; then
    echo "数据库: 尚未初始化 (${DB_PATH})"
    return 0
  fi
  if [[ ! -r "${DB_PATH}" ]]; then
    echo "数据库: 无读取权限 (${DB_PATH}，请使用 sudo 运行)"
    return 0
  fi
  "${py}" - "${DB_PATH}" <<'PY'
import sqlite3
import sys

db_path = sys.argv[1]
conn = sqlite3.connect(db_path, timeout=5)
try:
    tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "notices" not in tables:
        print("数据库: notices 表尚未创建")
        sys.exit(0)

    cols = {row[1] for row in conn.execute("PRAGMA table_info(notices)")}
    has_summary_source = "summary_source" in cols
    has_visibility = "visibility" in cols
    has_notice_kind = "notice_kind" in cols
    has_category = "category" in cols

    total_active = conn.execute("SELECT COUNT(*) FROM notices WHERE is_notice = 1").fetchone()[0]
    if has_visibility:
        vis_cond = "visibility = 'public'"
        public_total = conn.execute(
            f"SELECT COUNT(*) FROM notices WHERE is_notice = 1 AND {vis_cond}"
        ).fetchone()[0]
        campus_only = conn.execute(
            "SELECT COUNT(*) FROM notices WHERE is_notice = 1 AND visibility = 'campus_only'"
        ).fetchone()[0]
        private_im = conn.execute(
            "SELECT COUNT(*) FROM notices WHERE is_notice = 1 AND (visibility = 'private_only' OR source_type IN ('dingtalk', 'feishu'))"
        ).fetchone()[0]
    else:
        vis_cond = "COALESCE(campus_only, 0) = 0 AND source_type NOT IN ('dingtalk', 'feishu')"
        public_total = conn.execute(
            f"SELECT COUNT(*) FROM notices WHERE is_notice = 1 AND {vis_cond}"
        ).fetchone()[0]
        campus_only = conn.execute(
            "SELECT COUNT(*) FROM notices WHERE is_notice = 1 AND COALESCE(campus_only, 0) = 1"
        ).fetchone()[0]
        private_im = conn.execute(
            "SELECT COUNT(*) FROM notices WHERE is_notice = 1 AND source_type IN ('dingtalk', 'feishu')"
        ).fetchone()[0]

    wechat_total = conn.execute(
        "SELECT COUNT(*) FROM notices WHERE is_notice = 1 AND source_type = 'wechat'"
    ).fetchone()[0]

    if has_summary_source:
        ai_public = conn.execute(
            f"SELECT COUNT(*) FROM notices WHERE is_notice = 1 AND {vis_cond} AND summary_source = 'ai'"
        ).fetchone()[0]
        rule_public = conn.execute(
            f"SELECT COUNT(*) FROM notices WHERE is_notice = 1 AND {vis_cond} AND COALESCE(summary_source, '') <> 'ai'"
        ).fetchone()[0]
        ai_str = str(ai_public)
        rule_str = str(rule_public)
    else:
        ai_str = "0 (schema 暂无 summary_source 列)"
        rule_str = f"{public_total} (schema 暂无 summary_source 列)"

    print("通知统计:")
    print(f"  - 有效通知总数: {total_active}")
    print(f"  - 公开通知 (public): {public_total}")
    print(f"    - AI 摘要: {ai_str}")
    print(f"    - 规则摘要/待回填: {rule_str}")
    if has_notice_kind:
        kind_rows = conn.execute(
            f"""SELECT COALESCE(NULLIF(TRIM(notice_kind), ''), '未标注') AS k, COUNT(*)
                FROM notices
                WHERE is_notice = 1 AND {vis_cond}
                GROUP BY k"""
        ).fetchall()
        kind_counts = {row[0]: row[1] for row in kind_rows}
        primary_kinds = (("upcoming", "通知预告"), ("publicity", "结果公示"), ("report", "往期报道"))
        known_keys = {key for key, _ in primary_kinds}
        kind_parts = [f"{label} {kind_counts.get(key, 0)}" for key, label in primary_kinds]
        other_kind_count = sum(cnt for k, cnt in kind_counts.items() if k not in known_keys)
        if other_kind_count > 0:
            kind_parts.append(f"未标注 {other_kind_count}")
        print(f"    - 公开性质: {' / '.join(kind_parts)}")
        if has_category:
            cat_rows = conn.execute(
                f"""SELECT TRIM(category) AS c, COUNT(*) AS cnt
                    FROM notices
                    WHERE is_notice = 1 AND {vis_cond} AND TRIM(COALESCE(category, '')) <> ''
                    GROUP BY c
                    ORDER BY cnt DESC, c ASC"""
            ).fetchall()
            if cat_rows:
                top_cats = ", ".join(f"{r[0]}({r[1]})" for r in cat_rows[:5])
                cat_suffix = " ..." if len(cat_rows) > 5 else ""
                print(f"    - 公开分类: {top_cats}{cat_suffix}")
    print(f"  - 校内通知 (campus_only): {campus_only}")
    print(f"  - 微信通知 (wechat): {wechat_total}")
    print(f"  - 私有 IM 通知 (dingtalk/feishu): {private_im}")

    if "source_state" in tables:
        ok_count = conn.execute(
            "SELECT COUNT(*) FROM source_state WHERE last_error IS NULL AND last_ok_at IS NOT NULL"
        ).fetchone()[0]
        err_rows = conn.execute(
            "SELECT source_id, fail_count FROM source_state WHERE last_error IS NOT NULL ORDER BY fail_count DESC, source_id"
        ).fetchall()
        print(f"采集源状态: 正常 {ok_count} / 异常 {len(err_rows)}")
        if err_rows:
            preview = ", ".join(f"{r[0]}(失败{r[1]}次)" for r in err_rows[:5])
            suffix = " ..." if len(err_rows) > 5 else ""
            print(f"  - 异常来源: {preview}{suffix}")

    if "competition_state" in tables:
        comp_total = conn.execute("SELECT COUNT(*) FROM competition_state").fetchone()[0]
        comp_ok = conn.execute(
            "SELECT COUNT(*) FROM competition_state WHERE last_error IS NULL AND last_ok_at IS NOT NULL"
        ).fetchone()[0]
        comp_err = conn.execute(
            "SELECT COUNT(*) FROM competition_state WHERE last_error IS NOT NULL"
        ).fetchone()[0]
        print(f"竞赛日程状态: 已记录 {comp_total} 项 (正常 {comp_ok} / 异常 {comp_err})")
finally:
    conn.close()
PY
}

print_env_status() {
  local py
  py="$(python_bin)"
  if [[ ! -f "${ENV_FILE}" ]]; then
    echo "配置状态 (${ENV_FILE} 不存在):"
    for key in OPENAI_API_KEY COMPETITION_FEED_URL COMPETITION_AI_API_KEY SMTP_USER SMTP_PASSWORD MAIL_TO WEMPRSS_BASE_URL DWS_ENABLED FEISHU_ENABLED; do
      echo "  - ${key}: [未配置]"
    done
    return 0
  fi
  if [[ ! -r "${ENV_FILE}" ]]; then
    echo "配置状态: 无读取权限 (${ENV_FILE}，请使用 sudo 运行)"
    return 0
  fi
  "${py}" - "${ENV_FILE}" <<'PY'
import pathlib
import shlex
import sys

env_path = pathlib.Path(sys.argv[1])
values = {}
for raw_line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
    line = raw_line.strip()
    if not line or line.startswith("#") or "=" not in line:
        continue
    if line.startswith("export "):
        line = line[7:].lstrip()
    key, val = line.split("=", 1)
    key = key.strip()
    val = val.strip()
    if len(val) >= 2 and ((val[0] == "'" and val[-1] == "'") or (val[0] == '"' and val[-1] == '"')):
        try:
            parsed = shlex.split(val)
            val = parsed[0] if parsed else ""
        except ValueError:
            val = val[1:-1]
    values[key] = val

def flag_state(k):
    return "[已配置]" if values.get(k, "").strip() else "[未配置]"

def bool_state(k):
    return "[已配置]" if values.get(k, "").strip().lower() == "true" else "[未配置]"

print(f"配置状态 ({env_path}):")
print(f"  - OPENAI_API_KEY: {flag_state('OPENAI_API_KEY')}")
print(f"  - COMPETITION_FEED_URL: {flag_state('COMPETITION_FEED_URL')}")
print(f"  - COMPETITION_AI_API_KEY: {flag_state('COMPETITION_AI_API_KEY')}")
print(f"  - SMTP_USER: {flag_state('SMTP_USER')}")
print(f"  - SMTP_PASSWORD: {flag_state('SMTP_PASSWORD')}")
print(f"  - MAIL_TO: {flag_state('MAIL_TO')}")
print(f"  - WEMPRSS_BASE_URL: {flag_state('WEMPRSS_BASE_URL')}")
print(f"  - DWS_ENABLED: {bool_state('DWS_ENABLED')}")
print(f"  - FEISHU_ENABLED: {bool_state('FEISHU_ENABLED')}")
PY
}

probe_wemprss() {
  local json_code rss_code
  if ! command -v curl >/dev/null 2>&1; then
    echo "  - 接口探测: 未安装 curl，跳过"
    return 0
  fi
  json_code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 3 "http://127.0.0.1:8001/feed/all.json" 2>/dev/null || true)"
  rss_code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 3 "http://127.0.0.1:8001/rss" 2>/dev/null || true)"
  echo "  - /feed/all.json: HTTP ${json_code:-000}"
  echo "  - /rss: HTTP ${rss_code:-000}"
}

cmd_status() {
  local svc_state nginx_state docker_state
  svc_state="$(systemctl is-active "${SERVICE_NAME}" 2>/dev/null || true)"
  nginx_state="$(systemctl is-active nginx 2>/dev/null || true)"
  echo "=== SWU Notice 运行状态 ==="
  echo "服务状态:"
  echo "  - ${SERVICE_NAME}.service: ${svc_state:-unknown}"
  echo "  - nginx.service: ${nginx_state:-unknown}"

  if command -v docker >/dev/null 2>&1; then
    if [[ -f "${WEMPRSS_COMPOSE}" ]]; then
      docker_state="$(docker compose -f "${WEMPRSS_COMPOSE}" ps --status running --services 2>/dev/null | tr '\n' ' ' | sed 's/ *$//' || true)"
      if [[ -z "${docker_state}" ]]; then
        docker_state="$(docker ps -a --filter 'name=we-mp-rss' --format '{{.Names}}: {{.Status}}' 2>/dev/null | head -n 1 || true)"
      else
        docker_state="running (${docker_state})"
      fi
    else
      docker_state="$(docker ps -a --filter 'name=we-mp-rss' --format '{{.Names}}: {{.Status}}' 2>/dev/null | head -n 1 || true)"
    fi
    echo "  - we-mp-rss (Docker): ${docker_state:-未运行/未创建}"
    probe_wemprss
  else
    echo "  - we-mp-rss (Docker): 未安装 docker"
  fi

  echo ""
  print_env_status
  echo ""
  print_db_summary
}

ensure_dws_dirs() {
  install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 0700 \
    "${DWS_HOME}" "${DWS_HOME}/dws" "${DWS_CONFIG_DIR}" "${DWS_KEYCHAIN_DIR}"
}

prompt_text_field() {
  local label="$1"
  local current="$2"
  local default_hint="$3"
  local allow_clear="${4:-1}"
  local reply=""
  local hint=""

  if [[ -n "${current}" ]]; then
    hint="当前: ${current}, 回车保持不变"
  elif [[ -n "${default_hint}" ]]; then
    hint="默认: ${default_hint}"
  else
    hint="当前为空, 回车跳过"
  fi
  if [[ "${allow_clear}" == "1" ]]; then
    hint="${hint}, 输入 CLEAR 清空"
  fi

  read -r -p "${label} [${hint}]: " reply
  if [[ "${allow_clear}" == "1" && "${reply}" == "CLEAR" ]]; then
    REPLY=""
    return 0
  fi
  if [[ -z "${reply}" ]]; then
    if [[ -n "${current}" ]]; then
      REPLY="${current}"
    else
      REPLY="${default_hint}"
    fi
  else
    REPLY="${reply}"
  fi
}

prompt_secret_field() {
  local label="$1"
  local is_set="$2"
  local reply=""
  local state="[未配置]"
  if [[ "${is_set}" == "1" ]]; then
    state="[已配置]"
  fi
  read -r -s -p "${label} [当前: ${state}, 回车保持不变, 输入 CLEAR 清空]: " reply
  echo ""
  if [[ "${reply}" == "CLEAR" ]]; then
    REPLY_SET="1"
    REPLY=""
  elif [[ -n "${reply}" ]]; then
    REPLY_SET="1"
    REPLY="${reply}"
  else
    REPLY_SET="0"
    REPLY=""
  fi
}

prompt_bool_field() {
  local label="$1"
  local current="$2"
  local norm_current="false"
  local reply=""
  if [[ "${current,,}" == "true" ]]; then
    norm_current="true"
  fi
  while true; do
    read -r -p "${label} [true/false, 当前: ${norm_current}, 回车保持不变]: " reply
    if [[ -z "${reply}" ]]; then
      REPLY="${norm_current}"
      return 0
    fi
    case "${reply,,}" in
      true|y|yes|1)
        REPLY="true"
        return 0
        ;;
      false|n|no|0)
        REPLY="false"
        return 0
        ;;
      *)
        echo "请输入 true 或 false。"
        ;;
    esac
  done
}

cmd_setup() {
  require_root
  if [[ ! -t 0 ]]; then
    echo "错误: setup 需要在交互式终端运行（例如: ssh -t <server> sudo /usr/local/bin/swu-notice-ctl setup）。" >&2
    exit 1
  fi

  local py
  py="$(python_bin)"
  install -d -m 0755 "${CONFIG_DIR}"

  # Read current non-secret values & secret presence flags via base64 lines (safe for empty/special values)
  local -a meta=()
  while IFS= read -r line; do
    meta+=("${line}")
  done < <("${py}" - "${ENV_FILE}" <<'PY'
import base64
import pathlib
import shlex
import sys

env_path = pathlib.Path(sys.argv[1])
values = {}
if env_path.exists():
    for raw_line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and ((val[0] == "'" and val[-1] == "'") or (val[0] == '"' and val[-1] == '"')):
            try:
                parsed = shlex.split(val)
                val = parsed[0] if parsed else ""
            except ValueError:
                val = val[1:-1]
        values[key] = val

def b64(v):
    return base64.b64encode(v.encode("utf-8")).decode("ascii")

print("1" if values.get("OPENAI_API_KEY", "").strip() else "0")
print(b64(values.get("OPENAI_BASE_URL", "")))
print(b64(values.get("OPENAI_MODEL", "")))
print(b64(values.get("OPENAI_PROXY", "")))
print(b64(values.get("SMTP_USER", "")))
print("1" if values.get("SMTP_PASSWORD", "").strip() else "0")
print(b64(values.get("MAIL_FROM", "")))
print(b64(values.get("MAIL_TO", "")))
print(b64(values.get("WEMPRSS_BASE_URL", "")))
print(b64(values.get("DWS_ENABLED", "")))
print(b64(values.get("FEISHU_ENABLED", "")))
print(b64(values.get("DWS_BIN", "dws") or "dws"))
print(b64(values.get("LARK_BIN", "lark-cli") or "lark-cli"))
PY
)

  b64d() {
    "${py}" -c 'import base64, sys; sys.stdout.write(base64.b64decode(sys.argv[1]).decode("utf-8"))' "$1"
  }

  local has_openai_key="${meta[0]}"
  local cur_openai_base; cur_openai_base="$(b64d "${meta[1]}")"
  local cur_openai_model; cur_openai_model="$(b64d "${meta[2]}")"
  local cur_openai_proxy; cur_openai_proxy="$(b64d "${meta[3]}")"
  local cur_smtp_user; cur_smtp_user="$(b64d "${meta[4]}")"
  local has_smtp_pass="${meta[5]}"
  local cur_mail_from; cur_mail_from="$(b64d "${meta[6]}")"
  local cur_mail_to; cur_mail_to="$(b64d "${meta[7]}")"
  local cur_wemprss_url; cur_wemprss_url="$(b64d "${meta[8]}")"
  local cur_dws_enabled; cur_dws_enabled="$(b64d "${meta[9]}")"
  local cur_feishu_enabled; cur_feishu_enabled="$(b64d "${meta[10]}")"
  local dws_bin; dws_bin="$(b64d "${meta[11]}")"
  local lark_bin; lark_bin="$(b64d "${meta[12]}")"

  echo "=== SWU Notice 交互式配置向导 ==="
  echo "提示: 直接按回车将保留现有配置；密钥输入不会在屏幕回显。"
  echo ""

  echo "[1/4] OpenAI / 兼容 API 配置（仅对公开通知生成 AI 摘要）"
  local set_openai_key="0" new_openai_key=""
  prompt_secret_field "OPENAI_API_KEY" "${has_openai_key}"
  set_openai_key="${REPLY_SET}"
  new_openai_key="${REPLY}"

  prompt_text_field "OPENAI_BASE_URL" "${cur_openai_base}" "" 1
  local new_openai_base="${REPLY}"

  prompt_text_field "OPENAI_MODEL" "${cur_openai_model}" "gpt-4o-mini" 0
  local new_openai_model="${REPLY}"

  prompt_text_field "OPENAI_PROXY" "${cur_openai_proxy}" "" 1
  local new_openai_proxy="${REPLY}"
  echo ""

  echo "[2/4] 阿里云企业邮箱 SMTP 配置"
  prompt_text_field "SMTP_USER" "${cur_smtp_user}" "" 1
  local new_smtp_user="${REPLY}"

  local set_smtp_pass="0" new_smtp_pass=""
  prompt_secret_field "SMTP_PASSWORD" "${has_smtp_pass}"
  set_smtp_pass="${REPLY_SET}"
  new_smtp_pass="${REPLY}"

  local default_mail_from="${new_smtp_user}"
  prompt_text_field "MAIL_FROM" "${cur_mail_from}" "${default_mail_from}" 1
  local new_mail_from="${REPLY}"

  prompt_text_field "MAIL_TO" "${cur_mail_to}" "" 1
  local new_mail_to="${REPLY}"
  echo ""

  echo "[3/4] 微信公众号聚合 (we-mp-rss, 可选)"
  local wemprss_default=""
  if [[ -f "${WEMPRSS_COMPOSE}" ]] || (command -v docker >/dev/null 2>&1 && [[ -n "$(docker ps -q --filter 'name=we-mp-rss' 2>/dev/null || true)" ]]); then
    wemprss_default="http://127.0.0.1:8001"
  fi
  prompt_text_field "WEMPRSS_BASE_URL" "${cur_wemprss_url}" "${wemprss_default}" 1
  local new_wemprss_url="${REPLY}"
  echo ""

  echo "[4/4] 钉钉与飞书私有通知 (可选)"
  local ans=""
  local dws_default="${cur_dws_enabled:-false}"
  read -r -p "是否现在执行钉钉设备授权 (dws auth login --device)? [y/N]: " ans
  if [[ "${ans,,}" == "y" || "${ans,,}" == "yes" ]]; then
    ensure_dws_dirs
    if command -v "${dws_bin}" >/dev/null 2>&1; then
      if sudo -H -u "${SERVICE_USER}" env \
        HOME="${DWS_HOME}" \
        DWS_CONFIG_DIR="${DWS_CONFIG_DIR}" \
        DWS_KEYCHAIN_DIR="${DWS_KEYCHAIN_DIR}" \
        "${dws_bin}" auth login --device; then
        dws_default="true"
      else
        echo "警告: 钉钉授权未完成，可稍后重试。"
      fi
    else
      echo "警告: 未找到命令 ${dws_bin}，跳过钉钉授权。"
    fi
  fi
  prompt_bool_field "启用钉钉采集 DWS_ENABLED" "${dws_default}"
  local new_dws_enabled="${REPLY}"

  local feishu_default="${cur_feishu_enabled:-false}"
  read -r -p "是否现在执行飞书用户授权 (lark-cli auth login --domain im)? [y/N]: " ans
  if [[ "${ans,,}" == "y" || "${ans,,}" == "yes" ]]; then
    install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 0700 "${DWS_HOME}"
    if command -v "${lark_bin}" >/dev/null 2>&1; then
      if sudo -H -u "${SERVICE_USER}" env \
        HOME="${DWS_HOME}" \
        "${lark_bin}" auth login --domain im; then
        feishu_default="true"
      else
        echo "警告: 飞书授权未完成（首次使用请先执行 lark-cli config init --brand feishu）。"
      fi
    else
      echo "警告: 未找到命令 ${lark_bin}，跳过飞书授权。"
    fi
  fi
  prompt_bool_field "启用飞书采集 FEISHU_ENABLED" "${feishu_default}"
  local new_feishu_enabled="${REPLY}"
  echo ""

  # Build JSON via environment variables piped over fd/stdin so secrets never appear in argv
  local json_payload
  json_payload="$(
    OPENAI_KEY_SET="${set_openai_key}" \
    OPENAI_KEY_VAL="${new_openai_key}" \
    OPENAI_BASE_VAL="${new_openai_base}" \
    OPENAI_MODEL_VAL="${new_openai_model}" \
    OPENAI_PROXY_VAL="${new_openai_proxy}" \
    SMTP_USER_VAL="${new_smtp_user}" \
    SMTP_PASS_SET="${set_smtp_pass}" \
    SMTP_PASS_VAL="${new_smtp_pass}" \
    MAIL_FROM_VAL="${new_mail_from}" \
    MAIL_TO_VAL="${new_mail_to}" \
    WEMPRSS_VAL="${new_wemprss_url}" \
    DWS_ENABLED_VAL="${new_dws_enabled}" \
    FEISHU_ENABLED_VAL="${new_feishu_enabled}" \
    "${py}" - <<'PY'
import json
import os

updates = {
    "OPENAI_BASE_URL": os.environ["OPENAI_BASE_VAL"],
    "OPENAI_MODEL": os.environ["OPENAI_MODEL_VAL"],
    "OPENAI_PROXY": os.environ["OPENAI_PROXY_VAL"],
    "SMTP_USER": os.environ["SMTP_USER_VAL"],
    "MAIL_FROM": os.environ["MAIL_FROM_VAL"],
    "MAIL_TO": os.environ["MAIL_TO_VAL"],
    "WEMPRSS_BASE_URL": os.environ["WEMPRSS_VAL"],
    "DWS_ENABLED": os.environ["DWS_ENABLED_VAL"],
    "FEISHU_ENABLED": os.environ["FEISHU_ENABLED_VAL"],
}
if os.environ["OPENAI_KEY_SET"] == "1":
    updates["OPENAI_API_KEY"] = os.environ["OPENAI_KEY_VAL"]
if os.environ["SMTP_PASS_SET"] == "1":
    updates["SMTP_PASSWORD"] = os.environ["SMTP_PASS_VAL"]

print(json.dumps(updates, ensure_ascii=False))
PY
  )"

  # Update /etc/swu-notice/env atomically with 0640 root:swu-notice, preserving untouched keys
  local env_summary
  env_summary="$(printf '%s' "${json_payload}" | "${py}" - "${ENV_FILE}" "${SERVICE_USER}" <<'PY'
import grp
import json
import os
import pathlib
import re
import shlex
import sys
import tempfile

env_path = pathlib.Path(sys.argv[1])
service_group = sys.argv[2]
updates = json.load(sys.stdin)

SAFE_UNQUOTED = re.compile(r"^[A-Za-z0-9_./:@,+-]+$")

def format_env_value(val):
    if val == "":
        return ""
    if SAFE_UNQUOTED.fullmatch(val):
        return val
    if "'" not in val and "\n" not in val:
        return f"'{val}'"
    escaped = val.replace("\\", "\\\\").replace('"', '\\"').replace("$", "\\$").replace("`", "\\`")
    return f'"{escaped}"'

def parse_existing(lines):
    parsed = {}
    for raw in lines:
        s = raw.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        if s.startswith("export "):
            s = s[7:].lstrip()
        k, v = s.split("=", 1)
        k = k.strip()
        v = v.strip()
        if len(v) >= 2 and ((v[0] == "'" and v[-1] == "'") or (v[0] == '"' and v[-1] == '"')):
            try:
                parts = shlex.split(v)
                v = parts[0] if parts else ""
            except ValueError:
                v = v[1:-1]
        parsed[k] = v
    return parsed

existing_lines = env_path.read_text(encoding="utf-8", errors="replace").splitlines() if env_path.exists() else []
current_map = parse_existing(existing_lines)
final_map = {**current_map, **updates}

seen = set()
new_lines = []
for raw in existing_lines:
    stripped = raw.strip()
    if stripped and not stripped.startswith("#") and "=" in stripped:
        body = stripped[7:].lstrip() if stripped.startswith("export ") else stripped
        key = body.split("=", 1)[0].strip()
        if key in updates:
            if key not in seen:
                new_lines.append(f"{key}={format_env_value(updates[key])}")
                seen.add(key)
            continue
        seen.add(key)
    new_lines.append(raw)

for key, val in updates.items():
    if key not in seen:
        new_lines.append(f"{key}={format_env_value(val)}")
        seen.add(key)

content = "\n".join(new_lines).rstrip("\n") + "\n"
gid = grp.getgrnam(service_group).gr_gid

fd, tmp_name = tempfile.mkstemp(prefix=".env.", dir=str(env_path.parent))
try:
    os.fchmod(fd, 0o640)
    os.fchown(fd, 0, gid)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(content)
    os.replace(tmp_name, env_path)
finally:
    if os.path.exists(tmp_name):
        os.unlink(tmp_name)

smtp_ready = all(bool(final_map.get(k, "").strip()) for k in ("SMTP_USER", "SMTP_PASSWORD", "MAIL_TO"))
openai_ready = bool(final_map.get("OPENAI_API_KEY", "").strip())
print(f"{int(smtp_ready)} {int(openai_ready)}")
PY
)"

  local smtp_ready openai_ready
  read -r smtp_ready openai_ready <<<"${env_summary}"
  echo "已保存配置至 ${ENV_FILE} (0640 root:${SERVICE_USER})。"

  echo "正在重启 ${SERVICE_NAME}.service..."
  systemctl restart "${SERVICE_NAME}"

  if [[ "${smtp_ready}" == "1" ]]; then
    read -r -p "检测到 SMTP 已配置，是否发送一封测试邮件? [y/N]: " ans
    if [[ "${ans,,}" == "y" || "${ans,,}" == "yes" ]]; then
      cmd_test_mail || echo "警告: 测试邮件发送失败，请检查 SMTP 配置。"
    fi
  fi

  if [[ "${openai_ready}" == "1" ]]; then
    echo "检测到 OPENAI_API_KEY 已配置，正在立即回填最近 30 天内最多 50 条公开通知的 AI 摘要..."
    cmd_backfill 50 30
  fi
}

cmd_run() {
  local with_mail="0"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --mail)
        with_mail="1"
        ;;
      --no-mail)
        with_mail="0"
        ;;
      *)
        echo "错误: 未知参数 $1（run 仅支持 --mail / --no-mail）" >&2
        exit 1
        ;;
    esac
    shift
  done

  local rc=0
  if [[ "${with_mail}" == "1" ]]; then
    run_py_module run-once || rc=$?
  else
    run_py_module run-once --no-mail || rc=$?
  fi

  echo ""
  print_db_summary
  return "${rc}"
}

sync_competitions_config() {
  local src="${APP_DIR}/config/competitions.yaml"
  local dst="${CONFIG_DIR}/competitions.yaml"
  if [[ ! -f "${dst}" && -f "${src}" ]]; then
    install -d -m 0755 "${CONFIG_DIR}"
    install -m 0644 "${src}" "${dst}"
  fi
}

cmd_sync_competitions() {
  require_root
  local with_mail="0"
  local -a extra_args=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --mail)
        with_mail="1"
        ;;
      --no-mail)
        with_mail="0"
        ;;
      --export-feed|--seed-feed)
        if [[ $# -lt 2 ]]; then
          echo "错误: 参数 $1 需要提供文件路径。" >&2
          exit 1
        fi
        extra_args+=("$1" "$2")
        shift
        ;;
      *)
        echo "错误: 未知参数 $1（sync-competitions 仅支持 --mail / --no-mail / --export-feed / --seed-feed）" >&2
        exit 1
        ;;
    esac
    shift
  done

  sync_competitions_config

  local rc=0
  if [[ "${with_mail}" == "1" ]]; then
    run_py_module sync-competitions ${extra_args[@]+"${extra_args[@]}"} || rc=$?
  else
    run_py_module sync-competitions --no-mail ${extra_args[@]+"${extra_args[@]}"} || rc=$?
  fi

  echo ""
  print_db_summary
  return "${rc}"
}

cmd_backfill() {
  local limit="${1:-100}"
  local days="${2:-30}"
  if [[ ! "${limit}" =~ ^[1-9][0-9]*$ || ! "${days}" =~ ^[1-9][0-9]*$ ]]; then
    echo "错误: backfill 参数 LIMIT 与 DAYS 必须为正整数。" >&2
    exit 1
  fi
  run_py_module backfill-summaries --limit "${limit}" --days "${days}"
}

cmd_repair_titles() {
  run_py_module repair-titles
}

cmd_reclassify() {
  run_py_module reclassify "$@"
  echo ""
  print_db_summary
}

cmd_wechat() {
  require_root
  local started=0
  if [[ -f "${WEMPRSS_COMPOSE}" ]]; then
    if command -v docker >/dev/null 2>&1; then
      echo "正在确保 we-mp-rss 容器运行 (${WEMPRSS_COMPOSE})..."
      docker compose -f "${WEMPRSS_COMPOSE}" up -d
      started=1
    else
      echo "警告: 未安装 docker，无法启动 ${WEMPRSS_COMPOSE}。" >&2
    fi
  else
    echo "提示: 未找到 ${WEMPRSS_COMPOSE}（如尚未部署 we-mp-rss，可参考文档部署后监听 127.0.0.1:8001）。"
  fi

  if [[ "${started}" == "1" ]] && command -v curl >/dev/null 2>&1; then
    local i
    for i in 1 2 3 4 5; do
      if curl -fsS --max-time 2 "http://127.0.0.1:8001/rss" >/dev/null 2>&1 || \
         curl -fsS --max-time 2 "http://127.0.0.1:8001/feed/all.json" >/dev/null 2>&1; then
        break
      fi
      sleep 1
    done
  fi

  echo ""
  echo "we-mp-rss 本地探测:"
  probe_wemprss
  echo ""
  echo "本地管理面板 SSH 转发:"
  echo "  ssh -N -L 8001:127.0.0.1:8001 <server>"
  echo "  本地打开: http://127.0.0.1:8001"
  echo ""
  echo "推荐订阅的西南大学公众号:"
  echo "  - 西南大学"
  echo "  - 西南大学本科生院"
  echo "  - 青春西大"
  echo "  - 西大计信（计信学院官微）"
  echo ""
  echo "提示: 扫码并添加订阅后，服务会通过 WEMPRSS_BASE_URL (默认 http://127.0.0.1:8001) 自动同步 /feed/all.json。"
}

cmd_atrust() {
  require_root
  if command -v docker >/dev/null 2>&1; then
    local running
    running="$(docker inspect -f '{{.State.Running}}' "${ATRUST_CONTAINER}" 2>/dev/null || echo false)"
    if [[ "${running}" != "true" ]]; then
      if [[ -f "${ATRUST_COMPOSE}" ]]; then
        echo "正在启动 ${ATRUST_CONTAINER} 容器 (${ATRUST_COMPOSE})..."
        docker compose -f "${ATRUST_COMPOSE}" up -d
      else
        echo "正在启动 ${ATRUST_CONTAINER} 容器..."
        docker start "${ATRUST_CONTAINER}" >/dev/null
      fi
    else
      echo "${ATRUST_CONTAINER} 容器运行中。"
    fi
  else
    echo "警告: 未安装 docker，无法检查 ${ATRUST_CONTAINER} 容器。" >&2
  fi

  if systemctl list-unit-files swu-atrust-novnc.service >/dev/null 2>&1; then
    if ! systemctl is-active --quiet swu-atrust-novnc.service; then
      echo "正在启动 swu-atrust-novnc.service..."
      systemctl start swu-atrust-novnc.service
    fi
    echo "swu-atrust-novnc.service: $(systemctl is-active swu-atrust-novnc.service 2>/dev/null || echo unknown)"
  fi

  if [[ -r "${ATRUST_STATE_FILE}" ]]; then
    echo ""
    echo "最近一次 aTrust 保活状态 (${ATRUST_STATE_FILE}):"
    "$(python_bin)" - "${ATRUST_STATE_FILE}" <<'PY'
import json, sys
try:
    data = json.loads(open(sys.argv[1], encoding="utf-8").read())
except Exception as exc:
    print(f"  - 读取失败: {exc}")
    sys.exit(0)
print(f"  - campus_status: {data.get('campus_status')}")
print(f"  - checked_at: {data.get('checked_at')}")
print(f"  - active_probe: {data.get('active_probe')}")
print(f"  - xtunnel_ok/socks_ok/http_ok: {data.get('xtunnel_ok')}/{data.get('socks_ok')}/{data.get('http_ok')}")
PY
  fi

  echo ""
  echo "本地 noVNC / VNC 及回调端口转发:"
  echo "  ssh -N -L 6080:127.0.0.1:6080 -L 54631:127.0.0.1:54631 -L 5901:127.0.0.1:5901 <server>"
  echo "  noVNC 网页: http://127.0.0.1:6080/vnc.html"
  echo "  VNC 客户端: 127.0.0.1:5901"
}

cmd_test_mail() {
  run_py_module test-mail
}

cmd_logs() {
  local lines="${1:-80}"
  if [[ ! "${lines}" =~ ^[1-9][0-9]*$ ]]; then
    echo "错误: logs 行数必须为正整数。" >&2
    exit 1
  fi
  journalctl -u "${SERVICE_NAME}" -n "${lines}" --no-pager
}

cmd_restart() {
  require_root
  echo "正在重启 ${SERVICE_NAME}.service..."
  systemctl restart "${SERVICE_NAME}"
  if [[ -f "${WEMPRSS_COMPOSE}" ]] && command -v docker >/dev/null 2>&1; then
    echo "正在重启 we-mp-rss 容器..."
    docker compose -f "${WEMPRSS_COMPOSE}" up -d
    docker compose -f "${WEMPRSS_COMPOSE}" restart
  fi
  echo ""
  cmd_status
}

cmd_help() {
  cat <<'EOF'
用法: swu-notice-ctl <subcommand> [args...]

子命令:
  status               查看服务、Docker/we-mp-rss、配置状态与数据库统计（默认）
  setup                交互式配置 OpenAI、SMTP、we-mp-rss、钉钉与飞书授权
  run [--mail]         执行一次抓取与导出（默认 --no-mail，传入 --mail 发送提醒邮件）
  sync-competitions [--mail]
                       同步权威学科竞赛日程并重新导出 competitions.json/.ics（默认 --no-mail）
  backfill [LIMIT] [DAYS]
                       回填公开通知 AI 摘要（默认 LIMIT=100, DAYS=30；不触碰校内通知）
  repair-titles        修复历史截断或异常的通知标题
  reclassify           重分类公开通知分类与性质并重新导出公开数据
  wechat               启动/探测 we-mp-rss 并显示 SSH 转发与推荐公众号
  atrust               启动/检查 swu-atrust 与 noVNC 状态并显示登录转发提示
  test-mail            发送测试邮件验证 SMTP 配置
  logs [LINES]         查看 swu-notice 服务日志（默认 80 行）
  restart              重启 swu-notice（及 we-mp-rss）并输出 status
  help                 显示此帮助信息
EOF
}

main() {
  local cmd="${1:-status}"
  if [[ $# -gt 0 ]]; then
    shift
  fi
  case "${cmd}" in
    status)
      cmd_status "$@"
      ;;
    setup)
      cmd_setup "$@"
      ;;
    run)
      cmd_run "$@"
      ;;
    sync-competitions)
      cmd_sync_competitions "$@"
      ;;
    backfill)
      cmd_backfill "$@"
      ;;
    repair-titles)
      cmd_repair_titles "$@"
      ;;
    reclassify)
      cmd_reclassify "$@"
      ;;
    wechat)
      cmd_wechat "$@"
      ;;
    atrust)
      cmd_atrust "$@"
      ;;
    test-mail)
      cmd_test_mail "$@"
      ;;
    logs)
      cmd_logs "$@"
      ;;
    restart)
      cmd_restart "$@"
      ;;
    help|-h|--help)
      cmd_help
      ;;
    *)
      echo "错误: 未知子命令 '${cmd}'" >&2
      echo "" >&2
      cmd_help >&2
      exit 1
      ;;
  esac
}

main "$@"
