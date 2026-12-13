"""Read-only export of allowlisted dependency observations for the status collector."""

import argparse
import json
import os
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from time import time


AI_OBSERVATION = 'ai-observation.json'
AI_ERRORS = frozenset({'AI_AUTH', 'AI_ERROR', 'AI_RATE_LIMIT', 'AI_TIMEOUT', 'AI_UPSTREAM'})
SMTP_ERRORS = {
    'SMTPAuthenticationError': 'SMTP_AUTH',
    'TimeoutError': 'SMTP_TIMEOUT',
    'SMTPRecipientsRefused': 'SMTP_REJECTED',
    'SMTPSenderRefused': 'SMTP_REJECTED',
    'SMTPDataError': 'SMTP_REJECTED',
    'SMTPConnectError': 'SMTP_CONNECTION',
    'SMTPServerDisconnected': 'SMTP_CONNECTION',
    'ConnectionError': 'SMTP_CONNECTION',
    'ConnectionRefusedError': 'SMTP_CONNECTION',
    'ConnectionResetError': 'SMTP_CONNECTION',
    'ConnectionAbortedError': 'SMTP_CONNECTION',
    'BrokenPipeError': 'SMTP_CONNECTION',
    'gaierror': 'SMTP_CONNECTION',
    'SSLError': 'SMTP_CONNECTION',
    'SSLCertVerificationError': 'SMTP_CONNECTION',
}
CAMPUS_ERRORS = {
    'active': None,
    'expired': 'CAMPUS_SESSION_EXPIRED',
    'upstream_slow': 'CAMPUS_UNREACHABLE',
}


def write_json(path, payload):
    """Publish the sanitized JSON atomically using a private temporary file."""
    temporary = None
    try:
        with NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(payload, handle, separators=(',', ':'))
            handle.write('\n')
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def record_ai(status_dir, error_code):
    if status_dir is not None:
        try:
            write_json(status_dir / AI_OBSERVATION, {'checked_at': int(time()), 'error_code': error_code})
        except OSError:
            # The analysis and its rule fallback must work even when the observation cannot be written.
            pass


def json_object(handle):
    try:
        result = json.load(handle)
    except (OSError, ValueError):
        return {}
    return result if isinstance(result, dict) else {}


def unix_time(value):
    try:
        instant = datetime.fromisoformat(value)
        return int(instant.timestamp()) if instant.tzinfo is not None else 0
    except (OSError, OverflowError, TypeError, ValueError):
        return 0


def email_observation(path):
    try:
        with closing(sqlite3.connect(f'{path.resolve().as_uri()}?mode=ro', uri=True, timeout=2)) as db:
            row = db.execute("""SELECT created_at, status, error FROM mail_log
                                WHERE status IN ('sent', 'failed')
                                ORDER BY created_at DESC, id DESC LIMIT 1""").fetchone()
    except sqlite3.Error:
        return None
    if row is None:
        return None
    checked_at, status, error = row
    return unix_time(checked_at), None if status == 'sent' else SMTP_ERRORS.get(error, 'SMTP_ERROR')


def observations(data_dir, campus_state=None):
    payload = {}
    try:
        with (data_dir / AI_OBSERVATION).open(encoding='utf-8') as handle:
            ai = json_object(handle)
    except OSError:
        ai = {}
    if 'error_code' in ai:
        code = ai['error_code']
        if code is None or isinstance(code, str) and code in AI_ERRORS:
            checked_at = ai.get('checked_at')
            if type(checked_at) is int and checked_at > 0:
                payload['ai_calls'] = {'checked_at': checked_at, 'error_code': code}
    mail = email_observation(data_dir / 'swu_notice.db')
    if mail and mail[0] > 0:
        payload['email_delivery'] = {'checked_at': mail[0], 'error_code': mail[1]}
    if campus_state is not None:
        campus = json_object(campus_state)
        checked_at = unix_time(campus.get('checked_at'))
        status = campus.get('campus_status')
        if checked_at > 0 and isinstance(status, str) and status:
            payload['campus_network'] = {
                'checked_at': checked_at, 'error_code': CAMPUS_ERRORS.get(status, 'CAMPUS_ERROR'),
            }
    return payload


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-dir', type=Path, default=Path(os.getenv('DATA_DIR', 'data')))
    parser.add_argument('--campus-state', help='Path to the aTrust state file, or - for stdin')
    parser.add_argument('--output', type=Path, help='Write atomically to a private file instead of stdout')
    args = parser.parse_args(argv)
    if args.campus_state == '-':
        payload = observations(args.data_dir, sys.stdin)
    elif args.campus_state:
        try:
            handle = Path(args.campus_state).open(encoding='utf-8')
        except OSError:
            payload = observations(args.data_dir)
        else:
            with handle:
                payload = observations(args.data_dir, handle)
    else:
        payload = observations(args.data_dir)
    if args.output:
        write_json(args.output, payload)
    else:
        print(json.dumps(payload, separators=(',', ':')))
    return 0


if __name__ == '__main__':
    sys.exit(main())
