const API_URL =
  process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";

export type AiStatusResponse = {
  configured: boolean;
  provider: string | null;
  model: string | null;
  supported_providers: string[];
  required_env_options: string[];
  message: string;
};

export type DecisionExtraction = {
  decision: string;
  owner: string | null;
  context: string | null;
};

export type ActionItemExtraction = {
  title: string;
  description: string;
  suggested_owner: string | null;
  priority: "low" | "medium" | "high" | "urgent";
  due_date: string | null;
};

export type RiskExtraction = {
  risk: string;
  kind: "risk" | "blocker" | "question";
  severity: "low" | "medium" | "high";
  owner: string | null;
};

export type MeetingAnalysisPayload = {
  summary: string;
  detailed_summary?: string;
  topics?: string[];
  key_points: string[];
  decisions: DecisionExtraction[];
  action_items: ActionItemExtraction[];
  unresolved_questions?: string[];
  risks: RiskExtraction[];
  follow_up_recommendations?: string[];
};

export type VoiceStatusResponse = {
  configured: boolean;
  provider: string | null;
  model: string | null;
  supported_extensions: string[];
  supported_mime_types: string[];
  max_file_size_bytes: number;
  max_file_size_mb: number;
  message: string;
};

export type TranscriptSegment = {
  start_time: string | null;
  end_time: string | null;
  speaker: string | null;
  text: string;
};

export type AudioTranscriptionResponse = {
  provider: string;
  model: string;
  language: string;
  full_text: string;
  word_count: number;
  speaker_identification_supported: boolean;
  segments: TranscriptSegment[];
};

export type AnalyzeTranscriptResponse = {
  provider: string;
  model: string;
  word_count: number;
  analysis: MeetingAnalysisPayload;
};

export type AssistantTurn = {
  role: "user" | "assistant";
  content: string;
};

export type AssistantSource = {
  type: "project" | "task" | "meeting" | "insight" | "action_item" | "transcript";
  id: string | null;
  title: string;
  subtitle: string | null;
  url: string;
};

export type AssistantChatResponse = {
  answer: string;
  sources: AssistantSource[];
  provider: string;
  model: string;
  context_summary: {
    projects_count: number;
    meetings_count: number;
    tasks_count: number;
    insights_count: number;
    action_items_count: number;
    transcripts_count: number;
  };
  available_projects?: Array<{
    id: string;
    name: string;
    status: string;
  }>;
};

export type ExecutiveReportBrief = {
  headline: string;
  executive_summary: string;
  key_wins: string[];
  risks_and_delays: string[];
  recommended_actions: string[];
};

export type ExecutiveReportResponse = {
  provider: string;
  model: string;
  report: ExecutiveReportBrief;
};

export type VideoRoomInviteInfo = {
  room_id: string;
  meeting_id: string;
  room_name: string;
  invite_code: string;
  title: string;
  description: string;
  scheduled_at: string | null;
  room_status: string;
  meeting_status: string;
  waiting_room_enabled: boolean;
  participant_chat_enabled: boolean;
  host_display_name: string;
  host_identity?: string;
  is_host: boolean;
  participant_id: string | null;
  participant_role: "host" | "participant" | null;
  admission_status: "waiting" | "active" | "rejected" | "removed" | null;
  display_name: string | null;
};

export type VideoRoomJoinResponse = {
  joined: boolean;
  room_id: string;
  meeting_id: string;
  room_name: string;
  meeting_title: string;
  room_status: string;
  waiting_room_enabled: boolean;
  participant_chat_enabled: boolean;
  participant_id: string | null;
  participant_identity: string;
  display_name: string;
  role: "host" | "participant";
  admission_status: "waiting" | "active" | "rejected" | "removed";
  livekit_url: string | null;
  token: string | null;
};

export type VideoRoomStatusResponse = {
  room_id: string;
  meeting_id: string;
  room_name: string;
  meeting_title: string;
  room_status: string;
  meeting_status: string;
  waiting_room_enabled: boolean;
  participant_chat_enabled: boolean;
  is_host: boolean;
  role: "host" | "participant";
  admission_status: "waiting" | "active" | "rejected" | "removed" | null;
  display_name: string;
  participant_identity: string;
  ended: boolean;
  livekit_url: string | null;
  token: string | null;
};

export type VideoParticipantRow = {
  id: string;
  room_id: string;
  user_id: string;
  participant_identity: string;
  display_name: string;
  role: "host" | "participant";
  admission_status: "waiting" | "active" | "rejected" | "removed";
};

export type VideoRoomParticipantsResponse = {
  room_id: string;
  room_status: string;
  waiting: VideoParticipantRow[];
  active: VideoParticipantRow[];
  rejected: VideoParticipantRow[];
  removed: VideoParticipantRow[];
};

function extractErrorMessage(body: unknown, fallback: string): string {
  if (typeof body === "object" && body !== null && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === "string") return detail;
    if (
      typeof detail === "object" &&
      detail !== null &&
      "message" in detail &&
      typeof (detail as { message: unknown }).message === "string"
    ) {
      return (detail as { message: string }).message;
    }
  }
  return fallback;
}

export async function checkBackend() {
  try {
    const response = await fetch(`${API_URL}/api/health`, {
      cache: "no-store",
    });

    if (!response.ok) {
      throw new Error("Backend health check failed");
    }

    return await response.json();
  } catch (error) {
    console.error("Backend connection error:", error);
    throw error;
  }
}

export async function getMeetings() {
  const response = await fetch(`${API_URL}/api/meetings`, {
    cache: "no-store",
  });

  if (!response.ok) {
    throw new Error("Unable to fetch meetings");
  }

  return response.json();
}

export async function createMeeting(title: string, description = "") {
  const response = await fetch(`${API_URL}/api/meetings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ title, description }),
  });

  if (!response.ok) {
    throw new Error("Unable to create meeting");
  }

  return response.json();
}

export async function getAiStatus(): Promise<AiStatusResponse> {
  const response = await fetch(`${API_URL}/api/ai/status`, {
    cache: "no-store",
  });

  if (!response.ok) {
    throw new Error("Unable to check AI backend status.");
  }

  return response.json();
}

export async function analyzeTranscript(params: {
  accessToken: string;
  meeting_id: string;
  meeting_title?: string;
  project_name?: string;
  meeting_date?: string;
  transcript: string;
}): Promise<AnalyzeTranscriptResponse> {
  const response = await fetch(`${API_URL}/api/ai/analyze-transcript`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${params.accessToken}`,
    },
    body: JSON.stringify({
      meeting_id: params.meeting_id,
      meeting_title: params.meeting_title,
      project_name: params.project_name,
      meeting_date: params.meeting_date,
      transcript: params.transcript,
    }),
  });

  const body = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      extractErrorMessage(body, "Unable to analyze meeting transcript.")
    );
  }

  return body as AnalyzeTranscriptResponse;
}

export async function askProjectAssistant(params: {
  accessToken: string;
  question: string;
  project_id?: string | null;
  history?: AssistantTurn[];
}): Promise<AssistantChatResponse> {
  const response = await fetch(`${API_URL}/api/assistant/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${params.accessToken}`,
    },
    body: JSON.stringify({
      question: params.question,
      project_id: params.project_id || null,
      history: params.history || [],
    }),
  });

  const body = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      extractErrorMessage(
        body,
        "Unable to get a response from Project Intelligence Assistant."
      )
    );
  }

  return body as AssistantChatResponse;
}

export async function generateExecutiveReport(params: {
  accessToken: string;
  project_id?: string | null;
}): Promise<ExecutiveReportResponse> {
  const response = await fetch(`${API_URL}/api/reports/executive-summary`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${params.accessToken}`,
    },
    body: JSON.stringify({
      project_id: params.project_id || null,
    }),
  });

  const body = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      extractErrorMessage(
        body,
        "Unable to generate AI executive report summary."
      )
    );
  }

  return body as ExecutiveReportResponse;
}

export async function getVoiceStatus(): Promise<VoiceStatusResponse> {
  const response = await fetch(`${API_URL}/api/voice/status`, {
    cache: "no-store",
  });

  if (!response.ok) {
    throw new Error("Unable to check audio transcription backend status.");
  }

  return response.json();
}

export function transcribeAudioFile(params: {
  accessToken: string;
  meetingId: string;
  file: Blob;
  fileName: string;
  language?: string;
  signal?: AbortSignal;
  onProgress?: (percent: number) => void;
}): Promise<AudioTranscriptionResponse> {
  return new Promise((resolve, reject) => {
    const formData = new FormData();
    formData.append("file", params.file, params.fileName);
    formData.append("meeting_id", params.meetingId);
    formData.append("language", params.language || "en-US");

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_URL}/api/voice/transcribe`, true);
    xhr.setRequestHeader("Authorization", `Bearer ${params.accessToken}`);

    if (params.signal) {
      if (params.signal.aborted) {
        reject(new DOMException("Transcription cancelled.", "AbortError"));
        return;
      }
      params.signal.addEventListener(
        "abort",
        () => {
          xhr.abort();
          reject(new DOMException("Transcription cancelled.", "AbortError"));
        },
        { once: true }
      );
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && params.onProgress) {
        const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
        params.onProgress(pct);
      }
    };

    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        body = null;
      }

      if (xhr.status >= 200 && xhr.status < 300 && body) {
        resolve(body as AudioTranscriptionResponse);
        return;
      }

      reject(
        new Error(
          extractErrorMessage(body, `Audio transcription failed (HTTP ${xhr.status}).`)
        )
      );
    };

    xhr.onerror = () => {
      reject(
        new Error(
          "Network error uploading audio to the FastAPI transcription backend."
        )
      );
    };

    xhr.send(formData);
  });
}

async function videoApiRequest<T>(
  path: string,
  accessToken: string,
  options?: {
    method?: "GET" | "POST" | "PUT" | "PATCH";
    body?: unknown;
    fallbackError?: string;
    timeoutMs?: number;
  }
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 10000;
  const controller = new AbortController();
  const timer =
    typeof window !== "undefined" && timeoutMs > 0
      ? window.setTimeout(() => controller.abort(), timeoutMs)
      : null;

  try {
    const response = await fetch(`${API_URL}${path}`, {
      method: options?.method || "GET",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(options?.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(
        extractErrorMessage(
          payload,
          options?.fallbackError || `Video room request failed (HTTP ${response.status}).`
        )
      );
    }
    return payload as T;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error("Request timed out while contacting the meeting server.");
    }
    throw err;
  } finally {
    if (timer !== null) {
      window.clearTimeout(timer);
    }
  }
}

export function validateVideoInvite(params: {
  accessToken: string;
  inviteCode: string;
}): Promise<VideoRoomInviteInfo> {
  return videoApiRequest<VideoRoomInviteInfo>(
    `/api/video-rooms/invite/${encodeURIComponent(params.inviteCode)}`,
    params.accessToken,
    { fallbackError: "Unable to validate meeting invitation link." }
  );
}

export function joinVideoRoom(params: {
  accessToken: string;
  inviteCode: string;
  displayName?: string;
}): Promise<VideoRoomJoinResponse> {
  return videoApiRequest<VideoRoomJoinResponse>(
    `/api/video-rooms/invite/${encodeURIComponent(params.inviteCode)}/join`,
    params.accessToken,
    {
      method: "POST",
      body: { display_name: params.displayName || "" },
      fallbackError: "Unable to join the video meeting.",
    }
  );
}

export function getVideoRoomStatus(params: {
  accessToken: string;
  roomId: string;
  issueToken?: boolean;
}): Promise<VideoRoomStatusResponse> {
  const query = params.issueToken ? "?issue_token=true" : "";
  return videoApiRequest<VideoRoomStatusResponse>(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/status${query}`,
    params.accessToken,
    { fallbackError: "Unable to check meeting room status." }
  );
}

export function getVideoRoomParticipants(params: {
  accessToken: string;
  roomId: string;
}): Promise<VideoRoomParticipantsResponse> {
  return videoApiRequest<VideoRoomParticipantsResponse>(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/participants`,
    params.accessToken,
    { fallbackError: "Unable to load room participants." }
  );
}

export function admitVideoParticipant(params: {
  accessToken: string;
  roomId: string;
  participantId: string;
}): Promise<{ success: boolean; participant: VideoParticipantRow }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/participants/${encodeURIComponent(params.participantId)}/admit`,
    params.accessToken,
    { method: "POST", fallbackError: "Unable to admit participant." }
  );
}

export function rejectVideoParticipant(params: {
  accessToken: string;
  roomId: string;
  participantId: string;
}): Promise<{ success: boolean; participant: VideoParticipantRow }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/participants/${encodeURIComponent(params.participantId)}/reject`,
    params.accessToken,
    { method: "POST", fallbackError: "Unable to reject participant." }
  );
}

export function removeVideoParticipant(params: {
  accessToken: string;
  roomId: string;
  participantId: string;
}): Promise<{ success: boolean; participant: VideoParticipantRow }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/participants/${encodeURIComponent(params.participantId)}/remove`,
    params.accessToken,
    { method: "POST", fallbackError: "Unable to remove participant." }
  );
}

export function muteVideoParticipant(params: {
  accessToken: string;
  roomId: string;
  participantIdentity: string;
}): Promise<{ success: boolean; muted_tracks: number }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/participants/${encodeURIComponent(params.participantIdentity)}/mute`,
    params.accessToken,
    { method: "POST", fallbackError: "Unable to mute participant." }
  );
}

export function endVideoRoom(params: {
  accessToken: string;
  roomId: string;
}): Promise<{ success: boolean; room_id: string; status: string }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/end`,
    params.accessToken,
    { method: "POST", fallbackError: "Unable to end meeting for everyone." }
  );
}

export type EgressEncodingProfile = {
  profile: string;
  width: number;
  height: number;
  framerate: number;
  video_codec: string;
  video_bitrate_kbps: number;
  audio_codec: string;
  audio_bitrate_kbps: number;
  max_file_size_mb: number;
  estimated_mb_per_min: number;
  recommended_max_minutes: number;
};

export type EgressCapabilityStatus = {
  configured: boolean;
  livekit_ready: boolean;
  storage_configured: boolean;
  storage_provider: string | null;
  missing_env: string[];
  message: string;
  encoding_profile?: EgressEncodingProfile | null;
};

export type EgressRecordingRow = {
  id: string;
  owner_id: string;
  meeting_id: string;
  room_id: string | null;
  room_name: string;
  egress_id: string;
  status: "starting" | "active" | "ending" | "complete" | "failed";
  consent_acknowledged: boolean;
  storage_provider: string | null;
  file_location: string | null;
  file_size_bytes: number | null;
  duration_seconds: number | null;
  error_message: string | null;
  started_at: string;
  ended_at: string | null;
  created_at: string;
};

export type UploadedRecordingRow = {
  id: string;
  owner_id: string;
  meeting_id: string;
  project_id: string | null;
  transcript_id: string | null;
  storage_path: string;
  file_name: string;
  mime_type: string;
  file_size_bytes: number;
  duration_seconds: number | null;
  source_kind: string;
  created_at: string;
};

export type TaskCommentRow = {
  id: string;
  task_id: string;
  author_id: string;
  author_name: string;
  content: string;
  created_at: string;
};

export type TaskActivityRow = {
  id: string;
  task_id: string;
  actor_id: string;
  actor_name: string;
  action: string;
  details: Record<string, unknown>;
  created_at: string;
};

export type NotificationRow = {
  id: string;
  user_id: string;
  task_id: string | null;
  meeting_id: string | null;
  event_type: string;
  title: string;
  message: string;
  channel: string;
  email_sent: boolean;
  is_read: boolean;
  read_at: string | null;
  created_at: string;
};

export type NotificationPreferences = {
  user_id?: string;
  in_app_enabled: boolean;
  email_enabled: boolean;
  reminder_hours_before: number;
  overdue_alerts_enabled: boolean;
  timezone: string;
};

export type SystemCapabilitiesResponse = {
  ai: AiStatusResponse;
  voice: VoiceStatusResponse;
  egress: EgressCapabilityStatus;
  notifications: {
    email_configured: boolean;
    email_provider: string | null;
    scheduler_background_enabled: boolean;
    missing_env: string[];
  };
};

export async function getSystemCapabilities(): Promise<SystemCapabilitiesResponse> {
  const response = await fetch(`${API_URL}/api/system/capabilities`, {
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error("Unable to inspect backend capabilities.");
  }
  return response.json();
}

export function getRoomRecordingStatus(params: {
  accessToken: string;
  roomId: string;
}): Promise<{ recordings: EgressRecordingRow[]; capability: EgressCapabilityStatus }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/recording/status`,
    params.accessToken,
    { fallbackError: "Unable to check room recording status." }
  );
}

export function startRoomRecording(params: {
  accessToken: string;
  roomId: string;
  consentAcknowledged: boolean;
}): Promise<{ success: boolean; recording: EgressRecordingRow }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/recording/start`,
    params.accessToken,
    {
      method: "POST",
      body: { consent_acknowledged: params.consentAcknowledged },
      fallbackError: "Unable to start LiveKit Egress recording.",
    }
  );
}

export function stopRoomRecording(params: {
  accessToken: string;
  roomId: string;
}): Promise<{
  success: boolean;
  already_stopped?: boolean;
  status?: string;
  message?: string;
  recording: EgressRecordingRow;
}> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/recording/stop`,
    params.accessToken,
    { method: "POST", fallbackError: "Unable to stop recording." }
  );
}

export function listAllRecordings(params: {
  accessToken: string;
}): Promise<{
  egress_recordings: EgressRecordingRow[];
  uploaded_recordings: UploadedRecordingRow[];
  capability: EgressCapabilityStatus;
  missing_tables: string[];
}> {
  return videoApiRequest("/api/recordings", params.accessToken, {
    fallbackError: "Unable to load recordings.",
  });
}

export type EgressTranscribeResponse = {
  egress_row_id: string;
  egress_id: string | null;
  meeting_id: string;
  file_name: string;
  provider: string;
  model: string;
  language: string;
  full_text: string;
  word_count: number;
  is_silent: boolean;
  speaker_identification_supported: boolean;
  segments: TranscriptSegment[];
  transcript_record: Record<string, unknown> | null;
  insight_record: Record<string, unknown> | null;
  action_items: Record<string, unknown>[];
};

export function getEgressRecordingDownloadUrl(params: {
  accessToken: string;
  egressRowId: string;
}): Promise<{ url: string; expires_in_seconds: number }> {
  return videoApiRequest(
    `/api/recordings/${encodeURIComponent(params.egressRowId)}/download`,
    params.accessToken,
    { fallbackError: "Unable to generate recording download URL." }
  );
}

export function transcribeEgressRecording(params: {
  accessToken: string;
  egressRowId: string;
  language?: string;
  autoAnalyze?: boolean;
}): Promise<EgressTranscribeResponse> {
  return videoApiRequest<EgressTranscribeResponse>(
    `/api/recordings/${encodeURIComponent(params.egressRowId)}/transcribe`,
    params.accessToken,
    {
      method: "POST",
      body: {
        language: params.language || "en-US",
        auto_analyze: params.autoAnalyze ?? true,
      },
      timeoutMs: 180000,
      fallbackError: "Unable to transcribe recorded video audio.",
    }
  );
}

export function getTaskDetails(params: {
  accessToken: string;
  taskId: string;
}): Promise<{
  task: Record<string, unknown>;
  comments: TaskCommentRow[];
  activity: TaskActivityRow[];
  migration_needed: boolean;
}> {
  return videoApiRequest(
    `/api/tasks/${encodeURIComponent(params.taskId)}/details`,
    params.accessToken,
    { fallbackError: "Unable to load task details." }
  );
}

export function addTaskComment(params: {
  accessToken: string;
  taskId: string;
  content: string;
}): Promise<{ success: boolean; comment: TaskCommentRow }> {
  return videoApiRequest(
    `/api/tasks/${encodeURIComponent(params.taskId)}/comments`,
    params.accessToken,
    {
      method: "POST",
      body: { content: params.content },
      fallbackError: "Unable to post comment.",
    }
  );
}

export function notifyTaskEvent(params: {
  accessToken: string;
  taskId: string;
  previousTask?: Record<string, unknown> | null;
}): Promise<{ success: boolean }> {
  return videoApiRequest(
    `/api/tasks/${encodeURIComponent(params.taskId)}/notify-event`,
    params.accessToken,
    {
      method: "POST",
      body: { previous_task: params.previousTask || null },
      fallbackError: "Unable to record task notification event.",
    }
  );
}

export function getNotificationsStatus(params: {
  accessToken: string;
}): Promise<{
  unread_count: number;
  migration_needed: boolean;
  capabilities: SystemCapabilitiesResponse["notifications"];
}> {
  return videoApiRequest("/api/notifications/status", params.accessToken, {
    fallbackError: "Unable to check notification status.",
  });
}

export function listNotifications(params: {
  accessToken: string;
}): Promise<{ notifications: NotificationRow[]; migration_needed: boolean }> {
  return videoApiRequest("/api/notifications", params.accessToken, {
    fallbackError: "Unable to load notifications.",
  });
}

export function markNotificationRead(params: {
  accessToken: string;
  notificationId: string;
}): Promise<{ success: boolean }> {
  return videoApiRequest(
    `/api/notifications/${encodeURIComponent(params.notificationId)}/read`,
    params.accessToken,
    { method: "POST", fallbackError: "Unable to mark notification read." }
  );
}

export function markAllNotificationsRead(params: {
  accessToken: string;
}): Promise<{ success: boolean }> {
  return videoApiRequest("/api/notifications/read-all", params.accessToken, {
    method: "POST",
    fallbackError: "Unable to mark notifications read.",
  });
}

export function getNotificationPreferences(params: {
  accessToken: string;
}): Promise<NotificationPreferences> {
  return videoApiRequest("/api/notification-preferences", params.accessToken, {
    fallbackError: "Unable to load notification preferences.",
  });
}

export function updateNotificationPreferences(params: {
  accessToken: string;
  prefs: NotificationPreferences;
}): Promise<NotificationPreferences> {
  return videoApiRequest("/api/notification-preferences", params.accessToken, {
    method: "PUT",
    body: params.prefs,
    fallbackError: "Unable to save notification preferences.",
  });
}

export function runDueReminders(params: {
  accessToken: string;
}): Promise<{
  success: boolean;
  created: number;
  overdue: number;
  approaching: number;
  meetings: number;
}> {
  return videoApiRequest("/api/notifications/run-reminders", params.accessToken, {
    method: "POST",
    fallbackError: "Unable to run reminder scan.",
  });
}

// --- Live Video Collaboration API Types & Helpers ---

export type RoomControlsUpdateResponse = {
  success: boolean;
  room_id: string;
  is_locked: boolean;
  waiting_room_enabled: boolean;
  participant_chat_enabled: boolean;
  collaboration_settings: {
    whiteboard_permission: "all" | "host_only";
    annotation_permission: "presenter_and_host" | "host_only" | "all";
  };
  migration_needed?: boolean;
};

export type SavedWhiteboardRow = {
  id: string;
  meeting_id: string;
  room_id: string | null;
  title: string;
  elements: Record<string, unknown>[];
  extracted_text: string;
  updated_at: string;
};

export type WhiteboardAIResponse = {
  success: boolean;
  provider: string;
  model: string;
  analysis: {
    important_notes: string[];
    decisions: DecisionExtraction[];
    action_items: ActionItemExtraction[];
    summary_addition: string;
  };
  saved: {
    insight: Record<string, unknown> | null;
    action_items: Record<string, unknown>[];
  } | null;
};

export type BreakoutRoomRow = {
  id: string;
  parent_room_id: string;
  meeting_id: string;
  name: string;
  livekit_room_name: string;
  status: "open" | "closed";
  assigned_identities: string[];
  created_at: string;
};

export function updateRoomControls(params: {
  accessToken: string;
  roomId: string;
  isLocked?: boolean;
  waitingRoomEnabled?: boolean;
  participantChatEnabled?: boolean;
  whiteboardPermission?: "all" | "host_only";
  annotationPermission?: "presenter_and_host" | "host_only" | "all";
}): Promise<RoomControlsUpdateResponse> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/settings`,
    params.accessToken,
    {
      method: "POST",
      body: {
        is_locked: params.isLocked,
        waiting_room_enabled: params.waitingRoomEnabled,
        participant_chat_enabled: params.participantChatEnabled,
        whiteboard_permission: params.whiteboardPermission,
        annotation_permission: params.annotationPermission,
      },
      fallbackError: "Unable to update meeting settings.",
    }
  );
}

export function muteAllRoomParticipants(params: {
  accessToken: string;
  roomId: string;
}): Promise<{ success: boolean; muted_tracks: number }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/mute-all`,
    params.accessToken,
    { method: "POST", fallbackError: "Unable to mute all participants." }
  );
}

export function setRoomParticipantPermissions(params: {
  accessToken: string;
  roomId: string;
  participantIdentity: string;
  canPublish: boolean;
  canPublishData: boolean;
}): Promise<{
  success: boolean;
  participant_identity: string;
  can_publish: boolean;
  can_publish_data: boolean;
}> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/participants/${encodeURIComponent(params.participantIdentity)}/permissions`,
    params.accessToken,
    {
      method: "POST",
      body: {
        can_publish: params.canPublish,
        can_publish_data: params.canPublishData,
      },
      fallbackError: "Unable to update participant permissions.",
    }
  );
}

export function getRoomWhiteboard(params: {
  accessToken: string;
  roomId: string;
}): Promise<{ whiteboard: SavedWhiteboardRow | null; migration_needed: boolean }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/whiteboard`,
    params.accessToken,
    { fallbackError: "Unable to load whiteboard." }
  );
}

export function saveRoomWhiteboard(params: {
  accessToken: string;
  roomId: string;
  title: string;
  elements: Record<string, unknown>[];
  extractedText: string;
}): Promise<{
  success: boolean;
  whiteboard: SavedWhiteboardRow | null;
  migration_needed: boolean;
}> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/whiteboard`,
    params.accessToken,
    {
      method: "PUT",
      body: {
        title: params.title,
        elements: params.elements,
        extracted_text: params.extractedText,
      },
      fallbackError: "Unable to save whiteboard.",
    }
  );
}

export function extractWhiteboardAI(params: {
  accessToken: string;
  roomId: string;
  whiteboardText: string;
  saveToInsights?: boolean;
}): Promise<WhiteboardAIResponse> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/whiteboard/ai-extract`,
    params.accessToken,
    {
      method: "POST",
      body: {
        whiteboard_text: params.whiteboardText,
        save_to_insights: params.saveToInsights ?? true,
      },
      fallbackError: "Unable to extract AI insights from whiteboard.",
    }
  );
}

export function listRoomBreakouts(params: {
  accessToken: string;
  roomId: string;
}): Promise<{ breakout_rooms: BreakoutRoomRow[]; migration_needed: boolean }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/breakout-rooms`,
    params.accessToken,
    { fallbackError: "Unable to load breakout rooms." }
  );
}

export function createRoomBreakouts(params: {
  accessToken: string;
  roomId: string;
  rooms: { name: string; assigned_identities: string[] }[];
}): Promise<{ success: boolean; breakout_rooms: BreakoutRoomRow[] }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/breakout-rooms`,
    params.accessToken,
    {
      method: "POST",
      body: { rooms: params.rooms },
      fallbackError: "Unable to create breakout rooms.",
    }
  );
}

export function joinBreakoutRoomToken(params: {
  accessToken: string;
  roomId: string;
  breakoutId: string;
}): Promise<{
  breakout_id: string;
  breakout_name: string;
  room_name: string;
  livekit_url: string;
  token: string;
}> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/breakout-rooms/${encodeURIComponent(params.breakoutId)}/token`,
    params.accessToken,
    { method: "POST", fallbackError: "Unable to join breakout room." }
  );
}

export function closeAllBreakoutRooms(params: {
  accessToken: string;
  roomId: string;
}): Promise<{ success: boolean; closed: number }> {
  return videoApiRequest(
    `/api/video-rooms/${encodeURIComponent(params.roomId)}/breakout-rooms/close-all`,
    params.accessToken,
    { method: "POST", fallbackError: "Unable to close breakout rooms." }
  );
}

export interface WorkspaceAssignee {
  user_id: string;
  display_name: string;
  email_hint?: string | null;
  short_id?: string;
  has_duplicate_name?: boolean;
  role: string;
  is_self: boolean;
  room_id?: string | null;
  meeting_id?: string | null;
}

export interface AccessibleTaskRow {
  id: string;
  owner_id: string;
  project_id?: string | null;
  source_meeting_id?: string | null;
  title: string;
  description: string;
  priority: string;
  status: string;
  due_date: string | null;
  assigned_to?: string | null;
  assignee_name?: string | null;
  completed_at?: string | null;
  created_at: string;
  is_assigned_to_me?: boolean;
  owner_name?: string | null;
}

export function formatAssigneeOptionLabel(assignee: WorkspaceAssignee): string {
  const tags: string[] = [];
  if (assignee.is_self) tags.push("You");
  else if (assignee.role === "host") tags.push("Host");
  if (assignee.email_hint) tags.push(assignee.email_hint);
  else if (assignee.has_duplicate_name && assignee.short_id) {
    tags.push(`#${assignee.short_id}`);
  }
  return tags.length > 0
    ? `${assignee.display_name} (${tags.join(" · ")})`
    : assignee.display_name;
}

export function listWorkspaceAssignees(params: {
  accessToken: string;
  roomId?: string | null;
  meetingId?: string | null;
}): Promise<{ assignees: WorkspaceAssignee[] }> {
  const search = new URLSearchParams();
  if (params.roomId) search.set("room_id", params.roomId);
  if (params.meetingId) search.set("meeting_id", params.meetingId);
  const qs = search.toString();
  return videoApiRequest(
    `/api/workspace/assignees${qs ? `?${qs}` : ""}`,
    params.accessToken,
    { fallbackError: "Unable to load workspace participants." }
  );
}

export function listAccessibleTasks(params: {
  accessToken: string;
}): Promise<{ tasks: AccessibleTaskRow[] }> {
  return videoApiRequest("/api/tasks/accessible", params.accessToken, {
    fallbackError: "Unable to load workspace tasks.",
  });
}

export function assignWorkspaceTask(params: {
  accessToken: string;
  title: string;
  description?: string;
  priority?: string;
  status?: string;
  due_date?: string | null;
  project_id?: string | null;
  source_meeting_id?: string | null;
  room_id?: string | null;
  assigned_to?: string | null;
  assignee_name?: string | null;
}): Promise<{ success: boolean; task: AccessibleTaskRow }> {
  return videoApiRequest("/api/tasks/assign", params.accessToken, {
    method: "POST",
    body: {
      title: params.title,
      description: params.description ?? "",
      priority: params.priority ?? "medium",
      status: params.status ?? "todo",
      due_date: params.due_date || null,
      project_id: params.project_id || null,
      source_meeting_id: params.source_meeting_id || null,
      room_id: params.room_id || null,
      assigned_to: params.assigned_to || null,
      assignee_name: params.assignee_name || null,
    },
    fallbackError: "Unable to create and assign task.",
  });
}

export function updateAccessibleTaskStatus(params: {
  accessToken: string;
  taskId: string;
  status: string;
}): Promise<{ success: boolean; task: AccessibleTaskRow }> {
  return videoApiRequest(
    `/api/tasks/${encodeURIComponent(params.taskId)}/status`,
    params.accessToken,
    {
      method: "PATCH",
      body: { status: params.status },
      fallbackError: "Unable to update task status.",
    }
  );
}
