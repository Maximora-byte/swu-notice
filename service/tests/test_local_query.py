import io
import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from swu_notice.analyzer import analysis
from swu_notice.cli import main
from swu_notice.storage import Storage


class LocalQueryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        self.enterContext(patch.dict(os.environ, DATA_DIR=tmp.name, PUBLIC_DIR=str(self.path / 'public')))
        self.output = self.enterContext(redirect_stdout(io.StringIO()))

    @patch('swu_notice.cli.Storage', side_effect=AssertionError)
    def test_missing(self, storage):
        self.assertEqual(main(['local-query', '--json']), 1)
        self.assertFalse(list(self.path.iterdir()))

    def test_readonly(self):
        storage = Storage(self.path)
        for kind in ('school', 'campus', 'dingtalk'):
            url = 'dingtalk://message/1' if kind == 'dingtalk' else 'https://swu.edu.cn/' + kind
            storage.record_source(dict(id=kind, name=kind, type=kind), [
                dict(analysis(True, 90), title='评教', url=url, body_text='评' * 400, campus_only=kind == 'campus')])
        before = list(self.path.iterdir())
        with patch('sqlite3.connect', wraps=sqlite3.connect) as connect:
            self.assertEqual(main(['local-query', '--visibility', 'private_only', '--query', '评教', '--json']), 0)
            self.assertIn('mode=ro', connect.call_args.args[0])
            self.assertTrue(connect.call_args.kwargs['uri'])
        result = json.loads(self.output.getvalue())
        self.assertEqual(result['total'], 1)
        self.assertEqual(result['items'][0]['body_preview'], '评' * 300)
        self.assertIsNone(result['items'][0]['url'])
        self.assertEqual(before, list(self.path.iterdir()))
