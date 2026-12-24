import io
import os
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
from fastapi import HTTPException
from google.genai._gaos.errors.genaierror import GenAiError

import ai_intelligence
from ai_intelligence import (
    ActionItemExtraction,
    AIProviderExecutionError,
    DecisionItem,
    DEFAULT_MODELS,
    MeetingAnalysisOutput,
    ResolvedProviderConfig,
    RiskItem,
    call_gemini_json,
)
from app import app
import egress_service
from test_egress_notifications_tasks import FakeSupabaseDB
import transcription_service
from transcription_service import (
    MAX_AUDIO_UPLOAD_BYTES,
    AudioTranscriptionResult,
    AudioValidationError,
    GeminiTranscriptionProvider,
    TranscriptSegment,
    TranscriptionExecutionError,
    TranscriptionProviderNotConfiguredError,
    extract_audio_from_mp4,
    format_segments_as_transcript,
    get_transcription_provider,
    get_voice_status,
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


class GeminiSDKAndConfigTests(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def _build_fake_genai_client(
        *,
        create_side_effect=None,
        create_return=None,
        upload_return=None,
    ):
        aclient = MagicMock()
        aclient.interactions = MagicMock()
        aclient.interactions.create = AsyncMock(
            side_effect=create_side_effect,
            return_value=create_return,
        )
        aclient.files = MagicMock()
        aclient.files.upload = AsyncMock(return_value=upload_return)
        aclient.files.get = AsyncMock(return_value=SimpleNamespace(state="ACTIVE"))
        aclient.files.delete = AsyncMock(return_value=None)

        aio_ctx = MagicMock()
        aio_ctx.__aenter__ = AsyncMock(return_value=aclient)
        aio_ctx.__aexit__ = AsyncMock(return_value=False)

        client = MagicMock()
        client.aio = aio_ctx
        return client, aclient

    def test_default_model_and_missing_configuration(self) -> None:
        self.assertEqual(DEFAULT_MODELS["gemini"], "gemini-3.5-flash-lite")

        missing_path = Path("nonexistent_backend_env_for_test.env")
        with (
            patch.object(ai_intelligence, "BACKEND_ENV_PATH", missing_path),
            patch.dict(
                os.environ,
                {
                    "AI_PROVIDER": "gemini",
                    "GEMINI_API_KEY": "",
                    "GOOGLE_API_KEY": "",
                    "GEMINI_MODEL": "",
                    "OPENAI_API_KEY": "",
                    "ANTHROPIC_API_KEY": "",
                },
                clear=False,
            ),
        ):
            status = get_voice_status()
            self.assertFalse(status["configured"])
            self.assertIsNone(status["model"])
            with self.assertRaises(TranscriptionProviderNotConfiguredError):
                get_transcription_provider()

        with (
            patch.object(ai_intelligence, "BACKEND_ENV_PATH", missing_path),
            patch.dict(
                os.environ,
                {
                    "AI_PROVIDER": "gemini",
                    "GEMINI_API_KEY": "fake-key-for-test",
                    "GEMINI_MODEL": "",
                },
                clear=False,
            ),
        ):
            status = get_voice_status()
            self.assertTrue(status["configured"])
            self.assertEqual(status["provider"], "gemini")
            self.assertEqual(status["model"], "gemini-3.5-flash-lite")

    async def test_gemini_interactions_inline_audio_transcription_success(self) -> None:
        fake_interaction = SimpleNamespace(
            status="completed",
            output_text=(
                '{"full_text": "Hello team, deploy today.", '
                '"speaker_identification_supported": true, '
                '"segments": [{"start_time": "00:00", "end_time": "00:04", '
                '"speaker": "Speaker 1", "text": "Hello team, deploy today."}]}'
            ),
            steps=[],
        )
        fake_client, fake_aclient = self._build_fake_genai_client(
            create_return=fake_interaction
        )
        provider = GeminiTranscriptionProvider(
            ResolvedProviderConfig(
                provider="gemini",
                model="models/gemini-3.5-flash-lite",
                api_key="test-key",
            )
        )

        with patch("transcription_service.create_gemini_client", return_value=fake_client):
            result = await provider.transcribe_audio(
                audio_bytes=_make_wav_bytes(),
                mime_type="audio/mp4",
                language="en-US",
                meeting_title="Release Sync",
            )

        self.assertEqual(result.provider, "gemini")
        self.assertEqual(result.model, "models/gemini-3.5-flash-lite")
        self.assertEqual(result.word_count, 4)
        self.assertTrue(result.speaker_identification_supported)
        self.assertEqual(len(result.segments), 1)
        self.assertEqual(result.segments[0].speaker, "Speaker 1")

        call_kwargs = fake_aclient.interactions.create.await_args.kwargs
        self.assertEqual(call_kwargs["model"], "gemini-3.5-flash-lite")
        self.assertEqual(call_kwargs["generation_config"], {"thinking_level": "low"})
        self.assertEqual(
            call_kwargs["response_format"],
            {"type": "text", "mime_type": "application/json"},
        )
        self.assertFalse(call_kwargs["store"])
        self.assertEqual(call_kwargs["input"][1]["type"], "audio")
        self.assertEqual(call_kwargs["input"][1]["mime_type"], "audio/m4a")
        self.assertIn("data", call_kwargs["input"][1])

    async def test_gemini_interactions_large_audio_uses_files_api_and_cleans_up(self) -> None:
        fake_uploaded = SimpleNamespace(
            uri="https://generativelanguage.googleapis.com/v1beta/files/audio123",
            name="files/audio123",
            state="ACTIVE",
        )
        fake_interaction = SimpleNamespace(
            status="completed",
            output_text='{"full_text": "Large recording OK.", "speaker_identification_supported": false, "segments": [{"start_time": "00:00", "end_time": "00:03", "speaker": null, "text": "Large recording OK."}]}',
            steps=[],
        )
        fake_client, fake_aclient = self._build_fake_genai_client(
            create_return=fake_interaction,
            upload_return=fake_uploaded,
        )
        provider = GeminiTranscriptionProvider(
            ResolvedProviderConfig(
                provider="gemini",
                model="gemini-3.5-flash-lite",
                api_key="test-key",
            )
        )

        with (
            patch.object(transcription_service, "INLINE_AUDIO_THRESHOLD_BYTES", 10),
            patch("transcription_service.create_gemini_client", return_value=fake_client),
        ):
            result = await provider.transcribe_audio(
                audio_bytes=_make_wav_bytes(),
                mime_type="audio/mpeg",
                language="en-US",
            )

        self.assertEqual(result.full_text, "Large recording OK.")
        fake_aclient.files.upload.assert_awaited_once()
        fake_aclient.files.delete.assert_awaited_once_with(name="files/audio123")
        audio_input = fake_aclient.interactions.create.await_args.kwargs["input"][1]
        self.assertEqual(audio_input["uri"], fake_uploaded.uri)
        self.assertEqual(audio_input["mime_type"], "audio/mpeg")

    async def test_gemini_interactions_api_error_404_raises_execution_error(self) -> None:
        raw_resp = httpx.Response(
            404,
            json={"error": {"message": "Model not found"}},
        )
        err = GenAiError("Model not found", raw_resp)
        fake_client, fake_aclient = self._build_fake_genai_client(create_side_effect=err)
        provider = GeminiTranscriptionProvider(
            ResolvedProviderConfig(
                provider="gemini",
                model="gemini-2.5-flash",
                api_key="test-key",
            )
        )

        with patch("transcription_service.create_gemini_client", return_value=fake_client):
            with self.assertRaises(TranscriptionExecutionError) as ctx:
                await provider.transcribe_audio(
                    audio_bytes=_make_wav_bytes(),
                    mime_type="audio/wav",
                    language="en-US",
                )

        self.assertIn("HTTP 404", str(ctx.exception))
        self.assertEqual(fake_aclient.interactions.create.await_count, 1)

    async def test_call_gemini_json_supports_steps_fallback_and_errors(self) -> None:
        step_interaction = SimpleNamespace(
            status="completed",
            output_text=None,
            steps=[
                SimpleNamespace(
                    type="model_output",
                    content=[SimpleNamespace(type="text", text='{"summary": "All good"}')],
                )
            ],
        )
        fake_client, fake_aclient = self._build_fake_genai_client(
            create_return=step_interaction
        )
        cfg = ResolvedProviderConfig(
            provider="gemini",
            model="gemini-3.5-flash-lite",
            api_key="test-key",
        )

        with patch("ai_intelligence.create_gemini_client", return_value=fake_client):
            raw = await call_gemini_json(
                cfg,
                system_prompt="Return JSON.",
                user_prompt="Summarize.",
                thinking_level="LOW",
            )

        self.assertEqual(raw, '{"summary": "All good"}')
        self.assertEqual(
            fake_aclient.interactions.create.await_args.kwargs["model"],
            "gemini-3.5-flash-lite",
        )

        raw_err_resp = httpx.Response(404, text="Not found")
        err_client, _ = self._build_fake_genai_client(
            create_side_effect=GenAiError("Model missing", raw_err_resp)
        )
        with patch("ai_intelligence.create_gemini_client", return_value=err_client):
            with self.assertRaises(AIProviderExecutionError) as ctx:
                await call_gemini_json(
                    cfg,
                    system_prompt="Return JSON.",
                    user_prompt="Summarize.",
                )
        self.assertIn("HTTP 404", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
