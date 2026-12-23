import assert from "node:assert/strict";
import test from "node:test";
import {
  appendUniqueTranscriptSegment,
  formatDuration,
  formatSegmentsToTranscriptText,
  getInsightSourceInfo,
  MAX_AUDIO_FILE_BYTES,
  normalizeIsoDate,
  normalizeTextFingerprint,
  parseTranscriptTextToSegments,
  pickSupportedRecorderMimeType,
  validateAudioFile,
} from "./voice";

test("validateAudioFile accepts supported formats and rejects oversized or invalid files", () => {
  assert.deepEqual(
    validateAudioFile({ name: "standup.mp3", type: "audio/mpeg", size: 2048 }),
    { valid: true, normalizedMime: "audio/mpeg" }
  );
  assert.deepEqual(
    validateAudioFile({ name: "meeting.m4a", type: "audio/x-m4a", size: 4096 }),
    { valid: true, normalizedMime: "audio/mp4" }
  );
  assert.deepEqual(
    validateAudioFile({ name: "mic.webm", type: "audio/webm", size: 1024 }),
    { valid: true, normalizedMime: "audio/webm" }
  );

  const empty = validateAudioFile({ name: "empty.wav", type: "audio/wav", size: 0 });
  assert.equal(empty.valid, false);

  const huge = validateAudioFile({
    name: "huge.wav",
    type: "audio/wav",
    size: MAX_AUDIO_FILE_BYTES + 1,
  });
  assert.equal(huge.valid, false);

  const badType = validateAudioFile({
    name: "malware.exe",
    type: "application/octet-stream",
    size: 500,
  });
  assert.equal(badType.valid, false);
});

test("appendUniqueTranscriptSegment orders chronologically and avoids duplicates", () => {
  let segments = appendUniqueTranscriptSegment([], "Hello everyone", "00:01");
  segments = appendUniqueTranscriptSegment(segments, "Hello everyone!", "00:02");
  segments = appendUniqueTranscriptSegment(segments, "Let us review the sprint", "00:06");

  assert.equal(segments.length, 2);
  const formatted = formatSegmentsToTranscriptText(segments);
  assert.equal(
    formatted,
    "[00:01] Hello everyone\n[00:06] Let us review the sprint"
  );
});

test("formatDuration, fingerprint, iso date, and recorder mime selection", () => {
  assert.equal(formatDuration(0), "00:00");
  assert.equal(formatDuration(65), "01:05");
  assert.equal(formatDuration(3661), "01:01:01");

  assert.equal(
    normalizeTextFingerprint("  Ship v1-API! "),
    normalizeTextFingerprint("ship v1 api")
  );
  assert.equal(normalizeIsoDate("2026-12-22"), "2026-12-22");
  assert.equal(normalizeIsoDate("next friday"), null);

  assert.equal(
    pickSupportedRecorderMimeType((m) => m === "audio/mp4"),
    "audio/mp4"
  );
  assert.equal(pickSupportedRecorderMimeType(() => false), "");
});

test("parseTranscriptTextToSegments and getInsightSourceInfo distinguish audio vs whiteboard", () => {
  const parsed = parseTranscriptTextToSegments(
    "[00:02–00:10] Speaker 1: Welcome to the sprint review.\n[00:12] Speaker 2: I will finalize the deployment checklist."
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].startTime, "00:02");
  assert.equal(parsed[0].endTime, "00:10");
  assert.equal(parsed[0].speaker, "Speaker 1");
  assert.equal(parsed[1].speaker, "Speaker 2");

  assert.equal(getInsightSourceInfo({ transcript_id: "tr-1", whiteboard_notes: [] }).kind, "audio");
  assert.equal(getInsightSourceInfo({ transcript_id: null, whiteboard_notes: ["Hi"] }).kind, "whiteboard");
  assert.equal(getInsightSourceInfo({ transcript_id: "tr-1", whiteboard_notes: ["Hi"] }).kind, "combined");
});
