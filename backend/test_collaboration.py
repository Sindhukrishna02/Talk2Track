import json
import os
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from fastapi import HTTPException

import ai_intelligence
import collaboration_service


class _FakeCollabQuery:
    def __init__(self, table: str, store: dict, rpcs: dict):
        self.table = table
        self.store = store
        self.rpcs = rpcs
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []
        self._single = False

    def select(self, *_args):
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def eq(self, col: str, val: object):
        self._filters.append(("eq", col, val))
        return self

    def order(
        self,
        column: str,
        *,
        desc: bool = False,
        nullsfirst: bool | None = None,
        foreign_table: str | None = None,
    ):
        return self

    def limit(self, *_args, **_kwargs):
        return self

    def single(self):
        self._single = True
        return self

    def _matches(self, row: dict) -> bool:
        return all(row.get(col) == val for _, col, val in self._filters)

    def execute(self):
        rows = self.store.setdefault(self.table, [])
        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted = []
            for item in items:
                rec = {"id": f"{self.table}-{len(rows) + 1}", **item}
                rows.append(rec)
                inserted.append(rec)
            return SimpleNamespace(data=inserted[0] if self._single else inserted)
        if self._op == "update":
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(self._payload)
                    updated.append(row)
            return SimpleNamespace(data=updated[0] if self._single and updated else updated)
        matched = [r for r in rows if self._matches(r)]
        if self._single:
            return SimpleNamespace(data=matched[0] if matched else None)
        return SimpleNamespace(data=matched)


class _FakeCollabDB:
    def __init__(self, store: dict | None = None, rpcs: dict | None = None):
        self.store = store or {}
        self.rpcs = rpcs or {}

    def table(self, name: str):
        return _FakeCollabQuery(name, self.store, self.rpcs)

    def rpc(self, name: str, params: dict):
        res = self.rpcs.get(name)
        if callable(res):
            res = res(params)
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=res))


class TestCollaborationSync(unittest.TestCase):
    def test_meeting_collaboration_sql_migration_safety_invariants(self):
        sql_path = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "supabase",
            "meeting_collaboration.sql",
        )
        with open(sql_path, "r", encoding="utf-8") as fh:
            sql_text = fh.read()
        lowered = sql_text.lower()

        # Must not use unassigned record v_part in RPCs
        self.assertNotIn("v_part record", lowered)
        self.assertIn("v_admission_status text", lowered)

        # Must enforce whiteboard security helper on insert and update RLS policies
        self.assertIn("create or replace function public.can_edit_meeting_whiteboard", lowered)
        self.assertIn("public.can_edit_meeting_whiteboard(meeting_id, room_id, owner_id)", lowered)
        self.assertIn(
            "coalesce(v_room.collaboration_settings->>'whiteboard_permission', 'all')",
            lowered,
        )
        self.assertIn("v_wb_perm <> 'host_only'", lowered)

        # Must remain additive/non-destructive
        self.assertNotIn("drop table", lowered)
        self.assertNotIn("truncate", lowered)
        self.assertNotIn("drop column", lowered)

    def test_room_lock_blocks_new_non_host_joiners_and_allows_host(self):
        db = _FakeCollabDB(
            rpcs={
                "check_video_room_lock": lambda p: {
                    "found": True,
                    "locked_for_user": p["p_invite_code"] == "inv-locked",
                }
            }
        )
        with self.assertRaises(HTTPException) as ctx:
            collaboration_service.check_room_lock_before_join(
                db=db, invite_code="inv-locked", user_id="guest-1"
            )
        self.assertEqual(ctx.exception.status_code, 423)

        # Direct unlocked check succeeds cleanly
        db_open = _FakeCollabDB(
            rpcs={"check_video_room_lock": {"found": True, "locked_for_user": False}}
        )
        collaboration_service.check_room_lock_before_join(
            db=db_open, invite_code="inv-open", user_id="guest-1"
        )

    def test_whiteboard_host_only_permission_blocks_participant_saves(self):
        db = _FakeCollabDB(
            store={
                "video_rooms": [
                    {
                        "id": "r1",
                        "meeting_id": "m1",
                        "owner_id": "host-1",
                        "room_name": "rm",
                        "status": "active",
                    }
                ],
                "video_room_participants": [
                    {
                        "id": "p1",
                        "room_id": "r1",
                        "user_id": "user-2",
                        "participant_identity": "user-2",
                        "display_name": "Alex",
                        "role": "participant",
                        "admission_status": "active",
                    }
                ],
            },
            rpcs={
                "get_video_room_status_for_user": {
                    "room_id": "r1",
                    "meeting_id": "m1",
                    "room_name": "rm",
                    "is_host": False,
                    "admission_status": "active",
                    "display_name": "Alex",
                    "participant_identity": "user-2",
                },
                "get_room_collaboration_context": {
                    "room_id": "r1",
                    "owner_id": "host-1",
                    "meeting_id": "m1",
                    "is_host": False,
                    "is_locked": False,
                    "collaboration_settings": {"whiteboard_permission": "host_only"},
                },
            },
        )
        with self.assertRaises(HTTPException) as ctx:
            collaboration_service.save_whiteboard_for_room(
                db=db,
                user_id="user-2",
                room_id="r1",
                title="Board",
                elements=[],
                extracted_text="",
            )
        self.assertEqual(ctx.exception.status_code, 403)

        # Host can save and reopen board
        db_host = _FakeCollabDB(
            store=db.store,
            rpcs={
                "get_video_room_status_for_user": {
                    "room_id": "r1",
                    "meeting_id": "m1",
                    "room_name": "rm",
                    "is_host": True,
                    "admission_status": "active",
                    "display_name": "Host",
                    "participant_identity": "host-1",
                },
                "get_room_collaboration_context": {
                    "room_id": "r1",
                    "owner_id": "host-1",
                    "meeting_id": "m1",
                    "is_host": True,
                    "is_locked": False,
                    "collaboration_settings": {"whiteboard_permission": "host_only"},
                },
            },
        )
        saved = collaboration_service.save_whiteboard_for_room(
            db=db_host,
            user_id="host-1",
            room_id="r1",
            title="Architecture Board",
            elements=[{"id": "1", "kind": "sticky", "text": "Ship API v2"}],
            extracted_text="[Sticky Note] Ship API v2",
        )
        self.assertTrue(saved["success"])
        reopened = collaboration_service.load_whiteboard_for_room(
            db=db_host, user_id="host-1", room_id="r1"
        )
        self.assertEqual(reopened["whiteboard"]["title"], "Architecture Board")


class TestCollaborationAsync(unittest.IsolatedAsyncioTestCase):
    async def test_mute_all_and_permissions_enforce_host_and_mute_remote_only(self):
        db = _FakeCollabDB(
            store={
                "video_rooms": [
                    {
                        "id": "r1",
                        "meeting_id": "m1",
                        "owner_id": "host-1",
                        "room_name": "t2t-room-1",
                        "status": "active",
                    }
                ]
            }
        )
        fake_lk = MagicMock()
        fake_lk.room.list_participants = AsyncMock(
            return_value=SimpleNamespace(
                participants=[
                    SimpleNamespace(
                        identity="host-1",
                        tracks=[SimpleNamespace(sid="TR_HOST", type=1, muted=False)],
                    ),
                    SimpleNamespace(
                        identity="guest-2",
                        tracks=[SimpleNamespace(sid="TR_GUEST", type=1, muted=False)],
                    ),
                ]
            )
        )
        fake_lk.room.mute_published_track = AsyncMock()
        fake_lk.room.update_participant = AsyncMock()
        fake_lk.aclose = AsyncMock()

        # Mock TrackType.AUDIO value == 1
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
            patch("collaboration_service.detect_livekit_clock_offset", return_value=0),
            patch("collaboration_service.build_livekit_api_client", return_value=fake_lk),
            patch("collaboration_service.livekit_api.TrackType", SimpleNamespace(AUDIO=1)),
        ):
            res = await collaboration_service.mute_all_participants(
                db=db, user_id="host-1", room_id="r1"
            )
            self.assertEqual(res["muted_tracks"], 1)
            fake_lk.room.mute_published_track.assert_awaited_once()

            perm_res = await collaboration_service.set_participant_permissions(
                db=db,
                user_id="host-1",
                room_id="r1",
                participant_identity="guest-2",
                can_publish=False,
                can_publish_data=False,
            )
            self.assertFalse(perm_res["can_publish"])
            fake_lk.room.update_participant.assert_awaited_once()

            with self.assertRaises(HTTPException) as ctx:
                await collaboration_service.mute_all_participants(
                    db=db, user_id="non-host", room_id="r1"
                )
            self.assertEqual(ctx.exception.status_code, 403)

    async def test_breakout_rooms_create_join_and_close_flow(self):
        db = _FakeCollabDB(
            store={
                "video_rooms": [
                    {
                        "id": "r1",
                        "meeting_id": "m1",
                        "owner_id": "host-1",
                        "room_name": "t2t-main",
                        "status": "active",
                    }
                ]
            },
            rpcs={
                "get_video_room_status_for_user": lambda params: {
                    "room_id": "r1",
                    "meeting_id": "m1",
                    "room_name": "t2t-main",
                    "is_host": False,
                    "admission_status": "active",
                    "display_name": "Maya",
                    "participant_identity": "maya-1",
                }
            },
        )
        fake_lk = MagicMock()
        fake_lk.room.delete_room = AsyncMock()
        fake_lk.aclose = AsyncMock()

        with (
            patch.dict(
                os.environ,
                {
                    "LIVEKIT_URL": "wss://test.livekit.cloud",
                    "LIVEKIT_API_KEY": "APIkey123",
                    "LIVEKIT_API_SECRET": "secret_value_that_is_at_least_32_chars",
                },
                clear=False,
            ),
            patch("collaboration_service.detect_livekit_clock_offset", return_value=0),
            patch("collaboration_service.ensure_livekit_room_exists", new=AsyncMock()),
            patch("collaboration_service.build_livekit_api_client", return_value=fake_lk),
        ):
            created = await collaboration_service.create_room_breakouts(
                db=db,
                user_id="host-1",
                room_id="r1",
                rooms_spec=[
                    {"name": "Team A", "assigned_identities": ["maya-1"]},
                    {"name": "Team B", "assigned_identities": ["other-2"]},
                ],
            )
            self.assertEqual(len(created["breakout_rooms"]), 2)
            bo_a_id = created["breakout_rooms"][0]["id"]
            bo_b_id = created["breakout_rooms"][1]["id"]

            # Maya can join Team A
            tok_res = await collaboration_service.issue_breakout_token(
                db=db, user_id="maya-1", room_id="r1", breakout_id=bo_a_id
            )
            self.assertTrue(bool(tok_res["token"]))
            self.assertEqual(tok_res["breakout_name"], "Team A")

            # Maya cannot join Team B (not assigned and not host)
            with self.assertRaises(HTTPException) as ctx:
                await collaboration_service.issue_breakout_token(
                    db=db, user_id="maya-1", room_id="r1", breakout_id=bo_b_id
                )
            self.assertEqual(ctx.exception.status_code, 403)

            closed = await collaboration_service.close_all_breakout_rooms(
                db=db, user_id="host-1", room_id="r1"
            )
            self.assertEqual(closed["closed"], 2)
            self.assertEqual(fake_lk.room.delete_room.await_count, 2)

    async def test_whiteboard_ai_extraction_and_persistence(self):
        fake_json = json.dumps(
            {
                "important_notes": ["API deadline moved to Friday"],
                "decisions": [
                    {
                        "decision": "Adopt Supabase S3 for Egress",
                        "owner": "Priya",
                        "context": "Avoid extra storage cost",
                    }
                ],
                "action_items": [
                    {
                        "title": "Configure video-recordings bucket",
                        "description": "From whiteboard sticky note",
                        "suggested_owner": "Priya",
                        "priority": "high",
                        "due_date": "2026-12-26",
                    }
                ],
                "summary_addition": "Team decided to adopt Supabase S3 and configure the bucket.",
            }
        )
        with (
            patch.dict(
                os.environ,
                {"AI_PROVIDER": "gemini", "GEMINI_API_KEY": "fake-key"},
                clear=False,
            ),
            patch("ai_intelligence.call_gemini_json", new=AsyncMock(return_value=fake_json)),
        ):
            analysis, cfg = await ai_intelligence.analyze_whiteboard_content(
                whiteboard_text="[Sticky Note] Decision: Adopt Supabase S3",
                meeting_title="Weekly Eng",
            )
        self.assertEqual(cfg.provider, "gemini")
        self.assertEqual(len(analysis.decisions), 1)
        self.assertEqual(analysis.action_items[0].title, "Configure video-recordings bucket")

        db = _FakeCollabDB(
            store={
                "video_rooms": [
                    {
                        "id": "r1",
                        "meeting_id": "m1",
                        "owner_id": "host-1",
                        "room_name": "rm",
                    }
                ],
                "meetings": [{"id": "m1", "project_id": "p1"}],
            }
        )
        saved = collaboration_service.persist_whiteboard_ai_insights(
            db=db,
            user_id="host-1",
            room_id="r1",
            analysis=analysis,
            provider="gemini",
            model="gemini-3.5-flash-lite",
        )
        self.assertIsNotNone(saved["insight"])
        self.assertEqual(len(saved["action_items"]), 1)


if __name__ == "__main__":
    unittest.main()
