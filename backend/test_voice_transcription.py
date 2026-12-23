import io
import unittest
import wave
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
from fastapi import HTTPException

from ai_intelligence import (
    ActionItemExtraction,
    DecisionItem,
    MeetingAnalysisOutput,
    ResolvedProviderConfig,
    RiskItem,
)
from app import app
import egress_service
from test_egress_notifications_tasks import FakeSupabaseDB
from transcription_service import (
    MAX_AUDIO_UPLOAD_BYTES,
    AudioTranscriptionResult,
    AudioValidationError,
    TranscriptSegment,
    TranscriptionExecutionError,
    extract_audio_from_mp4,
    format_segments_as_transcript,
    normalize_and_validate_audio,
)


def _make_wav_bytes() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(bytes(1600))
    return buf.getvalue()


class VoiceTranscriptionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(
            transport=self.transport, base_url="http://testserver"
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()

    async def test_voice_status_exposes_limits_without_secrets(self) -> None:
        resp = await self.client.get("/api/voice/status")
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertIn("supported_extensions", body)
        self.assertIn(".mp3", body["supported_extensions"])
        self.assertIn(".wav", body["supported_extensions"])
        self.assertIn(".webm", body["supported_extensions"])
        self.assertEqual(body["max_file_size_bytes"], MAX_AUDIO_UPLOAD_BYTES)
        self.assertNotIn("api_key", body)

    async def test_transcribe_requires_authentication(self) -> None:
        resp = await self.client.post(
            "/api/voice/transcribe",
            data={"meeting_id": "m1", "language": "en-US"},
            files={"file": ("clip.wav", _make_wav_bytes(), "audio/wav")},
        )
        self.assertEqual(resp.status_code, 401)

    @patch("app.verify_meeting_ownership", new_callable=AsyncMock)
    @patch("app._require_authenticated_user")
    async def test_transcribe_rejects_unowned_meeting(
        self, mock_auth, mock_verify
    ) -> None:
        mock_auth.return_value = ("token", "user-1", {})
        mock_verify.side_effect = PermissionError("Meeting not found or access denied.")

        resp = await self.client.post(
            "/api/voice/transcribe",
            headers={"Authorization": "Bearer fake-token"},
            data={"meeting_id": "other-meeting", "language": "en-US"},
            files={"file": ("clip.wav", _make_wav_bytes(), "audio/wav")},
        )
        self.assertEqual(resp.status_code, 403)

    @patch("app.verify_meeting_ownership", new_callable=AsyncMock)
    @patch("app._require_authenticated_user")
    async def test_transcribe_rejects_unsupported_format(
        self, mock_auth, mock_verify
    ) -> None:
        mock_auth.return_value = ("token", "user-1", {})
        mock_verify.return_value = {"id": "m1", "title": "Weekly Sync"}

        resp = await self.client.post(
            "/api/voice/transcribe",
            headers={"Authorization": "Bearer fake-token"},
            data={"meeting_id": "m1", "language": "en-US"},
            files={"file": ("notes.exe", b"MZ...", "application/octet-stream")},
        )
        self.assertEqual(resp.status_code, 415)

    @patch("app.verify_meeting_ownership", new_callable=AsyncMock)
    @patch("app._require_authenticated_user")
    async def test_transcribe_rejects_empty_audio(self, mock_auth, mock_verify) -> None:
        mock_auth.return_value = ("token", "user-1", {})
        mock_verify.return_value = {"id": "m1", "title": "Weekly Sync"}

        resp = await self.client.post(
            "/api/voice/transcribe",
            headers={"Authorization": "Bearer fake-token"},
            data={"meeting_id": "m1", "language": "en-US"},
            files={"file": ("empty.wav", b"", "audio/wav")},
        )
        self.assertEqual(resp.status_code, 422)

    def test_validate_audio_rejects_oversized_file(self) -> None:
        with self.assertRaises(AudioValidationError) as ctx:
            normalize_and_validate_audio(
                filename="long-meeting.mp3",
                content_type="audio/mpeg",
                size_bytes=MAX_AUDIO_UPLOAD_BYTES + 1,
            )
        self.assertEqual(ctx.exception.status_code, 413)

    @patch("app.get_transcription_provider")
    @patch("app.verify_meeting_ownership", new_callable=AsyncMock)
    @patch("app._require_authenticated_user")
    async def test_transcribe_handles_provider_failure(
        self, mock_auth, mock_verify, mock_get_provider
    ) -> None:
        mock_auth.return_value = ("token", "user-1", {})
        mock_verify.return_value = {"id": "m1", "title": "Weekly Sync"}
        fake_provider = AsyncMock()
        fake_provider.transcribe_audio.side_effect = TranscriptionExecutionError(
            "Gemini API returned HTTP 503"
        )
        mock_get_provider.return_value = fake_provider

        resp = await self.client.post(
            "/api/voice/transcribe",
            headers={"Authorization": "Bearer fake-token"},
            data={"meeting_id": "m1", "language": "en-US"},
            files={"file": ("clip.wav", _make_wav_bytes(), "audio/wav")},
        )
        self.assertEqual(resp.status_code, 502)

    @patch("app.get_transcription_provider")
    @patch("app.verify_meeting_ownership", new_callable=AsyncMock)
    @patch("app._require_authenticated_user")
    async def test_transcribe_success_returns_structured_segments(
        self, mock_auth, mock_verify, mock_get_provider
    ) -> None:
        mock_auth.return_value = ("token", "user-1", {})
        mock_verify.return_value = {"id": "m1", "title": "Sprint Review"}

        fake_provider = AsyncMock()
        fake_provider.transcribe_audio.return_value = AudioTranscriptionResult(
            provider="gemini",
            model="gemini-3.5-flash-lite",
            language="en-US",
            full_text="[00:00] Speaker 1: We will ship on Friday.",
            word_count=7,
            speaker_identification_supported=True,
            segments=[
                TranscriptSegment(
                    start_time="00:00",
                    end_time="00:05",
                    speaker="Speaker 1",
                    text="We will ship on Friday.",
                )
            ],
        )
        mock_get_provider.return_value = fake_provider

        resp = await self.client.post(
            "/api/voice/transcribe",
            headers={"Authorization": "Bearer fake-token"},
            data={"meeting_id": "m1", "language": "en-US"},
            files={"file": ("clip.wav", _make_wav_bytes(), "audio/wav")},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["provider"], "gemini")
        self.assertEqual(body["word_count"], 7)
        self.assertTrue(body["speaker_identification_supported"])
        self.assertEqual(len(body["segments"]), 1)
        self.assertEqual(body["segments"][0]["speaker"], "Speaker 1")

    def test_meeting_analysis_output_backward_compatibility(self) -> None:
        minimal = MeetingAnalysisOutput(summary="Short factual summary.")
        self.assertEqual(minimal.topics, [])
        self.assertEqual(minimal.follow_up_recommendations, [])

    def test_format_segments_as_transcript_preserves_timestamps_and_speakers(self) -> None:
        formatted = format_segments_as_transcript(
            [
                TranscriptSegment(
                    start_time="00:01",
                    end_time="00:08",
                    speaker="Speaker 1",
                    text="Welcome everyone to the demo.",
                ),
                TranscriptSegment(
                    start_time="00:09",
                    end_time=None,
                    speaker=None,
                    text="Let us review the metrics.",
                ),
            ]
        )
        self.assertEqual(
            formatted,
            "[00:01–00:08] Speaker 1: Welcome everyone to the demo.\n[00:09] Let us review the metrics.",
        )

    async def test_extract_audio_from_mp4_validation_and_missing_stream(self) -> None:
        with self.assertRaises(AudioValidationError):
            await extract_audio_from_mp4(b"")

        fake_proc = MagicMock()
        fake_proc.returncode = 1
        fake_proc.communicate = AsyncMock(
            return_value=(b"", b"Output file #0 does not contain any stream")
        )
        with (
            patch("transcription_service.resolve_ffmpeg_binary", return_value="ffmpeg"),
            patch(
                "transcription_service.asyncio.create_subprocess_exec",
                AsyncMock(return_value=fake_proc),
            ),
        ):
            with self.assertRaises(AudioValidationError) as ctx:
                await extract_audio_from_mp4(b"fake-mp4-bytes")
            self.assertEqual(ctx.exception.status_code, 422)

    async def test_transcribe_egress_requires_auth_and_blocks_incomplete_or_unowned(self) -> None:
        unauth = await self.client.post("/api/recordings/eg-1/transcribe")
        self.assertEqual(unauth.status_code, 401)

        db_incomplete = FakeSupabaseDB(
            {
                "meeting_egresses": [
                    {
                        "id": "eg-1",
                        "owner_id": "user-1",
                        "meeting_id": "m1",
                        "status": "ending",
                        "file_location": "recordings/u1/m1/vid.mp4",
                    }
                ]
            }
        )
        with (
            patch(
                "app._require_authenticated_user",
                return_value=("tok-1", "user-1", {}),
            ),
            patch("app._get_user_supabase_client", return_value=db_incomplete),
        ):
            resp_inc = await self.client.post(
                "/api/recordings/eg-1/transcribe",
                headers={"Authorization": "Bearer tok-1"},
            )
            self.assertEqual(resp_inc.status_code, 409)

        with (
            patch(
                "app._require_authenticated_user",
                return_value=("tok-1", "user-1", {}),
            ),
            patch("app._get_user_supabase_client", return_value=FakeSupabaseDB({})),
            patch(
                "app.download_egress_mp4_bytes",
                AsyncMock(
                    return_value=(
                        {
                            "id": "eg-1",
                            "egress_id": "EG_1",
                            "meeting_id": "other-meeting",
                            "file_location": "recordings/u1/m1/vid.mp4",
                        },
                        b"mp4-bytes",
                    )
                ),
            ),
            patch(
                "app.verify_meeting_ownership",
                AsyncMock(side_effect=PermissionError("Meeting not found or access denied.")),
            ),
        ):
            resp_forbidden = await self.client.post(
                "/api/recordings/eg-1/transcribe",
                headers={"Authorization": "Bearer tok-1"},
            )
            self.assertEqual(resp_forbidden.status_code, 403)

    async def test_transcribe_egress_silent_recording_skips_empty_db_insert(self) -> None:
        db = FakeSupabaseDB({})
        fake_provider = AsyncMock()
        fake_provider.transcribe_audio.return_value = AudioTranscriptionResult(
            provider="gemini",
            model="gemini-3.5-flash-lite",
            language="en-US",
            full_text="",
            word_count=0,
            speaker_identification_supported=False,
            segments=[],
        )
        with (
            patch("app._require_authenticated_user", return_value=("tok-1", "user-1", {})),
            patch("app._get_user_supabase_client", return_value=db),
            patch(
                "app.download_egress_mp4_bytes",
                AsyncMock(
                    return_value=(
                        {
                            "id": "eg-silent",
                            "egress_id": "EG_SILENT",
                            "meeting_id": "m1",
                            "file_location": "recordings/u1/m1/silent.mp4",
                        },
                        b"mp4-bytes",
                    )
                ),
            ),
            patch(
                "app.verify_meeting_ownership",
                AsyncMock(return_value={"id": "m1", "project_id": "p1", "title": "Silent"}),
            ),
            patch(
                "app.extract_audio_from_mp4",
                AsyncMock(return_value=(b"mp3-bytes", "audio/mpeg")),
            ),
            patch("app.get_transcription_provider", return_value=fake_provider),
        ):
            resp = await self.client.post(
                "/api/recordings/eg-silent/transcribe",
                headers={"Authorization": "Bearer tok-1"},
            )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["is_silent"])
        self.assertEqual(body["word_count"], 0)
        self.assertIsNone(body["transcript_record"])
        self.assertEqual(db.store.get("meeting_transcripts", []), [])

    async def test_transcribe_egress_full_pipeline_persists_transcript_insight_and_actions(
        self,
    ) -> None:
        db = FakeSupabaseDB({})
        fake_provider = AsyncMock()
        fake_provider.transcribe_audio.return_value = AudioTranscriptionResult(
            provider="gemini",
            model="gemini-3.5-flash-lite",
            language="en-US",
            full_text="We decided to launch on Friday. Alex will update the release notes.",
            word_count=12,
            speaker_identification_supported=True,
            segments=[
                TranscriptSegment(
                    start_time="00:02",
                    end_time="00:09",
                    speaker="Speaker 1",
                    text="We decided to launch on Friday.",
                ),
                TranscriptSegment(
                    start_time="00:10",
                    end_time="00:16",
                    speaker="Speaker 2",
                    text="Alex will update the release notes.",
                ),
            ],
        )
        fake_analysis = MeetingAnalysisOutput(
            summary="Team agreed to launch Friday with updated release notes.",
            detailed_summary="Participants aligned on launching Friday and updating release notes.",
            topics=["Launch Readiness"],
            key_points=["Launch scheduled for Friday"],
            decisions=[DecisionItem(decision="Launch on Friday", owner="Speaker 1")],
            action_items=[
                ActionItemExtraction(
                    title="Update release notes",
                    description="Prepare release notes prior to Friday launch.",
                    suggested_owner="Alex",
                    priority="high",
                    due_date=None,
                )
            ],
            unresolved_questions=[],
            risks=[RiskItem(risk="Tight timeline", kind="risk", severity="medium")],
            follow_up_recommendations=["Confirm release checklist before launch"],
        )

        with (
            patch("app._require_authenticated_user", return_value=("tok-1", "user-1", {})),
            patch("app._get_user_supabase_client", return_value=db),
            patch(
                "app.download_egress_mp4_bytes",
                AsyncMock(
                    return_value=(
                        {
                            "id": "eg-sjcks",
                            "egress_id": "EG_SJCKS",
                            "meeting_id": "m-sjcks",
                            "file_location": "recordings/u1/m-sjcks/sjcks.mp4",
                        },
                        b"mp4-bytes",
                    )
                ),
            ),
            patch(
                "app.verify_meeting_ownership",
                AsyncMock(
                    return_value={
                        "id": "m-sjcks",
                        "project_id": "p1",
                        "title": "sjcks",
                        "scheduled_at": "2026-12-22T19:00:00Z",
                    }
                ),
            ),
            patch(
                "app.extract_audio_from_mp4",
                AsyncMock(return_value=(b"mp3-bytes", "audio/mpeg")),
            ),
            patch("app.get_transcription_provider", return_value=fake_provider),
            patch(
                "app.analyze_meeting_transcript",
                AsyncMock(
                    return_value=(
                        fake_analysis,
                        ResolvedProviderConfig(
                            provider="gemini",
                            model="gemini-3.5-flash-lite",
                            api_key="test-key",
                        ),
                    )
                ),
            ),
        ):
            resp = await self.client.post(
                "/api/recordings/eg-sjcks/transcribe",
                headers={"Authorization": "Bearer tok-1"},
                json={"language": "en-US", "auto_analyze": True},
            )

        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertFalse(body["is_silent"])
        self.assertGreater(body["word_count"], 5)
        self.assertTrue(body["speaker_identification_supported"])
        self.assertEqual(len(body["segments"]), 2)
        self.assertEqual(len(db.store["meeting_transcripts"]), 1)
        self.assertEqual(
            db.store["meeting_transcripts"][0]["source_type"], "upload"
        )
        self.assertEqual(len(db.store["meeting_insights"]), 1)
        self.assertEqual(
            db.store["meeting_insights"][0]["transcript_id"],
            db.store["meeting_transcripts"][0]["id"],
        )
        self.assertEqual(len(db.store["meeting_action_items"]), 1)
        self.assertEqual(
            db.store["meeting_action_items"][0]["title"], "Update release notes"
        )


if __name__ == "__main__":
    unittest.main()
