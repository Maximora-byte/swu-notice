import io
import json
import os
import smtplib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import httpx
from openai import APIConnectionError, APIStatusError, APITimeoutError

from swu_notice.analyzer import Analyzer, ai_error_code
from swu_notice.dependency_status import main, observations, write_json
from swu_notice.mailer import Mailer
from swu_notice.storage import Storage


class DependencyStatusTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.data = Path(directory.name)
        self.storage = Storage(self.data)

    def test_projects_only_safe_fields_and_original_check_times(self):
        write_json(self.data / 'ai-observation.json', {
            'checked_at': 1764547200, 'error_code': 'AI_RATE_LIMIT', 'private': 'private-ai-output',
        })
        with self.storage.connect(write=True) as db:
            db.execute("""INSERT INTO mail_log (kind, dedupe_key, subject, status, error, created_at)
                          VALUES ('digest', 'private-key', 'private-subject', 'sent', NULL,
                                  '2025-12-01T08:00:00+08:00')""")
            db.execute("""INSERT INTO mail_log (kind, dedupe_key, subject, status, error, created_at)
                          VALUES ('digest', 'sample-2', 'Fixture message', 'failed', 'SMTPAuthenticationError',
                                  '2025-12-01T08:00:10+08:00')""")
        campus = io.StringIO(json.dumps({
            'checked_at': '2025-12-01T08:00:20+08:00', 'campus_status': 'expired',
            'active_probe': 'https://private-campus.example.net/test',
        }))
        self.assertEqual(observations(self.data, campus), {
            'ai_calls': {'checked_at': 1764547200, 'error_code': 'AI_RATE_LIMIT'},
            'email_delivery': {'checked_at': 1764547210, 'error_code': 'SMTP_AUTH'},
            'campus_network': {'checked_at': 1764547220, 'error_code': 'CAMPUS_SESSION_EXPIRED'},
        })

    def test_missing_and_malformed_inputs_do_not_become_success(self):
        missing = self.data / 'missing'
        self.assertEqual(observations(missing, io.StringIO('broken')), {})
        self.assertFalse(missing.exists())
        write_json(self.data / 'ai-observation.json', {
            'checked_at': 1764547200, 'error_code': 'private-provider-details',
        })
        self.assertEqual(observations(self.data, io.StringIO('{"campus_status":"active"}')), {})

    def test_records_ai_attempts_and_ignores_cooldown_and_prefilter(self):
        client = Mock()
        analyzer = Analyzer({}, client, status_dir=self.data)
        create = client.chat.completions.create
        source = {'id': 'test', 'type': 'school', 'name': '学校'}
        record = {'title': '开放日通知', 'body_text': '面向全体学生开始报名。'}
        create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'relevance_score': 80, 'summary': '报名开始',
        })))]
        with patch('swu_notice.dependency_status.time', return_value=1764547201):
            self.assertEqual(analyzer.analyze(record, source)['summary_source'], 'ai')
        self.assertEqual(observations(self.data)['ai_calls'], {'checked_at': 1764547201, 'error_code': None})

        create.return_value.choices = [Mock(message=Mock(content='null'))]
        with self.assertLogs(level='WARNING'), patch('swu_notice.dependency_status.time', return_value=1764547202):
            analyzer.analyze(record, source)
        self.assertEqual(observations(self.data)['ai_calls'], {'checked_at': 1764547202, 'error_code': 'AI_ERROR'})

        create.side_effect = APITimeoutError(request=httpx.Request('POST', 'https://private.example.net'))
        with self.assertLogs(level='WARNING'), patch('swu_notice.dependency_status.time', return_value=1764547203):
            analyzer.analyze(record, source)
        with patch('swu_notice.dependency_status.time', return_value=1764547204):
            analyzer.analyze(record, source)
        self.assertEqual(create.call_count, 3)
        self.assertEqual(observations(self.data)['ai_calls'], {'checked_at': 1764547203, 'error_code': 'AI_TIMEOUT'})

    def test_telemetry_write_failure_preserves_ai_result(self):
        client = Mock()
        client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'relevance_score': 80, 'summary': '报名开始',
        })))]
        with patch('swu_notice.dependency_status.write_json', side_effect=PermissionError):
            result = Analyzer({}, client, status_dir=self.data).analyze(
                {'title': '开放日通知'}, {'type': 'school', 'name': '学校'})
        self.assertEqual(result['summary_source'], 'ai')

    def test_cli_writes_private_allowlisted_output(self):
        campus = self.data / 'campus.json'
        output = self.data / 'output.json'
        for status, expected in [('active', None), ('upstream_slow', 'CAMPUS_UNREACHABLE'),
                                 ('new_state', 'CAMPUS_ERROR')]:
            with self.subTest(status=status):
                write_json(campus, {'checked_at': '2025-12-01T08:00:20+08:00', 'campus_status': status})
                self.assertEqual(main(['--data-dir', str(self.data), '--campus-state', str(campus),
                                       '--output', str(output)]), 0)
                self.assertEqual(json.loads(output.read_bytes()), {
                    'campus_network': {'checked_at': 1764547220, 'error_code': expected},
                })
        if os.name == 'posix':
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def test_ai_error_categories(self):
        request = httpx.Request('POST', 'https://private.example.org')
        for status, expected in [(401, 'AI_AUTH'), (403, 'AI_AUTH'), (429, 'AI_RATE_LIMIT'),
                                 (503, 'AI_UPSTREAM'), (400, 'AI_ERROR')]:
            error = APIStatusError('private error details', response=httpx.Response(status, request=request), body={})
            with self.subTest(status=status):
                self.assertEqual(ai_error_code(error), expected)
        self.assertEqual(ai_error_code(APIConnectionError(request=request)), 'AI_UPSTREAM')

    @patch.dict(os.environ, {'SMTP_USER': 'sender@example.org', 'SMTP_PASSWORD': 'fixture',
                             'MAIL_TO': 'reader@example.org'})
    def test_real_delivery_path_reports_smtp_result(self):
        mailer = Mailer(self.storage, {})
        with patch.object(mailer, 'send', side_effect=smtplib.SMTPDataError(554, b'private response')), \
             self.storage.connect(write=True) as db, self.assertLogs(level='WARNING'):
            self.assertFalse(mailer.deliver(db, 'digest', 'attempt', 'private subject', 'private body'))
        self.assertEqual(observations(self.data)['email_delivery']['error_code'], 'SMTP_REJECTED')
        with patch('swu_notice.mailer.smtplib.SMTP_SSL') as connect, self.storage.connect(write=True) as db:
            smtp = connect.return_value
            smtp.close.side_effect = ConnectionResetError('private error details')
            self.assertTrue(mailer.deliver(db, 'digest', 'attempt', 'private subject', 'private body'))
            smtp.send_message.assert_called_once()
        self.assertIsNone(observations(self.data)['email_delivery']['error_code'])


if __name__ == '__main__':
    unittest.main()
