#!/usr/bin/env python3
"""Validate and sync official-schedules.json with Cloudflare R2 via S3 SigV4.

Zero third-party dependencies (Python stdlib only), designed for GitHub Actions
free-tier feed publishing without boto3/aws-cli R2 checksum drift.
"""
from __future__ import annotations

import argparse
from datetime import date, datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlparse
from urllib.request import Request, urlopen


DEFAULT_BUCKET = "swu-competitions"
DEFAULT_OBJECT_KEY = "feeds/swu-competitions/official-schedules.json"
MAX_FEED_BYTES = 2 * 1024 * 1024
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$")
VALID_CONFIDENCE = frozenset({"official_site", "catalog_fallback", "swu_official"})
SECRET_TOKEN_RE = re.compile(
    r"(?:ghp_|github_pat_|sk-(?:proj-)?)[\w-]{20,}|"
    + "BEGIN "
    + r"[^\r\n]*"
    + "PRIVATE KEY"
)


def resolve_r2_endpoint(endpoint_url: str | None = None, account_id: str | None = None) -> str:
    raw = (endpoint_url or "").strip().rstrip("/")
    if raw:
        parsed = urlparse(raw)
        if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.password:
            raise ValueError("R2_ENDPOINT_URL must be an uncredentialed https:// URL")
        return raw
    acct = (account_id or "").strip()
    if acct:
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", acct):
            raise ValueError("Invalid CLOUDFLARE_ACCOUNT_ID format")
        return f"https://{acct}.r2.cloudflarestorage.com"
    return ""


def _hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def sign_s3_request(
    *,
    method: str,
    endpoint_url: str,
    bucket: str,
    key: str,
    access_key_id: str,
    secret_access_key: str,
    payload: bytes = b"",
    extra_headers: dict[str, str] | None = None,
    now: datetime | None = None,
    region: str = "auto",
) -> tuple[str, dict[str, str]]:
    """Build URL and AWS SigV4 headers for a path-style Cloudflare R2 S3 request."""
    parsed = urlparse(endpoint_url.rstrip("/"))
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError("Endpoint must be a valid https:// URL")
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,62}", bucket):
        raise ValueError(f"Invalid R2 bucket name: {bucket!r}")
    clean_key = key.lstrip("/")
    if not clean_key or ".." in clean_key.split("/"):
        raise ValueError(f"Invalid R2 object key: {key!r}")

    dt = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    amz_date = dt.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = dt.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(payload).hexdigest()

    canonical_uri = f"/{quote(bucket, safe='-_.~')}/{quote(clean_key, safe='/-_.~')}"
    url = f"{parsed.scheme}://{parsed.netloc}{canonical_uri}"

    headers_lower: dict[str, str] = {
        "host": parsed.netloc,
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
    }
    for k, v in (extra_headers or {}).items():
        headers_lower[k.lower().strip()] = " ".join(str(v).strip().split())

    sorted_keys = sorted(headers_lower.keys())
    canonical_headers = "".join(f"{k}:{headers_lower[k]}\n" for k in sorted_keys)
    signed_headers = ";".join(sorted_keys)
    canonical_request = "\n".join(
        [method.upper(), canonical_uri, "", canonical_headers, signed_headers, payload_hash]
    )

    scope = f"{date_stamp}/{region}/s3/aws4_request"
    string_to_sign = "\n".join(
        [
            "AWS4-HMAC-SHA256",
            amz_date,
            scope,
            hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
        ]
    )

    k_date = _hmac_sha256(f"AWS4{secret_access_key}".encode("utf-8"), date_stamp)
    k_region = _hmac_sha256(k_date, region)
    k_service = _hmac_sha256(k_region, "s3")
    k_signing = _hmac_sha256(k_service, "aws4_request")
    signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    request_headers = {k: v for k, v in headers_lower.items() if k != "host"}
    request_headers["Authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={access_key_id}/{scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )
    return url, request_headers


def validate_feed_bytes(raw: bytes, *, allow_empty: bool = False) -> dict:
    if not raw:
        raise ValueError("Feed file is empty")
    if len(raw) > MAX_FEED_BYTES:
        raise ValueError(f"Feed exceeds {MAX_FEED_BYTES} bytes ({len(raw)} bytes)")
    text = raw.decode("utf-8")
    if SECRET_TOKEN_RE.search(text):
        raise ValueError("Feed payload contains a forbidden secret-shaped token")
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON feed: {exc}") from exc

    if not isinstance(payload, dict):
        raise ValueError("Feed root must be a JSON object")
    schema_version = payload.get("schema_version")
    if type(schema_version) is not int or schema_version != 1:
        raise ValueError(f"Expected schema_version == 1, got {schema_version!r}")
    generated_at = payload.get("generated_at")
    if not isinstance(generated_at, str) or not generated_at.strip():
        raise ValueError("Feed missing non-empty generated_at string")
    items = payload.get("items")
    if not isinstance(items, dict):
        raise ValueError("Feed 'items' must be a JSON object")
    if not allow_empty and len(items) == 0:
        raise ValueError("Feed 'items' is empty; refusing to publish an empty schedule feed")

    with_deadline = 0
    for comp_id, entry in items.items():
        if not isinstance(comp_id, str) or not SLUG_RE.fullmatch(comp_id):
            raise ValueError(f"Invalid competition id key: {comp_id!r}")
        if not isinstance(entry, dict):
            raise ValueError(f"Feed entry for {comp_id!r} must be a JSON object")
        for date_field in ("registration_deadline", "competition_date"):
            val = entry.get(date_field)
            if val is not None:
                if not isinstance(val, str) or not ISO_DATE_RE.fullmatch(val):
                    raise ValueError(f"Invalid {date_field} for {comp_id!r}: {val!r}")
                try:
                    date.fromisoformat(val[:10])
                except ValueError as exc:
                    raise ValueError(f"Invalid calendar date in {date_field} for {comp_id!r}: {val!r}") from exc
        if entry.get("registration_deadline") or entry.get("competition_date"):
            with_deadline += 1
        source_url = entry.get("source_url")
        if source_url is not None and source_url != "":
            if not isinstance(source_url, str):
                raise ValueError(f"Invalid source_url for {comp_id!r}")
            parsed_url = urlparse(source_url)
            if parsed_url.scheme != "https" or not parsed_url.netloc or parsed_url.username or parsed_url.password:
                raise ValueError(f"Unsafe source_url for {comp_id!r}: {source_url!r}")
        confidence = entry.get("confidence")
        if confidence is not None and confidence not in VALID_CONFIDENCE:
            raise ValueError(f"Invalid confidence for {comp_id!r}: {confidence!r}")

    return {
        "schema_version": schema_version,
        "generated_at": generated_at,
        "item_count": len(items),
        "with_deadline": with_deadline,
        "bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
    }


def _r2_credentials_from_env(env: dict[str, str]) -> tuple[str, str, str, str, str] | None:
    endpoint = resolve_r2_endpoint(env.get("R2_ENDPOINT_URL"), env.get("CLOUDFLARE_ACCOUNT_ID"))
    access_key = (env.get("R2_ACCESS_KEY_ID") or "").strip()
    secret_key = (env.get("R2_SECRET_ACCESS_KEY") or "").strip()
    bucket = (env.get("R2_BUCKET") or DEFAULT_BUCKET).strip() or DEFAULT_BUCKET
    key = (env.get("R2_OBJECT_KEY") or DEFAULT_OBJECT_KEY).strip() or DEFAULT_OBJECT_KEY
    if not (endpoint and access_key and secret_key):
        return None
    return endpoint, bucket, key, access_key, secret_key


def download_seed(output_path: Path, env: dict[str, str], *, opener=urlopen) -> bool:
    """Best-effort download of previous official-schedules.json for content-hash caching."""
    feed_url = (env.get("COMPETITION_FEED_URL") or "").strip()
    raw: bytes | None = None
    source_desc = ""

    if feed_url:
        parsed = urlparse(feed_url)
        if parsed.scheme == "https" and parsed.netloc and not parsed.username and not parsed.password:
            try:
                req = Request(feed_url, headers={"Accept": "application/json", "User-Agent": "swu-competitions-sync/1"})
                with opener(req, timeout=20) as resp:
                    if getattr(resp, "status", 200) == 200:
                        raw = resp.read(MAX_FEED_BYTES + 1)
                        source_desc = "COMPETITION_FEED_URL"
            except (HTTPError, URLError, OSError) as exc:
                print(f"::notice::Could not fetch previous feed from COMPETITION_FEED_URL ({exc}); continuing.")

    if raw is None:
        creds = _r2_credentials_from_env(env)
        if creds:
            endpoint, bucket, key, access_key, secret_key = creds
            url, headers = sign_s3_request(
                method="GET",
                endpoint_url=endpoint,
                bucket=bucket,
                key=key,
                access_key_id=access_key,
                secret_access_key=secret_key,
            )
            try:
                with opener(Request(url, headers=headers, method="GET"), timeout=20) as resp:
                    if getattr(resp, "status", 200) == 200:
                        raw = resp.read(MAX_FEED_BYTES + 1)
                        source_desc = f"r2://{bucket}/{key}"
            except HTTPError as exc:
                if exc.code == 404:
                    print(f"::notice::No previous feed in R2 ({bucket}/{key}); starting from clean baseline.")
                else:
                    print(f"::notice::R2 seed download returned HTTP {exc.code}; continuing without seed.")
            except (URLError, OSError) as exc:
                print(f"::notice::R2 seed download failed ({exc}); continuing without seed.")

    if raw is None:
        return False

    try:
        summary = validate_feed_bytes(raw, allow_empty=True)
    except ValueError as exc:
        print(f"::notice::Ignoring invalid previous seed feed from {source_desc}: {exc}")
        return False

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_bytes(raw)
    print(
        f"Downloaded seed feed from {source_desc}: "
        f"items={summary['item_count']} bytes={summary['bytes']} sha256={summary['sha256'][:12]}"
    )
    return True


def upload_feed(input_path: Path, env: dict[str, str], *, dry_run: bool = False, opener=urlopen) -> bool:
    raw = input_path.read_bytes()
    summary = validate_feed_bytes(raw, allow_empty=False)
    creds = _r2_credentials_from_env(env)
    if dry_run or creds is None:
        reason = "dry-run requested" if dry_run else "Cloudflare R2 credentials not configured"
        bucket = (env.get("R2_BUCKET") or DEFAULT_BUCKET).strip() or DEFAULT_BUCKET
        key = (env.get("R2_OBJECT_KEY") or DEFAULT_OBJECT_KEY).strip() or DEFAULT_OBJECT_KEY
        print(
            f"::notice::Skipping R2 upload ({reason}) for {bucket}/{key} "
            f"(validated items={summary['item_count']} bytes={summary['bytes']})."
        )
        return False

    endpoint, bucket, key, access_key, secret_key = creds
    url, headers = sign_s3_request(
        method="PUT",
        endpoint_url=endpoint,
        bucket=bucket,
        key=key,
        access_key_id=access_key,
        secret_access_key=secret_key,
        payload=raw,
        extra_headers={
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=300",
        },
    )
    req = Request(url, data=raw, headers=headers, method="PUT")
    with opener(req, timeout=30) as resp:
        status = getattr(resp, "status", 200)
        if status not in (200, 204):
            raise RuntimeError(f"Unexpected R2 PUT status: {status}")

    head_url, head_headers = sign_s3_request(
        method="HEAD",
        endpoint_url=endpoint,
        bucket=bucket,
        key=key,
        access_key_id=access_key,
        secret_access_key=secret_key,
    )
    with opener(Request(head_url, headers=head_headers, method="HEAD"), timeout=15) as head_resp:
        content_length = head_resp.headers.get("Content-Length")
        if content_length is not None and int(content_length) != len(raw):
            raise RuntimeError(
                f"Uploaded R2 object size mismatch: expected {len(raw)}, got {content_length}"
            )

    print(
        f"Uploaded R2 feed r2://{bucket}/{key}: "
        f"items={summary['item_count']} with_deadline={summary['with_deadline']} "
        f"bytes={summary['bytes']} sha256={summary['sha256'][:12]}"
    )
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate and sync SWU competitions feed with Cloudflare R2.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_seed = sub.add_parser("download-seed")
    p_seed.add_argument("--output", required=True, type=Path)

    p_val = sub.add_parser("validate")
    p_val.add_argument("--input", required=True, type=Path)
    p_val.add_argument("--allow-empty", action="store_true")

    p_up = sub.add_parser("upload")
    p_up.add_argument("--input", required=True, type=Path)
    p_up.add_argument("--dry-run", action="store_true")

    args = parser.parse_args(argv)
    env = dict(os.environ)

    if args.command == "download-seed":
        download_seed(args.output, env)
        return 0
    if args.command == "validate":
        summary = validate_feed_bytes(args.input.read_bytes(), allow_empty=args.allow_empty)
        print(
            f"Feed valid: schema_version={summary['schema_version']} items={summary['item_count']} "
            f"with_deadline={summary['with_deadline']} bytes={summary['bytes']} sha256={summary['sha256'][:12]}"
        )
        return 0
    if args.command == "upload":
        upload_feed(args.input, env, dry_run=args.dry_run)
        return 0
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, HTTPError, URLError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)
