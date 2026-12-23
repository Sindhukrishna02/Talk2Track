export const MAX_AUDIO_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

export const SUPPORTED_AUDIO_EXTENSIONS = [
  ".mp3",
  ".wav",
  ".m4a",
  ".webm",
  ".ogg",
  ".aac",
  ".flac",
] as const;

export const ALLOWED_AUDIO_MIMES: Record<string, string> = {
  "audio/mp3": "audio/mpeg",
  "audio/mpeg": "audio/mpeg",
  "audio/mpga": "audio/mpeg",
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/m4a": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/mp4": "audio/mp4",
  "audio/webm": "audio/webm",
  "video/webm": "audio/webm",
  "audio/ogg": "audio/ogg",
  "application/ogg": "audio/ogg",
  "audio/opus": "audio/ogg",
  "audio/aac": "audio/aac",
  "audio/x-aac": "audio/aac",
  "audio/flac": "audio/flac",
  "audio/x-flac": "audio/flac",
};

export const EXTENSION_TO_MIME: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
};

export const SPEECH_LANGUAGES = [
  { code: "en-US", label: "English (US)" },
  { code: "en-GB", label: "English (UK)" },
  { code: "en-IN", label: "English (India)" },
  { code: "es-ES", label: "Spanish" },
  { code: "fr-FR", label: "French" },
  { code: "de-DE", label: "German" },
  { code: "pt-BR", label: "Portuguese (Brazil)" },
  { code: "ja-JP", label: "Japanese" },
] as const;

export type LiveTranscriptSegment = {
  id: string;
  startTime: string | null;
  endTime: string | null;
  speaker: string | null;
  text: string;
};

export type AudioValidationResult =
  | { valid: true; normalizedMime: string }
  | { valid: false; error: string };

export function validateAudioFile(file: {
  name: string;
  type: string;
  size: number;
}): AudioValidationResult {
  if (file.size <= 0) {
    return { valid: false, error: "Selected audio file is empty." };
  }

  if (file.size > MAX_AUDIO_FILE_BYTES) {
    const maxMb = MAX_AUDIO_FILE_BYTES / (1024 * 1024);
    return {
      valid: false,
      error: `Audio file exceeds the ${maxMb} MB maximum limit.`,
    };
  }

  const dotIdx = file.name.lastIndexOf(".");
  const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : "";
  const rawMime = (file.type || "").split(";")[0].trim().toLowerCase();

  if (ext && ext in EXTENSION_TO_MIME) {
    if (rawMime && rawMime !== "application/octet-stream") {
      if (!(rawMime in ALLOWED_AUDIO_MIMES)) {
        return {
          valid: false,
          error: `Unsupported audio type "${rawMime}". Supported formats: ${SUPPORTED_AUDIO_EXTENSIONS.join(", ")}.`,
        };
      }
      return { valid: true, normalizedMime: ALLOWED_AUDIO_MIMES[rawMime] };
    }
    return { valid: true, normalizedMime: EXTENSION_TO_MIME[ext] };
  }

  if (rawMime && rawMime in ALLOWED_AUDIO_MIMES) {
    return { valid: true, normalizedMime: ALLOWED_AUDIO_MIMES[rawMime] };
  }

  return {
    valid: false,
    error: `Unsupported file format "${ext || rawMime || "unknown"}". Supported formats: ${SUPPORTED_AUDIO_EXTENSIONS.join(", ")}.`,
  };
}

export function formatDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function normalizeTextFingerprint(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function appendUniqueTranscriptSegment(
  existing: LiveTranscriptSegment[],
  nextText: string,
  timestampLabel: string,
  speaker: string | null = null
): LiveTranscriptSegment[] {
  const cleaned = nextText.replace(/\s+/g, " ").trim();
  if (!cleaned) return existing;

  const last = existing[existing.length - 1];
  if (last) {
    const lastNorm = normalizeTextFingerprint(last.text);
    const nextNorm = normalizeTextFingerprint(cleaned);
    if (lastNorm && nextNorm === lastNorm) {
      return existing;
    }
  }

  return [
    ...existing,
    {
      id: `${existing.length + 1}-${timestampLabel}-${cleaned.slice(0, 16)}`,
      startTime: timestampLabel,
      endTime: null,
      speaker,
      text: cleaned,
    },
  ];
}

export function formatSegmentsToTranscriptText(
  segments: LiveTranscriptSegment[]
): string {
  return segments
    .map((seg) => {
      const timePrefix = seg.startTime
        ? `[${seg.startTime}${seg.endTime ? `-${seg.endTime}` : ""}] `
        : "";
      const speakerPrefix = seg.speaker ? `${seg.speaker}: ` : "";
      return `${timePrefix}${speakerPrefix}${seg.text.trim()}`;
    })
    .filter(Boolean)
    .join("\n");
}

export function parseTranscriptTextToSegments(
  content: string
): LiveTranscriptSegment[] {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const parsed: LiveTranscriptSegment[] = [];
  const lineRegex =
    /^(?:\[(\d{1,2}:\d{2}(?::\d{2})?)(?:[-–](\d{1,2}:\d{2}(?::\d{2})?))?\]\s*)?(?:([A-Za-z0-9 _.-]{1,40}):\s+)?(.+)$/;

  lines.forEach((line, idx) => {
    const match = line.match(lineRegex);
    if (!match) return;
    const [, startTime, endTime, rawSpeaker, text] = match;
    if (!text?.trim()) return;
    parsed.push({
      id: `seg-${idx + 1}`,
      startTime: startTime || null,
      endTime: endTime || null,
      speaker: rawSpeaker?.trim() || null,
      text: text.trim(),
    });
  });

  return parsed;
}

export function getInsightSourceInfo(insight: {
  transcript_id?: string | null;
  whiteboard_notes?: unknown[] | null;
}): { kind: "audio" | "whiteboard" | "combined"; label: string } {
  const hasTranscript = Boolean(insight.transcript_id);
  const hasWhiteboard =
    Array.isArray(insight.whiteboard_notes) && insight.whiteboard_notes.length > 0;
  if (hasTranscript && hasWhiteboard) {
    return { kind: "combined", label: "Combined (Audio + Whiteboard)" };
  }
  if (hasTranscript) {
    return { kind: "audio", label: "Audio Transcript" };
  }
  return { kind: "whiteboard", label: "Whiteboard Notes" };
}

export function normalizeIsoDate(value: string | null | undefined): string | null {
  const trimmed = (value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
}

export function sanitizeStorageFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "recording.webm";
}

export function pickSupportedRecorderMimeType(
  isTypeSupported?: (mime: string) => boolean
): string {
  if (!isTypeSupported) return "";
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
    "audio/ogg",
  ];
  for (const mime of candidates) {
    if (isTypeSupported(mime)) return mime;
  }
  return "";
}

export function fileExtensionForMime(mimeType: string): string {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  if (base === "audio/mp4" || base === "audio/m4a") return ".m4a";
  if (base === "audio/ogg") return ".ogg";
  if (base === "audio/wav" || base === "audio/x-wav") return ".wav";
  if (base === "audio/mpeg" || base === "audio/mp3") return ".mp3";
  return ".webm";
}
