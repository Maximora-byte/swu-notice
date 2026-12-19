import os
from datetime import datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo

import yaml

SHANGHAI = ZoneInfo("Asia/Shanghai")
DEFAULT_CONFIG = Path(__file__).resolve().parents[1] / "config"


def now():
    return datetime.now(SHANGHAI)


def load_yaml(path):
    with path.open(encoding="utf-8") as config_file:
        return yaml.safe_load(config_file) or {}


class Settings:
    def __init__(self):
        self.data_dir = Path(os.getenv("DATA_DIR", "data"))
        self.public_dir = Path(os.getenv("PUBLIC_DIR", str(self.data_dir / "public")))
        self.config_dir = Path(os.getenv("SWU_NOTICE_CONFIG_DIR", str(DEFAULT_CONFIG)))
        self.fetch_minutes = int(os.getenv("FETCH_INTERVAL_MINUTES", "30"))
        self.keepalive_seconds = int(os.getenv("KEEPALIVE_INTERVAL_SECONDS", "600"))
        self.atrust_error_threshold = max(2, int(os.getenv("ATRUST_ERROR_THRESHOLD", "4")))
        self.wemprss_error_threshold = max(2, int(os.getenv("WEMPRSS_ERROR_THRESHOLD", "2")))
        self.ai_backfill_batch = max(0, int(os.getenv("AI_BACKFILL_BATCH", "15")))
        self.proxy_url = os.getenv("ATRUST_PROXY_URL") or None
        self.dws_enabled = os.getenv('DWS_ENABLED', '').strip().lower() == 'true'
        self.dws_bin = os.getenv('DWS_BIN') or 'dws'
        self.dws_profile = os.getenv('DWS_PROFILE') or None
        self.feishu_enabled = os.getenv('FEISHU_ENABLED', '').strip().lower() == 'true'
        self.lark_bin = os.getenv('LARK_BIN') or 'lark-cli'
        self.feishu_identity = os.getenv('FEISHU_IDENTITY') or 'user'
        if self.feishu_identity not in ('user', 'bot'):
            raise ValueError('FEISHU_IDENTITY 必须为 user 或 bot')
        self.competition_fetch_hours = max(0, int(os.getenv('COMPETITION_FETCH_HOURS', '6')))
        self.competition_feed_url = (os.getenv('COMPETITION_FEED_URL') or '').strip() or None
        self.competition_ai_base_url = (os.getenv('COMPETITION_AI_BASE_URL') or '').strip() or None
        self.competition_ai_api_key = (os.getenv('COMPETITION_AI_API_KEY') or '').strip() or None
        self.competition_ai_model = (os.getenv('COMPETITION_AI_MODEL') or '').strip() or None
        self.competition_ai_batch = max(0, int(os.getenv('COMPETITION_AI_BATCH', '15')))
        self.competition_proxy = (os.getenv('COMPETITION_PROXY') or '').strip() or None
        self.clist_username = (os.getenv('CLIST_USERNAME') or '').strip() or None
        self.clist_api_key = (os.getenv('CLIST_API_KEY') or '').strip() or None
        digest_times = {time.fromisoformat(value.strip()) for value in
                        os.getenv("DIGEST_TIMES", "08:30,18:30").split(",") if value.strip()}
        if min(self.fetch_minutes, self.keepalive_seconds) < 1 or any(
            value.tzinfo or value.second or value.microsecond for value in digest_times
        ):
            raise ValueError("采集与保活周期必须为正数，日报时间使用北京时间 HH:MM")
        self.digest_times = sorted(digest_times)

    def load(self, name):
        return load_yaml(self.config_dir / f"{name}.yaml")
