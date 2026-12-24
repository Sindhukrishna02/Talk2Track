import hashlib
import hmac
import os
import sys
import unittest
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from urllib.parse import parse_qs, quote, urlparse

import httpx
from fastapi import HTTPException
from livekit.api.twirp_client import ServerError as LiveKitServerError
from postgrest import SyncPostgrestClient
from postgrest.exceptions import APIError as PostgrestAPIError

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app as backend_app
import egress_service
import notifications_service
import tasks_service


class _FakeQueryBuilder:
    def __init__(self, table_name: str, store: dict[str, list[dict]]):
        self.table_name = table_name
        self.store = store
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []
        self._single = False
        self._order_by: tuple[str, bool] | None = None
        self._limit_count: int | None = None

    def select(self, *_args, **_kwargs):
        if self._op == "select":
            self._op = "select"
        return self

    def insert(self, payload: dict):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = payload
        return self

    def eq(self, col: str, val: object):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val: object):
        self._filters.append(("neq", col, val))
        return self

    def in_(self, col: str, values: object):
        self._filters.append(("in", col, set(values) if isinstance(values, (list, tuple, set)) else {values}))
        return self

    def gte(self, col: str, val: object):
        self._filters.append(("gte", col, val))
        return self

    def lte(self, col: str, val: object):
        self._filters.append(("lte", col, val))
        return self

    def order(
        self,
        column: str,
        *,
        desc: bool = False,
        nullsfirst: bool | None = None,
        foreign_table: str | None = None,
    ):
        self._order_by = (column, desc)
        return self

    def limit(self, count: int):
        self._limit_count = count
        return self

    def single(self):
        self._single = True
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "neq" and row.get(col) == val:
                return False
            if op == "in" and row.get(col) not in val:
                return False
        return True

    def execute(self):
        rows = self.store.setdefault(self.table_name, [])
        if self._op == "insert":
            err_map = self.store.get("__insert_errors__")
            if isinstance(err_map, dict) and self.table_name in err_map:
                raise err_map[self.table_name]
            payloads = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted_list = []
            for item in payloads:
                assert isinstance(item, dict)
                dedupe = item.get("dedupe_key")
                if self.table_name == "notifications" and dedupe:
                    for existing in rows:
                        if (
                            existing.get("user_id") == item.get("user_id")
                            and existing.get("dedupe_key") == dedupe
                        ):
                            raise PostgrestAPIError({"code": "23505", "message": "duplicate key"})
                row_id = (
                    f"00000000-0000-4000-8000-{len(rows) + 1:012d}"
                    if self.table_name == "tasks"
                    else f"{self.table_name}-{len(rows) + 1}"
                )
                inserted = {
                    "id": row_id,
                    "created_at": datetime.now(timezone.utc).isoformat(),
                    **item,
                }
                rows.append(inserted)
                inserted_list.append(inserted)
            return SimpleNamespace(
                data=inserted_list[0] if self._single and inserted_list else inserted_list
            )

        if self._op == "update":
            updated = []
            assert isinstance(self._payload, dict)
            for row in rows:
                if self._matches(row):
                    row.update(self._payload)
                    updated.append(row)
            return SimpleNamespace(
                data=updated[0] if self._single and updated else updated
            )

        matched = [r for r in rows if self._matches(r)]
        if self._order_by is not None:
            col, desc = self._order_by
            matched.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._limit_count is not None:
            matched = matched[: self._limit_count]
        if self._single:
            return SimpleNamespace(data=matched[0] if matched else None)
        return SimpleNamespace(data=matched)


class FakeSupabaseDB:
    def __init__(self, initial: dict[str, list[dict]] | None = None):
        self.store: dict[str, list[dict]] = initial or {}

    def table(self, name: str):
        return _FakeQueryBuilder(name, self.store)


class TestCorsConfiguration(unittest.TestCase):
    def test_resolve_cors_origins_includes_production_urls(self):
        with patch.dict(
            os.environ,
            {
                "FRONTEND_URL": "https://talk2track.vercel.app/",
                "ALLOWED_ORIGINS": "https://app.talk2track.io/, https://staging.talk2track.io",
            },
            clear=False,
        ):
            origins = backend_app._resolve_cors_origins()
            self.assertIn("https://talk2track.vercel.app", origins)
            self.assertIn("https://app.talk2track.io", origins)
            self.assertIn("https://staging.talk2track.io", origins)
            self.assertIn("http://localhost:3000", origins)


class TestEgressService(unittest.TestCase):
    def test_capability_missing_storage_reports_unconfigured(self):
        with patch.dict(
            os.environ,
            {
                "LIVEKIT_URL": "wss://test.livekit.cloud",
                "LIVEKIT_API_KEY": "key",
                "LIVEKIT_API_SECRET": "secret",
                "EGRESS_S3_BUCKET": "",
                "EGRESS_S3_ACCESS_KEY": "",
                "EGRESS_S3_SECRET": "",
                "EGRESS_GCP_BUCKET": "",
                "EGRESS_AZURE_CONTAINER": "",
            },
            clear=False,
        ):
            cap = egress_service.get_egress_capability_status()
            self.assertFalse(cap["configured"])
            self.assertTrue(cap["livekit_ready"])
            self.assertFalse(cap["storage_configured"])
            self.assertTrue(len(cap["missing_env"]) > 0)

    def test_s3_presigned_url_generation(self):
        with patch.dict(
            os.environ,
            {
                "EGRESS_STORAGE_PROVIDER": "s3",
                "EGRESS_S3_BUCKET": "t2t-recordings",
                "EGRESS_S3_REGION": "auto",
                "EGRESS_S3_ENDPOINT": "https://r2.example.cloudflarestorage.com",
                "EGRESS_S3_ACCESS_KEY": "AKIAEXAMPLE",
                "EGRESS_S3_SECRET": "secretExampleKey",
                "EGRESS_S3_FORCE_PATH_STYLE": "true",
            },
            clear=False,
        ):
            url = egress_service.create_s3_presigned_get_url(
                object_key="s3://t2t-recordings/recordings/room-1/vid.mp4",
                expires_seconds=300,
            )
            self.assertIsNotNone(url)
            assert url is not None
            self.assertIn("https://r2.example.cloudflarestorage.com/t2t-recordings/recordings/room-1/vid.mp4", url)
            self.assertIn("X-Amz-Algorithm=AWS4-HMAC-SHA256", url)
            self.assertIn("X-Amz-Signature=", url)

    def test_r2_clean_key_and_full_url_normalization(self):
        with patch.dict(
            os.environ,
            {
                "EGRESS_STORAGE_PROVIDER": "s3",
                "EGRESS_S3_BUCKET": "talk2track-recordings",
                "EGRESS_S3_REGION": "auto",
                "EGRESS_S3_ENDPOINT": "https://acct123.r2.cloudflarestorage.com/",
                "EGRESS_S3_ACCESS_KEY": "R2KEY",
                "EGRESS_S3_SECRET": "R2SECRET",
                "EGRESS_S3_FORCE_PATH_STYLE": "true",
            },
            clear=False,
        ):
            clean_url = egress_service.create_s3_presigned_get_url(
                object_key="recordings/u1/m1/room-1.mp4"
            )
            full_r2_url = egress_service.create_s3_presigned_get_url(
                object_key="https://acct123.r2.cloudflarestorage.com/talk2track-recordings/recordings/u1/m1/room-1.mp4"
            )
            vhost_r2_url = egress_service.create_s3_presigned_get_url(
                object_key="https://talk2track-recordings.acct123.r2.cloudflarestorage.com/recordings/u1/m1/room-1.mp4"
            )
            for candidate in (clean_url, full_r2_url, vhost_r2_url):
                self.assertIsNotNone(candidate)
                assert candidate is not None
                self.assertTrue(
                    candidate.startswith(
                        "https://acct123.r2.cloudflarestorage.com/talk2track-recordings/recordings/u1/m1/room-1.mp4?"
                    )
                )
                self.assertEqual(candidate.count("talk2track-recordings"), 1)
                self.assertEqual(candidate.count("https://"), 1)

    def test_aws_s3_compatibility_preserved(self):
        with patch.dict(
            os.environ,
            {
                "EGRESS_STORAGE_PROVIDER": "s3",
                "EGRESS_S3_BUCKET": "aws-t2t-bucket",
                "EGRESS_S3_REGION": "us-east-1",
                "EGRESS_S3_ENDPOINT": "",
                "EGRESS_S3_ACCESS_KEY": "AKIAEXAMPLE",
                "EGRESS_S3_SECRET": "secret",
                "EGRESS_S3_FORCE_PATH_STYLE": "false",
            },
            clear=False,
        ):
            url_from_key = egress_service.create_s3_presigned_get_url(
                object_key="recordings/u1/m1/room.mp4"
            )
            url_from_s3_https = egress_service.create_s3_presigned_get_url(
                object_key="https://aws-t2t-bucket.s3.us-east-1.amazonaws.com/recordings/u1/m1/room.mp4"
            )
            for candidate in (url_from_key, url_from_s3_https):
                assert candidate is not None
                self.assertTrue(
                    candidate.startswith(
                        "https://aws-t2t-bucket.s3.us-east-1.amazonaws.com/recordings/u1/m1/room.mp4?"
                    )
                )

    def test_malformed_endpoints_raise_clear_configuration_error(self):
        for bad_endpoint in (
            "acct123.r2.cloudflarestorage.com",
            "http://acct123.r2.cloudflarestorage.com",
            "https://acct123.r2.cloudflarestorage.com/my-bucket",
            "https://projref.storage.supabase.co/wrong/path",
            "https://projref.storage.supabase.co/storage/v1/s3/video-recordings",
            "https://projref.storage.supabase.co/storage/v1/s3?foo=1",
        ):
            with patch.dict(
                os.environ,
                {
                    "LIVEKIT_URL": "wss://test.livekit.cloud",
                    "LIVEKIT_API_KEY": "key",
                    "LIVEKIT_API_SECRET": "secret",
                    "EGRESS_STORAGE_PROVIDER": "s3",
                    "EGRESS_S3_BUCKET": "t2t-rec",
                    "EGRESS_S3_ACCESS_KEY": "ak",
                    "EGRESS_S3_SECRET": "sk",
                    "EGRESS_S3_ENDPOINT": bad_endpoint,
                },
                clear=False,
            ):
                cap = egress_service.get_egress_capability_status()
                self.assertFalse(cap["configured"])
                self.assertIn("EGRESS_S3_ENDPOINT", cap["message"])
                with self.assertRaises(HTTPException) as ctx:
                    egress_service.create_s3_presigned_get_url(
                        object_key="recordings/a/b/c.mp4"
                    )
                self.assertEqual(ctx.exception.status_code, 503)

    def test_supabase_storage_s3_endpoint_path_normalization_and_sigv4_signing(self):
        with patch.dict(
            os.environ,
            {
                "LIVEKIT_URL": "wss://test.livekit.cloud",
                "LIVEKIT_API_KEY": "lkkey",
                "LIVEKIT_API_SECRET": "lksecret",
                "EGRESS_STORAGE_PROVIDER": "s3",
                "EGRESS_S3_BUCKET": "video-recordings",
                "EGRESS_S3_REGION": "ap-southeast-2",
                "EGRESS_S3_ENDPOINT": "https://projref123.storage.supabase.co/storage/v1/s3/",
                "EGRESS_S3_ACCESS_KEY": "SUPAS3ACCESS",
                "EGRESS_S3_SECRET": "SUPAS3SECRET",
                "EGRESS_S3_FORCE_PATH_STYLE": "true",
            },
            clear=False,
        ):
            cap = egress_service.get_egress_capability_status()
            self.assertTrue(cap["configured"])
            self.assertEqual(cap["storage_provider"], "s3")

            storage_cfg = egress_service._resolve_egress_storage_config(validate_endpoint=True)
            assert storage_cfg is not None
            self.assertEqual(
                storage_cfg["endpoint"],
                "https://projref123.storage.supabase.co/storage/v1/s3",
            )
            self.assertTrue(storage_cfg["force_path_style"])

            clean_url = egress_service.create_s3_presigned_get_url(
                object_key="recordings/u1/m1/room-1.mp4",
                expires_seconds=300,
            )
            full_supabase_url = egress_service.create_s3_presigned_get_url(
                object_key="https://projref123.storage.supabase.co/storage/v1/s3/video-recordings/recordings/u1/m1/room-1.mp4",
                expires_seconds=300,
            )
            expected_base = (
                "https://projref123.storage.supabase.co/storage/v1/s3/"
                "video-recordings/recordings/u1/m1/room-1.mp4"
            )
            for candidate in (clean_url, full_supabase_url):
                self.assertIsNotNone(candidate)
                assert candidate is not None
                self.assertTrue(candidate.startswith(f"{expected_base}?"))
                self.assertEqual(candidate.count("/storage/v1/s3"), 1)
                self.assertEqual(candidate.count("video-recordings"), 1)

            # Mathematically verify SigV4 canonical_uri includes /storage/v1/s3 + ap-southeast-2 scope
            assert clean_url is not None
            parsed = urlparse(clean_url)
            self.assertEqual(
                parsed.path,
                "/storage/v1/s3/video-recordings/recordings/u1/m1/room-1.mp4",
            )
            qs = parse_qs(parsed.query)
            amz_date = qs["X-Amz-Date"][0]
            date_stamp = amz_date[:8]
            cred = qs["X-Amz-Credential"][0]
            self.assertIn(f"/{date_stamp}/ap-southeast-2/s3/aws4_request", cred)

            query_items = [
                ("X-Amz-Algorithm", qs["X-Amz-Algorithm"][0]),
                ("X-Amz-Credential", cred),
                ("X-Amz-Date", amz_date),
                ("X-Amz-Expires", qs["X-Amz-Expires"][0]),
                ("X-Amz-SignedHeaders", qs["X-Amz-SignedHeaders"][0]),
            ]
            canonical_qs = "&".join(
                f"{quote(k, safe='')}={quote(v, safe='')}" for k, v in sorted(query_items)
            )
            canonical_request = (
                f"GET\n/storage/v1/s3/video-recordings/recordings/u1/m1/room-1.mp4\n"
                f"{canonical_qs}\nhost:projref123.storage.supabase.co\n\nhost\nUNSIGNED-PAYLOAD"
            )
            string_to_sign = (
                f"AWS4-HMAC-SHA256\n{amz_date}\n{date_stamp}/ap-southeast-2/s3/aws4_request\n"
                + hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()
            )
            k_date = hmac.new(b"AWS4SUPAS3SECRET", date_stamp.encode(), hashlib.sha256).digest()
            k_region = hmac.new(k_date, b"ap-southeast-2", hashlib.sha256).digest()
            k_service = hmac.new(k_region, b"s3", hashlib.sha256).digest()
            k_signing = hmac.new(k_service, b"aws4_request", hashlib.sha256).digest()
            expected_sig = hmac.new(k_signing, string_to_sign.encode(), hashlib.sha256).hexdigest()
            self.assertEqual(qs["X-Amz-Signature"][0], expected_sig)


class TestEgressAsyncFlow(unittest.IsolatedAsyncioTestCase):
    async def test_start_egress_requires_consent(self):
        db = FakeSupabaseDB()
        with self.assertRaises(HTTPException) as ctx:
            await egress_service.start_room_egress_recording(
                db=db,
                room_id="room-1",
                user_id="host-1",
                consent_acknowledged=False,
            )
        self.assertEqual(ctx.exception.status_code, 422)

    async def test_start_egress_success_persists_record_and_audit(self):
        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {
                        "id": "room-1",
                        "meeting_id": "mtg-1",
                        "owner_id": "host-1",
                        "room_name": "t2t-room-abc",
                        "status": "active",
                    }
                ]
            }
        )
        fake_lk_client = MagicMock()
        fake_lk_client.egress.start_room_composite_egress = AsyncMock(
            return_value=SimpleNamespace(egress_id="EG_12345", status=1, error="")
        )
        fake_lk_client.aclose = AsyncMock()

        with (
            patch.dict(
                os.environ,
                {
                    "LIVEKIT_URL": "wss://test.livekit.cloud",
                    "LIVEKIT_API_KEY": "lkkey",
                    "LIVEKIT_API_SECRET": "lksecret",
                    "EGRESS_STORAGE_PROVIDER": "s3",
                    "EGRESS_S3_BUCKET": "t2t-rec",
                    "EGRESS_S3_ACCESS_KEY": "ak",
                    "EGRESS_S3_SECRET": "sk",
                },
                clear=False,
            ),
            patch("egress_service.detect_livekit_clock_offset", return_value=0),
            patch("egress_service.build_livekit_api_client", return_value=fake_lk_client),
        ):
            rec = await egress_service.start_room_egress_recording(
                db=db,
                room_id="room-1",
                user_id="host-1",
                consent_acknowledged=True,
            )

        self.assertTrue(rec["success"])
        self.assertEqual(rec["recording"]["egress_id"], "EG_12345")
        self.assertEqual(rec["recording"]["status"], "active")
        self.assertTrue(rec["recording"]["consent_acknowledged"])
        self.assertEqual(len(db.store["meeting_egresses"]), 1)
        self.assertEqual(len(db.store["audit_logs"]), 1)

        sent_req = fake_lk_client.egress.start_room_composite_egress.call_args[0][0]
        self.assertEqual(sent_req.WhichOneof("options"), "advanced")
        self.assertEqual(sent_req.advanced.width, 854)
        self.assertEqual(sent_req.advanced.height, 480)
        self.assertEqual(sent_req.advanced.framerate, 15)
        self.assertEqual(sent_req.advanced.video_bitrate, 500)
        self.assertEqual(sent_req.advanced.audio_bitrate, 64)

    async def test_encoding_profile_options_validation_and_size_estimation(self):
        with patch.dict(
            os.environ,
            {
                "EGRESS_VIDEO_PROFILE": "low",
                "EGRESS_VIDEO_WIDTH": "",
                "EGRESS_VIDEO_HEIGHT": "",
                "EGRESS_VIDEO_FPS": "",
                "EGRESS_VIDEO_BITRATE_KBPS": "",
                "EGRESS_AUDIO_BITRATE_KBPS": "",
                "EGRESS_MAX_FILE_SIZE_MB": "50",
            },
            clear=False,
        ):
            prof = egress_service.resolve_egress_encoding_profile()
            self.assertEqual(prof["width"], 854)
            self.assertEqual(prof["height"], 480)
            self.assertEqual(prof["framerate"], 15)
            self.assertEqual(prof["video_bitrate_kbps"], 500)
            self.assertEqual(prof["audio_bitrate_kbps"], 64)
            self.assertEqual(prof["max_file_size_mb"], 50)
            self.assertLess(prof["estimated_mb_per_min"], 5.0)
            self.assertGreaterEqual(prof["recommended_max_minutes"], 9)
            self.assertLessEqual(prof["recommended_max_minutes"], 11)

            size_5m = egress_service.estimate_egress_recording_size_mb(
                video_bitrate_kbps=prof["video_bitrate_kbps"],
                audio_bitrate_kbps=prof["audio_bitrate_kbps"],
                duration_seconds=300,
            )
            self.assertLess(size_5m, 30.0)
            size_15m = egress_service.estimate_egress_recording_size_mb(
                video_bitrate_kbps=prof["video_bitrate_kbps"],
                audio_bitrate_kbps=prof["audio_bitrate_kbps"],
                duration_seconds=900,
            )
            self.assertGreater(size_15m, 50.0)

        # Standard profile & custom env overrides work safely
        with patch.dict(
            os.environ,
            {
                "EGRESS_VIDEO_PROFILE": "standard",
                "EGRESS_VIDEO_BITRATE_KBPS": "1200",
                "EGRESS_MAX_FILE_SIZE_MB": "50",
            },
            clear=False,
        ):
            prof_std = egress_service.resolve_egress_encoding_profile()
            self.assertEqual(prof_std["width"], 1280)
            self.assertEqual(prof_std["height"], 720)
            self.assertEqual(prof_std["video_bitrate_kbps"], 1200)

        # Invalid profile / bounds fail cleanly via capability status and HTTP 503
        for bad_env in (
            {"EGRESS_VIDEO_PROFILE": "ultra4k"},
            {"EGRESS_VIDEO_BITRATE_KBPS": "abc"},
            {"EGRESS_VIDEO_FPS": "200"},
        ):
            with patch.dict(os.environ, bad_env, clear=False):
                cap = egress_service.get_egress_capability_status()
                self.assertFalse(cap["configured"])
                with self.assertRaises(HTTPException) as ctx:
                    egress_service.resolve_egress_encoding_profile()
                self.assertEqual(ctx.exception.status_code, 503)

    async def test_start_egress_db_insert_failure_triggers_egress_rollback(self):
        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {
                        "id": "room-1",
                        "meeting_id": "mtg-1",
                        "owner_id": "host-1",
                        "room_name": "t2t-room-abc",
                        "status": "active",
                    }
                ],
                "__insert_errors__": {
                    "meeting_egresses": PostgrestAPIError(
                        {"code": "42501", "message": "permission denied for table meeting_egresses"}
                    )
                },
            }
        )
        fake_lk_client = MagicMock()
        fake_lk_client.egress.start_room_composite_egress = AsyncMock(
            return_value=SimpleNamespace(egress_id="EG_ORPHAN_1", status=1, error="")
        )
        # Even if stop_egress fails during rollback, the original DB error must surface cleanly.
        fake_lk_client.egress.stop_egress = AsyncMock(side_effect=RuntimeError("network timeout"))
        fake_lk_client.aclose = AsyncMock()

        with (
            patch.dict(
                os.environ,
                {
                    "LIVEKIT_URL": "wss://test.livekit.cloud",
                    "LIVEKIT_API_KEY": "lkkey",
                    "LIVEKIT_API_SECRET": "lksecret",
                    "EGRESS_STORAGE_PROVIDER": "s3",
                    "EGRESS_S3_BUCKET": "t2t-rec",
                    "EGRESS_S3_ENDPOINT": "https://acct123.r2.cloudflarestorage.com",
                    "EGRESS_S3_ACCESS_KEY": "ak",
                    "EGRESS_S3_SECRET": "sk",
                    "EGRESS_S3_FORCE_PATH_STYLE": "true",
                },
                clear=False,
            ),
            patch("egress_service.detect_livekit_clock_offset", return_value=0),
            patch("egress_service.build_livekit_api_client", return_value=fake_lk_client),
        ):
            with self.assertRaises(HTTPException) as ctx:
                await egress_service.start_room_egress_recording(
                    db=db,
                    room_id="room-1",
                    user_id="host-1",
                    consent_acknowledged=True,
                )

        self.assertEqual(ctx.exception.status_code, 403)
        self.assertIn("42501", str(ctx.exception.detail))
        fake_lk_client.egress.stop_egress.assert_awaited_once()
        fake_lk_client.aclose.assert_awaited_once()

    async def test_list_recordings_syncs_stuck_ending_egress_to_failed_and_complete(self):
        db = FakeSupabaseDB(
            {
                "meeting_egresses": [
                    {
                        "id": "eg-fail-1",
                        "owner_id": "user-1",
                        "meeting_id": "mtg-1",
                        "room_id": "room-1",
                        "room_name": "t2t-room-1",
                        "egress_id": "EG_FAIL_1",
                        "status": "ending",
                        "storage_provider": "s3",
                        "file_location": "recordings/user-1/mtg-1/t2t-room-1.mp4",
                        "created_at": "2026-12-22T18:00:00Z",
                    },
                    {
                        "id": "eg-done-1",
                        "owner_id": "user-1",
                        "meeting_id": "mtg-2",
                        "room_id": "room-2",
                        "room_name": "t2t-room-2",
                        "egress_id": "EG_DONE_1",
                        "status": "ending",
                        "storage_provider": "s3",
                        "file_location": "recordings/user-1/mtg-2/initial.mp4",
                        "created_at": "2026-12-22T19:00:00Z",
                    },
                    {
                        "id": "eg-other-1",
                        "owner_id": "user-2",
                        "meeting_id": "mtg-9",
                        "room_id": "room-9",
                        "room_name": "t2t-room-9",
                        "egress_id": "EG_OTHER_1",
                        "status": "ending",
                        "created_at": "2026-12-22T20:00:00Z",
                    },
                ],
                "meeting_recordings": [],
            }
        )
        fake_lk_client = MagicMock()
        fake_lk_client.egress.list_egress = AsyncMock(
            return_value=SimpleNamespace(
                items=[
                    SimpleNamespace(
                        egress_id="EG_FAIL_1",
                        status=4,
                        error="S3 upload failed: 413 EntityTooLarge",
                        started_at=1797962498000000000,
                        ended_at=1797962688000000000,
                        file_results=[],
                    ),
                    SimpleNamespace(
                        egress_id="EG_DONE_1",
                        status=3,
                        error="",
                        started_at=1797963000000000000,
                        ended_at=1797963090000000000,
                        file_results=[
                            SimpleNamespace(
                                filename="recordings/user-1/mtg-2/final.mp4",
                                location="https://example.supabase.co/storage/v1/s3/video-recordings/recordings/user-1/mtg-2/final.mp4",
                                size=4123456,
                                duration=90000000000,
                            )
                        ],
                    ),
                ]
            )
        )
        fake_lk_client.aclose = AsyncMock()

        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=backend_app.app),
            base_url="http://testserver",
        )
        try:
            with (
                patch(
                    "app._require_authenticated_user",
                    return_value=("tok-1", "user-1", {"email": "u1@example.com"}),
                ),
                patch("app._get_user_supabase_client", return_value=db),
                patch(
                    "egress_service.load_and_validate_livekit_config",
                    return_value=("wss://lk", "https://lk", "k", "s"),
                ),
                patch("egress_service.detect_livekit_clock_offset", return_value=0),
                patch("egress_service.build_livekit_api_client", return_value=fake_lk_client),
            ):
                resp = await client.get(
                    "/api/recordings",
                    headers={"Authorization": "Bearer tok-1"},
                )
        finally:
            await client.aclose()

        self.assertEqual(resp.status_code, 200)
        rows = resp.json()["egress_recordings"]
        self.assertEqual(len(rows), 2)
        by_id = {r["id"]: r for r in rows}

        self.assertEqual(by_id["eg-fail-1"]["status"], "failed")
        self.assertEqual(
            by_id["eg-fail-1"]["error_message"],
            "S3 upload failed: 413 EntityTooLarge",
        )
        self.assertEqual(by_id["eg-fail-1"]["duration_seconds"], 190)

        self.assertEqual(by_id["eg-done-1"]["status"], "complete")
        self.assertEqual(
            by_id["eg-done-1"]["file_location"],
            "recordings/user-1/mtg-2/final.mp4",
        )
        self.assertEqual(by_id["eg-done-1"]["file_size_bytes"], 4123456)
        self.assertEqual(by_id["eg-done-1"]["duration_seconds"], 90)
        self.assertEqual(db.store["meeting_egresses"][2]["status"], "ending")

    async def test_backfills_file_size_from_singular_file_info_on_complete_row(self):
        db = FakeSupabaseDB(
            {
                "meeting_egresses": [
                    {
                        "id": "eg-sjcks",
                        "owner_id": "user-1",
                        "meeting_id": "mtg-1",
                        "room_id": "room-1",
                        "room_name": "t2t-sjcks",
                        "egress_id": "EG_SINGULAR_1",
                        "status": "complete",
                        "storage_provider": "s3",
                        "file_location": "recordings/user-1/mtg-1/t2t-sjcks.mp4",
                        "file_size_bytes": None,
                        "duration_seconds": 83,
                        "created_at": "2026-12-22T19:00:00Z",
                    }
                ],
                "meeting_recordings": [],
            }
        )
        fake_lk_client = MagicMock()
        fake_lk_client.egress.list_egress = AsyncMock(
            return_value=SimpleNamespace(
                items=[
                    SimpleNamespace(
                        egress_id="EG_SINGULAR_1",
                        status=3,
                        error="",
                        file_results=[],
                        file=SimpleNamespace(
                            filename="recordings/user-1/mtg-1/t2t-sjcks.mp4",
                            location="https://example.supabase.co/storage/v1/s3/video-recordings/recordings/user-1/mtg-1/t2t-sjcks.mp4",
                            size=4795115,
                            duration=75555650702,
                        ),
                    )
                ]
            )
        )
        fake_lk_client.aclose = AsyncMock()

        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=backend_app.app),
            base_url="http://testserver",
        )
        try:
            with (
                patch(
                    "app._require_authenticated_user",
                    return_value=("tok-1", "user-1", {"email": "u1@example.com"}),
                ),
                patch("app._get_user_supabase_client", return_value=db),
                patch(
                    "egress_service.load_and_validate_livekit_config",
                    return_value=("wss://lk", "https://lk", "k", "s"),
                ),
                patch("egress_service.detect_livekit_clock_offset", return_value=0),
                patch("egress_service.build_livekit_api_client", return_value=fake_lk_client),
            ):
                resp = await client.get(
                    "/api/recordings",
                    headers={"Authorization": "Bearer tok-1"},
                )
        finally:
            await client.aclose()

        self.assertEqual(resp.status_code, 200)
        row = resp.json()["egress_recordings"][0]
        self.assertEqual(row["status"], "complete")
        self.assertEqual(row["file_size_bytes"], 4795115)
        self.assertEqual(row["duration_seconds"], 75)
        self.assertEqual(db.store["meeting_egresses"][0]["file_size_bytes"], 4795115)

    async def test_sync_egress_prefers_filename_over_location(self):
        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {
                        "id": "room-1",
                        "meeting_id": "mtg-1",
                        "owner_id": "host-1",
                        "room_name": "t2t-room-abc",
                        "status": "active",
                    }
                ],
                "meeting_egresses": [
                    {
                        "id": "eg-row-1",
                        "owner_id": "host-1",
                        "meeting_id": "mtg-1",
                        "room_id": "room-1",
                        "room_name": "t2t-room-abc",
                        "egress_id": "EG_SYNC_1",
                        "status": "active",
                        "file_location": "recordings/host-1/mtg-1/initial.mp4",
                    }
                ],
            }
        )
        fake_lk_client = MagicMock()
        fake_lk_client.egress.list_egress = AsyncMock(
            return_value=SimpleNamespace(
                items=[
                    SimpleNamespace(
                        egress_id="EG_SYNC_1",
                        status=3,
                        error="",
                        file_results=[
                            SimpleNamespace(
                                filename="recordings/host-1/mtg-1/final.mp4",
                                location="https://acct123.r2.cloudflarestorage.com/t2t-rec/recordings/host-1/mtg-1/final.mp4",
                                size=204800,
                                duration=5_000_000_000,
                            )
                        ],
                    )
                ]
            )
        )
        fake_lk_client.aclose = AsyncMock()

        with (
            patch.dict(
                os.environ,
                {
                    "LIVEKIT_URL": "wss://test.livekit.cloud",
                    "LIVEKIT_API_KEY": "lkkey",
                    "LIVEKIT_API_SECRET": "lksecret",
                },
                clear=False,
            ),
            patch("egress_service.detect_livekit_clock_offset", return_value=0),
            patch("egress_service.build_livekit_api_client", return_value=fake_lk_client),
        ):
            res = await egress_service.sync_room_egress_status(
                db=db,
                user_id="host-1",
                room_id="room-1",
            )

        self.assertEqual(
            res["recordings"][0]["file_location"],
            "recordings/host-1/mtg-1/final.mp4",
        )

    async def test_stop_egress_active_stops_normally(self):
        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {
                        "id": "room-1",
                        "meeting_id": "mtg-1",
                        "owner_id": "host-1",
                        "room_name": "t2t-room-1",
                        "status": "active",
                    }
                ],
                "meeting_egresses": [
                    {
                        "id": "eg-1",
                        "owner_id": "host-1",
                        "meeting_id": "mtg-1",
                        "room_id": "room-1",
                        "room_name": "t2t-room-1",
                        "egress_id": "EG_ACT_1",
                        "status": "active",
                        "file_location": "recordings/host-1/mtg-1/t2t-room-1.mp4",
                    }
                ],
            }
        )
        fake_lk_client = MagicMock()
        fake_lk_client.egress.list_egress = AsyncMock(
            return_value=SimpleNamespace(
                items=[SimpleNamespace(egress_id="EG_ACT_1", status=1, error="")]
            )
        )
        fake_lk_client.egress.stop_egress = AsyncMock(
            return_value=SimpleNamespace(egress_id="EG_ACT_1", status=2, error="")
        )
        fake_lk_client.aclose = AsyncMock()

        with (
            patch.dict(
                os.environ,
                {
                    "LIVEKIT_URL": "wss://test.livekit.cloud",
                    "LIVEKIT_API_KEY": "lkkey",
                    "LIVEKIT_API_SECRET": "lksecret",
                },
                clear=False,
            ),
            patch("egress_service.detect_livekit_clock_offset", return_value=0),
            patch("egress_service.build_livekit_api_client", return_value=fake_lk_client),
        ):
            res = await egress_service.stop_room_egress_recording(
                db=db, user_id="host-1", room_id="room-1"
            )

        self.assertTrue(res["success"])
        self.assertFalse(res["already_stopped"])
        self.assertEqual(res["status"], "ending")
        self.assertEqual(res["recording"]["status"], "ending")
        fake_lk_client.egress.stop_egress.assert_awaited_once()
        fake_lk_client.aclose.assert_awaited_once()

    async def test_stop_egress_already_complete_precheck_succeeds_idempotently(self):
        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {
                        "id": "room-1",
                        "meeting_id": "mtg-1",
                        "owner_id": "host-1",
                        "room_name": "t2t-room-1",
                        "status": "active",
                    }
                ],
                "meeting_egresses": [
                    {
                        "id": "eg-1",
                        "owner_id": "host-1",
                        "meeting_id": "mtg-1",
                        "room_id": "room-1",
                        "room_name": "t2t-room-1",
                        "egress_id": "EG_DONE_PRE",
                        "status": "active",
                        "file_location": "recordings/host-1/mtg-1/initial.mp4",
                    }
                ],
            }
        )
        fake_lk_client = MagicMock()
        fake_lk_client.egress.list_egress = AsyncMock(
            return_value=SimpleNamespace(
                items=[
                    SimpleNamespace(
                        egress_id="EG_DONE_PRE",
                        status=3,
                        error="",
                        started_at=1797963000000000000,
                        ended_at=1797963090000000000,
                        file_results=[
                            SimpleNamespace(
                                filename="recordings/host-1/mtg-1/final.mp4",
                                location="https://example.supabase.co/storage/v1/s3/video-recordings/recordings/host-1/mtg-1/final.mp4",
                                size=333444,
                                duration=90_000_000_000,
                            )
                        ],
                    )
                ]
            )
        )
        fake_lk_client.egress.stop_egress = AsyncMock()
        fake_lk_client.aclose = AsyncMock()

        with (
            patch.dict(
                os.environ,
                {
                    "LIVEKIT_URL": "wss://test.livekit.cloud",
                    "LIVEKIT_API_KEY": "lkkey",
                    "LIVEKIT_API_SECRET": "lksecret",
                },
                clear=False,
            ),
            patch("egress_service.detect_livekit_clock_offset", return_value=0),
            patch("egress_service.build_livekit_api_client", return_value=fake_lk_client),
        ):
            res = await egress_service.stop_room_egress_recording(
                db=db, user_id="host-1", room_id="room-1"
            )

        self.assertTrue(res["success"])
        self.assertTrue(res["already_stopped"])
        self.assertEqual(res["status"], "complete")
        self.assertEqual(res["recording"]["status"], "complete")
        self.assertEqual(res["recording"]["file_size_bytes"], 333444)
        self.assertEqual(res["recording"]["duration_seconds"], 90)
        fake_lk_client.egress.stop_egress.assert_not_awaited()
        fake_lk_client.aclose.assert_awaited_once()

    async def test_stop_egress_already_failed_persists_and_returns_failure_details(self):
        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {
                        "id": "room-1",
                        "meeting_id": "mtg-1",
                        "owner_id": "host-1",
                        "room_name": "t2t-room-1",
                        "status": "active",
                    }
                ],
                "meeting_egresses": [
                    {
                        "id": "eg-1",
                        "owner_id": "host-1",
                        "meeting_id": "mtg-1",
                        "room_id": "room-1",
                        "room_name": "t2t-room-1",
                        "egress_id": "EG_FAIL_PRE",
                        "status": "active",
                    }
                ],
            }
        )
        fake_lk_client = MagicMock()
        fake_lk_client.egress.list_egress = AsyncMock(
            return_value=SimpleNamespace(
                items=[
                    SimpleNamespace(
                        egress_id="EG_FAIL_PRE",
                        status=4,
                        error="S3 upload failed: 413 EntityTooLarge",
                        started_at=1797963000000000000,
                        ended_at=1797963045000000000,
                        file_results=[],
                    )
                ]
            )
        )
        fake_lk_client.egress.stop_egress = AsyncMock()
        fake_lk_client.aclose = AsyncMock()

        with (
            patch.dict(
                os.environ,
                {
                    "LIVEKIT_URL": "wss://test.livekit.cloud",
                    "LIVEKIT_API_KEY": "lkkey",
                    "LIVEKIT_API_SECRET": "lksecret",
                },
                clear=False,
            ),
            patch("egress_service.detect_livekit_clock_offset", return_value=0),
            patch("egress_service.build_livekit_api_client", return_value=fake_lk_client),
        ):
            with self.assertRaises(HTTPException) as ctx:
                await egress_service.stop_room_egress_recording(
                    db=db, user_id="host-1", room_id="room-1"
                )

        self.assertEqual(ctx.exception.status_code, 502)
        self.assertIn("413 EntityTooLarge", str(ctx.exception.detail))
        self.assertIn("EGRESS_FAILED", str(ctx.exception.detail))
        self.assertEqual(db.store["meeting_egresses"][0]["status"], "failed")
        self.assertEqual(
            db.store["meeting_egresses"][0]["error_message"],
            "S3 upload failed: 413 EntityTooLarge",
        )
        fake_lk_client.egress.stop_egress.assert_not_awaited()
        fake_lk_client.aclose.assert_awaited_once()

    async def test_stop_egress_412_race_to_complete_syncs_and_succeeds(self):
        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {
                        "id": "room-1",
                        "meeting_id": "mtg-1",
                        "owner_id": "host-1",
                        "room_name": "t2t-room-1",
                        "status": "active",
                    }
                ],
                "meeting_egresses": [
                    {
                        "id": "eg-1",
                        "owner_id": "host-1",
                        "meeting_id": "mtg-1",
                        "room_id": "room-1",
                        "room_name": "t2t-room-1",
                        "egress_id": "EG_RACE_OK",
                        "status": "active",
                    }
                ],
            }
        )
        fake_lk_client = MagicMock()
        # First list_egress sees EGRESS_ACTIVE; post-412 re-check sees EGRESS_COMPLETE.
        fake_lk_client.egress.list_egress = AsyncMock(
            side_effect=[
                SimpleNamespace(
                    items=[SimpleNamespace(egress_id="EG_RACE_OK", status=1, error="")]
                ),
                SimpleNamespace(
                    items=[
                        SimpleNamespace(
                            egress_id="EG_RACE_OK",
                            status=3,
                            error="",
                            started_at=1797963000000000000,
                            ended_at=1797963060000000000,
                            file_results=[
                                SimpleNamespace(
                                    filename="recordings/host-1/mtg-1/race.mp4",
                                    size=987654,
                                    duration=60_000_000_000,
                                )
                            ],
                        )
                    ]
                ),
            ]
        )
        fake_lk_client.egress.stop_egress = AsyncMock(
            side_effect=LiveKitServerError(
                "failed_precondition",
                "egress with status EGRESS_COMPLETE cannot be stopped",
                status=412,
            )
        )
        fake_lk_client.aclose = AsyncMock()

        with (
            patch.dict(
                os.environ,
                {
                    "LIVEKIT_URL": "wss://test.livekit.cloud",
                    "LIVEKIT_API_KEY": "lkkey",
                    "LIVEKIT_API_SECRET": "lksecret",
                },
                clear=False,
            ),
            patch("egress_service.detect_livekit_clock_offset", return_value=0),
            patch("egress_service.build_livekit_api_client", return_value=fake_lk_client),
        ):
            res = await egress_service.stop_room_egress_recording(
                db=db, user_id="host-1", room_id="room-1"
            )

        self.assertTrue(res["success"])
        self.assertTrue(res["already_stopped"])
        self.assertEqual(res["status"], "complete")
        self.assertEqual(res["recording"]["file_size_bytes"], 987654)
        self.assertEqual(res["recording"]["duration_seconds"], 60)
        self.assertEqual(fake_lk_client.egress.list_egress.await_count, 2)
        fake_lk_client.egress.stop_egress.assert_awaited_once()
        fake_lk_client.aclose.assert_awaited_once()

    async def test_stop_egress_412_race_to_failed_persists_error_and_raises_502(self):
        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {
                        "id": "room-1",
                        "meeting_id": "mtg-1",
                        "owner_id": "host-1",
                        "room_name": "t2t-room-1",
                        "status": "active",
                    }
                ],
                "meeting_egresses": [
                    {
                        "id": "eg-1",
                        "owner_id": "host-1",
                        "meeting_id": "mtg-1",
                        "room_id": "room-1",
                        "room_name": "t2t-room-1",
                        "egress_id": "EG_RACE_FAIL",
                        "status": "active",
                    }
                ],
            }
        )
        fake_lk_client = MagicMock()
        fake_lk_client.egress.list_egress = AsyncMock(
            side_effect=[
                SimpleNamespace(
                    items=[SimpleNamespace(egress_id="EG_RACE_FAIL", status=1, error="")]
                ),
                SimpleNamespace(
                    items=[
                        SimpleNamespace(
                            egress_id="EG_RACE_FAIL",
                            status=4,
                            error="room closed unexpectedly",
                            file_results=[],
                        )
                    ]
                ),
            ]
        )
        fake_lk_client.egress.stop_egress = AsyncMock(
            side_effect=LiveKitServerError(
                "failed_precondition",
                "egress with status EGRESS_FAILED cannot be stopped",
                status=412,
            )
        )
        fake_lk_client.aclose = AsyncMock()

        with (
            patch.dict(
                os.environ,
                {
                    "LIVEKIT_URL": "wss://test.livekit.cloud",
                    "LIVEKIT_API_KEY": "lkkey",
                    "LIVEKIT_API_SECRET": "lksecret",
                },
                clear=False,
            ),
            patch("egress_service.detect_livekit_clock_offset", return_value=0),
            patch("egress_service.build_livekit_api_client", return_value=fake_lk_client),
        ):
            with self.assertRaises(HTTPException) as ctx:
                await egress_service.stop_room_egress_recording(
                    db=db, user_id="host-1", room_id="room-1"
                )

        self.assertEqual(ctx.exception.status_code, 502)
        self.assertIn("room closed unexpectedly", str(ctx.exception.detail))
        self.assertEqual(db.store["meeting_egresses"][0]["status"], "failed")
        fake_lk_client.aclose.assert_awaited_once()

    async def test_stop_egress_when_db_already_complete_returns_idempotent_success(self):
        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {
                        "id": "room-1",
                        "meeting_id": "mtg-1",
                        "owner_id": "host-1",
                        "room_name": "t2t-room-1",
                        "status": "active",
                    }
                ],
                "meeting_egresses": [
                    {
                        "id": "eg-1",
                        "owner_id": "host-1",
                        "meeting_id": "mtg-1",
                        "room_id": "room-1",
                        "room_name": "t2t-room-1",
                        "egress_id": "EG_DB_DONE",
                        "status": "complete",
                        "file_location": "recordings/host-1/mtg-1/done.mp4",
                        "file_size_bytes": 555000,
                        "duration_seconds": 42,
                        "created_at": "2026-12-23T06:00:00Z",
                    }
                ],
            }
        )
        res = await egress_service.stop_room_egress_recording(
            db=db, user_id="host-1", room_id="room-1"
        )
        self.assertTrue(res["success"])
        self.assertTrue(res["already_stopped"])
        self.assertEqual(res["status"], "complete")
        self.assertEqual(res["recording"]["id"], "eg-1")


class TestTasksAndNotificationsAsync(unittest.IsolatedAsyncioTestCase):
    async def test_task_lifecycle_emits_notifications_and_activity(self):
        db = FakeSupabaseDB({"notification_preferences": []})

        created_task = {
            "id": "task-1",
            "title": "Finalize Q4 Deck",
            "status": "todo",
            "priority": "high",
            "due_date": "2026-12-28",
            "assignee_name": "Priya",
        }

        await tasks_service.handle_task_event_notifications(
            db=db,
            user_id="user-1",
            user_email="user@example.com",
            actor_name="Alex",
            task=created_task,
            previous_task=None,
        )

        self.assertEqual(len(db.store["task_activity"]), 1)
        self.assertEqual(db.store["task_activity"][0]["action"], "created")
        self.assertEqual(len(db.store["notifications"]), 1)
        self.assertEqual(db.store["notifications"][0]["event_type"], "task_assigned")

        updated_task = {
            **created_task,
            "assignee_name": "Maya",
            "due_date": "2026-12-30",
            "status": "completed",
        }
        await tasks_service.handle_task_event_notifications(
            db=db,
            user_id="user-1",
            user_email="user@example.com",
            actor_name="Alex",
            task=updated_task,
            previous_task=created_task,
        )

        event_types = [n["event_type"] for n in db.store["notifications"]]
        self.assertIn("task_reassigned", event_types)
        self.assertIn("deadline_changed", event_types)
        self.assertIn("task_completed", event_types)

    def test_add_task_comment_rejects_empty_and_saves_valid(self):
        db = FakeSupabaseDB()
        with self.assertRaises(HTTPException) as ctx:
            tasks_service.add_task_comment(
                db=db,
                task_id="task-1",
                user_id="user-1",
                author_name="Alex",
                content="   ",
            )
        self.assertEqual(ctx.exception.status_code, 422)

        comment = tasks_service.add_task_comment(
            db=db,
            task_id="task-1",
            user_id="user-1",
            author_name="Alex",
            content="Reviewed API latency numbers.",
        )
        self.assertEqual(comment["content"], "Reviewed API latency numbers.")
        self.assertEqual(db.store["task_activity"][0]["action"], "commented")

    async def test_due_reminders_scan_and_dedupe(self):
        today = date.today()
        overdue_day = (today - timedelta(days=2)).isoformat()
        tomorrow = (today + timedelta(days=1)).isoformat()
        soon_meeting = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()

        db = FakeSupabaseDB(
            {
                "notification_preferences": [
                    {
                        "user_id": "user-1",
                        "in_app_enabled": True,
                        "email_enabled": False,
                        "reminder_hours_before": 48,
                        "overdue_alerts_enabled": True,
                        "timezone": "UTC",
                    }
                ],
                "tasks": [
                    {
                        "id": "t-overdue",
                        "owner_id": "user-1",
                        "title": "Submit audit report",
                        "due_date": overdue_day,
                        "status": "todo",
                        "priority": "urgent",
                    },
                    {
                        "id": "t-soon",
                        "owner_id": "user-1",
                        "title": "Send slide deck",
                        "due_date": tomorrow,
                        "status": "in_progress",
                        "priority": "medium",
                    },
                ],
                "meetings": [
                    {
                        "id": "m-soon",
                        "owner_id": "user-1",
                        "title": "Architecture Sync",
                        "scheduled_at": soon_meeting,
                        "status": "scheduled",
                    }
                ],
            }
        )

        first = await notifications_service.scan_user_due_reminders(
            db=db,
            user_id="user-1",
            user_email="user@example.com",
        )
        self.assertEqual(first["overdue"], 1)
        self.assertEqual(first["approaching"], 1)
        self.assertEqual(first["meetings"], 1)
        self.assertEqual(first["created"], 3)

        # Second scan same day should be deduped cleanly via 23505 unique constraint.
        second = await notifications_service.scan_user_due_reminders(
            db=db,
            user_id="user-1",
            user_email="user@example.com",
        )
        self.assertEqual(second["created"], 0)


class TestRecordingsAndNotificationsAPI(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=backend_app.app),
            base_url="http://testserver",
        )

    async def asyncTearDown(self):
        await self.client.aclose()

    def test_postgrest_sdk_order_desc_syntax_and_rejects_ascending(self):
        client = SyncPostgrestClient("http://localhost")
        desc_req = client.from_("notifications").select("*").order("created_at", desc=True)
        asc_req = client.from_("task_comments").select("*").order("created_at", desc=False)
        self.assertEqual(desc_req.request.params.get("order"), "created_at.desc")
        self.assertEqual(asc_req.request.params.get("order"), "created_at.asc")
        with self.assertRaises(TypeError):
            client.from_("notifications").select("*").order("created_at", ascending=False)  # type: ignore[call-arg]

    async def test_recordings_requires_auth(self):
        resp = await self.client.get("/api/recordings")
        self.assertEqual(resp.status_code, 401)

        with patch("app.supabase") as mock_sb:
            mock_sb.auth.get_user.side_effect = RuntimeError("invalid jwt")
            bad = await self.client.get(
                "/api/recordings",
                headers={"Authorization": "Bearer invalid-token"},
            )
            self.assertEqual(bad.status_code, 401)

    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_recordings_empty_for_authenticated_user(self, mock_auth, mock_db):
        mock_auth.return_value = ("tok-1", "user-1", {"email": "u1@example.com"})
        mock_db.return_value = FakeSupabaseDB({"meeting_egresses": [], "meeting_recordings": []})

        resp = await self.client.get(
            "/api/recordings",
            headers={"Authorization": "Bearer tok-1"},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["egress_recordings"], [])
        self.assertEqual(body["uploaded_recordings"], [])
        self.assertEqual(body["missing_tables"], [])

    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_recordings_descending_order_and_user_isolation(self, mock_auth, mock_db):
        mock_auth.return_value = ("tok-1", "user-1", {"email": "u1@example.com"})
        mock_db.return_value = FakeSupabaseDB(
            {
                "meeting_egresses": [
                    {
                        "id": "eg-old",
                        "owner_id": "user-1",
                        "created_at": "2026-12-20T10:00:00Z",
                    },
                    {
                        "id": "eg-other-user",
                        "owner_id": "user-2",
                        "created_at": "2026-12-22T10:00:00Z",
                    },
                    {
                        "id": "eg-new",
                        "owner_id": "user-1",
                        "created_at": "2026-12-21T10:00:00Z",
                    },
                ],
                "meeting_recordings": [
                    {
                        "id": "up-old",
                        "owner_id": "user-1",
                        "created_at": "2026-12-20T09:00:00Z",
                    },
                    {
                        "id": "up-other-user",
                        "owner_id": "user-2",
                        "created_at": "2026-12-22T09:00:00Z",
                    },
                    {
                        "id": "up-new",
                        "owner_id": "user-1",
                        "created_at": "2026-12-21T09:00:00Z",
                    },
                ],
            }
        )

        resp = await self.client.get(
            "/api/recordings",
            headers={"Authorization": "Bearer tok-1"},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual([r["id"] for r in body["egress_recordings"]], ["eg-new", "eg-old"])
        self.assertEqual([r["id"] for r in body["uploaded_recordings"]], ["up-new", "up-old"])

    async def test_notifications_requires_auth(self):
        resp = await self.client.get("/api/notifications")
        self.assertEqual(resp.status_code, 401)

        with patch("app.supabase") as mock_sb:
            mock_sb.auth.get_user.side_effect = RuntimeError("invalid jwt")
            bad = await self.client.get(
                "/api/notifications",
                headers={"Authorization": "Bearer invalid-token"},
            )
            self.assertEqual(bad.status_code, 401)

    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_notifications_empty_for_authenticated_user(self, mock_auth, mock_db):
        mock_auth.return_value = ("tok-1", "user-1", {"email": "u1@example.com"})
        mock_db.return_value = FakeSupabaseDB({"notifications": []})

        resp = await self.client.get(
            "/api/notifications",
            headers={"Authorization": "Bearer tok-1"},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["notifications"], [])
        self.assertFalse(body["migration_needed"])

    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_notifications_descending_order_and_user_isolation(self, mock_auth, mock_db):
        mock_auth.return_value = ("tok-1", "user-1", {"email": "u1@example.com"})
        mock_db.return_value = FakeSupabaseDB(
            {
                "notifications": [
                    {
                        "id": "n-oldest",
                        "user_id": "user-1",
                        "title": "Old",
                        "created_at": "2026-12-19T08:00:00Z",
                    },
                    {
                        "id": "n-other",
                        "user_id": "user-2",
                        "title": "Private to user 2",
                        "created_at": "2026-12-22T12:00:00Z",
                    },
                    {
                        "id": "n-newest",
                        "user_id": "user-1",
                        "title": "Newest",
                        "created_at": "2026-12-21T15:00:00Z",
                    },
                    {
                        "id": "n-middle",
                        "user_id": "user-1",
                        "title": "Middle",
                        "created_at": "2026-12-20T11:00:00Z",
                    },
                ]
            }
        )

        resp = await self.client.get(
            "/api/notifications",
            headers={"Authorization": "Bearer tok-1"},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(
            [n["id"] for n in body["notifications"]],
            ["n-newest", "n-middle", "n-oldest"],
        )

    def test_supabase_s3_requires_force_path_style_region_and_separate_bucket(self):
        # Missing force_path_style=true for Supabase endpoint
        with patch.dict(
            os.environ,
            {
                "LIVEKIT_URL": "wss://test.livekit.cloud",
                "LIVEKIT_API_KEY": "lkkey",
                "LIVEKIT_API_SECRET": "lksecret",
                "EGRESS_STORAGE_PROVIDER": "s3",
                "EGRESS_S3_BUCKET": "video-recordings",
                "EGRESS_S3_REGION": "ap-southeast-2",
                "EGRESS_S3_ENDPOINT": "https://projref123.storage.supabase.co/storage/v1/s3",
                "EGRESS_S3_ACCESS_KEY": "SUPAS3ACCESS",
                "EGRESS_S3_SECRET": "SUPAS3SECRET",
                "EGRESS_S3_FORCE_PATH_STYLE": "false",
            },
            clear=False,
        ):
            cap = egress_service.get_egress_capability_status()
            self.assertFalse(cap["configured"])
            self.assertIn("EGRESS_S3_FORCE_PATH_STYLE=true", cap["message"])

        # Missing explicit EGRESS_S3_REGION for Supabase endpoint
        with patch.dict(
            os.environ,
            {
                "LIVEKIT_URL": "wss://test.livekit.cloud",
                "LIVEKIT_API_KEY": "lkkey",
                "LIVEKIT_API_SECRET": "lksecret",
                "EGRESS_STORAGE_PROVIDER": "s3",
                "EGRESS_S3_BUCKET": "video-recordings",
                "EGRESS_S3_REGION": "",
                "EGRESS_S3_ENDPOINT": "https://projref123.storage.supabase.co/storage/v1/s3",
                "EGRESS_S3_ACCESS_KEY": "SUPAS3ACCESS",
                "EGRESS_S3_SECRET": "SUPAS3SECRET",
                "EGRESS_S3_FORCE_PATH_STYLE": "true",
            },
            clear=False,
        ):
            cap = egress_service.get_egress_capability_status()
            self.assertFalse(cap["configured"])
            self.assertIn("EGRESS_S3_REGION", cap["message"])

        # Audio-only meeting-recordings bucket must stay isolated
        with patch.dict(
            os.environ,
            {
                "LIVEKIT_URL": "wss://test.livekit.cloud",
                "LIVEKIT_API_KEY": "lkkey",
                "LIVEKIT_API_SECRET": "lksecret",
                "EGRESS_STORAGE_PROVIDER": "s3",
                "EGRESS_S3_BUCKET": "meeting-recordings",
                "EGRESS_S3_REGION": "ap-southeast-2",
                "EGRESS_S3_ENDPOINT": "https://projref123.storage.supabase.co/storage/v1/s3",
                "EGRESS_S3_ACCESS_KEY": "SUPAS3ACCESS",
                "EGRESS_S3_SECRET": "SUPAS3SECRET",
                "EGRESS_S3_FORCE_PATH_STYLE": "true",
            },
            clear=False,
        ):
            cap = egress_service.get_egress_capability_status()
            self.assertFalse(cap["configured"])
            self.assertIn("meeting-recordings", cap["message"])

        # Partial config keeps recording disabled without leaking secrets
        with patch.dict(
            os.environ,
            {
                "LIVEKIT_URL": "wss://test.livekit.cloud",
                "LIVEKIT_API_KEY": "lkkey",
                "LIVEKIT_API_SECRET": "lksecret",
                "EGRESS_STORAGE_PROVIDER": "s3",
                "EGRESS_S3_BUCKET": "video-recordings",
                "EGRESS_S3_REGION": "ap-southeast-2",
                "EGRESS_S3_ENDPOINT": "https://projref123.storage.supabase.co/storage/v1/s3",
                "EGRESS_S3_ACCESS_KEY": "SUPAS3ACCESS_DO_NOT_LEAK",
                "EGRESS_S3_SECRET": "",
                "EGRESS_S3_FORCE_PATH_STYLE": "true",
            },
            clear=False,
        ):
            cap = egress_service.get_egress_capability_status()
            self.assertFalse(cap["configured"])
            self.assertIn("EGRESS_S3_SECRET", cap["missing_env"])
            self.assertNotIn("SUPAS3ACCESS_DO_NOT_LEAK", str(cap))


class TestMultiUserTaskAssignment(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=backend_app.app),
            base_url="http://testserver",
        )

    async def asyncTearDown(self):
        await self.client.aclose()

    async def test_notifications_route_to_assignee_and_completion_to_owner(self):
        host_uid = "11111111-1111-4111-8111-111111111111"
        member_uid = "22222222-2222-4222-8222-222222222222"
        db = FakeSupabaseDB(
            {
                "tasks": [
                    {
                        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                        "owner_id": host_uid,
                        "assigned_to": member_uid,
                        "assignee_name": "Priya",
                        "title": "Build backend API",
                        "due_date": "2026-12-30",
                        "status": "todo",
                        "priority": "high",
                    }
                ]
            }
        )
        task = db.store["tasks"][0]

        with patch("tasks_service.create_service_supabase_client", return_value=(None, None)):
            await tasks_service.handle_task_event_notifications(
                db=db,
                user_id=host_uid,
                user_email="host@example.com",
                actor_name="Host",
                task=task,
                previous_task=None,
            )

        self.assertEqual(len(db.store["notifications"]), 1)
        self.assertEqual(db.store["notifications"][0]["user_id"], member_uid)
        self.assertEqual(db.store["notifications"][0]["event_type"], "task_assigned")
        self.assertIn('Host assigned "Build backend API" to you', db.store["notifications"][0]["message"])

        completed_task = {**task, "status": "completed"}
        with patch("tasks_service.create_service_supabase_client", return_value=(None, None)):
            await tasks_service.handle_task_event_notifications(
                db=db,
                user_id=member_uid,
                user_email="priya@example.com",
                actor_name="Priya",
                task=completed_task,
                previous_task=task,
            )

        completed_notifs = [
            n for n in db.store["notifications"] if n["event_type"] == "task_completed"
        ]
        self.assertEqual(len(completed_notifs), 1)
        self.assertEqual(completed_notifs[0]["user_id"], host_uid)
        self.assertIn("marked completed by Priya", completed_notifs[0]["message"])

    async def test_due_reminders_alert_assignee_and_delegating_host(self):
        host_uid = "11111111-1111-4111-8111-111111111111"
        member_uid = "22222222-2222-4222-8222-222222222222"
        overdue_day = (date.today() - timedelta(days=1)).isoformat()
        tomorrow = (date.today() + timedelta(days=1)).isoformat()

        db = FakeSupabaseDB(
            {
                "tasks": [
                    {
                        "id": "t-delegated-overdue",
                        "owner_id": host_uid,
                        "assigned_to": member_uid,
                        "assignee_name": "Kiran",
                        "title": "Finalize architecture slides",
                        "due_date": overdue_day,
                        "status": "in_progress",
                        "priority": "high",
                    },
                    {
                        "id": "t-assigned-soon",
                        "owner_id": host_uid,
                        "assigned_to": member_uid,
                        "assignee_name": "Kiran",
                        "title": "Prepare live demo",
                        "due_date": tomorrow,
                        "status": "todo",
                        "priority": "medium",
                    },
                ]
            }
        )

        member_scan = await notifications_service.scan_user_due_reminders(
            db=db,
            user_id=member_uid,
            user_email="kiran@example.com",
        )
        self.assertEqual(member_scan["overdue"], 1)
        self.assertEqual(member_scan["approaching"], 1)

        host_scan = await notifications_service.scan_user_due_reminders(
            db=db,
            user_id=host_uid,
            user_email="host@example.com",
        )
        self.assertEqual(host_scan["overdue"], 1)
        host_notifs = [n for n in db.store["notifications"] if n["user_id"] == host_uid]
        self.assertTrue(any("Overdue team task:" in n["title"] for n in host_notifs))
        self.assertTrue(any("assigned to Kiran" in n["message"] for n in host_notifs))

    @patch("app.create_service_supabase_client")
    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_workspace_assignees_disambiguates_similar_names_and_enforces_room_auth(
        self, mock_auth, mock_user_db, mock_admin_factory
    ):
        host_uid = "11111111-1111-4111-8111-111111111111"
        rahul_a = "22222222-2222-4222-8222-222222222222"
        rahul_b = "33333333-3333-4333-8333-333333333333"
        outsider = "99999999-9999-4999-8999-999999999999"
        room_uid = "44444444-4444-4444-8444-444444444444"
        meeting_uid = "55555555-5555-4555-8555-555555555555"

        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {"id": room_uid, "host_id": host_uid, "meeting_id": meeting_uid}
                ],
                "video_room_participants": [
                    {
                        "room_id": room_uid,
                        "user_id": rahul_a,
                        "display_name": "Rahul",
                        "role": "participant",
                        "admission_status": "active",
                    },
                    {
                        "room_id": room_uid,
                        "user_id": rahul_b,
                        "display_name": "Rahul",
                        "role": "participant",
                        "admission_status": "active",
                    },
                ],
            }
        )
        fake_http = MagicMock()
        mock_user_db.return_value = db
        mock_admin_factory.return_value = (None, fake_http)
        mock_auth.return_value = (
            "tok-host",
            host_uid,
            {"email": "host@example.com", "full_name": "Host Lead"},
        )

        resp = await self.client.get(
            f"/api/workspace/assignees?room_id={room_uid}",
            headers={"Authorization": "Bearer tok-host"},
        )
        self.assertEqual(resp.status_code, 200)
        assignees = resp.json()["assignees"]
        rahuls = [a for a in assignees if a["display_name"] == "Rahul"]
        self.assertEqual(len(rahuls), 2)
        self.assertEqual({r["user_id"] for r in rahuls}, {rahul_a, rahul_b})
        self.assertTrue(all(r["has_duplicate_name"] for r in rahuls))
        self.assertNotEqual(rahuls[0]["short_id"], rahuls[1]["short_id"])
        fake_http.close.assert_called_once()

        # Outsider cannot enumerate room participants
        mock_auth.return_value = (
            "tok-outsider",
            outsider,
            {"email": "outsider@example.com", "full_name": "Outsider"},
        )
        forbidden = await self.client.get(
            f"/api/workspace/assignees?room_id={room_uid}",
            headers={"Authorization": "Bearer tok-outsider"},
        )
        self.assertEqual(forbidden.status_code, 403)

    @patch("tasks_service.create_service_supabase_client", return_value=(None, None))
    @patch("app.create_service_supabase_client")
    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_assign_task_and_assignee_status_update_flow(
        self, mock_auth, mock_user_db, mock_admin_factory, _mock_task_admin
    ):
        host_uid = "11111111-1111-4111-8111-111111111111"
        member_uid = "22222222-2222-4222-8222-222222222222"
        outsider_uid = "99999999-9999-4999-8999-999999999999"
        room_uid = "44444444-4444-4444-8444-444444444444"
        meeting_uid = "55555555-5555-4555-8555-555555555555"

        db = FakeSupabaseDB(
            {
                "video_rooms": [
                    {"id": room_uid, "host_id": host_uid, "meeting_id": meeting_uid}
                ],
                "tasks": [],
            }
        )
        mock_user_db.return_value = db
        mock_admin_factory.return_value = (None, None)

        # Host assigns task from meeting room
        mock_auth.return_value = (
            "tok-host",
            host_uid,
            {"email": "host@example.com", "full_name": "Host"},
        )
        created_resp = await self.client.post(
            "/api/tasks/assign",
            json={
                "title": "Document API endpoints",
                "description": "Include schema examples",
                "priority": "high",
                "due_date": "2026-12-28",
                "room_id": room_uid,
                "assigned_to": member_uid,
                "assignee_name": "Member Two",
            },
            headers={"Authorization": "Bearer tok-host"},
        )
        self.assertEqual(created_resp.status_code, 201)
        created_task = created_resp.json()["task"]
        task_id = created_task["id"]
        self.assertEqual(created_task["assigned_to"], member_uid)
        self.assertEqual(created_task["source_meeting_id"], meeting_uid)

        # Assigned member fetches accessible tasks and marks completed
        mock_auth.return_value = (
            "tok-member",
            member_uid,
            {"email": "member@example.com", "full_name": "Member Two"},
        )
        list_resp = await self.client.get(
            "/api/tasks/accessible",
            headers={"Authorization": "Bearer tok-member"},
        )
        self.assertEqual(list_resp.status_code, 200)
        items = list_resp.json()["tasks"]
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0]["is_assigned_to_me"])

        status_resp = await self.client.patch(
            f"/api/tasks/{task_id}/status",
            json={"status": "completed"},
            headers={"Authorization": "Bearer tok-member"},
        )
        self.assertEqual(status_resp.status_code, 200)
        self.assertEqual(status_resp.json()["task"]["status"], "completed")
        self.assertTrue(
            any(
                n["user_id"] == host_uid and n["event_type"] == "task_completed"
                for n in db.store["notifications"]
            )
        )

        # Unrelated user cannot view or update the task
        mock_auth.return_value = (
            "tok-outsider",
            outsider_uid,
            {"email": "other@example.com", "full_name": "Other"},
        )
        denied = await self.client.patch(
            f"/api/tasks/{task_id}/status",
            json={"status": "todo"},
            headers={"Authorization": "Bearer tok-outsider"},
        )
        self.assertEqual(denied.status_code, 404)

    @patch("tasks_service.create_service_supabase_client", return_value=(None, None))
    @patch("app.create_service_supabase_client")
    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_host_participant_updates_visibility_and_rejection_use_user_jwt_when_admin_db_fails(
        self, mock_auth, mock_user_db, mock_admin_factory, _mock_task_admin
    ):
        host_uid = "11111111-1111-4111-8111-111111111111"
        part1_uid = "22222222-2222-4222-8222-222222222222"
        part2_uid = "33333333-3333-4333-8333-333333333333"
        outsider_uid = "99999999-9999-4999-8999-999999999999"
        task1_uid = "aaaa1111-1111-4111-8111-111111111111"
        task2_uid = "bbbb2222-2222-4222-8222-222222222222"

        class _RlsScopedTaskDB(FakeSupabaseDB):
            def __init__(self, store, acting_uid):
                super().__init__(store)
                self.acting_uid = acting_uid
                self.captured_updates = []

            def table(self, name: str):
                builder = super().table(name)
                if name != "tasks":
                    return builder

                orig_execute = builder.execute
                acting_uid = self.acting_uid
                captured_updates = self.captured_updates

                def _rls_execute():
                    if builder._op == "update":
                        captured_updates.append(dict(builder._payload or {}))
                        builder._filters.append(("in", "id", {
                            str(r["id"])
                            for r in self.store.get("tasks", [])
                            if r.get("owner_id") == acting_uid or r.get("assigned_to") == acting_uid
                        }))
                        return orig_execute()
                    res = orig_execute()
                    if isinstance(res.data, list):
                        res.data = [
                            r for r in res.data
                            if r.get("owner_id") == acting_uid or r.get("assigned_to") == acting_uid
                        ]
                    elif isinstance(res.data, dict):
                        if res.data.get("owner_id") != acting_uid and res.data.get("assigned_to") != acting_uid:
                            res.data = None
                    return res

                builder.execute = _rls_execute
                return builder

        shared_store = {
            "tasks": [
                {
                    "id": task1_uid,
                    "owner_id": host_uid,
                    "assigned_to": part1_uid,
                    "assignee_name": "Participant One",
                    "title": "Build auth",
                    "description": "Protected description",
                    "priority": "high",
                    "status": "todo",
                    "due_date": "2026-12-28",
                    "created_at": "2026-12-24T10:00:00Z",
                },
                {
                    "id": task2_uid,
                    "owner_id": host_uid,
                    "assigned_to": part2_uid,
                    "assignee_name": "Participant Two",
                    "title": "Build UI",
                    "description": "Protected description 2",
                    "priority": "medium",
                    "status": "todo",
                    "due_date": "2026-12-29",
                    "created_at": "2026-12-24T10:01:00Z",
                },
            ]
        }

        # Admin client simulating broken/anon 42501 on tasks; endpoints must NOT depend on it.
        failing_admin_db = MagicMock()
        failing_admin_db.table.side_effect = PostgrestAPIError(
            {"code": "42501", "message": "permission denied for table tasks"}
        )
        fake_http = MagicMock()
        mock_admin_factory.return_value = (failing_admin_db, fake_http)

        # 1. Host updates task2 status cleanly
        host_db = _RlsScopedTaskDB(shared_store, host_uid)
        mock_user_db.return_value = host_db
        mock_auth.return_value = ("tok-host", host_uid, {"email": "host@example.com", "full_name": "Host"})
        host_patch = await self.client.patch(
            f"/api/tasks/{task2_uid}/status",
            json={"status": "in_progress"},
            headers={"Authorization": "Bearer tok-host"},
        )
        self.assertEqual(host_patch.status_code, 200)
        self.assertEqual(host_patch.json()["task"]["status"], "in_progress")

        # 2. Participant 1 sees only task1 and updates ONLY status + completed_at
        part1_db = _RlsScopedTaskDB(shared_store, part1_uid)
        mock_user_db.return_value = part1_db
        mock_auth.return_value = ("tok-p1", part1_uid, {"email": "p1@example.com", "full_name": "Participant One"})

        p1_list = await self.client.get("/api/tasks/accessible", headers={"Authorization": "Bearer tok-p1"})
        self.assertEqual(p1_list.status_code, 200)
        p1_tasks = p1_list.json()["tasks"]
        self.assertEqual([t["id"] for t in p1_tasks], [task1_uid])
        self.assertTrue(p1_tasks[0]["is_assigned_to_me"])

        p1_patch = await self.client.patch(
            f"/api/tasks/{task1_uid}/status",
            json={"status": "completed"},
            headers={"Authorization": "Bearer tok-p1"},
        )
        self.assertEqual(p1_patch.status_code, 200)
        self.assertEqual(p1_patch.json()["task"]["status"], "completed")
        self.assertIsNotNone(p1_patch.json()["task"]["completed_at"])
        # Confirm protected columns were never included in the update payload
        self.assertEqual(set(part1_db.captured_updates[0].keys()), {"status", "completed_at"})

        # Participant 1 cannot update Participant 2's task
        p1_cross = await self.client.patch(
            f"/api/tasks/{task2_uid}/status",
            json={"status": "completed"},
            headers={"Authorization": "Bearer tok-p1"},
        )
        self.assertEqual(p1_cross.status_code, 404)

        # 3. Participant 2 sees only task2 and can update its status
        part2_db = _RlsScopedTaskDB(shared_store, part2_uid)
        mock_user_db.return_value = part2_db
        mock_auth.return_value = ("tok-p2", part2_uid, {"email": "p2@example.com", "full_name": "Participant Two"})

        p2_list = await self.client.get("/api/tasks/accessible", headers={"Authorization": "Bearer tok-p2"})
        self.assertEqual(p2_list.status_code, 200)
        self.assertEqual([t["id"] for t in p2_list.json()["tasks"]], [task2_uid])

        p2_patch = await self.client.patch(
            f"/api/tasks/{task2_uid}/status",
            json={"status": "completed"},
            headers={"Authorization": "Bearer tok-p2"},
        )
        self.assertEqual(p2_patch.status_code, 200)

        # 4. Unassigned 3rd user sees 0 tasks and is rejected from details and status updates
        outsider_db = _RlsScopedTaskDB(shared_store, outsider_uid)
        mock_user_db.return_value = outsider_db
        mock_auth.return_value = ("tok-out", outsider_uid, {"email": "out@example.com", "full_name": "Outsider"})
        out_list = await self.client.get("/api/tasks/accessible", headers={"Authorization": "Bearer tok-out"})
        self.assertEqual(out_list.status_code, 200)
        self.assertEqual(out_list.json()["tasks"], [])
        out_patch = await self.client.patch(
            f"/api/tasks/{task1_uid}/status",
            json={"status": "todo"},
            headers={"Authorization": "Bearer tok-out"},
        )
        self.assertEqual(out_patch.status_code, 404)
        out_details = await self.client.get(
            f"/api/tasks/{task1_uid}/details",
            headers={"Authorization": "Bearer tok-out"},
        )
        self.assertEqual(out_details.status_code, 404)
        self.assertGreaterEqual(fake_http.close.call_count, 5)

    @patch("app.create_service_supabase_client", return_value=(None, None))
    @patch("app._get_user_supabase_client")
    @patch("app._require_authenticated_user")
    async def test_tasks_42501_logs_safe_operation_diagnostics_without_secrets(
        self, mock_auth, mock_user_db, _mock_admin
    ):
        part_uid = "22222222-2222-4222-8222-222222222222"
        task_uid = "aaaa1111-1111-4111-8111-111111111111"
        mock_auth.return_value = ("tok-p1", part_uid, {"email": "p1@example.com", "full_name": "P1"})

        class _Update42501DB(FakeSupabaseDB):
            def table(self, name: str):
                b = super().table(name)
                if name == "tasks":
                    orig_exec = b.execute

                    def _exec():
                        if b._op == "update":
                            raise PostgrestAPIError(
                                {
                                    "code": "42501",
                                    "message": "permission denied for token eyJhbGciOiJIUzI1NiJ9.payload.sig and sb_secret_supersecret",
                                    "hint": "Verify RLS policy",
                                }
                            )
                        return orig_exec()

                    b.execute = _exec
                return b

        mock_user_db.return_value = _Update42501DB(
            {
                "tasks": [
                    {
                        "id": task_uid,
                        "owner_id": "11111111-1111-4111-8111-111111111111",
                        "assigned_to": part_uid,
                        "title": "Blocked task",
                        "status": "todo",
                    }
                ]
            }
        )

        with self.assertLogs("talk2track.tasks", level="WARNING") as logs:
            resp = await self.client.patch(
                f"/api/tasks/{task_uid}/status",
                json={"status": "in_progress"},
                headers={"Authorization": "Bearer tok-p1"},
            )

        self.assertEqual(resp.status_code, 403)
        self.assertIn("42501", resp.json()["detail"])
        self.assertIn("multi_user_task_assignment.sql", resp.json()["detail"])
        joined_logs = "\n".join(logs.output)
        self.assertIn("op=tasks.update_status", joined_logs)
        self.assertIn("client=user_jwt", joined_logs)
        self.assertIn("[REDACTED_JWT]", joined_logs)
        self.assertIn("[REDACTED_KEY]", joined_logs)
        self.assertNotIn("eyJhbGciOiJIUzI1NiJ9", joined_logs)
        self.assertNotIn("sb_secret_supersecret", joined_logs)

    def test_service_client_rejects_non_admin_keys_and_strips_sb_secret_bearer(self):
        import base64
        import json as _json
        import database

        anon_payload = base64.urlsafe_b64encode(
            _json.dumps({"role": "anon"}).encode("utf-8")
        ).decode("ascii").rstrip("=")
        fake_anon_jwt = f"eyJhbGciOiJIUzI1NiJ9.{anon_payload}.sig"

        for non_admin_key in ("sb_publishable_123", fake_anon_jwt):
            with patch.dict(
                os.environ,
                {
                    "SUPABASE_URL": "https://example.supabase.co",
                    "SUPABASE_SERVICE_ROLE_KEY": non_admin_key,
                },
                clear=False,
            ):
                c, http_c = database.create_service_supabase_client()
                self.assertIsNone(c)
                self.assertIsNone(http_c)

        with patch.dict(
            os.environ,
            {
                "SUPABASE_URL": "https://example.supabase.co",
                "SUPABASE_SERVICE_ROLE_KEY": "sb_secret_test_key_123",
            },
            clear=False,
        ):
            c, http_c = database.create_service_supabase_client()
            try:
                self.assertIsNotNone(c)
                pg_headers = {k.lower(): v for k, v in c.postgrest.headers.items()}
                sess_headers = {k.lower(): v for k, v in c.postgrest.session.headers.items()}
                self.assertNotIn("authorization", pg_headers)
                self.assertNotIn("authorization", sess_headers)
                self.assertEqual(pg_headers.get("apikey"), "sb_secret_test_key_123")
            finally:
                if http_c is not None:
                    http_c.close()


if __name__ == "__main__":
    unittest.main()
