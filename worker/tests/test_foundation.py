import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

from fastapi import Response
from pymongo.errors import ServerSelectionTimeoutError

from main import create_app, read_config


class WorkerTests(unittest.TestCase):
    def test_missing_uri(self):
        with self.assertRaisesRegex(ValueError, "MONGODB_URI"):
            read_config({})

    def test_reject_invalid_port_without_disclosure(self):
        marker = "test-only-credential"
        env = dict(os.environ, MONGODB_URI=f"mongodb://user:{marker}@localhost/db", PORT="0")
        script = Path(__file__).resolve().parents[1] / "main.py"
        result = subprocess.run([sys.executable, script], capture_output=True,
                                env=env, text=True, timeout=10)
        self.assertEqual(result.returncode, 1)
        self.assertIn("Invalid worker configuration", result.stderr)
        self.assertNotIn(marker, result.stdout + result.stderr)

    def test_primary_required(self):
        client = Mock()
        client.admin.command.side_effect = [
            ServerSelectionTimeoutError("private detail"),
            {"isWritablePrimary": True},
            {"setName": "rs0", "isWritablePrimary": True},
        ]
        endpoints = {r.path: r.endpoint for r in create_app(client).routes}
        for code in (503, 503, 200):
            response = Response()
            data = endpoints["/ready"](response)
            self.assertEqual(response.status_code, code)
            self.assertEqual(data["status"], "ready" if code == 200 else "unavailable")
            self.assertEqual(endpoints["/health"](Response())["status"], "alive")
