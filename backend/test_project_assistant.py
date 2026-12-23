import json
import os
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app as backend_app
import project_assistant
from ai_intelligence import ResolvedProviderConfig


def _mock_postgrest_by_table(tables: dict[str, list[dict]]):
    async def _fetcher(
        _client,
        _supabase_url: str,
        _supabase_key: str,
        _access_token: str,
        table: str,
        params: dict[str, str],
    ) -> list[dict]:
        rows = list(tables.get(table, []))
        owner_filter = params.get("owner_id")
        if owner_filter and owner_filter.startswith("eq."):
            expected_owner = owner_filter[3:]
            rows = [
                r
                for r in rows
                if r.get("owner_id") is None or str(r.get("owner_id")) == expected_owner
            ]
        id_filter = params.get("id")
        if id_filter and id_filter.startswith("eq."):
            expected_id = id_filter[3:]
            rows = [r for r in rows if str(r.get("id")) == expected_id]
        elif id_filter and id_filter.startswith("in.(") and id_filter.endswith(")"):
            wanted = {x.strip() for x in id_filter[4:-1].split(",") if x.strip()}
            rows = [r for r in rows if str(r.get("id")) in wanted]
        proj_filter = params.get("project_id")
        if proj_filter and proj_filter.startswith("eq."):
            expected_proj = proj_filter[3:]
            rows = [r for r in rows if str(r.get("project_id")) == expected_proj]
        return rows

    return _fetcher


class ProjectAssistantTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.cfg = ResolvedProviderConfig(
            provider="gemini",
            model="gemini-3.5-flash-lite",
            api_key="test-gemini-key",
        )
        self.tables = {
            "projects": [
                {
                    "id": "proj-1",
                    "owner_id": "user-1",
                    "name": "mini project",
                    "description": "Talk2Track core milestone",
                    "status": "active",
                    "created_at": "2026-12-01T10:00:00Z",
                },
                {
                    "id": "proj-2",
                    "owner_id": "user-1",
                    "name": "Other Secret Project",
                    "description": "Unrelated roadmap",
                    "status": "active",
                    "created_at": "2026-12-02T10:00:00Z",
                },
            ],
            "meetings": [
                {
                    "id": "mtg-future",
                    "owner_id": "user-1",
                    "project_id": "proj-1",
                    "title": "Future Followup",
                    "description": "Upcoming check-in",
                    "scheduled_at": "2099-01-01T10:00:00Z",
                    "duration_minutes": 30,
                    "status": "scheduled",
                    "created_at": "2026-12-23T09:00:00Z",
                },
                {
                    "id": "mtg-1",
                    "owner_id": "user-1",
                    "project_id": "proj-1",
                    "title": "mini project",
                    "description": "Sprint planning and demo alignment",
                    "scheduled_at": "2026-12-22T14:00:00Z",
                    "duration_minutes": 45,
                    "status": "completed",
                    "created_at": "2026-12-22T14:00:00Z",
                },
                {
                    "id": "mtg-2",
                    "owner_id": "user-1",
                    "project_id": "proj-2",
                    "title": "Project 2 Kickoff",
                    "description": "Should never leak into proj-1",
                    "scheduled_at": "2026-12-21T10:00:00Z",
                    "duration_minutes": 30,
                    "status": "completed",
                    "created_at": "2026-12-21T10:00:00Z",
                },
            ],
            "meeting_transcripts": [
                {
                    "id": "tr-1",
                    "owner_id": "user-1",
                    "meeting_id": "mtg-1",
                    "project_id": None,  # Tests project scoping fallback via meeting_id
                    "source_type": "upload",
                    "file_name": "mini-project.mp4",
                    "word_count": 276,
                    "content": (
                        "[00:00:05] Opening check-in on mini project deliverables.\n"
                        + ("General discussion filler line.\n" * 60)
                        + "[00:12:40] We agreed that the project demo will run live on Friday using Supabase S3."
                    ),
                    "created_at": "2026-12-22T14:50:00Z",
                },
                {
                    "id": "tr-2",
                    "owner_id": "user-1",
                    "meeting_id": "mtg-2",
                    "project_id": "proj-2",
                    "source_type": "upload",
                    "file_name": "proj2.mp3",
                    "word_count": 50,
                    "content": "Confidential Project 2 notes.",
                    "created_at": "2026-12-21T10:40:00Z",
                },
            ],
            "meeting_insights": [
                {
                    "id": "ins-1",
                    "owner_id": "user-1",
                    "meeting_id": "mtg-1",
                    "project_id": None,  # Linked through mtg-1
                    "transcript_id": "tr-1",
                    "summary": "Team aligned on finishing the mini project demo pipeline.",
                    "detailed_summary": "Detailed review of MP4 transcription and Friday live demo readiness.",
                    "topics": ["Live Demo", "Transcription"],
                    "key_points": [
                        "276-word transcript verified",
                        "Friday demo uses Supabase S3",
                    ],
                    "decisions": [
                        {
                            "decision": "Run the project demo live on Friday using Supabase S3.",
                            "owner": "Priya",
                        }
                    ],
                    "questions": ["Should we pre-record a backup clip?"],
                    "risks": [{"risk": "50 MB free storage cap", "severity": "medium"}],
                    "follow_up_recommendations": ["Verify rehearsal 24h earlier"],
                    "whiteboard_notes": ["Demo Checklist: Auth + Video + Transcript"],
                    "provider": "gemini",
                    "model": "gemini-3.5-flash-lite",
                    "created_at": "2026-12-22T15:00:00Z",
                },
                {
                    "id": "ins-2",
                    "owner_id": "user-1",
                    "meeting_id": "mtg-2",
                    "project_id": "proj-2",
                    "summary": "Project 2 secret summary.",
                    "decisions": [{"decision": "Secret Proj2 Decision"}],
                    "created_at": "2026-12-21T11:00:00Z",
                },
            ],
            "meeting_action_items": [
                {
                    "id": "ai-1",
                    "owner_id": "user-1",
                    "insight_id": "ins-1",
                    "meeting_id": "mtg-1",
                    "project_id": "proj-1",
                    "title": "Prepare demo slides",
                    "description": "Finalize 5 slides",
                    "suggested_owner": "Priya",
                    "priority": "high",
                    "due_date": "2099-05-10",
                    "status": "approved",
                    "task_id": "task-1",
                },
                {
                    "id": "ai-2",
                    "owner_id": "user-1",
                    "insight_id": "ins-1",
                    "meeting_id": "mtg-1",
                    "project_id": "proj-1",
                    "title": "Record fallback clip",
                    "description": "Pending approval",
                    "suggested_owner": "Ganesh",
                    "priority": "medium",
                    "due_date": None,
                    "status": "pending",
                    "task_id": None,
                },
            ],
            "tasks": [
                {
                    "id": "task-1",
                    "owner_id": "user-1",
                    "project_id": "proj-1",
                    "source_meeting_id": "mtg-1",
                    "title": "Prepare demo slides",
                    "description": "Approved from mini project meeting",
                    "assigned_to": "11111111-1111-1111-1111-111111111111",
                    "assignee_name": "Priya Sharma",
                    "priority": "high",
                    "status": "in_progress",
                    "due_date": "2099-05-10",
                    "completed_at": None,
                    "created_at": "2026-12-22T15:05:00Z",
                },
                {
                    "id": "task-2",
                    "owner_id": "user-1",
                    "project_id": "proj-1",
                    "source_meeting_id": "mtg-1",
                    "title": "Fix overdue migration check",
                    "description": "Left incomplete",
                    "assigned_to": None,
                    "assignee_name": None,
                    "priority": "urgent",
                    "status": "todo",
                    "due_date": "2020-01-15",
                    "completed_at": None,
                    "created_at": "2026-12-20T10:00:00Z",
                },
                {
                    "id": "task-3",
                    "owner_id": "user-1",
                    "project_id": "proj-2",
                    "title": "Project 2 task",
                    "description": "Must not leak",
                    "assigned_to": "Alex",
                    "priority": "low",
                    "status": "todo",
                    "due_date": "2099-06-01",
                    "created_at": "2026-12-21T10:00:00Z",
                },
            ],
            "video_rooms": [
                {
                    "id": "vr-1",
                    "owner_id": "user-1",
                    "meeting_id": "mtg-1",
                    "room_name": "t2t-mini",
                    "status": "ended",
                }
            ],
            "video_room_participants": [
                {
                    "id": "vp-1",
                    "room_id": "vr-1",
                    "user_id": "user-1",
                    "display_name": "Ganesh",
                    "role": "host",
                    "admission_status": "active",
                },
                {
                    "id": "vp-2",
                    "room_id": "vr-1",
                    "user_id": "11111111-1111-1111-1111-111111111111",
                    "display_name": "Priya Sharma",
                    "role": "participant",
                    "admission_status": "active",
                },
                {
                    "id": "vp-3",
                    "room_id": "vr-1",
                    "user_id": "22222222-2222-2222-2222-222222222222",
                    "display_name": "Rejected User",
                    "role": "participant",
                    "admission_status": "rejected",
                },
            ],
            "meeting_whiteboards": [
                {
                    "id": "wb-1",
                    "owner_id": "user-1",
                    "meeting_id": "mtg-1",
                    "room_id": "vr-1",
                    "title": "Mini Project Board",
                    "extracted_text": "Architecture diagram & Friday demo plan",
                }
            ],
            "profiles": [
                {
                    "id": "user-1",
                    "full_name": "Ganesh",
                    "email": "ganesh@example.com",
                }
            ],
        }

    async def test_historical_meeting_retrieval_and_task_context_passed_to_gemini(self):
        captured_prompts: list[str] = []

        async def _fake_gemini(_cfg, *, system_prompt: str, user_prompt: str, **_kwargs):
            captured_prompts.append(user_prompt)
            return json.dumps(
                {
                    "answer": "**Verified Facts**\n- In `mini project` (2026-12-22), the team decided to run the project demo live on Friday.",
                    "referenced_sources": [
                        {
                            "type": "meeting",
                            "id": "mtg-1",
                            "title": "mini project",
                            "subtitle": "2026-12-22",
                        },
                        {
                            "type": "transcript",
                            "id": "tr-1",
                            "title": "mini-project.mp4",
                            "subtitle": "276 words",
                        },
                        {
                            "type": "meeting",
                            "id": "hallucinated-id",
                            "title": "Invented Meeting",
                            "subtitle": "Fake date",
                        },
                    ],
                }
            )

        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("project_assistant.resolve_ai_provider", return_value=self.cfg),
            patch(
                "project_assistant._fetch_postgrest_table",
                side_effect=_mock_postgrest_by_table(self.tables),
            ),
            patch("project_assistant.call_gemini_json", side_effect=_fake_gemini),
        ):
            res = await project_assistant.answer_workspace_question(
                access_token="jwt-1",
                user_id="user-1",
                user_email="ganesh@example.com",
                user_name="Ganesh",
                question="What did we decide about the project demo?",
                project_id="proj-1",
            )

        self.assertEqual(len(captured_prompts), 1)
        prompt = captured_prompts[0]
        ws_json = prompt.split("WORKSPACE_DATA:\n", 1)[1].split("\n\nCURRENT_USER_QUESTION:", 1)[0]
        ws = json.loads(ws_json)

        # Must pick held meeting (mtg-1), NOT empty future scheduled meeting (mtg-future)
        self.assertEqual(ws["most_recent_meeting"]["meeting_id"], "mtg-1")
        self.assertEqual(ws["most_recent_meeting"]["date"], "2026-12-22")
        self.assertEqual(
            [p["name"] for p in ws["most_recent_meeting"]["participants"]],
            ["Ganesh", "Priya Sharma"],
        )
        self.assertEqual(
            ws["most_recent_meeting"]["whiteboard"]["extracted_text"],
            "Architecture diagram & Friday demo plan",
        )

        # Transcript deep keyword excerpt retrieval includes Friday project demo line
        self.assertEqual(len(ws["relevant_transcript_excerpts"]), 1)
        self.assertIn(
            "project demo will run live on Friday",
            ws["relevant_transcript_excerpts"][0]["excerpt"],
        )

        # Task assignees, overdue, upcoming deadlines, and unassigned splits computed accurately
        by_assignee = {b["assignee"]: b for b in ws["task_work_split_by_assignee"]}
        self.assertIn("Priya Sharma", by_assignee)
        self.assertIn("Unassigned", by_assignee)
        self.assertEqual(len(ws["overdue_tasks"]), 1)
        self.assertEqual(ws["overdue_tasks"][0]["title"], "Fix overdue migration check")
        self.assertEqual(len(ws["upcoming_deadlines"]), 1)
        self.assertEqual(ws["upcoming_deadlines"][0]["title"], "Prepare demo slides")
        self.assertEqual(
            ws["upcoming_deadlines"][0]["source_meeting_title"], "mini project"
        )

        # Project isolation verified (proj-2 records absent)
        self.assertEqual([p["id"] for p in ws["projects"]], ["proj-1"])
        self.assertNotIn("Project 2", ws_json)

        # Source verification filters hallucinated entries & auto-attaches linked AI Insight link
        source_types_and_urls = [(s["type"], s["url"]) for s in res["sources"]]
        self.assertIn(("meeting", "/meetings"), source_types_and_urls)
        self.assertIn(("transcript", "/live-transcription?meetingId=mtg-1"), source_types_and_urls)
        self.assertIn(("insight", "/ai-insights?insightId=ins-1"), source_types_and_urls)
        self.assertFalse(any(s["title"] == "Invented Meeting" for s in res["sources"]))

    async def test_unowned_or_missing_project_is_rejected_with_access_error_and_403(self):
        gemini_mock = AsyncMock()
        tables_with_foreign = {
            **self.tables,
            "projects": [
                {
                    "id": "proj-1",
                    "owner_id": "user-1",
                    "name": "mini project",
                    "status": "active",
                },
                {
                    "id": "proj-foreign",
                    "owner_id": "other-user",
                    "name": "Foreign Project",
                    "status": "active",
                },
            ],
        }

        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("project_assistant.resolve_ai_provider", return_value=self.cfg),
            patch(
                "project_assistant._fetch_postgrest_table",
                side_effect=_mock_postgrest_by_table(tables_with_foreign),
            ),
            patch("project_assistant.call_gemini_json", gemini_mock),
        ):
            with self.assertRaises(project_assistant.ProjectAccessError):
                await project_assistant.answer_workspace_question(
                    access_token="jwt-1",
                    user_id="user-1",
                    user_email="ganesh@example.com",
                    user_name="Ganesh",
                    question="Summarize this project",
                    project_id="proj-foreign",
                )

            client = httpx.AsyncClient(
                transport=httpx.ASGITransport(app=backend_app.app),
                base_url="http://testserver",
            )
            try:
                with patch(
                    "app._require_authenticated_user",
                    return_value=("jwt-1", "user-1", {"email": "ganesh@example.com"}),
                ):
                    resp = await client.post(
                        "/api/assistant/chat",
                        headers={"Authorization": "Bearer jwt-1"},
                        json={
                            "question": "Summarize this project",
                            "project_id": "proj-foreign",
                        },
                    )
            finally:
                await client.aclose()

        gemini_mock.assert_not_awaited()
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(resp.json()["detail"]["code"], "project_access_denied")

    async def test_workspace_wide_all_projects_and_null_project_task_scoping(self):
        captured_prompts: list[str] = []
        tables_with_null_task = {
            **self.tables,
            "tasks": [
                *self.tables["tasks"],
                {
                    "id": "task-null-from-mtg1",
                    "owner_id": "user-1",
                    "project_id": None,
                    "source_meeting_id": "mtg-1",
                    "title": "Follow-up from mini project meeting",
                    "priority": "medium",
                    "status": "todo",
                },
                {
                    "id": "task-null-from-mtg2",
                    "owner_id": "user-1",
                    "project_id": None,
                    "source_meeting_id": "mtg-2",
                    "title": "Follow-up from Project 2 meeting",
                    "priority": "low",
                    "status": "todo",
                },
            ],
        }

        async def _capture_gemini(_cfg, *, system_prompt: str, user_prompt: str, **_kwargs):
            captured_prompts.append(user_prompt)
            return json.dumps({"answer": "Summary ok", "referenced_sources": []})

        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("project_assistant.resolve_ai_provider", return_value=self.cfg),
            patch(
                "project_assistant._fetch_postgrest_table",
                side_effect=_mock_postgrest_by_table(tables_with_null_task),
            ),
            patch("project_assistant.call_gemini_json", side_effect=_capture_gemini),
        ):
            # 1) Scoped to proj-1: includes NULL-project_id task from mtg-1, excludes mtg-2
            scoped_res = await project_assistant.answer_workspace_question(
                access_token="jwt-1",
                user_id="user-1",
                user_email="ganesh@example.com",
                user_name="Ganesh",
                question="List tasks",
                project_id="proj-1",
            )
            scoped_ws = json.loads(
                captured_prompts[0]
                .split("WORKSPACE_DATA:\n", 1)[1]
                .split("\n\nCURRENT_USER_QUESTION:", 1)[0]
            )
            scoped_titles = {t["title"] for t in scoped_ws["tasks"]}
            self.assertIn("Follow-up from mini project meeting", scoped_titles)
            self.assertNotIn("Follow-up from Project 2 meeting", scoped_titles)
            self.assertNotIn("Project 2 task", scoped_titles)
            self.assertEqual(len(scoped_res["available_projects"]), 2)

            # 2) Switching back to All Projects & Meetings (project_id=None) restores all projects
            all_res = await project_assistant.answer_workspace_question(
                access_token="jwt-1",
                user_id="user-1",
                user_email="ganesh@example.com",
                user_name="Ganesh",
                question="Summarize all projects",
                project_id=None,
            )
            all_ws = json.loads(
                captured_prompts[1]
                .split("WORKSPACE_DATA:\n", 1)[1]
                .split("\n\nCURRENT_USER_QUESTION:", 1)[0]
            )
            self.assertEqual({p["id"] for p in all_ws["projects"]}, {"proj-1", "proj-2"})
            self.assertEqual(all_res["context_summary"]["projects_count"], 2)

    async def test_empty_workspace_returns_missing_info_message_without_gemini(self):
        gemini_mock = AsyncMock()
        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("project_assistant.resolve_ai_provider", return_value=self.cfg),
            patch(
                "project_assistant._fetch_postgrest_table",
                side_effect=_mock_postgrest_by_table({}),
            ),
            patch("project_assistant.call_gemini_json", gemini_mock),
        ):
            res = await project_assistant.answer_workspace_question(
                access_token="jwt-1",
                user_id="user-1",
                user_email="ganesh@example.com",
                user_name="Ganesh",
                question="What did we decide in our last meeting?",
            )

        gemini_mock.assert_not_awaited()
        self.assertIn("couldn't find enough information", res["answer"].lower())
        self.assertEqual(res["sources"], [])

    async def test_assistant_endpoint_requires_authentication(self):
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=backend_app.app),
            base_url="http://testserver",
        )
        try:
            resp = await client.post(
                "/api/assistant/chat",
                json={"question": "What did we decide?"},
            )
        finally:
            await client.aclose()

        self.assertEqual(resp.status_code, 401)

    def test_budget_serializer_always_produces_valid_json(self):
        huge = {
            "relevant_transcript_excerpts": [
                {"id": f"t-{i}", "excerpt": "word " * 4000} for i in range(6)
            ],
            "historical_meetings": [{"id": f"m-{i}"} for i in range(25)],
            "tasks": [{"id": f"k-{i}"} for i in range(50)],
        }
        serialized = project_assistant._serialize_workspace_payload_within_budget(
            huge, max_chars=8000
        )
        parsed = json.loads(serialized)
        self.assertLessEqual(len(serialized), 8000)
        self.assertGreaterEqual(len(parsed["relevant_transcript_excerpts"]), 1)

    async def test_prompt_prevents_fabricated_deadlines_and_resolves_uuid_assignees(self):
        captured = {}
        uuid_tables = {
            "projects": self.tables["projects"][:1],
            "meetings": self.tables["meetings"][:2],
            "tasks": [
                {
                    "id": "task-uuid",
                    "owner_id": "user-1",
                    "project_id": "proj-1",
                    "source_meeting_id": "mtg-1",
                    "title": "Audit database",
                    "assigned_to": "33333333-3333-3333-3333-333333333333",
                    "assignee_name": None,
                    "priority": "medium",
                    "status": "todo",
                    "due_date": None,
                    "created_at": "2026-12-22T15:00:00Z",
                }
            ],
            "profiles": [
                *self.tables["profiles"],
                {
                    "id": "33333333-3333-3333-3333-333333333333",
                    "full_name": "Rohan Nair",
                    "email": "rohan@example.com",
                },
            ],
        }

        async def _capture_gemini(_cfg, *, system_prompt: str, user_prompt: str, **_kwargs):
            captured["system"] = system_prompt
            captured["user"] = user_prompt
            return json.dumps(
                {
                    "answer": "Audit database is assigned to Rohan Nair with no deadline recorded.",
                    "referenced_sources": [
                        {"type": "task", "id": "task-uuid", "title": "Audit database"}
                    ],
                }
            )

        with (
            patch.dict(
                os.environ,
                {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_KEY": "anon"},
                clear=False,
            ),
            patch("project_assistant.resolve_ai_provider", return_value=self.cfg),
            patch(
                "project_assistant._fetch_postgrest_table",
                side_effect=_mock_postgrest_by_table(uuid_tables),
            ),
            patch("project_assistant.call_gemini_json", side_effect=_capture_gemini),
        ):
            res = await project_assistant.answer_workspace_question(
                access_token="jwt-1",
                user_id="user-1",
                user_email="ganesh@example.com",
                user_name="Ganesh",
                question="When is Audit database due?",
            )

        self.assertIn("NEVER invent, guess, or extrapolate", captured["system"])
        self.assertIn("Rohan Nair", captured["user"])
        self.assertEqual(res["sources"][0]["type"], "task")
        self.assertEqual(res["sources"][0]["url"], "/tasks")


if __name__ == "__main__":
    unittest.main()
