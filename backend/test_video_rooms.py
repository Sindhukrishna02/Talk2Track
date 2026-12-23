import errno
import os
import socket
import ssl
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import jwt
from livekit import api as livekit_api
from livekit.api.twirp_client import ServerError as LiveKitServerError
from postgrest.exceptions import APIError as PostgrestAPIError
from supabase_auth.errors import AuthApiError, AuthRetryableError

from app import (
    _classify_transport_error,
    _is_connection_failure,
    _is_masked_or_placeholder,
    _require_authenticated_user,
    _sign_livekit_jwt_with_clock_offset,
    app,
)
from database import build_supabase_client_options, build_supabase_http_client


class _FakeTableChain:
    def __init__(self, db: "_FakeSupabaseDB", table_name: str) -> None:
        self.db = db
        self.table_name = table_name
        self._op = ""
        self._payload = None
        self._filters: list[tuple[str, object]] = []

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def delete(self):
        self._op = "delete"
        return self

    def select(self, *_args):
        return self

    def single(self):
        return self

    def limit(self, *_args):
        return self

    def eq(self, col: str, val: object):
        self._filters.append((col, val))
        return self

    def execute(self):
        self.db.calls.append((self._op, self.table_name, self._payload, list(self._filters)))
        if self._op == "insert" and self.table_name in self.db.insert_errors:
            raise self.db.insert_errors[self.table_name]
        if self._op == "insert":
            if self.table_name == "meetings":
                return SimpleNamespace(data={"id": "meeting-123"})
            if self.table_name == "video_rooms":
                return SimpleNamespace(data={"id": "room-456"})
            return SimpleNamespace(data=[{"id": "part-789"}])
        return SimpleNamespace(data=[])


class _FakeSupabaseDB:
    def __init__(self, insert_errors: dict[str, Exception] | None = None) -> None:
        self.insert_errors = insert_errors or {}
        self.calls: list[tuple[str, str, object, list[tuple[str, object]]]] = []

    def table(self, name: str) -> _FakeTableChain:
        return _FakeTableChain(self, name)


class VideoRoomsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(
            transport=self.transport, base_url="http://testserver"
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()

    async def test_video_rooms_requires_auth(self) -> None:
        resp = await self.client.post(
            "/api/video-rooms",
            json={"title": "Weekly Sync"},
        )
        self.assertEqual(resp.status_code, 401)

    def test_masked_secret_detection_and_clock_skew_jwt(self) -> None:
        self.assertTrue(_is_masked_or_placeholder("••••••••••••••••••••••••••••••••"))
        self.assertTrue(_is_masked_or_placeholder("****"))
        self.assertTrue(_is_masked_or_placeholder(""))
        self.assertFalse(_is_masked_or_placeholder("real_secret_value_1234567890"))

        raw = (
            livekit_api.AccessToken("APIkey123", "secret_value_that_is_at_least_32_chars")
            .with_identity("user-1")
            .with_grants(livekit_api.VideoGrants(room_join=True, room="r1"))
            .to_jwt()
        )
        adjusted = _sign_livekit_jwt_with_clock_offset(
            raw,
            "secret_value_that_is_at_least_32_chars",
            clock_offset_seconds=-240,
            ttl_seconds=3600,
        )
        claims = jwt.decode(
            adjusted,
            "secret_value_that_is_at_least_32_chars",
            algorithms=["HS256"],
            options={"verify_nbf": False},
        )
        now = int(time.time())
        self.assertLess(claims["nbf"], now - 200)

    @patch("app.load_dotenv")
    @patch("app._require_authenticated_user")
    async def test_rejects_masked_livekit_secret_without_touching_db(
        self, mock_auth, _mock_dotenv
    ) -> None:
        mock_auth.return_value = ("token", "user-1", {"email": "a@example.com"})
        with patch.dict(
            os.environ,
            {
                "LIVEKIT_URL": "wss://demo.livekit.cloud",
                "LIVEKIT_API_KEY": "APIkey123456789",
                "LIVEKIT_API_SECRET": "•" * 32,
            },
        ):
            resp = await self.client.post(
                "/api/video-rooms",
                headers={"Authorization": "Bearer tok"},
                json={"title": "Design Review"},
            )
        self.assertEqual(resp.status_code, 503)
        self.assertIn("masked", resp.json()["detail"].lower())

    @patch("app._get_user_supabase_client")
    @patch("app.load_dotenv")
    @patch("app._require_authenticated_user")
    async def test_supabase_rls_failure_rolls_back_meeting(
        self, mock_auth, _mock_dotenv, mock_db_factory
    ) -> None:
        mock_auth.return_value = ("token", "user-1", {"email": "a@example.com"})
        fake_db = _FakeSupabaseDB(
            insert_errors={
                "video_rooms": PostgrestAPIError(
                    {"code": "42501", "message": "permission denied for table video_rooms"}
                )
            }
        )
        mock_db_factory.return_value = fake_db

        with patch.dict(
            os.environ,
            {
                "LIVEKIT_URL": "wss://demo.livekit.cloud",
                "LIVEKIT_API_KEY": "APIkey123456789",
                "LIVEKIT_API_SECRET": "valid_secret_value_for_testing_1234567890",
            },
        ):
            resp = await self.client.post(
                "/api/video-rooms",
                headers={"Authorization": "Bearer tok"},
                json={"title": "Design Review"},
            )

        self.assertEqual(resp.status_code, 403)
        self.assertIn("42501", resp.json()["detail"])
        delete_tables = [c[1] for c in fake_db.calls if c[0] == "delete"]
        self.assertEqual(delete_tables, ["meetings"])

    @patch("app._detect_livekit_clock_offset", new_callable=AsyncMock)
    @patch("app.livekit_api.LiveKitAPI")
    @patch("app._get_user_supabase_client")
    @patch("app.load_dotenv")
    @patch("app._require_authenticated_user")
    async def test_livekit_401_rolls_back_participants_rooms_and_meetings_in_order(
        self, mock_auth, _mock_dotenv, mock_db_factory, mock_lk_cls, mock_clock
    ) -> None:
        mock_auth.return_value = ("token", "user-1", {"email": "host@example.com"})
        mock_clock.return_value = 0
        fake_db = _FakeSupabaseDB()
        mock_db_factory.return_value = fake_db

        lk_instance = MagicMock()
        lk_instance.room.create_room = AsyncMock(
            side_effect=LiveKitServerError("unknown", "invalid token", status=401)
        )
        lk_instance.aclose = AsyncMock()
        mock_lk_cls.return_value = lk_instance

        with patch.dict(
            os.environ,
            {
                "LIVEKIT_URL": "wss://demo.livekit.cloud",
                "LIVEKIT_API_KEY": "APIkey123456789",
                "LIVEKIT_API_SECRET": "valid_secret_value_for_testing_1234567890",
            },
        ):
            resp = await self.client.post(
                "/api/video-rooms",
                headers={"Authorization": "Bearer tok"},
                json={"title": "Sprint Planning"},
            )

        self.assertEqual(resp.status_code, 502)
        self.assertIn("401", resp.json()["detail"])
        delete_tables = [c[1] for c in fake_db.calls if c[0] == "delete"]
        self.assertEqual(
            delete_tables,
            ["video_room_participants", "video_rooms", "meetings"],
        )

    @patch("app._detect_livekit_clock_offset", new_callable=AsyncMock)
    @patch("app.livekit_api.LiveKitAPI")
    @patch("app._get_user_supabase_client")
    @patch("app.load_dotenv")
    @patch("app._require_authenticated_user")
    async def test_create_video_room_success(
        self, mock_auth, _mock_dotenv, mock_db_factory, mock_lk_cls, mock_clock
    ) -> None:
        mock_auth.return_value = (
            "token",
            "user-1",
            {"email": "host@example.com", "full_name": "Host User"},
        )
        mock_clock.return_value = -200
        fake_db = _FakeSupabaseDB()
        mock_db_factory.return_value = fake_db

        lk_instance = MagicMock()
        lk_instance.room.create_room = AsyncMock(return_value=SimpleNamespace(name="ok"))
        lk_instance.aclose = AsyncMock()
        mock_lk_cls.return_value = lk_instance

        secret = "valid_secret_value_for_testing_1234567890"
        with patch.dict(
            os.environ,
            {
                "LIVEKIT_URL": "wss://demo.livekit.cloud",
                "LIVEKIT_API_KEY": "APIkey123456789",
                "LIVEKIT_API_SECRET": secret,
                "FRONTEND_URL": "",
            },
        ):
            resp = await self.client.post(
                "/api/video-rooms",
                headers={
                    "Authorization": "Bearer tok",
                    "Origin": "http://127.0.0.1:3000",
                },
                json={
                    "title": "Architecture Sync",
                    "description": "Review API changes",
                    "waiting_room_enabled": True,
                    "participant_chat_enabled": True,
                },
            )

        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["success"])
        self.assertEqual(body["meeting_id"], "meeting-123")
        self.assertEqual(body["room_id"], "room-456")
        self.assertEqual(body["role"], "host")
        self.assertTrue(body["invite_url"].startswith("http://127.0.0.1:3000/join/"))

        claims = jwt.decode(
            body["token"],
            secret,
            algorithms=["HS256"],
            options={"verify_nbf": False},
        )
        self.assertEqual(claims["sub"], "user-1")
        self.assertEqual(claims["name"], "Host User")
        self.assertTrue(claims["video"]["roomJoin"])
        self.assertTrue(claims["video"]["roomAdmin"])
        self.assertEqual(claims["video"]["room"], body["room_name"])

        insert_tables = [c[1] for c in fake_db.calls if c[0] == "insert"]
        self.assertEqual(
            insert_tables,
            ["meetings", "video_rooms", "video_room_participants"],
        )

    @patch("app.join_room_via_invite")
    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_join_with_waiting_room_withholds_livekit_token(
        self, mock_auth, mock_db_factory, mock_join
    ) -> None:
        mock_auth.return_value = ("token", "guest-1", {"email": "guest@example.com"})
        mock_db_factory.return_value = _FakeSupabaseDB()
        mock_join.return_value = {
            "room_id": "room-1",
            "meeting_id": "m-1",
            "room_name": "t2t-abc",
            "meeting_title": "Weekly Sync",
            "room_status": "scheduled",
            "waiting_room_enabled": True,
            "participant_chat_enabled": True,
            "participant_id": "p-guest",
            "participant_identity": "guest-1",
            "display_name": "Guest",
            "role": "participant",
            "admission_status": "waiting",
        }

        resp = await self.client.post(
            "/api/video-rooms/invite/inv-123/join",
            headers={"Authorization": "Bearer tok"},
            json={"display_name": "Guest"},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertFalse(body["joined"])
        self.assertEqual(body["admission_status"], "waiting")
        self.assertIsNone(body["token"])
        self.assertIsNone(body["livekit_url"])

    @patch("app.ensure_livekit_room_exists", new_callable=AsyncMock)
    @patch("app._detect_livekit_clock_offset", new_callable=AsyncMock)
    @patch("app.load_and_validate_livekit_config")
    @patch("app.join_room_via_invite")
    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_admitted_participant_receives_non_admin_token(
        self,
        mock_auth,
        mock_db_factory,
        mock_join,
        mock_cfg,
        mock_clock,
        _mock_ensure,
    ) -> None:
        secret = "valid_secret_value_for_testing_1234567890"
        mock_auth.return_value = ("token", "guest-1", {"email": "guest@example.com"})
        mock_db_factory.return_value = _FakeSupabaseDB()
        mock_cfg.return_value = (
            "wss://demo.livekit.cloud",
            "https://demo.livekit.cloud",
            "APIkey123456789",
            secret,
        )
        mock_clock.return_value = 0
        mock_join.return_value = {
            "room_id": "room-1",
            "meeting_id": "m-1",
            "room_name": "t2t-abc",
            "meeting_title": "Weekly Sync",
            "room_status": "scheduled",
            "waiting_room_enabled": False,
            "participant_chat_enabled": False,
            "participant_id": "p-guest",
            "participant_identity": "guest-1",
            "display_name": "Guest",
            "role": "participant",
            "admission_status": "active",
        }

        resp = await self.client.post(
            "/api/video-rooms/invite/inv-123/join",
            headers={"Authorization": "Bearer tok"},
            json={"display_name": "Guest"},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["joined"])
        self.assertEqual(body["role"], "participant")
        claims = jwt.decode(
            body["token"], secret, algorithms=["HS256"], options={"verify_nbf": False}
        )
        self.assertFalse(claims["video"].get("roomAdmin", False))
        self.assertFalse(claims["video"].get("canPublishData", True))
        self.assertTrue(claims["video"]["roomJoin"])

    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_non_host_cannot_call_host_only_endpoints(
        self, mock_auth, mock_db_factory
    ) -> None:
        mock_auth.return_value = ("token", "guest-1", {"email": "guest@example.com"})

        class _OwnerCheckDB(_FakeSupabaseDB):
            def table(self, name: str):
                chain = super().table(name)
                if name == "video_rooms":
                    chain.execute = lambda: SimpleNamespace(
                        data=[
                            {
                                "id": "room-1",
                                "meeting_id": "m-1",
                                "owner_id": "host-owner",
                                "room_name": "t2t-abc",
                                "status": "scheduled",
                            }
                        ]
                    )
                return chain

        mock_db_factory.return_value = _OwnerCheckDB()

        for method, path in [
            ("GET", "/api/video-rooms/room-1/participants"),
            ("POST", "/api/video-rooms/room-1/participants/p-2/admit"),
            ("POST", "/api/video-rooms/room-1/participants/p-2/reject"),
            ("POST", "/api/video-rooms/room-1/participants/p-2/remove"),
            ("POST", "/api/video-rooms/room-1/participants/guest-2/mute"),
            ("POST", "/api/video-rooms/room-1/end"),
        ]:
            resp = await self.client.request(
                method, path, headers={"Authorization": "Bearer tok"}
            )
            self.assertEqual(resp.status_code, 403, msg=f"{method} {path} should return 403")

    @patch("app.build_livekit_api_client")
    @patch("app._detect_livekit_clock_offset", new_callable=AsyncMock)
    @patch("app.load_and_validate_livekit_config")
    @patch("app.require_verified_host_room")
    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_host_end_meeting_marks_ended_and_deletes_livekit_room(
        self,
        mock_auth,
        mock_db_factory,
        mock_host_room,
        mock_cfg,
        mock_clock,
        mock_lk_builder,
    ) -> None:
        mock_auth.return_value = ("token", "host-1", {"email": "host@example.com"})

        class _UpdateCaptureDB(_FakeSupabaseDB):
            def __init__(self):
                super().__init__()
                self.updates: list[tuple[str, object]] = []

            def table(self, name: str):
                chain = super().table(name)

                def _upd(payload):
                    self.updates.append((name, payload))
                    return chain

                chain.update = _upd
                return chain

        fake_db = _UpdateCaptureDB()
        mock_db_factory.return_value = fake_db
        mock_host_room.return_value = {
            "id": "room-1",
            "meeting_id": "m-1",
            "owner_id": "host-1",
            "room_name": "t2t-abc",
            "status": "scheduled",
        }
        mock_cfg.return_value = (
            "wss://demo.livekit.cloud",
            "https://demo.livekit.cloud",
            "APIkey123456789",
            "valid_secret_value_for_testing_1234567890",
        )
        mock_clock.return_value = 0

        lk_client = MagicMock()
        lk_client.room.delete_room = AsyncMock()
        lk_client.aclose = AsyncMock()
        mock_lk_builder.return_value = lk_client

        resp = await self.client.post(
            "/api/video-rooms/room-1/end",
            headers={"Authorization": "Bearer tok"},
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["status"], "ended")
        self.assertIn(("video_rooms", {"status": "ended"}), fake_db.updates)
        self.assertIn(("meetings", {"status": "completed"}), fake_db.updates)
        lk_client.room.delete_room.assert_awaited_once()

    async def test_legacy_meetings_endpoint_requires_auth(self):
        resp_get = await self.client.get("/api/meetings")
        self.assertIn(resp_get.status_code, (401, 503))

        resp_post = await self.client.post("/api/meetings", json={"title": "Demo"})
        self.assertIn(resp_post.status_code, (401, 503))

    async def test_supabase_health_hides_raw_exception_details(self):
        broken_db = MagicMock()
        broken_db.table.return_value.select.return_value.limit.return_value.execute.side_effect = RuntimeError(
            "secret connection string leaked"
        )
        with patch("app.supabase", broken_db):
            resp = await self.client.get("/api/supabase-health")
        self.assertEqual(resp.status_code, 503)
        self.assertNotIn("secret connection string leaked", resp.json()["detail"])
        self.assertNotIn("secret connection string leaked", resp.text)
        self.assertEqual(resp.json()["diagnostics"]["category"], "unknown")
        self.assertIsNone(resp.json()["diagnostics"]["api_message"])

    def test_require_authenticated_user_handles_expired_jwt_and_transient_retry(self):
        fake_user = SimpleNamespace(
            id="user-1",
            email="host@example.com",
            user_metadata={"full_name": "Host User"},
        )

        # 1) Expired / invalid JWT raises HTTP 401 cleanly
        expired_client = MagicMock()
        expired_client.auth.get_user.side_effect = AuthApiError("invalid JWT", 401, None)
        with patch("app.supabase", expired_client):
            from fastapi import HTTPException

            with self.assertRaises(HTTPException) as ctx:
                _require_authenticated_user("Bearer expired-tok")
            self.assertEqual(ctx.exception.status_code, 401)
            self.assertIn("expired or is invalid", str(ctx.exception.detail).lower())

        # 2) Transient keepalive drop recovers via single fresh-client retry
        flaky_client = MagicMock()
        flaky_client.auth.get_user.side_effect = AuthRetryableError("connection reset", 0)
        fresh_client = MagicMock()
        fresh_client.auth.get_user.return_value = SimpleNamespace(user=fake_user)

        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("app.supabase", flaky_client),
            patch("app.create_client", return_value=fresh_client) as mock_create,
        ):
            tok, uid, meta = _require_authenticated_user("Bearer valid-tok")
        self.assertEqual(tok, "valid-tok")
        self.assertEqual(uid, "user-1")
        self.assertEqual(meta["email"], "host@example.com")
        mock_create.assert_called_once()

        # 3) Persistent transient outage returns HTTP 503 instead of fake 401
        broken_retry_client = MagicMock()
        broken_retry_client.auth.get_user.side_effect = AuthRetryableError("timeout", 0)
        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("app.supabase", flaky_client),
            patch("app.create_client", return_value=broken_retry_client),
        ):
            from fastapi import HTTPException

            with self.assertRaises(HTTPException) as ctx_503:
                _require_authenticated_user("Bearer valid-tok")
            self.assertEqual(ctx_503.exception.status_code, 503)

    def test_supabase_http_client_disables_http2_and_supports_ipv4_fallback(self):
        default_http = build_supabase_http_client()
        ipv4_http = build_supabase_http_client(force_ipv4=True)
        try:
            self.assertFalse(default_http._transport._pool._http2)
            self.assertIsNone(default_http._transport._pool._local_address)
            self.assertFalse(ipv4_http._transport._pool._http2)
            self.assertEqual(ipv4_http._transport._pool._local_address, "0.0.0.0")

            opts = build_supabase_client_options()
            try:
                self.assertIsNotNone(opts.httpx_client)
                self.assertFalse(opts.httpx_client._transport._pool._http2)
            finally:
                if opts.httpx_client is not None:
                    opts.httpx_client.close()
        finally:
            default_http.close()
            ipv4_http.close()

    def test_classify_transport_error_covers_all_categories_without_leaking_secrets(self):
        def _chain(outer: BaseException, inner: BaseException) -> BaseException:
            outer.__cause__ = inner
            return outer

        cases: list[tuple[BaseException, str]] = [
            (_chain(httpx.ConnectError("secret-token-leak"), socket.gaierror(socket.EAI_AGAIN, "dns")), "dns"),
            (_chain(httpx.ConnectError("https://secret.supabase.co/auth"), ssl.SSLError("cert fail")), "tls"),
            (_chain(httpx.ConnectError("refused"), OSError(errno.ECONNREFUSED, "refused")), "refused"),
            (_chain(httpx.ConnectError("unreach"), OSError(errno.ENETUNREACH, "net unreach")), "network_unreachable"),
            (httpx.ReadTimeout("timed out"), "timeout"),
            (httpx.RemoteProtocolError("bad h2 frame"), "protocol"),
        ]

        with (
            patch.dict(os.environ, {"SUPABASE_URL": "https://secret-proj.supabase.co"}, clear=False),
            patch(
                "app.socket.getaddrinfo",
                return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("1.2.3.4", 443))],
            ),
        ):
            for err, expected_category in cases:
                summary = _classify_transport_error(err)
                self.assertIn(f"category={expected_category}", summary)
                self.assertIn("dns_v4=1,dns_v6=0", summary)
                self.assertNotIn("secret-token-leak", summary)
                self.assertNotIn("secret-proj.supabase.co", summary)
                self.assertNotIn("https://", summary)

    def test_verify_supabase_jwt_retry_closes_temp_client_and_uses_ipv4_only_on_connection_error(self):
        fake_user = SimpleNamespace(
            id="user-2",
            email="retry@example.com",
            user_metadata={"full_name": "Retry User"},
        )
        conn_exc = httpx.ConnectError("connect failed")
        retryable_conn = AuthRetryableError("connect failed", 0)
        retryable_conn.__cause__ = conn_exc

        flaky_client = MagicMock()
        flaky_client.auth.get_user.side_effect = retryable_conn
        fresh_client = MagicMock()
        fresh_client.auth.get_user.return_value = SimpleNamespace(user=fake_user)
        temp_http_conn = MagicMock()

        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("app.supabase", flaky_client),
            patch("app.build_supabase_http_client", return_value=temp_http_conn) as mock_build_http,
            patch("app.create_client", return_value=fresh_client),
            patch("app.socket.getaddrinfo", return_value=[]),
        ):
            _, uid, _ = _require_authenticated_user("Bearer valid-tok")

        self.assertEqual(uid, "user-2")
        mock_build_http.assert_called_once_with(force_ipv4=True)
        temp_http_conn.close.assert_called_once()

        # Upstream HTTP 503 should NOT force IPv4, and must still close temp HTTP client
        upstream_503 = AuthRetryableError("gateway 503", 503)
        flaky_503_client = MagicMock()
        flaky_503_client.auth.get_user.side_effect = upstream_503
        temp_http_503 = MagicMock()
        self.assertFalse(_is_connection_failure(upstream_503))

        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("app.supabase", flaky_503_client),
            patch("app.build_supabase_http_client", return_value=temp_http_503) as mock_build_503,
            patch("app.create_client", return_value=fresh_client),
            patch("app.socket.getaddrinfo", return_value=[]),
        ):
            _, uid2, _ = _require_authenticated_user("Bearer valid-tok")

        self.assertEqual(uid2, "user-2")
        mock_build_503.assert_called_once_with(force_ipv4=False)
        temp_http_503.close.assert_called_once()

    async def test_supabase_health_ipv4_fallback_and_cleanup(self):
        broken_db = MagicMock()
        broken_db.table.return_value.select.return_value.limit.return_value.execute.side_effect = (
            httpx.ConnectError("network unreachable")
        )
        ok_fallback_db = MagicMock()
        ok_fallback_db.table.return_value.select.return_value.limit.return_value.execute.return_value = (
            SimpleNamespace(data=[])
        )
        temp_http = MagicMock()

        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("app.supabase", broken_db),
            patch("app.build_supabase_http_client", return_value=temp_http) as mock_build_http,
            patch("app.create_client", return_value=ok_fallback_db),
            patch("app.socket.getaddrinfo", return_value=[]),
        ):
            resp = await self.client.get("/api/supabase-health")

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["status"], "connected")
        mock_build_http.assert_called_once_with(force_ipv4=True)
        temp_http.close.assert_called_once()

        # When fallback also fails, client is still closed and 503 hides raw error details
        failing_fallback_db = MagicMock()
        failing_fallback_db.table.return_value.select.return_value.limit.return_value.execute.side_effect = (
            httpx.ConnectError("secret internal failure")
        )
        temp_http_fail = MagicMock()
        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("app.supabase", broken_db),
            patch("app.build_supabase_http_client", return_value=temp_http_fail),
            patch("app.create_client", return_value=failing_fallback_db),
            patch("app.socket.getaddrinfo", return_value=[]),
        ):
            resp_fail = await self.client.get("/api/supabase-health")

        self.assertEqual(resp_fail.status_code, 503)
        self.assertEqual(resp_fail.json()["detail"], "Supabase connection check failed.")
        temp_http_fail.close.assert_called_once()

    async def test_classify_api_error_captures_safe_fields_and_redacts_secrets(self):
        api_err = PostgrestAPIError(
            {
                "code": "PGRST205",
                "message": "Could not find table public.profiles in schema cache",
                "details": "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig1234 apikey=sb_publishable_secret123 https://projref.supabase.co/rest/v1/profiles",
                "hint": "Double check your SUPABASE_KEY sb_secret_supersecret999 and retry",
            }
        )
        http_code_err = PostgrestAPIError(
            {
                "code": "401",
                "message": "Invalid API key",
                "details": "custom-secret-anon-key-value",
                "hint": "Check Supabase API key",
            }
        )
        with (
            patch.dict(
                os.environ,
                {
                    "SUPABASE_URL": "https://projref.supabase.co",
                    "SUPABASE_KEY": "custom-secret-anon-key-value",
                },
                clear=False,
            ),
            patch("app.socket.getaddrinfo", return_value=[]),
        ):
            summary_pgrst = _classify_transport_error(api_err)
            summary_http = _classify_transport_error(http_code_err)

        self.assertIn("category=postgrest_api", summary_pgrst)
        self.assertIn("api_code=PGRST205", summary_pgrst)
        self.assertIn("Could not find table public.profiles in schema cache", summary_pgrst)
        self.assertIn("Bearer [REDACTED]", summary_pgrst)
        self.assertIn("[REDACTED_KEY]", summary_pgrst)
        self.assertIn("[REDACTED_URL]", summary_pgrst)
        self.assertNotIn("eyJhbGciOiJIUzI1NiJ9", summary_pgrst)
        self.assertNotIn("sb_publishable_secret123", summary_pgrst)
        self.assertNotIn("sb_secret_supersecret999", summary_pgrst)
        self.assertNotIn("https://projref.supabase.co", summary_pgrst)

        self.assertIn("category=postgrest_api", summary_http)
        self.assertIn("status=401", summary_http)
        self.assertIn("api_code=401", summary_http)
        self.assertIn('api_message="Invalid API key"', summary_http)
        self.assertNotIn("custom-secret-anon-key-value", summary_http)

        # Ensure /api/supabase-health logs safe APIError diagnostics without triggering IPv4 fallback
        broken_db = MagicMock()
        broken_db.table.return_value.select.return_value.limit.return_value.execute.side_effect = (
            http_code_err
        )
        with (
            patch.dict(
                os.environ,
                {
                    "SUPABASE_URL": "https://projref.supabase.co",
                    "SUPABASE_KEY": "custom-secret-anon-key-value",
                },
                clear=False,
            ),
            patch("app.supabase", broken_db),
            patch("app.build_supabase_http_client") as mock_fallback_http,
            patch("app.socket.getaddrinfo", return_value=[]),
            self.assertLogs("talk2track.api", level="WARNING") as captured_logs,
        ):
            resp = await self.client.get("/api/supabase-health")

        self.assertEqual(resp.status_code, 503)
        self.assertEqual(resp.json()["detail"], "Supabase connection check failed.")
        mock_fallback_http.assert_not_called()
        combined_logs = "\n".join(captured_logs.output)
        self.assertIn("category=postgrest_api", combined_logs)
        self.assertIn("api_code=401", combined_logs)
        self.assertNotIn("custom-secret-anon-key-value", combined_logs)

        # Verify dict/quoted secrets, access_token/wss URLs, 5-digit SQLSTATE vs 3-digit HTTP codes, and non-string/failing details
        class _BadStr:
            def __str__(self) -> str:
                raise ValueError("cannot stringify")

        sqlstate_zero_padded = PostgrestAPIError(
            {
                "code": "00401",
                "message": "PostgreSQL SQLSTATE warning",
                "details": {"apikey": "hidden-dict-key", "access_token": "hidden-access-tok"},
                "hint": "host projref.supabase.co ws=wss://livekit.secret.cloud/rtc",
            }
        )
        sqlstate_42501 = PostgrestAPIError(
            {
                "code": "42501",
                "message": "permission denied for table profiles",
                "details": _BadStr(),
                "hint": None,
            }
        )
        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://projref.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("app.socket.getaddrinfo", return_value=[]),
        ):
            summary_zero = _classify_transport_error(sqlstate_zero_padded)
            summary_42501 = _classify_transport_error(sqlstate_42501)

        self.assertIn("status=None", summary_zero)
        self.assertIn("api_code=00401", summary_zero)
        self.assertNotIn("hidden-dict-key", summary_zero)
        self.assertNotIn("hidden-access-tok", summary_zero)
        self.assertNotIn("projref.supabase.co", summary_zero)
        self.assertNotIn("livekit.secret.cloud", summary_zero)
        self.assertIn("[REDACTED_URL]", summary_zero)

        self.assertIn("status=None", summary_42501)
        self.assertIn("api_code=42501", summary_42501)
        self.assertIn('api_details="<unprintable>"', summary_42501)

    async def test_supabase_health_returns_safe_structured_diagnostics_and_redacts_secrets(self):
        # 1) Normal success response remains unchanged
        ok_db = MagicMock()
        ok_db.table.return_value.select.return_value.limit.return_value.execute.return_value = (
            SimpleNamespace(data=[])
        )
        with patch("app.supabase", ok_db):
            ok_resp = await self.client.get("/api/supabase-health")
        self.assertEqual(ok_resp.status_code, 200)
        self.assertEqual(
            ok_resp.json(),
            {"status": "connected", "service": "Talk2Track Supabase Database"},
        )

        # 2) PostgrestAPIError returns safe structured diagnostics with all sensitive values redacted
        api_err = PostgrestAPIError(
            {
                "code": "401",
                "message": "Invalid API key for https://projref.supabase.co/rest/v1/profiles",
                "details": (
                    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig999 "
                    "apikey=sb_publishable_livekey123 password=super-secret-pass "
                    "env=custom-secret-anon-key-value"
                ),
                "hint": "Check SUPABASE_KEY sb_secret_privkey999",
            }
        )
        broken_db = MagicMock()
        broken_db.table.return_value.select.return_value.limit.return_value.execute.side_effect = (
            api_err
        )
        with (
            patch.dict(
                os.environ,
                {
                    "SUPABASE_URL": "https://projref.supabase.co",
                    "SUPABASE_KEY": "custom-secret-anon-key-value",
                },
                clear=False,
            ),
            patch("app.supabase", broken_db),
            patch("app.socket.getaddrinfo", return_value=[]),
        ):
            err_resp = await self.client.get("/api/supabase-health")

        self.assertEqual(err_resp.status_code, 503)
        payload = err_resp.json()
        self.assertEqual(payload["detail"], "Supabase connection check failed.")
        diag = payload["diagnostics"]
        self.assertEqual(diag["category"], "postgrest_api")
        self.assertEqual(diag["api_code"], "401")
        self.assertEqual(diag["status"], 401)
        self.assertIn("[REDACTED_URL]", diag["api_message"])
        self.assertIn("[REDACTED_KEY]", diag["api_hint"])

        raw_body = err_resp.text
        for forbidden in (
            "eyJhbGciOiJIUzI1NiJ9",
            "sb_publishable_livekey123",
            "sb_secret_privkey999",
            "super-secret-pass",
            "custom-secret-anon-key-value",
            "https://projref.supabase.co",
            "projref.supabase.co",
        ):
            self.assertNotIn(forbidden, raw_body)


if __name__ == "__main__":
    unittest.main()
