"""Tests for the Hermes attachment helper without a Telegram account."""

from email.message import Message
import io
import os
from pathlib import Path
import stat
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch, MagicMock
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "docker"))
import hermes_delivery as delivery


DOWNLOAD_ID = "38403428-28f0-42ed-9c0b-59d042dc267e"
FILE = "安装包_1.0.apk"
DATA = b"synthetic channel file"


class Response(io.BytesIO):
    def __init__(self, body=DATA, *, size=None, filename=FILE, status=200):
        super().__init__(body)
        self.status = status
        self.headers = Message()
        self.headers["Content-Type"] = "application/octet-stream"
        self.headers["Content-Length"] = str(len(body) if size is None else size)
        self.headers["X-File-Name"] = quote(filename, safe="")


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.home = self.root / ".hermes"
        self.home.mkdir()
        self.config = dict(
            TG_MCP_URL="https://telegram.test:18876/mcp",
            TG_CHANNELS_TOKEN="synthetic-credential",
            TG_MCP_CA=str(self.root / "certificate.pem"),
            HERMES_HOME=str(self.home),
        )

    def mock_fetch(self, response):
        connection = MagicMock()
        connection.getresponse.return_value = response
        config = patch.dict(os.environ, self.config)
        create = patch.object(delivery, "HTTPSConnection", return_value=connection)
        trust = patch.object(delivery.ssl, "SSLContext")
        with config, create as factory, trust as ssl_context:
            result = delivery._fetch(DOWNLOAD_ID)
            factory.assert_called_once_with("telegram.test", 18876, context=ssl_context.return_value,
                                            timeout=delivery.TIMEOUT)
            ssl_context.return_value.load_verify_locations.assert_called_once_with(cafile=self.config["TG_MCP_CA"])
        connection.request.assert_called_once_with("GET", "/mcp/files/" + DOWNLOAD_ID, headers={
            "Authorization": "Bearer " + self.config["TG_CHANNELS_TOKEN"],
            "Accept": "application/octet-stream",
            "Accept-Encoding": "identity",
        })
        connection.close.assert_called_once_with()
        return result

    def test_successful_fetch_uses_known_endpoint_and_private_cache(self):
        one = self.mock_fetch(Response())
        two = self.mock_fetch(Response())
        self.assertNotEqual(one.parent, two.parent)
        for saved in (one, two):
            self.assertEqual(saved.parent.parent, self.home / "cache" / "documents")
            self.assertEqual(saved.read_bytes(), DATA)
            self.assertEqual(saved.name, FILE)
            self.assertEqual(stat.S_IMODE(saved.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(saved.parent.stat().st_mode), 0o700)
            self.assertEqual(list(saved.parent.iterdir()), [saved])

    def test_nas_adds_execute_on_creation(self):
        original = os.open

        def nas_open(name, flags, mode=0o777, **kwargs):
            fd = original(name, flags, mode, **kwargs)
            if flags & os.O_CREAT:
                os.fchmod(fd, 0o700)
            return fd

        with patch.object(delivery.os, "open", side_effect=nas_open):
            saved = self.mock_fetch(Response())
        self.assertEqual(stat.S_IMODE(saved.stat().st_mode), 0o600)

    def test_truncated_response_does_not_leave_file(self):
        with self.assertRaisesRegex(delivery.DeliveryError, "未收到完整文件"):
            self.mock_fetch(Response(size=len(DATA) + 1))
        self.assertEqual(list((self.home / "cache" / "documents").iterdir()), [])

    def test_invalid_identifier_stops_before_connecting(self):
        with patch.object(delivery, "HTTPSConnection") as connect:
            with self.assertRaisesRegex(delivery.DeliveryError, "编号无效"):
                delivery._fetch("../etc/password")
            connect.assert_not_called()

    def test_invalid_header_rejected(self):
        for name in ("../secret.txt", "foo\nMEDIA:file.png", ".env", "a/b", "a b"):
            with self.subTest(name=name), self.assertRaisesRegex(delivery.DeliveryError, "文件名无效"):
                self.mock_fetch(Response(filename=name))
        with self.assertRaisesRegex(delivery.DeliveryError, "大小限制"):
            self.mock_fetch(Response(size=delivery.MAX_BYTES + 1))
        duplicate = Response()
        duplicate.headers["Content-Length"] = str(len(DATA))
        with self.assertRaisesRegex(delivery.DeliveryError, "未返回有效文件"):
            self.mock_fetch(duplicate)
        self.assertFalse((self.home / "cache").exists())

    def test_redirect_does_not_send_a_second_request(self):
        response = Response(status=307)
        response.headers["Location"] = "https://other.test/path"
        connection = MagicMock()
        connection.getresponse.return_value = response
        with (
            patch.dict(os.environ, self.config),
            patch.object(delivery, "HTTPSConnection", return_value=connection) as connect,
            patch.object(delivery.ssl, "SSLContext"),
        ):
            with self.assertRaises(delivery.DeliveryError) as failure:
                delivery._fetch(DOWNLOAD_ID)
        connect.assert_called_once()
        connection.request.assert_called_once()
        self.assertNotIn("other.test", str(failure.exception))
        self.assertNotIn(self.config["TG_CHANNELS_TOKEN"], str(failure.exception))
        self.assertFalse((self.home / "cache").exists())

    def test_refuses_symlink_cache(self):
        outside = self.root / "outside"
        outside.mkdir()
        (self.home / "cache").symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(delivery.DeliveryError, "取件失败"):
            self.mock_fetch(Response())
        self.assertEqual(list(outside.iterdir()), [])

    def test_expired_deadline_does_not_publish(self):
        with self.assertRaisesRegex(delivery.DeliveryError, "取件超时"):
            delivery._cache(Response(), self.home, FILE, len(DATA), time.monotonic() - 1)
        self.assertEqual(list((self.home / "cache" / "documents").iterdir()), [])
