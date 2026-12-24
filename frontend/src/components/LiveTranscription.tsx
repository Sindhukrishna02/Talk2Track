"use client";

import {
  ChangeEvent,
  DragEvent,
  FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  Bot,
  BrainCircuit,
  CalendarDays,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  FileAudio,
  FileText,
  Film,
  Info,
  ListTodo,
  Loader2,
  Mic,
  MicOff,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Video,
  Volume2,
  X,
  XCircle,
} from "lucide-react";
import UserProfile from "@/components/UserProfile";
import {
  AiStatusResponse,
  analyzeTranscript,
  DecisionExtraction,
  EgressRecordingRow,
  formatAssigneeOptionLabel,
  getAiStatus,
  getEgressRecordingDownloadUrl,
  getVoiceStatus,
  listWorkspaceAssignees,
  notifyTaskEvent,
  RiskExtraction,
  transcribeAudioFile,
  transcribeEgressRecording,
  VoiceStatusResponse,
  WorkspaceAssignee,
} from "@/lib/api";
import { createClient } from "@/lib/supabase/client";
import { getValidAccessToken } from "@/lib/supabase/session";
import {
  appendUniqueTranscriptSegment,
  fileExtensionForMime,
  formatDuration,
  formatFileSize,
  formatSegmentsToTranscriptText,
  getInsightSourceInfo,
  LiveTranscriptSegment,
  normalizeIsoDate,
  normalizeTextFingerprint,
  parseTranscriptTextToSegments,
  pickSupportedRecorderMimeType,
  sanitizeStorageFileName,
  SPEECH_LANGUAGES,
  SUPPORTED_AUDIO_EXTENSIONS,
  validateAudioFile,
} from "@/lib/voice";

type BrowserSpeechRecognitionResultItem = {
  transcript: string;
};

type BrowserSpeechRecognitionResult = {
  isFinal: boolean;
  0: BrowserSpeechRecognitionResultItem;
};

type BrowserSpeechRecognitionEvent = {
  resultIndex: number;
  results: ArrayLike<BrowserSpeechRecognitionResult>;
};

type BrowserSpeechRecognitionErrorEvent = {
  error: string;
};

type BrowserSpeechRecognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type SpeechRecognitionConstructor = new () => BrowserSpeechRecognition;

type MeetingRecord = {
  id: string;
  project_id: string | null;
  title: string;
  scheduled_at: string;
  status: string;
};

type ProjectRecord = {
  id: string;
  name: string;
};

type ExistingTaskRecord = {
  id: string;
  project_id: string | null;
  title: string;
  status: string;
};

type SavedTranscriptRecord = {
  id: string;
  meeting_id: string;
  project_id: string | null;
  source_type: string;
  file_name: string | null;
  content: string;
  word_count: number;
  created_at: string;
};

type SavedInsightRecord = {
  id: string;
  meeting_id: string;
  project_id: string | null;
  transcript_id: string | null;
  whiteboard_notes?: string[] | null;
  summary: string;
  key_points: string[];
  decisions: DecisionExtraction[];
  risks: RiskExtraction[];
  provider: string;
  model: string;
  created_at: string;
};

type ActionItemRecord = {
  id: string;
  insight_id: string;
  meeting_id: string;
  project_id: string | null;
  title: string;
  description: string;
  suggested_owner: string | null;
  priority: "low" | "medium" | "high" | "urgent";
  due_date: string | null;
  status: "pending" | "approved" | "dismissed";
  task_id: string | null;
  fingerprint: string;
  created_at: string;
};

type SavedRecordingRecord = {
  id: string;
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

type DraftActionItem = {
  title: string;
  description: string;
  suggested_owner: string;
  assigned_to: string;
  priority: "low" | "medium" | "high" | "urgent";
  due_date: string;
  project_id: string;
};

type RecordingState = "idle" | "recording" | "paused" | "stopped" | "interrupted";

type PostgrestErrorLike =
  | { code?: string | null; message?: string | null }
  | null
  | undefined;

function isMissingResourceError(err: PostgrestErrorLike): boolean {
  if (!err) return false;
  const code = (err.code || "").toUpperCase();
  const msg = (err.message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table") ||
    msg.includes("bucket not found")
  );
}

function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function priorityBadgeClass(priority: string): string {
  switch (priority) {
    case "urgent":
      return "border-rose-500/30 bg-rose-500/15 text-rose-300";
    case "high":
      return "border-amber-500/30 bg-amber-500/15 text-amber-300";
    case "low":
      return "border-slate-500/30 bg-slate-500/15 text-slate-300";
    default:
      return "border-blue-500/30 bg-blue-500/15 text-blue-300";
  }
}

function riskBadgeClass(severity: string): string {
  switch (severity) {
    case "high":
      return "border-rose-500/30 bg-rose-500/15 text-rose-300";
    case "low":
      return "border-emerald-500/30 bg-emerald-500/15 text-emerald-300";
    default:
      return "border-amber-500/30 bg-amber-500/15 text-amber-300";
  }
}

export default function LiveTranscription() {
  const searchParams = useSearchParams();
  const requestedMeetingId = searchParams.get("meetingId");
  const requestedEgressId = searchParams.get("egressId");
  const supabase = useMemo(() => createClient(), []);
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );

  // Workspace & AI state
  const [meetings, setMeetings] = useState<MeetingRecord[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [existingTasks, setExistingTasks] = useState<ExistingTaskRecord[]>([]);
  const [assignees, setAssignees] = useState<WorkspaceAssignee[]>([]);
  const [savedTranscripts, setSavedTranscripts] = useState<SavedTranscriptRecord[]>([]);
  const [insights, setInsights] = useState<SavedInsightRecord[]>([]);
  const [actionItems, setActionItems] = useState<ActionItemRecord[]>([]);
  const [savedRecordings, setSavedRecordings] = useState<SavedRecordingRecord[]>([]);
  const [egressRecordings, setEgressRecordings] = useState<EgressRecordingRow[]>([]);
  const [transcribingEgressId, setTranscribingEgressId] = useState<string | null>(null);
  const [egressStageMessage, setEgressStageMessage] = useState("");
  const [egressError, setEgressError] = useState("");
  const [egressPreviewUrls, setEgressPreviewUrls] = useState<Record<string, string>>({});
  const [loadingEgressPreviewId, setLoadingEgressPreviewId] = useState<string | null>(null);
  const requestedParamsAppliedRef = useRef(false);
  const [storageAvailable, setStorageAvailable] = useState(true);
  const [aiTablesMissing, setAiTablesMissing] = useState(false);

  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatusResponse | null>(null);
  const [backendOffline, setBackendOffline] = useState(false);
  const [loadingWorkspace, setLoadingWorkspace] = useState(true);

  // Selected meeting & quick create
  const [selectedMeetingId, setSelectedMeetingId] = useState("");
  const [showCreateMeeting, setShowCreateMeeting] = useState(false);
  const [newMeetingTitle, setNewMeetingTitle] = useState("");
  const [newMeetingProjectId, setNewMeetingProjectId] = useState("");
  const [creatingMeeting, setCreatingMeeting] = useState(false);

  // Live microphone & speech recognition state
  const [recordingState, setRecordingState] = useState<RecordingState>("idle");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [language, setLanguage] = useState("en-US");
  const [waveformBars, setWaveformBars] = useState<number[]>(() =>
    Array.from({ length: 24 }, () => 8)
  );
  const [speechStatusNotice, setSpeechStatusNotice] = useState("");
  const [interimText, setInterimText] = useState("");
  const [liveSegments, setLiveSegments] = useState<LiveTranscriptSegment[]>([]);
  const [micError, setMicError] = useState("");
  const [tabSwitchNotice, setTabSwitchNotice] = useState("");

  // Captured / uploaded audio state
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioFileName, setAudioFileName] = useState("");
  const [audioSourceKind, setAudioSourceKind] = useState<"microphone" | "upload" | null>(
    null
  );
  const [audioPreviewUrl, setAudioPreviewUrl] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);

  // Transcription & AI analysis state
  const [transcribing, setTranscribing] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [speakerLabelsSupported, setSpeakerLabelsSupported] = useState(false);
  const [transcriptText, setTranscriptText] = useState("");
  const [activeTranscriptId, setActiveTranscriptId] = useState<string | null>(null);
  const [transcriptSearch, setTranscriptSearch] = useState("");
  const [copiedTranscript, setCopiedTranscript] = useState(false);

  const [savingTranscript, setSavingTranscript] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [selectedInsightId, setSelectedInsightId] = useState<string | null>(null);
  const [extraTopics, setExtraTopics] = useState<string[]>([]);
  const [extraFollowUps, setExtraFollowUps] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Record<string, DraftActionItem>>({});
  const [savingItemId, setSavingItemId] = useState<string | null>(null);
  const [batchApproving, setBatchApproving] = useState(false);

  // History & playback
  const [historySearch, setHistorySearch] = useState("");
  const [signedAudioUrls, setSignedAudioUrls] = useState<Record<string, string>>({});
  const [loadingSignedId, setLoadingSignedId] = useState<string | null>(null);

  // Feedback
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  // Mutable media/speech refs
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingStateRef = useRef<RecordingState>("idle");
  const timerIntervalRef = useRef<number | null>(null);
  const accumulatedMsRef = useRef<number>(0);
  const resumedAtRef = useRef<number | null>(null);
  const elapsedSecondsRef = useRef<number>(0);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);

  const speechRecRef = useRef<BrowserSpeechRecognition | null>(null);
  const speechActiveRef = useRef<boolean>(false);
  const lastFinalIdxRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const speechApiSupported = mounted && getSpeechRecognitionCtor() !== null;

  const stopVisualizationAndStream = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
      analyserRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
    setWaveformBars(Array.from({ length: 24 }, () => 8));
  }, []);

  const stopTimer = useCallback(() => {
    if (timerIntervalRef.current !== null) {
      window.clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
  }, []);

  const stopSpeechRecognition = useCallback(() => {
    speechActiveRef.current = false;
    setInterimText("");
    if (speechRecRef.current) {
      try {
        speechRecRef.current.onend = null;
        speechRecRef.current.onresult = null;
        speechRecRef.current.onerror = null;
        speechRecRef.current.stop();
      } catch {
        // Ignore stop errors if already ended
      }
      speechRecRef.current = null;
    }
  }, []);

  const fetchWorkspaceData = useCallback(async () => {
    const { data: userData, error: userErr } = await supabase.auth.getUser();
    if (userErr || !userData.user) {
      window.location.replace("/login?next=/live-transcription");
      return null;
    }

    const [
      meetingsRes,
      projectsRes,
      tasksRes,
      transcriptsRes,
      insightsRes,
      actionsRes,
      recordingsRes,
      egressesRes,
    ] = await Promise.all([
      supabase
        .from("meetings")
        .select("id,project_id,title,scheduled_at,status")
        .order("scheduled_at", { ascending: false }),
      supabase.from("projects").select("id,name").order("name"),
      supabase.from("tasks").select("id,project_id,title,status"),
      supabase
        .from("meeting_transcripts")
        .select("id,meeting_id,project_id,source_type,file_name,content,word_count,created_at")
        .order("created_at", { ascending: false }),
      supabase
        .from("meeting_insights")
        .select("*")
        .order("created_at", { ascending: false }),
      supabase
        .from("meeting_action_items")
        .select("*")
        .order("created_at", { ascending: true }),
      supabase
        .from("meeting_recordings")
        .select("*")
        .order("created_at", { ascending: false }),
      supabase
        .from("meeting_egresses")
        .select("*")
        .eq("status", "complete")
        .order("created_at", { ascending: false }),
    ]);

    if (meetingsRes.error) throw meetingsRes.error;

    const coreAiMissing =
      isMissingResourceError(transcriptsRes.error) ||
      isMissingResourceError(insightsRes.error) ||
      isMissingResourceError(actionsRes.error);

    const recordingsMissing = isMissingResourceError(recordingsRes.error);
    const egressMissing = isMissingResourceError(egressesRes.error);

    return {
      meetings: (meetingsRes.data || []) as MeetingRecord[],
      projects: (projectsRes.data || []) as ProjectRecord[],
      tasks: (tasksRes.data || []) as ExistingTaskRecord[],
      coreAiMissing,
      transcripts: coreAiMissing
        ? []
        : ((transcriptsRes.data || []) as SavedTranscriptRecord[]),
      insights: coreAiMissing
        ? []
        : ((insightsRes.data || []) as SavedInsightRecord[]),
      actionItems: coreAiMissing
        ? []
        : ((actionsRes.data || []) as ActionItemRecord[]),
      recordingsMissing,
      recordings: recordingsMissing
        ? []
        : ((recordingsRes.data || []) as SavedRecordingRecord[]),
      egressRecordings: egressMissing
        ? []
        : ((egressesRes.data || []) as EgressRecordingRow[]),
    };
  }, [supabase]);

  const applyWorkspaceData = useCallback(
    (data: Awaited<ReturnType<typeof fetchWorkspaceData>>) => {
      if (!data) return;
      setMeetings(data.meetings);
      setProjects(data.projects);
      setExistingTasks(data.tasks);
      setAiTablesMissing(data.coreAiMissing);
      setSavedTranscripts(data.transcripts);
      setInsights(data.insights);
      setActionItems(data.actionItems);
      setStorageAvailable(!data.recordingsMissing);
      setSavedRecordings(data.recordings);
      setEgressRecordings(data.egressRecordings);

      const initialMeetingId =
        !requestedParamsAppliedRef.current &&
        requestedMeetingId &&
        data.meetings.some((m) => m.id === requestedMeetingId)
          ? requestedMeetingId
          : null;

      if (!requestedParamsAppliedRef.current && data.meetings.length > 0) {
        requestedParamsAppliedRef.current = true;
        if (initialMeetingId) {
          const matchingTranscript = data.transcripts.find(
            (t) => t.meeting_id === initialMeetingId
          );
          if (matchingTranscript) {
            setTranscriptText(matchingTranscript.content);
            setActiveTranscriptId(matchingTranscript.id);
            setLiveSegments(parseTranscriptTextToSegments(matchingTranscript.content));
          } else {
            setTranscriptText("");
            setActiveTranscriptId(null);
            setLiveSegments([]);
          }
          const preferredInsight =
            data.insights.find(
              (i) => i.meeting_id === initialMeetingId && Boolean(i.transcript_id)
            ) || data.insights.find((i) => i.meeting_id === initialMeetingId);
          if (preferredInsight) {
            setSelectedInsightId(preferredInsight.id);
          }
        }
      }

      setSelectedMeetingId((prev) => {
        if (initialMeetingId) return initialMeetingId;
        if (prev && data.meetings.some((m) => m.id === prev)) return prev;
        return data.meetings[0]?.id ?? "";
      });

      setSelectedInsightId((prev) => {
        if (prev && data.insights.some((i) => i.id === prev)) return prev;
        return data.insights[0]?.id ?? null;
      });

      const nextDrafts: Record<string, DraftActionItem> = {};
      data.actionItems.forEach((item) => {
        nextDrafts[item.id] = {
          title: item.title,
          description: item.description || "",
          suggested_owner: item.suggested_owner || "",
          assigned_to: "",
          priority: item.priority || "medium",
          due_date: item.due_date || "",
          project_id: item.project_id || "",
        };
      });
      setDrafts(nextDrafts);
    },
    [requestedMeetingId]
  );

  const refreshAll = useCallback(async () => {
    setLoadingWorkspace(true);
    setError("");
    try {
      const [wsData, aiRes, voiceRes, freshToken] = await Promise.all([
        fetchWorkspaceData(),
        getAiStatus().catch(() => null),
        getVoiceStatus().catch(() => null),
        getValidAccessToken(supabase).catch(() => null),
      ]);
      applyWorkspaceData(wsData);
      setAiStatus(aiRes);
      setVoiceStatus(voiceRes);
      setBackendOffline(!aiRes && !voiceRes);
      if (freshToken) {
        listWorkspaceAssignees({ accessToken: freshToken })
          .then((res) => setAssignees(res.assignees || []))
          .catch(() => {});
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to load workspace data."
      );
    } finally {
      setLoadingWorkspace(false);
    }
  }, [applyWorkspaceData, fetchWorkspaceData, supabase]);

  useEffect(() => {
    let active = true;
    Promise.all([
      fetchWorkspaceData(),
      getAiStatus().catch(() => null),
      getVoiceStatus().catch(() => null),
      getValidAccessToken(supabase).catch(() => null),
    ])
      .then(([wsData, aiRes, voiceRes, freshToken]) => {
        if (!active) return;
        applyWorkspaceData(wsData);
        setAiStatus(aiRes);
        setVoiceStatus(voiceRes);
        setBackendOffline(!aiRes && !voiceRes);
        if (freshToken) {
          listWorkspaceAssignees({ accessToken: freshToken })
            .then((res) => {
              if (active) setAssignees(res.assignees || []);
            })
            .catch(() => {});
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(
          err instanceof Error ? err.message : "Unable to load workspace data."
        );
      })
      .finally(() => {
        if (active) setLoadingWorkspace(false);
      });

    return () => {
      active = false;
    };
  }, [applyWorkspaceData, fetchWorkspaceData, supabase]);

  // Clean up media & preview URLs on unmount
  useEffect(() => {
    return () => {
      stopTimer();
      stopSpeechRecognition();
      stopVisualizationAndStream();
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [stopSpeechRecognition, stopTimer, stopVisualizationAndStream]);

  useEffect(() => {
    return () => {
      if (audioPreviewUrl) {
        URL.revokeObjectURL(audioPreviewUrl);
      }
    };
  }, [audioPreviewUrl]);

  // Warn on tab switch or page unload while actively recording
  useEffect(() => {
    const onVisibility = () => {
      if (
        document.hidden &&
        (recordingStateRef.current === "recording" ||
          recordingStateRef.current === "paused")
      ) {
        setTabSwitchNotice(
          "Tab was switched while recording. Audio capture continues, though some browsers throttle Web Speech recognition in background tabs. Use Gemini audio transcription after stopping for complete accuracy."
        );
      }
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (
        recordingStateRef.current === "recording" ||
        recordingStateRef.current === "paused"
      ) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, []);

  const startWaveformLoop = useCallback((stream: MediaStream) => {
    try {
      const AudioContextCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioContextCtor) return;
      const ctx = new AudioContextCtor();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      source.connect(analyser);
      audioCtxRef.current = ctx;
      analyserRef.current = analyser;

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!analyserRef.current) return;
        if (recordingStateRef.current === "recording") {
          analyserRef.current.getByteFrequencyData(dataArray);
          const nextBars = Array.from({ length: 24 }, (_, idx) => {
            const val = dataArray[idx % dataArray.length] || 0;
            return Math.max(8, Math.min(100, Math.round((val / 255) * 100)));
          });
          setWaveformBars(nextBars);
        } else {
          setWaveformBars(Array.from({ length: 24 }, () => 8));
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch {
      // Waveform visualization is optional; ignore AudioContext errors
    }
  }, []);

  const startTimerLoop = useCallback(() => {
    stopTimer();
    resumedAtRef.current = Date.now();
    timerIntervalRef.current = window.setInterval(() => {
      const activeMs =
        resumedAtRef.current !== null ? Date.now() - resumedAtRef.current : 0;
      const totalSec = Math.floor((accumulatedMsRef.current + activeMs) / 1000);
      elapsedSecondsRef.current = totalSec;
      setElapsedSeconds(totalSec);
    }, 250);
  }, [stopTimer]);

  const startBrowserSpeech = useCallback(
    (langCode: string) => {
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) {
        setSpeechStatusNotice(
          "Live browser speech-to-text is not supported in this browser. Your audio is still being recorded and can be transcribed accurately with Gemini once stopped."
        );
        return;
      }

      stopSpeechRecognition();
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = langCode;
      lastFinalIdxRef.current = 0;
      speechActiveRef.current = true;
      setSpeechStatusNotice("");

      rec.onresult = (event) => {
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const text = result[0]?.transcript || "";
          if (result.isFinal) {
            if (i >= lastFinalIdxRef.current) {
              lastFinalIdxRef.current = i + 1;
              const stamp = formatDuration(elapsedSecondsRef.current);
              setLiveSegments((prev) => {
                const updated = appendUniqueTranscriptSegment(prev, text, stamp);
                setTranscriptText(formatSegmentsToTranscriptText(updated));
                return updated;
              });
            }
          } else {
            interim += text;
          }
        }
        setInterimText(interim.trim());
      };

      rec.onerror = (event) => {
        if (event.error === "no-speech") return;
        if (event.error === "not-allowed" || event.error === "service-not-allowed") {
          setSpeechStatusNotice(
            "Browser speech recognition permission was blocked; audio recording continues via MediaRecorder."
          );
          speechActiveRef.current = false;
          return;
        }
        if (event.error === "network") {
          setSpeechStatusNotice(
            "Live browser speech recognition encountered a network error; audio recording continues and can be transcribed with Gemini."
          );
        }
      };

      rec.onend = () => {
        setInterimText("");
        // Auto-restart while recording is active (Chrome stops continuous recognition periodically)
        if (speechActiveRef.current && recordingStateRef.current === "recording") {
          lastFinalIdxRef.current = 0;
          try {
            rec.start();
          } catch {
            // Ignore restart race
          }
        }
      };

      try {
        rec.start();
        speechRecRef.current = rec;
      } catch {
        setSpeechStatusNotice(
          "Unable to start live speech recognition; audio is still being recorded."
        );
      }
    },
    [stopSpeechRecognition]
  );

  function setLocalAudioBlob(
    blob: Blob | null,
    fileName: string,
    kind: "microphone" | "upload" | null
  ) {
    setAudioPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return blob ? URL.createObjectURL(blob) : null;
    });
    setAudioBlob(blob);
    setAudioFileName(fileName);
    setAudioSourceKind(kind);
  }

  async function startRecording() {
    setMicError("");
    setError("");
    setSuccess("");
    setTabSwitchNotice("");

    if (!selectedMeetingId) {
      setMicError("Select or create a meeting before starting a recording.");
      return;
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      setMicError(
        "Audio recording is not supported in this browser. Try Chrome, Edge, Firefox, or Safari over HTTPS/localhost."
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;

      const mimeType = pickSupportedRecorderMimeType(
        typeof MediaRecorder.isTypeSupported === "function"
          ? (m) => MediaRecorder.isTypeSupported(m)
          : undefined
      );
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      audioChunksRef.current = [];
      accumulatedMsRef.current = 0;
      elapsedSecondsRef.current = 0;
      setElapsedSeconds(0);
      setLiveSegments([]);
      setTranscriptText("");
      setActiveTranscriptId(null);
      setSpeakerLabelsSupported(false);
      setLocalAudioBlob(null, "", null);

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          audioChunksRef.current.push(e.data);
        }
      };

      recorder.onstop = () => {
        const finalMime = recorder.mimeType || mimeType || "audio/webm";
        const blob = new Blob(audioChunksRef.current, { type: finalMime });
        const ext = fileExtensionForMime(finalMime);
        const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
        if (blob.size > 0) {
          setLocalAudioBlob(blob, `meeting-recording-${stamp}${ext}`, "microphone");
        }
        stopTimer();
        stopSpeechRecognition();
        stopVisualizationAndStream();
      };

      // Handle microphone hardware disconnect / OS revocation mid-recording
      stream.getAudioTracks().forEach((track) => {
        track.onended = () => {
          if (
            recordingStateRef.current === "recording" ||
            recordingStateRef.current === "paused"
          ) {
            recordingStateRef.current = "interrupted";
            setRecordingState("interrupted");
            setMicError(
              "Microphone connection was interrupted. Captured audio up to this point has been preserved below."
            );
            if (recorder.state !== "inactive") {
              recorder.stop();
            }
          }
        };
      });

      mediaRecorderRef.current = recorder;
      recordingStateRef.current = "recording";
      setRecordingState("recording");
      recorder.start(1000);
      startTimerLoop();
      startWaveformLoop(stream);
      startBrowserSpeech(language);
    } catch (err) {
      stopVisualizationAndStream();
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        setMicError(
          "Microphone permission was denied. Allow microphone access in your browser site settings and try again."
        );
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        setMicError(
          "No microphone device was found. Connect a microphone or upload an audio file instead."
        );
      } else if (name === "NotReadableError" || name === "TrackStartError") {
        setMicError(
          "Your microphone is currently in use by another application."
        );
      } else {
        setMicError(
          err instanceof Error
            ? err.message
            : "Unable to access microphone for recording."
        );
      }
    }
  }

  function pauseRecording() {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state !== "recording") return;
    if (resumedAtRef.current !== null) {
      accumulatedMsRef.current += Date.now() - resumedAtRef.current;
      resumedAtRef.current = null;
    }
    recorder.pause();
    recordingStateRef.current = "paused";
    setRecordingState("paused");
    stopTimer();
    stopSpeechRecognition();
  }

  function resumeRecording() {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state !== "paused") return;
    recorder.resume();
    recordingStateRef.current = "recording";
    setRecordingState("recording");
    startTimerLoop();
    startBrowserSpeech(language);
  }

  function stopRecording() {
    const recorder = mediaRecorderRef.current;
    if (resumedAtRef.current !== null) {
      accumulatedMsRef.current += Date.now() - resumedAtRef.current;
      resumedAtRef.current = null;
    }
    recordingStateRef.current = "stopped";
    setRecordingState("stopped");
    if (recorder && recorder.state !== "inactive") {
      recorder.stop();
    } else {
      stopTimer();
      stopSpeechRecognition();
      stopVisualizationAndStream();
    }
  }

  function discardRecording() {
    if (
      (recordingState === "recording" || recordingState === "paused") &&
      !window.confirm("Discard the active recording and captured audio?")
    ) {
      return;
    }
    const recorder = mediaRecorderRef.current;
    recordingStateRef.current = "idle";
    setRecordingState("idle");
    audioChunksRef.current = [];
    accumulatedMsRef.current = 0;
    elapsedSecondsRef.current = 0;
    setElapsedSeconds(0);
    setInterimText("");
    setLiveSegments([]);
    setMicError("");
    setTabSwitchNotice("");
    setLocalAudioBlob(null, "", null);
    if (recorder && recorder.state !== "inactive") {
      recorder.onstop = null;
      recorder.stop();
    }
    stopTimer();
    stopSpeechRecognition();
    stopVisualizationAndStream();
  }

  function handleSelectedAudioFile(file: File | undefined | null) {
    if (!file) return;
    setError("");
    setSuccess("");
    const check = validateAudioFile(file);
    if (!check.valid) {
      setError(check.error);
      return;
    }
    setLocalAudioBlob(file, file.name, "upload");
    setActiveTranscriptId(null);
    setSuccess(
      `Ready to transcribe "${file.name}" (${formatFileSize(file.size)}).`
    );
  }

  function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    handleSelectedAudioFile(file);
    e.target.value = "";
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    handleSelectedAudioFile(file);
  }

  async function handleTranscribeAudio() {
    setError("");
    setSuccess("");
    if (!selectedMeetingId) {
      setError("Please select a meeting before transcribing audio.");
      return;
    }
    if (!audioBlob) {
      setError("Record audio or upload an audio file first.");
      return;
    }
    if (voiceStatus && !voiceStatus.configured) {
      setError(voiceStatus.message);
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setTranscribing(true);
    setUploadProgress(0);

    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (!accessToken) {
        window.location.replace("/login?next=/live-transcription");
        return;
      }

      const result = await transcribeAudioFile({
        accessToken,
        meetingId: selectedMeetingId,
        file: audioBlob,
        fileName: audioFileName || "meeting-recording.webm",
        language,
        signal: controller.signal,
        onProgress: (pct) => setUploadProgress(pct),
      });

      setSpeakerLabelsSupported(result.speaker_identification_supported);
      if (result.segments.length > 0) {
        const mapped: LiveTranscriptSegment[] = result.segments.map((seg, idx) => ({
          id: `gem-${idx + 1}`,
          startTime: seg.start_time,
          endTime: seg.end_time,
          speaker: seg.speaker,
          text: seg.text,
        }));
        setLiveSegments(mapped);
        setTranscriptText(formatSegmentsToTranscriptText(mapped));
      } else {
        setLiveSegments([]);
        setTranscriptText(result.full_text);
      }

      setActiveTranscriptId(null);
      if (!result.full_text && result.segments.length === 0) {
        setSuccess(
          "Audio processed by Gemini, but no spoken words were detected in the recording."
        );
      } else {
        setSuccess(
          `Transcribed ${result.word_count} words via ${result.provider} (${result.model}).`
        );
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setError("Audio transcription was cancelled.");
      } else {
        setError(
          err instanceof Error
            ? err.message
            : "Unable to transcribe the audio recording."
        );
      }
    } finally {
      abortControllerRef.current = null;
      setTranscribing(false);
    }
  }

  function handleCancelTranscription() {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
  }

  async function handleQuickCreateMeeting(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const title = newMeetingTitle.trim();
    if (!title) return;
    setCreatingMeeting(true);
    setError("");
    try {
      const { data: userData } = await supabase.auth.getUser();
      if (!userData.user) {
        window.location.replace("/login?next=/live-transcription");
        return;
      }
      const { data, error: insertErr } = await supabase
        .from("meetings")
        .insert({
          owner_id: userData.user.id,
          project_id: newMeetingProjectId || null,
          title,
          description: "Created from Live Transcription",
          scheduled_at: new Date().toISOString(),
          duration_minutes: 30,
          status: "scheduled",
        })
        .select("id,project_id,title,scheduled_at,status")
        .single();
      if (insertErr) throw insertErr;

      const created = data as MeetingRecord;
      setMeetings((prev) => [created, ...prev]);
      setSelectedMeetingId(created.id);
      setNewMeetingTitle("");
      setNewMeetingProjectId("");
      setShowCreateMeeting(false);
      setSuccess(`Meeting "${created.title}" created and selected.`);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to create meeting."
      );
    } finally {
      setCreatingMeeting(false);
    }
  }

  async function saveRecordingToPrivateStorage(params: {
    userId: string;
    meetingId: string;
    projectId: string | null;
    transcriptId: string;
  }): Promise<{ saved: boolean; notice?: string }> {
    if (!audioBlob || !audioSourceKind) return { saved: false };

    const safeName = sanitizeStorageFileName(
      audioFileName || `recording-${Date.now()}.webm`
    );
    const storagePath = `${params.userId}/${params.meetingId}/${Date.now()}-${safeName}`;
    const mimeType = audioBlob.type || "audio/webm";

    const { error: uploadErr } = await supabase.storage
      .from("meeting-recordings")
      .upload(storagePath, audioBlob, {
        contentType: mimeType,
        upsert: false,
      });

    if (uploadErr) {
      if (isMissingResourceError(uploadErr)) {
        setStorageAvailable(false);
        return {
          saved: false,
          notice:
            "Transcript saved, but private Storage bucket 'meeting-recordings' is not configured yet. Run supabase/voice_recordings_storage.sql in Supabase SQL Editor to persist audio files.",
        };
      }
      return {
        saved: false,
        notice: `Transcript saved, but audio storage failed: ${uploadErr.message}`,
      };
    }

    const { error: metaErr } = await supabase.from("meeting_recordings").insert({
      owner_id: params.userId,
      meeting_id: params.meetingId,
      project_id: params.projectId,
      transcript_id: params.transcriptId,
      storage_path: storagePath,
      file_name: safeName,
      mime_type: mimeType,
      file_size_bytes: audioBlob.size,
      duration_seconds:
        audioSourceKind === "microphone" && elapsedSeconds > 0
          ? elapsedSeconds
          : null,
      source_kind: audioSourceKind,
    });

    if (metaErr) {
      // Clean up orphaned storage object if metadata insert fails
      await supabase.storage.from("meeting-recordings").remove([storagePath]);
      if (isMissingResourceError(metaErr)) {
        setStorageAvailable(false);
      }
      return {
        saved: false,
        notice: `Transcript saved, but recording metadata table failed: ${metaErr.message}`,
      };
    }

    return { saved: true };
  }

  async function persistTranscriptRecord(): Promise<SavedTranscriptRecord | null> {
    const cleaned = transcriptText.trim();
    if (!selectedMeetingId) {
      setError("Select a meeting first.");
      return null;
    }
    if (!cleaned) {
      setError("Transcript text cannot be empty.");
      return null;
    }

    const { data: userData } = await supabase.auth.getUser();
    if (!userData.user) {
      window.location.replace("/login?next=/live-transcription");
      return null;
    }

    const meeting = meetings.find((m) => m.id === selectedMeetingId);
    const wordCount = cleaned.split(/\s+/).filter(Boolean).length;

    if (activeTranscriptId) {
      const { data: updated, error: updErr } = await supabase
        .from("meeting_transcripts")
        .update({
          content: cleaned,
          word_count: wordCount,
          meeting_id: selectedMeetingId,
          project_id: meeting?.project_id ?? null,
        })
        .eq("id", activeTranscriptId)
        .eq("owner_id", userData.user.id)
        .select("*")
        .single();

      if (updErr) throw updErr;
      return updated as SavedTranscriptRecord;
    }

    const sourceType: "paste" | "upload" = audioBlob ? "upload" : "paste";
    const fileName =
      audioFileName ||
      (liveSegments.length > 0 ? "live-mic-transcript.txt" : null);

    const { data: inserted, error: insErr } = await supabase
      .from("meeting_transcripts")
      .insert({
        owner_id: userData.user.id,
        meeting_id: selectedMeetingId,
        project_id: meeting?.project_id ?? null,
        source_type: sourceType,
        file_name: fileName,
        content: cleaned,
        word_count: wordCount,
      })
      .select("*")
      .single();

    if (insErr) throw insErr;
    const savedRow = inserted as SavedTranscriptRecord;
    setActiveTranscriptId(savedRow.id);

    if (audioBlob) {
      const storageOutcome = await saveRecordingToPrivateStorage({
        userId: userData.user.id,
        meetingId: selectedMeetingId,
        projectId: meeting?.project_id ?? null,
        transcriptId: savedRow.id,
      });
      if (storageOutcome.notice) {
        setSuccess(storageOutcome.notice);
      }
    }

    return savedRow;
  }

  async function handleSaveTranscriptOnly() {
    setError("");
    setSuccess("");
    setSavingTranscript(true);
    try {
      const saved = await persistTranscriptRecord();
      if (!saved) return;
      await refreshAll();
      setActiveTranscriptId(saved.id);
      setSuccess((prev) => prev || "Transcript saved to your workspace.");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to save transcript."
      );
    } finally {
      setSavingTranscript(false);
    }
  }

  async function handleAnalyzeTranscript() {
    setError("");
    setSuccess("");

    if (!selectedMeetingId) {
      setError("Please select a meeting to associate with this analysis.");
      return;
    }

    const cleaned = transcriptText.trim();
    const wordCount = cleaned ? cleaned.split(/\s+/).filter(Boolean).length : 0;
    if (cleaned.length < 20 || wordCount < 3) {
      setError(
        "Transcript needs at least 20 characters and 3 words before running Gemini analysis."
      );
      return;
    }

    if (aiStatus && !aiStatus.configured) {
      setError(aiStatus.message);
      return;
    }

    setAnalyzing(true);
    try {
      const [{ data: userData }, { data: sessionData }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.auth.getSession(),
      ]);

      const user = userData.user;
      const accessToken = sessionData.session?.access_token;
      if (!user || !accessToken) {
        window.location.replace("/login?next=/live-transcription");
        return;
      }

      const savedTranscript = await persistTranscriptRecord();
      if (!savedTranscript) return;

      const meeting = meetings.find((m) => m.id === selectedMeetingId);
      const project = meeting?.project_id
        ? projects.find((p) => p.id === meeting.project_id)
        : undefined;

      const aiResult = await analyzeTranscript({
        accessToken,
        meeting_id: selectedMeetingId,
        meeting_title: meeting?.title,
        project_name: project?.name,
        meeting_date: meeting?.scheduled_at,
        transcript: cleaned,
      });

      const baseInsightPayload = {
        owner_id: user.id,
        meeting_id: selectedMeetingId,
        project_id: meeting?.project_id ?? null,
        transcript_id: savedTranscript.id,
        summary: aiResult.analysis.summary,
        key_points: aiResult.analysis.key_points,
        decisions: aiResult.analysis.decisions,
        risks: aiResult.analysis.risks,
        provider: aiResult.provider,
        model: aiResult.model,
      };
      const extendedInsightPayload = {
        ...baseInsightPayload,
        detailed_summary: aiResult.analysis.detailed_summary || null,
        topics: aiResult.analysis.topics || [],
        questions: aiResult.analysis.unresolved_questions || [],
        follow_up_recommendations:
          aiResult.analysis.follow_up_recommendations || [],
      };
      let insightRes = await supabase
        .from("meeting_insights")
        .insert(extendedInsightPayload)
        .select("*")
        .single();
      if (
        insightRes.error &&
        /column|schema cache|pgrst204/i.test(insightRes.error.message || "")
      ) {
        insightRes = await supabase
          .from("meeting_insights")
          .insert(baseInsightPayload)
          .select("*")
          .single();
      }
      const { data: insightRow, error: insightErr } = insightRes;

      if (insightErr) throw insightErr;

      if (aiResult.analysis.action_items.length > 0) {
        const seenInBatch = new Set<string>();
        const rowsToInsert = aiResult.analysis.action_items
          .map((item) => {
            const fp = normalizeTextFingerprint(item.title);
            return {
              owner_id: user.id,
              insight_id: insightRow.id,
              meeting_id: selectedMeetingId,
              project_id: meeting?.project_id ?? null,
              title: item.title.trim(),
              description: (item.description || "").trim(),
              suggested_owner: item.suggested_owner?.trim() || null,
              priority: item.priority || "medium",
              due_date: item.due_date || null,
              status: "pending",
              fingerprint: fp || item.title.trim().toLowerCase(),
            };
          })
          .filter((row) => {
            if (!row.title || seenInBatch.has(row.fingerprint)) return false;
            seenInBatch.add(row.fingerprint);
            return true;
          });

        if (rowsToInsert.length > 0) {
          const { error: actionErr } = await supabase
            .from("meeting_action_items")
            .insert(rowsToInsert);
          if (actionErr) throw actionErr;
        }
      }

      setExtraTopics(aiResult.analysis.topics || []);
      setExtraFollowUps(aiResult.analysis.follow_up_recommendations || []);
      await refreshAll();
      setSelectedInsightId(insightRow.id);
      setActiveTranscriptId(savedTranscript.id);
      setSuccess(
        "Transcript saved and analyzed with Gemini. Review extracted decisions, risks, and action items below."
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Unable to analyze transcript with Gemini."
      );
    } finally {
      setAnalyzing(false);
    }
  }

  function updateDraft(id: string, patch: Partial<DraftActionItem>) {
    setDrafts((prev) => ({
      ...prev,
      [id]: {
        ...(prev[id] || {
          title: "",
          description: "",
          suggested_owner: "",
          priority: "medium",
          due_date: "",
          project_id: "",
        }),
        ...patch,
      },
    }));
  }

  const existingTaskFingerprints = useMemo(() => {
    const keys = new Set<string>();
    existingTasks.forEach((task) => {
      keys.add(`${task.project_id || "none"}::${normalizeTextFingerprint(task.title)}`);
    });
    return keys;
  }, [existingTasks]);

  function isDuplicateTask(title: string, projectId: string): boolean {
    const fp = normalizeTextFingerprint(title);
    if (!fp) return false;
    return existingTaskFingerprints.has(`${projectId || "none"}::${fp}`);
  }

  async function approveActionItem(item: ActionItemRecord) {
    if (savingItemId === item.id || item.status !== "pending") return;

    setError("");
    setSuccess("");
    const draft = drafts[item.id];
    const title = (draft?.title ?? item.title).trim();
    if (!title) {
      setError("Task title cannot be empty.");
      return;
    }

    const projectId = (draft?.project_id ?? item.project_id ?? "").trim() || null;
    const fp = normalizeTextFingerprint(title) || title.toLowerCase();
    const assignedTo = (draft?.assigned_to ?? "").trim() || null;
    const selectedMember = assignedTo
      ? assignees.find((a) => a.user_id === assignedTo)
      : undefined;
    const suggestedOwner =
      (draft?.suggested_owner ?? item.suggested_owner ?? "").trim() ||
      selectedMember?.display_name ||
      null;
    const dueDate = normalizeIsoDate(draft?.due_date ?? item.due_date);
    const priority = draft?.priority ?? item.priority ?? "medium";

    setSavingItemId(item.id);
    try {
      const { data: userData } = await supabase.auth.getUser();
      if (!userData.user) {
        window.location.replace("/login?next=/live-transcription");
        return;
      }

      const { data: existingApproved, error: approvedErr } = await supabase
        .from("meeting_action_items")
        .select("id")
        .eq("owner_id", userData.user.id)
        .eq("meeting_id", item.meeting_id)
        .eq("fingerprint", fp)
        .eq("status", "approved")
        .limit(1);
      if (approvedErr) throw approvedErr;

      if ((existingApproved || []).length > 0) {
        setError(
          `An action item for "${title}" has already been approved for this meeting.`
        );
        return;
      }

      let taskQuery = supabase
        .from("tasks")
        .select("id,title,project_id")
        .eq("owner_id", userData.user.id);
      taskQuery = projectId
        ? taskQuery.eq("project_id", projectId)
        : taskQuery.is("project_id", null);

      const { data: currentProjectTasks, error: checkErr } = await taskQuery;
      if (checkErr) throw checkErr;

      if (
        (currentProjectTasks || []).some(
          (t) => normalizeTextFingerprint(t.title) === fp
        )
      ) {
        setError(
          `A task named "${title}" already exists in Tasks for this project.`
        );
        return;
      }

      const meeting = meetings.find((m) => m.id === item.meeting_id);
      const rawDesc = (draft?.description ?? item.description ?? "").trim();
      const contextNotes: string[] = [];
      if (suggestedOwner && !rawDesc.includes(`Suggested owner: ${suggestedOwner}`)) {
        contextNotes.push(`Suggested owner: ${suggestedOwner}`);
      }
      if (meeting && !rawDesc.includes(`From meeting: ${meeting.title}`)) {
        contextNotes.push(`From meeting: ${meeting.title}`);
      }
      const fullDescription = [rawDesc, contextNotes.join("\n")]
        .filter(Boolean)
        .join("\n\n");

      // Preserve existing assigned_to UUID safeguard: do not insert non-UUID names into tasks.assigned_to.
      const baseTaskInsert = {
        owner_id: userData.user.id,
        project_id: projectId,
        title,
        description: fullDescription,
        priority,
        status: "todo",
        due_date: dueDate,
      };
      let taskInsertRes = await supabase
        .from("tasks")
        .insert({
          ...baseTaskInsert,
          source_meeting_id: item.meeting_id,
          assigned_to: assignedTo,
          assignee_name: suggestedOwner,
        })
        .select("id,project_id,title,status")
        .single();
      if (
        taskInsertRes.error &&
        /column|schema cache|pgrst204/i.test(taskInsertRes.error.message || "")
      ) {
        taskInsertRes = await supabase
          .from("tasks")
          .insert(baseTaskInsert)
          .select("id,project_id,title,status")
          .single();
      }
      const { data: createdTask, error: insertErr } = taskInsertRes;

      if (insertErr) throw insertErr;

      const freshToken = await getValidAccessToken(supabase);
      if (freshToken) {
        await notifyTaskEvent({
          accessToken: freshToken,
          taskId: createdTask.id,
        }).catch(() => undefined);
      }

      const { error: updateErr } = await supabase
        .from("meeting_action_items")
        .update({
          title,
          description: rawDesc,
          suggested_owner: suggestedOwner,
          priority,
          due_date: dueDate,
          project_id: projectId,
          fingerprint: fp,
          status: "approved",
          task_id: createdTask.id,
          approved_at: new Date().toISOString(),
        })
        .eq("id", item.id)
        .eq("owner_id", userData.user.id);

      if (updateErr) {
        await supabase.from("tasks").delete().eq("id", createdTask.id);
        throw updateErr;
      }

      setExistingTasks((prev) => [...prev, createdTask as ExistingTaskRecord]);
      setActionItems((prev) =>
        prev.map((row) =>
          row.id === item.id
            ? {
                ...row,
                title,
                description: rawDesc,
                suggested_owner: suggestedOwner,
                priority,
                due_date: dueDate,
                project_id: projectId,
                fingerprint: fp,
                status: "approved",
                task_id: createdTask.id,
              }
            : row
        )
      );
      setSuccess(`Approved "${title}" and saved to Tasks.`);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to approve action item."
      );
    } finally {
      setSavingItemId(null);
    }
  }

  async function dismissActionItem(item: ActionItemRecord) {
    if (savingItemId === item.id || item.status !== "pending") return;
    setSavingItemId(item.id);
    setError("");
    try {
      const { data: userData } = await supabase.auth.getUser();
      if (!userData.user) return;
      const { error: updErr } = await supabase
        .from("meeting_action_items")
        .update({ status: "dismissed" })
        .eq("id", item.id)
        .eq("owner_id", userData.user.id);
      if (updErr) throw updErr;
      setActionItems((prev) =>
        prev.map((r) => (r.id === item.id ? { ...r, status: "dismissed" } : r))
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to dismiss action item."
      );
    } finally {
      setSavingItemId(null);
    }
  }

  const selectedInsight = useMemo(
    () => insights.find((i) => i.id === selectedInsightId) ?? null,
    [insights, selectedInsightId]
  );

  const selectedInsightActions = useMemo(
    () =>
      selectedInsight
        ? actionItems.filter((a) => a.insight_id === selectedInsight.id)
        : [],
    [actionItems, selectedInsight]
  );

  async function approveAllPending() {
    const selectedActions = selectedInsight
      ? actionItems.filter((a) => a.insight_id === selectedInsight.id)
      : [];
    const pending = selectedActions.filter((item) => {
      if (item.status !== "pending") return false;
      const draft = drafts[item.id];
      const title = (draft?.title ?? item.title).trim();
      const projectId = (draft?.project_id ?? item.project_id ?? "").trim();
      return Boolean(title) && !isDuplicateTask(title, projectId);
    });
    if (pending.length === 0) {
      setError("No non-duplicate pending action items to approve.");
      return;
    }
    setBatchApproving(true);
    for (const item of pending) {
      await approveActionItem(item);
    }
    setBatchApproving(false);
  }

  async function loadSignedRecordingUrl(rec: SavedRecordingRecord) {
    setLoadingSignedId(rec.id);
    setError("");
    try {
      const { data, error: signErr } = await supabase.storage
        .from("meeting-recordings")
        .createSignedUrl(rec.storage_path, 300);
      if (signErr || !data?.signedUrl) {
        throw signErr || new Error("Unable to generate signed playback URL.");
      }
      setSignedAudioUrls((prev) => ({ ...prev, [rec.id]: data.signedUrl }));
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to load private audio playback."
      );
    } finally {
      setLoadingSignedId(null);
    }
  }

  async function deleteSavedRecording(rec: SavedRecordingRecord) {
    if (
      !window.confirm(
        `Delete recording "${rec.file_name}" permanently from private storage?`
      )
    ) {
      return;
    }
    setError("");
    try {
      const { data: userData } = await supabase.auth.getUser();
      if (!userData.user) return;
      await supabase.storage.from("meeting-recordings").remove([rec.storage_path]);
      const { error: delErr } = await supabase
        .from("meeting_recordings")
        .delete()
        .eq("id", rec.id)
        .eq("owner_id", userData.user.id);
      if (delErr) throw delErr;
      setSavedRecordings((prev) => prev.filter((r) => r.id !== rec.id));
      setSuccess(`Deleted recording "${rec.file_name}".`);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to delete recording."
      );
    }
  }

  async function deleteSavedTranscript(tr: SavedTranscriptRecord) {
    if (
      !window.confirm(
        "Delete this saved transcript permanently? Linked AI insights will remain unless deleted separately."
      )
    ) {
      return;
    }
    setError("");
    try {
      const { data: userData } = await supabase.auth.getUser();
      if (!userData.user) return;
      const { error: delErr } = await supabase
        .from("meeting_transcripts")
        .delete()
        .eq("id", tr.id)
        .eq("owner_id", userData.user.id);
      if (delErr) throw delErr;
      if (activeTranscriptId === tr.id) {
        setActiveTranscriptId(null);
      }
      setSavedTranscripts((prev) => prev.filter((row) => row.id !== tr.id));
      setSuccess("Transcript deleted.");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to delete transcript."
      );
    }
  }

  function openSavedTranscript(tr: SavedTranscriptRecord) {
    setSelectedMeetingId(tr.meeting_id);
    setTranscriptText(tr.content);
    setActiveTranscriptId(tr.id);
    const parsedSegs = parseTranscriptTextToSegments(tr.content);
    setLiveSegments(parsedSegs);
    setSpeakerLabelsSupported(parsedSegs.some((s) => Boolean(s.speaker)));
    const matchingInsight = insights.find((i) => i.transcript_id === tr.id);
    if (matchingInsight) {
      setSelectedInsightId(matchingInsight.id);
    }
    setExtraTopics([]);
    setExtraFollowUps([]);
    setSuccess("Loaded saved transcript into the editor.");
  }

  async function handlePreviewEgressVideo(row: EgressRecordingRow) {
    setLoadingEgressPreviewId(row.id);
    setEgressError("");
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) throw new Error("Sign in required.");
      const res = await getEgressRecordingDownloadUrl({
        accessToken: session.access_token,
        egressRowId: row.id,
      });
      setEgressPreviewUrls((prev) => ({ ...prev, [row.id]: res.url }));
    } catch (err) {
      setEgressError(
        err instanceof Error ? err.message : "Unable to load signed video preview."
      );
    } finally {
      setLoadingEgressPreviewId(null);
    }
  }

  async function handleTranscribeEgress(row: EgressRecordingRow) {
    setTranscribingEgressId(row.id);
    setEgressError("");
    setError("");
    setSuccess("");
    setEgressStageMessage("Downloading private MP4 from Supabase Storage...");

    const t1 = window.setTimeout(
      () => setEgressStageMessage("Extracting audio track with FFmpeg..."),
      1500
    );
    const t2 = window.setTimeout(
      () =>
        setEgressStageMessage(
          "Transcribing audio and generating AI insights with Gemini..."
        ),
      4000
    );

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) {
        window.location.replace("/login?next=/live-transcription");
        return;
      }

      const res = await transcribeEgressRecording({
        accessToken: session.access_token,
        egressRowId: row.id,
        language,
        autoAnalyze: true,
      });

      setSelectedMeetingId(res.meeting_id);

      if (res.is_silent) {
        setTranscriptText("");
        setLiveSegments([]);
        setSpeakerLabelsSupported(false);
        setSuccess(
          `Processed "${res.file_name}": no spoken dialogue was detected in the recording audio.`
        );
        return;
      }

      setTranscriptText(res.full_text);
      setLiveSegments(
        res.segments.map((seg, idx) => ({
          id: `egress-${row.id}-${idx}`,
          startTime: seg.start_time,
          endTime: seg.end_time,
          speaker: seg.speaker,
          text: seg.text,
        }))
      );
      setSpeakerLabelsSupported(res.speaker_identification_supported);
      await refreshAll();
      const savedTrId =
        res.transcript_record && typeof res.transcript_record.id === "string"
          ? res.transcript_record.id
          : null;
      const savedInId =
        res.insight_record && typeof res.insight_record.id === "string"
          ? res.insight_record.id
          : null;
      if (savedTrId) setActiveTranscriptId(savedTrId);
      if (savedInId) setSelectedInsightId(savedInId);
      setSuccess(
        `Extracted audio from "${res.file_name}", generated a ${res.word_count}-word transcript via ${res.model}, and extracted AI meeting intelligence.`
      );
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "Unable to transcribe the recorded video.";
      setEgressError(msg);
      setError(msg);
    } finally {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      setTranscribingEgressId(null);
      setEgressStageMessage("");
    }
  }

  async function handleCopyTranscript() {
    if (!transcriptText.trim()) return;
    try {
      await navigator.clipboard.writeText(transcriptText);
      setCopiedTranscript(true);
      window.setTimeout(() => setCopiedTranscript(false), 2000);
    } catch {
      setError("Clipboard copy failed in this browser.");
    }
  }

  const meetingsById = useMemo(
    () => new Map(meetings.map((m) => [m.id, m])),
    [meetings]
  );

  const transcriptMatchingLines = useMemo(() => {
    const q = transcriptSearch.trim().toLowerCase();
    if (!q || !transcriptText.trim()) return [];
    return transcriptText
      .split("\n")
      .map((line, idx) => ({ lineNumber: idx + 1, text: line }))
      .filter((item) => item.text.toLowerCase().includes(q));
  }, [transcriptSearch, transcriptText]);

  const filteredHistoryTranscripts = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    if (!q) return savedTranscripts;
    return savedTranscripts.filter((tr) => {
      const mTitle = meetingsById.get(tr.meeting_id)?.title || "";
      return (
        tr.content.toLowerCase().includes(q) ||
        (tr.file_name || "").toLowerCase().includes(q) ||
        mTitle.toLowerCase().includes(q)
      );
    });
  }, [historySearch, meetingsById, savedTranscripts]);

  const wordCount = transcriptText.trim()
    ? transcriptText.trim().split(/\s+/).length
    : 0;

  return (
    <main className="min-h-screen bg-[#0b1020] text-white">
      {/* Header */}
      <header className="sticky top-0 z-20 border-b border-white/10 bg-[#0b1020]/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1550px] flex-wrap items-center justify-between gap-4 px-5 py-4 md:px-8">
          <div className="flex items-center gap-4">
            <Link
              href="/"
              className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-xs font-semibold text-gray-300 transition hover:border-blue-400/50 hover:text-white"
            >
              <ArrowLeft size={14} /> Dashboard
            </Link>
            <div>
              <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight">
                <Mic size={21} className="text-rose-400" />
                Live Meeting Transcription &amp; Voice Intelligence
              </h1>
              <p className="text-xs text-gray-400">
                Record meetings, upload audio, edit transcripts, and extract Gemini insights into Tasks
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {[
              { href: "/meetings", label: "Meetings", icon: Video },
              { href: "/ai-insights", label: "AI Insights", icon: BrainCircuit },
              { href: "/project-assistant", label: "Assistant", icon: Bot },
              { href: "/tasks", label: "Tasks", icon: ListTodo },
              { href: "/reports", label: "Reports", icon: BarChart3 },
              { href: "/calendar", label: "Calendar", icon: CalendarDays },
            ].map((nav) => {
              const Icon = nav.icon;
              return (
                <Link
                  key={nav.href}
                  href={nav.href}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-2 text-xs font-medium text-gray-300 transition hover:border-white/25 hover:text-white"
                >
                  <Icon size={13} /> {nav.label}
                </Link>
              );
            })}
            <UserProfile variant="avatar" />
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-[1550px] space-y-6 px-5 py-6 md:px-8">
        {/* Privacy, Consent & Provider Status Banner */}
        <section className="grid gap-4 lg:grid-cols-[1.35fr_1fr]">
          <div className="flex items-start gap-3 rounded-2xl border border-indigo-500/25 bg-[#151c30] p-4">
            <ShieldCheck size={20} className="mt-0.5 shrink-0 text-indigo-400" />
            <div className="text-xs leading-5 text-gray-300">
              <p className="font-semibold text-white">
                Recording Consent &amp; Transcription Privacy Notice
              </p>
              <p className="mt-1 text-gray-400">
                Always obtain consent from all meeting participants before recording.
                Browser live speech-to-text (Web Speech API, when supported) streams
                microphone audio to your browser&apos;s speech service. Local audio is
                captured via <code>MediaRecorder</code> and sent only when you trigger
                Gemini transcription or save to private Supabase Storage.
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-2xl border border-white/10 bg-[#151c30] p-4">
            <div className="flex items-start gap-3">
              <div
                className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                  backendOffline
                    ? "bg-rose-500/15 text-rose-400"
                    : voiceStatus?.configured
                    ? "bg-emerald-500/15 text-emerald-400"
                    : "bg-amber-500/15 text-amber-300"
                }`}
              >
                {loadingWorkspace ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : voiceStatus?.configured ? (
                  <Sparkles size={18} />
                ) : (
                  <AlertTriangle size={18} />
                )}
              </div>
              <div className="text-xs">
                <p className="font-semibold text-white">
                  {backendOffline
                    ? "FastAPI Backend Offline"
                    : voiceStatus?.configured
                    ? `Gemini Audio & AI Ready (${voiceStatus.model})`
                    : "Gemini Transcription Not Configured"}
                </p>
                <p className="mt-1 text-gray-400">
                  {backendOffline
                    ? "Start FastAPI on port 8000 for audio transcription and Gemini analysis."
                    : voiceStatus?.message || "Checking provider capabilities..."}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void refreshAll()}
              className="shrink-0 rounded-lg border border-white/10 bg-[#0b1020] p-2 text-gray-300 hover:text-white"
              title="Refresh workspace & backend status"
            >
              <RefreshCw size={15} className={loadingWorkspace ? "animate-spin" : ""} />
            </button>
          </div>
        </section>

        {aiTablesMissing && (
          <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200">
            AI Meeting Intelligence tables are missing. Run{" "}
            <code>supabase/ai_meeting_intelligence.sql</code> in Supabase SQL Editor.
          </div>
        )}

        {!storageAvailable && (
          <div className="flex items-start gap-2.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200">
            <Info size={16} className="mt-0.5 shrink-0" />
            <p>
              Private audio storage bucket (<code>meeting-recordings</code>) is not
              set up yet. Transcripts and AI insights still save normally; run{" "}
              <code>supabase/voice_recordings_storage.sql</code> in Supabase SQL Editor
              when ready to persist private audio files.
            </p>
          </div>
        )}

        {error && (
          <div className="flex items-start justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
            <span>{error}</span>
            <button type="button" onClick={() => setError("")} aria-label="Dismiss error">
              <X size={16} />
            </button>
          </div>
        )}

        {success && (
          <div className="flex items-start justify-between gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300">
            <span>{success}</span>
            <button
              type="button"
              onClick={() => setSuccess("")}
              aria-label="Dismiss message"
            >
              <X size={16} />
            </button>
          </div>
        )}

        {/* Meeting Selector & Quick Create */}
        <section className="rounded-2xl border border-white/10 bg-[#151c30] p-5">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div className="flex-1">
              <label className="mb-2 block text-xs font-semibold uppercase tracking-wider text-gray-400">
                1. Active Meeting
              </label>
              <div className="flex flex-wrap items-center gap-3">
                <select
                  value={selectedMeetingId}
                  onChange={(e) => setSelectedMeetingId(e.target.value)}
                  className="min-w-[260px] flex-1 rounded-xl border border-white/10 bg-[#0b1020] px-3.5 py-2.5 text-sm text-white outline-none focus:border-blue-400"
                >
                  {meetings.length === 0 ? (
                    <option value="">No meetings yet — create one →</option>
                  ) : (
                    meetings.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.title} — {new Date(m.scheduled_at).toLocaleDateString()} (
                        {m.status})
                      </option>
                    ))
                  )}
                </select>
                <button
                  type="button"
                  onClick={() => setShowCreateMeeting((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-blue-400/30 bg-blue-500/15 px-3.5 py-2.5 text-xs font-semibold text-blue-300 transition hover:bg-blue-500/25"
                >
                  <Plus size={14} /> Quick Create Meeting
                </button>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <label className="text-xs text-gray-400">
                Speech Language
                <select
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  disabled={recordingState === "recording"}
                  className="mt-1 block rounded-xl border border-white/10 bg-[#0b1020] px-3 py-2 text-xs text-white outline-none focus:border-blue-400 disabled:opacity-50"
                >
                  {SPEECH_LANGUAGES.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {showCreateMeeting && (
            <form
              onSubmit={handleQuickCreateMeeting}
              className="mt-4 grid gap-3 rounded-xl border border-white/10 bg-[#0b1020] p-4 sm:grid-cols-[1fr_220px_auto]"
            >
              <input
                type="text"
                required
                value={newMeetingTitle}
                onChange={(e) => setNewMeetingTitle(e.target.value)}
                placeholder="New meeting title (e.g. Sprint 14 Review)"
                className="rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-sm text-white outline-none focus:border-blue-400"
              />
              <select
                value={newMeetingProjectId}
                onChange={(e) => setNewMeetingProjectId(e.target.value)}
                className="rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-sm text-white outline-none focus:border-blue-400"
              >
                <option value="">No project</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={creatingMeeting}
                  className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                >
                  {creatingMeeting ? "Creating..." : "Create"}
                </button>
                <button
                  type="button"
                  onClick={() => setShowCreateMeeting(false)}
                  className="rounded-lg border border-white/10 px-3 py-2 text-xs text-gray-300"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </section>

        {/* Recording + Audio Upload Grid */}
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
          {/* Live Microphone Recording Panel */}
          <section className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-xl">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-base font-bold">
                  <Mic size={18} className="text-rose-400" />
                  2A. Live Microphone Recording
                </h2>
                <p className="mt-0.5 text-xs text-gray-400">
                  Captures audio with MediaRecorder and live browser speech-to-text when supported
                </p>
              </div>

              <div className="flex items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold uppercase ${
                    recordingState === "recording"
                      ? "bg-rose-500/20 text-rose-300"
                      : recordingState === "paused"
                      ? "bg-amber-500/20 text-amber-300"
                      : recordingState === "interrupted"
                      ? "bg-rose-500/20 text-rose-300"
                      : "bg-slate-500/20 text-gray-300"
                  }`}
                >
                  {recordingState === "recording" && (
                    <span className="h-2 w-2 animate-pulse rounded-full bg-rose-400" />
                  )}
                  {recordingState}
                </span>
                <span className="rounded-lg border border-white/10 bg-[#0b1020] px-3 py-1 font-mono text-sm font-bold text-white">
                  {formatDuration(elapsedSeconds)}
                </span>
              </div>
            </div>

            {/* Waveform Visualizer */}
            <div className="mt-5 flex h-20 items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-[#0b1020] px-4">
              {waveformBars.map((heightPct, idx) => (
                <div
                  key={idx}
                  className={`w-2 rounded-full transition-all duration-100 ${
                    recordingState === "recording"
                      ? "bg-gradient-to-t from-indigo-500 to-rose-400"
                      : recordingState === "paused"
                      ? "bg-amber-400/50"
                      : "bg-white/10"
                  }`}
                  style={{ height: `${heightPct}%` }}
                />
              ))}
            </div>

            {/* Controls */}
            <div className="mt-4 flex flex-wrap gap-2.5">
              {(recordingState === "idle" ||
                recordingState === "stopped" ||
                recordingState === "interrupted") && (
                <button
                  type="button"
                  onClick={() => void startRecording()}
                  disabled={!selectedMeetingId}
                  className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:opacity-50"
                >
                  <Mic size={15} /> Start Recording
                </button>
              )}

              {recordingState === "recording" && (
                <button
                  type="button"
                  onClick={pauseRecording}
                  className="inline-flex items-center gap-2 rounded-xl bg-amber-600 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-amber-500"
                >
                  <Pause size={15} /> Pause
                </button>
              )}

              {recordingState === "paused" && (
                <button
                  type="button"
                  onClick={resumeRecording}
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-emerald-500"
                >
                  <Play size={15} /> Resume
                </button>
              )}

              {(recordingState === "recording" || recordingState === "paused") && (
                <button
                  type="button"
                  onClick={stopRecording}
                  className="inline-flex items-center gap-2 rounded-xl bg-slate-700 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-slate-600"
                >
                  <Square size={14} /> Stop
                </button>
              )}

              {(recordingState !== "idle" || audioSourceKind === "microphone") && (
                <button
                  type="button"
                  onClick={discardRecording}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#0b1020] px-3.5 py-2.5 text-xs font-medium text-gray-300 transition hover:border-rose-500/40 hover:text-rose-300"
                >
                  <Trash2 size={14} /> Discard
                </button>
              )}
            </div>

            {/* Browser Speech Recognition Status & Interim Text */}
            <div className="mt-4 space-y-2">
              {!speechApiSupported && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-xs text-amber-200">
                  <MicOff size={15} className="mt-0.5 shrink-0" />
                  <span>
                    Real-time browser speech recognition (Web Speech API) is unavailable
                    in this browser. Audio is still captured cleanly with MediaRecorder
                    and can be transcribed via Gemini after stopping.
                  </span>
                </div>
              )}

              {speechStatusNotice && (
                <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-xs text-amber-200">
                  {speechStatusNotice}
                </div>
              )}

              {tabSwitchNotice && (
                <div className="rounded-xl border border-blue-500/25 bg-blue-500/10 p-3 text-xs text-blue-200">
                  {tabSwitchNotice}
                </div>
              )}

              {micError && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
                  {micError}
                </div>
              )}

              {(recordingState === "recording" || interimText) && (
                <div className="rounded-xl border border-white/10 bg-[#0b1020] p-3">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-indigo-300">
                    Live Interim Speech
                  </p>
                  <p className="mt-1 min-h-[20px] text-xs italic text-gray-300">
                    {interimText || "Listening for speech..."}
                  </p>
                </div>
              )}
            </div>
          </section>

          {/* Audio File Upload & Gemini Transcription Panel */}
          <section className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-xl">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-2 text-base font-bold">
                  <FileAudio size={18} className="text-blue-400" />
                  2B. Upload Audio &amp; Gemini Transcription
                </h2>
                <p className="mt-0.5 text-xs text-gray-400">
                  Supported: {SUPPORTED_AUDIO_EXTENSIONS.join(", ")} · Max{" "}
                  {voiceStatus?.max_file_size_mb || 50} MB
                </p>
              </div>
            </div>

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={handleDrop}
              className={`mt-4 flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-6 text-center transition ${
                dragActive
                  ? "border-blue-400 bg-blue-500/10"
                  : "border-white/15 bg-[#0b1020]"
              }`}
            >
              <Upload size={24} className="text-blue-400" />
              <p className="mt-2 text-xs font-semibold text-gray-200">
                Drag and drop a meeting audio recording here
              </p>
              <p className="mt-1 text-[11px] text-gray-400">
                MP3, WAV, M4A, WebM, OGG, AAC, or FLAC (up to 50 MB)
              </p>
              <label className="mt-3 inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-white/10 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-white/20">
                <Upload size={13} /> Browse Audio File
                <input
                  type="file"
                  accept=".mp3,.wav,.m4a,.webm,.ogg,.aac,.flac,audio/*"
                  onChange={handleFileInputChange}
                  className="hidden"
                />
              </label>
            </div>

            {/* Playback preview & Gemini Transcription Trigger */}
            {audioBlob && audioPreviewUrl && (
              <div className="mt-4 space-y-3 rounded-xl border border-white/10 bg-[#0b1020] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <p className="truncate font-semibold text-white">
                      {audioFileName}
                    </p>
                    <p className="text-[11px] text-gray-400">
                      {audioSourceKind === "microphone"
                        ? "Microphone capture"
                        : "Uploaded recording"}{" "}
                      · {formatFileSize(audioBlob.size)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setLocalAudioBlob(null, "", null)}
                    className="text-xs text-gray-400 hover:text-rose-300"
                  >
                    Clear audio
                  </button>
                </div>

                <audio controls src={audioPreviewUrl} className="w-full" />

                {transcribing && (
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-[11px] text-blue-300">
                      <span>
                        {uploadProgress < 100
                          ? "Uploading audio..."
                          : "Gemini is transcribing audio..."}
                      </span>
                      <span>{uploadProgress}%</span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-white/10">
                      <div
                        className="h-full rounded-full bg-blue-500 transition-all"
                        style={{ width: `${uploadProgress}%` }}
                      />
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleTranscribeAudio()}
                    disabled={
                      transcribing ||
                      !selectedMeetingId ||
                      Boolean(voiceStatus && !voiceStatus.configured)
                    }
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-blue-500 disabled:opacity-50"
                  >
                    {transcribing ? (
                      <>
                        <Loader2 size={14} className="animate-spin" />
                        Transcribing...
                      </>
                    ) : (
                      <>
                        <Sparkles size={14} />
                        Generate Complete Transcript with Gemini
                      </>
                    )}
                  </button>

                  {transcribing && (
                    <button
                      type="button"
                      onClick={handleCancelTranscription}
                      className="rounded-xl border border-rose-500/30 bg-rose-500/15 px-3.5 py-2.5 text-xs font-semibold text-rose-300 hover:bg-rose-500/25"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>

        {/* Cloud Video Recordings (LiveKit MP4 -> Audio Extraction -> Gemini) */}
        {(() => {
          const meetingVideos = egressRecordings.filter(
            (r) => !selectedMeetingId || r.meeting_id === selectedMeetingId
          );
          if (meetingVideos.length === 0 && !requestedEgressId) return null;
          return (
            <section className="rounded-2xl border border-indigo-400/20 bg-[#151c30] p-6 shadow-xl">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
                <div>
                  <h2 className="flex items-center gap-2 text-base font-bold">
                    <Film size={18} className="text-indigo-400" />
                    2C. Recorded Video Meetings (MP4 → Audio → Gemini)
                  </h2>
                  <p className="mt-0.5 text-xs text-gray-400">
                    Extract audio safely from completed private LiveKit MP4 recordings and generate timestamped Gemini transcripts &amp; tasks.
                  </p>
                </div>
                <Link
                  href="/recordings"
                  className="text-xs font-semibold text-indigo-300 hover:underline"
                >
                  View all recordings →
                </Link>
              </div>

              {egressStageMessage && (
                <div className="mt-4 flex items-center gap-2.5 rounded-xl border border-indigo-400/30 bg-indigo-500/10 px-4 py-3 text-xs text-indigo-200">
                  <Loader2 size={15} className="animate-spin text-indigo-400" />
                  <span>{egressStageMessage}</span>
                </div>
              )}

              {egressError && (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
                  <span>{egressError}</span>
                  {requestedEgressId &&
                    meetingVideos.some((v) => v.id === requestedEgressId) && (
                      <button
                        type="button"
                        onClick={() => {
                          const target = meetingVideos.find(
                            (v) => v.id === requestedEgressId
                          );
                          if (target) void handleTranscribeEgress(target);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1 font-semibold text-white hover:bg-rose-500"
                      >
                        <RotateCcw size={12} /> Retry
                      </button>
                    )}
                </div>
              )}

              {meetingVideos.length === 0 ? (
                <p className="mt-4 text-xs text-gray-400">
                  No completed LiveKit video recordings found for this meeting yet.
                </p>
              ) : (
                <div className="mt-4 space-y-3">
                  {meetingVideos.map((vid) => {
                    const isBusy = transcribingEgressId === vid.id;
                    const isHighlighted = requestedEgressId === vid.id;
                    const previewUrl = egressPreviewUrls[vid.id];
                    const fileLabel =
                      (vid.file_location || "").split("/").pop() || vid.room_name;
                    return (
                      <div
                        key={vid.id}
                        className={`rounded-xl border p-4 ${
                          isHighlighted
                            ? "border-indigo-400/60 bg-[#0b1020]"
                            : "border-white/10 bg-[#0b1020]"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="min-w-0 space-y-1">
                            <p className="truncate text-sm font-semibold text-white">
                              {meetingsById.get(vid.meeting_id)?.title || vid.room_name}{" "}
                              <span className="text-xs font-normal text-gray-400">
                                ({fileLabel})
                              </span>
                            </p>
                            <p className="text-[11px] text-gray-400">
                              {vid.duration_seconds
                                ? `Duration: ${formatDuration(vid.duration_seconds)} · `
                                : ""}
                              {vid.file_size_bytes
                                ? `Size: ${formatFileSize(vid.file_size_bytes)} · `
                                : ""}
                              Recorded {new Date(vid.started_at).toLocaleString()}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={loadingEgressPreviewId === vid.id}
                              onClick={() => void handlePreviewEgressVideo(vid)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-gray-200 hover:bg-white/10 disabled:opacity-50"
                            >
                              {loadingEgressPreviewId === vid.id ? (
                                <Loader2 size={13} className="animate-spin" />
                              ) : (
                                <Play size={13} />
                              )}
                              Preview MP4
                            </button>

                            <button
                              type="button"
                              disabled={Boolean(transcribingEgressId)}
                              onClick={() => void handleTranscribeEgress(vid)}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                            >
                              {isBusy ? (
                                <>
                                  <Loader2 size={13} className="animate-spin" />
                                  Extracting &amp; Transcribing...
                                </>
                              ) : egressError ? (
                                <>
                                  <RotateCcw size={13} />
                                  Retry MP4 Transcription
                                </>
                              ) : (
                                <>
                                  <Sparkles size={13} />
                                  Transcribe MP4 &amp; Analyze with Gemini
                                </>
                              )}
                            </button>
                          </div>
                        </div>

                        {previewUrl && (
                          <div className="mt-3">
                            <video
                              controls
                              src={previewUrl}
                              className="max-h-72 w-full rounded-lg bg-black"
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })()}

        {/* Transcript Editor & Chronological Segments */}
        <section className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-xl">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-4">
            <div>
              <h2 className="flex items-center gap-2 text-base font-bold">
                <FileText size={18} className="text-indigo-400" />
                3. Transcript Editor
              </h2>
              <p className="mt-0.5 text-xs text-gray-400">
                Edit, search, copy, save to Supabase, or analyze with Gemini ({wordCount}{" "}
                words)
                {speakerLabelsSupported && " · Neutral speaker labels detected"}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-[#0b1020] px-3 py-1.5">
                <Search size={13} className="text-gray-400" />
                <input
                  value={transcriptSearch}
                  onChange={(e) => setTranscriptSearch(e.target.value)}
                  placeholder="Search transcript..."
                  className="w-36 bg-transparent text-xs text-white outline-none placeholder:text-gray-500"
                />
              </div>

              <button
                type="button"
                onClick={() => void handleCopyTranscript()}
                disabled={!transcriptText.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#0b1020] px-3 py-2 text-xs font-medium text-gray-300 hover:text-white disabled:opacity-40"
              >
                {copiedTranscript ? <Check size={13} /> : <Copy size={13} />}
                {copiedTranscript ? "Copied" : "Copy"}
              </button>

              <button
                type="button"
                onClick={() => void handleSaveTranscriptOnly()}
                disabled={savingTranscript || !transcriptText.trim() || !selectedMeetingId}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#0b1020] px-3.5 py-2 text-xs font-semibold text-white hover:border-blue-400/50 disabled:opacity-40"
              >
                {savingTranscript ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Save size={13} />
                )}
                {activeTranscriptId ? "Update Transcript" : "Save Transcript"}
              </button>

              <button
                type="button"
                onClick={() => void handleAnalyzeTranscript()}
                disabled={
                  analyzing ||
                  !transcriptText.trim() ||
                  !selectedMeetingId ||
                  Boolean(aiStatus && !aiStatus.configured)
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-40"
              >
                {analyzing ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <BrainCircuit size={14} />
                )}
                {analyzing
                  ? "Analyzing..."
                  : activeTranscriptId
                  ? "Reprocess with Gemini AI"
                  : "Save & Analyze with Gemini"}
              </button>
            </div>
          </div>

          <div className="mt-4 grid gap-4 lg:grid-cols-[1fr_340px]">
            <div>
              <textarea
                rows={10}
                value={transcriptText}
                onChange={(e) => setTranscriptText(e.target.value)}
                placeholder="Live speech segments or Gemini audio transcription will appear here. You can also edit or paste transcript text directly..."
                className="w-full rounded-xl border border-white/10 bg-[#0b1020] p-4 font-mono text-xs leading-6 text-gray-100 outline-none focus:border-blue-400"
              />
              {transcriptSearch.trim() && (
                <div className="mt-2 rounded-xl border border-blue-500/20 bg-[#0b1020] p-3 text-xs">
                  <p className="font-semibold text-blue-300">
                    Search matches: {transcriptMatchingLines.length} line(s)
                  </p>
                  {transcriptMatchingLines.slice(0, 5).map((m) => (
                    <p key={m.lineNumber} className="mt-1 truncate text-gray-300">
                      <span className="text-gray-500">L{m.lineNumber}:</span> {m.text}
                    </p>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-xl border border-white/10 bg-[#0b1020] p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">
                Chronological Segments ({liveSegments.length})
              </p>
              {liveSegments.length === 0 ? (
                <p className="mt-3 text-xs text-gray-500">
                  Timestamped segments appear here during live speech recognition or
                  after Gemini audio transcription.
                </p>
              ) : (
                <div className="mt-3 max-h-[250px] space-y-2 overflow-y-auto pr-1">
                  {liveSegments.map((seg) => (
                    <div
                      key={seg.id}
                      className="rounded-lg border border-white/5 bg-[#151c30] p-2.5 text-xs"
                    >
                      <div className="flex items-center gap-2 text-[10px] text-gray-400">
                        {seg.startTime && (
                          <span className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-blue-300">
                            {seg.startTime}
                            {seg.endTime ? `–${seg.endTime}` : ""}
                          </span>
                        )}
                        {seg.speaker && (
                          <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 font-semibold text-indigo-300">
                            {seg.speaker}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-gray-200">{seg.text}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Bottom Workspace: Gemini Insights + Action Items (Left) & History (Right) */}
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-[1.45fr_1fr]">
          {/* Gemini Insights & Action Items */}
          <div className="space-y-6">
            {!selectedInsight ? (
              <section className="flex min-h-[280px] flex-col items-center justify-center rounded-2xl border border-dashed border-white/15 bg-[#151c30] p-8 text-center">
                <BrainCircuit size={38} className="text-indigo-400" />
                <h2 className="mt-3 text-base font-bold">
                  No AI Insights Selected Yet
                </h2>
                <p className="mt-1 max-w-md text-xs text-gray-400">
                  Record or upload a meeting, then click{" "}
                  <strong>Save &amp; Analyze with Gemini</strong> to extract
                  summaries, topics, decisions, risks, follow-up recommendations,
                  and actionable tasks.
                </p>
              </section>
            ) : (
              <>
                <section className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-xl">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-full border border-blue-400/30 bg-blue-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-blue-300">
                          {selectedInsight.provider} · {selectedInsight.model}
                        </span>
                        {(() => {
                          const src = getInsightSourceInfo(selectedInsight);
                          return (
                            <span
                              className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                                src.kind === "audio"
                                  ? "border-emerald-400/30 bg-emerald-500/15 text-emerald-300"
                                  : src.kind === "combined"
                                  ? "border-violet-400/30 bg-violet-500/15 text-violet-300"
                                  : "border-amber-400/30 bg-amber-500/15 text-amber-300"
                              }`}
                            >
                              Source: {src.label}
                            </span>
                          );
                        })()}
                      </div>
                      <h2 className="mt-2 text-lg font-bold">
                        {meetingsById.get(selectedInsight.meeting_id)?.title ||
                          "Meeting Intelligence"}
                      </h2>
                    </div>
                    <Link
                      href={`/ai-insights?insightId=${selectedInsight.id}`}
                      className="text-xs font-semibold text-blue-400 hover:underline"
                    >
                      Open in AI Insights →
                    </Link>
                  </div>

                  <div className="mt-4 space-y-4">
                    <div>
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-blue-300">
                        Meeting Summary
                      </h3>
                      <p className="mt-1.5 rounded-xl border border-white/10 bg-[#0b1020] p-3.5 text-sm leading-6 text-gray-200">
                        {selectedInsight.summary}
                      </p>
                    </div>

                    {extraTopics.length > 0 && (
                      <div>
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-indigo-300">
                          Main Discussion Topics
                        </h3>
                        <div className="mt-1.5 flex flex-wrap gap-2">
                          {extraTopics.map((topic, idx) => (
                            <span
                              key={idx}
                              className="rounded-full border border-indigo-400/30 bg-indigo-500/15 px-3 py-1 text-xs text-indigo-200"
                            >
                              {topic}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="grid gap-4 md:grid-cols-2">
                      <div>
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-300">
                          Key Points ({selectedInsight.key_points.length})
                        </h3>
                        <ul className="mt-2 space-y-1.5">
                          {selectedInsight.key_points.map((pt, idx) => (
                            <li
                              key={idx}
                              className="rounded-lg border border-white/5 bg-[#0b1020] px-3 py-2 text-xs text-gray-300"
                            >
                              • {pt}
                            </li>
                          ))}
                        </ul>
                      </div>

                      <div>
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
                          Decisions Made ({selectedInsight.decisions.length})
                        </h3>
                        {selectedInsight.decisions.length === 0 ? (
                          <p className="mt-2 text-xs text-gray-500">
                            No explicit decisions confirmed.
                          </p>
                        ) : (
                          <div className="mt-2 space-y-2">
                            {selectedInsight.decisions.map((d, idx) => (
                              <div
                                key={idx}
                                className="rounded-lg border border-emerald-500/20 bg-[#0b1020] p-2.5 text-xs"
                              >
                                <p className="font-medium text-white">{d.decision}</p>
                                {(d.owner || d.context) && (
                                  <p className="mt-1 text-[11px] text-gray-400">
                                    {d.owner ? `Owner: ${d.owner}` : ""}
                                    {d.owner && d.context ? " · " : ""}
                                    {d.context || ""}
                                  </p>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="grid gap-4 md:grid-cols-2">
                      <div>
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-amber-300">
                          Risks &amp; Blockers ({selectedInsight.risks.length})
                        </h3>
                        {selectedInsight.risks.length === 0 ? (
                          <p className="mt-2 text-xs text-gray-500">
                            No risks or blockers identified.
                          </p>
                        ) : (
                          <div className="mt-2 space-y-2">
                            {selectedInsight.risks.map((r, idx) => (
                              <div
                                key={idx}
                                className="rounded-lg border border-white/10 bg-[#0b1020] p-2.5 text-xs"
                              >
                                <span
                                  className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${riskBadgeClass(
                                    r.severity
                                  )}`}
                                >
                                  {r.kind} · {r.severity}
                                </span>
                                <p className="mt-1.5 text-gray-200">{r.risk}</p>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {extraFollowUps.length > 0 && (
                        <div>
                          <h3 className="text-xs font-semibold uppercase tracking-wider text-blue-300">
                            Follow-up Recommendations
                          </h3>
                          <ul className="mt-2 space-y-1.5">
                            {extraFollowUps.map((rec, idx) => (
                              <li
                                key={idx}
                                className="rounded-lg border border-blue-500/20 bg-[#0b1020] px-3 py-2 text-xs text-gray-300"
                              >
                                • {rec}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  </div>
                </section>

                {/* Action Item Review & Approval -> Tasks */}
                <section className="rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-xl">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
                    <div>
                      <h3 className="flex items-center gap-2 text-base font-bold">
                        <ClipboardCheck size={17} className="text-blue-400" />
                        Action Items → Tasks ({selectedInsightActions.length})
                      </h3>
                      <p className="mt-0.5 text-xs text-gray-400">
                        Review and edit before approving into Talk2Track Tasks
                      </p>
                    </div>
                    {selectedInsightActions.some((a) => a.status === "pending") && (
                      <button
                        type="button"
                        disabled={batchApproving}
                        onClick={() => void approveAllPending()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                      >
                        {batchApproving ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <CheckCircle2 size={13} />
                        )}
                        Approve All Non-Duplicates
                      </button>
                    )}
                  </div>

                  {selectedInsightActions.length === 0 ? (
                    <p className="mt-4 text-xs text-gray-400">
                      No explicit action items were found in this transcript.
                    </p>
                  ) : (
                    <div className="mt-4 space-y-3">
                      {selectedInsightActions.map((item) => {
                        const draft = drafts[item.id] || {
                          title: item.title,
                          description: item.description || "",
                          suggested_owner: item.suggested_owner || "",
                          assigned_to: "",
                          priority: item.priority || "medium",
                          due_date: item.due_date || "",
                          project_id: item.project_id || "",
                        };
                        const duplicate =
                          item.status === "pending" &&
                          isDuplicateTask(draft.title, draft.project_id);
                        const busy = savingItemId === item.id;

                        return (
                          <article
                            key={item.id}
                            className="rounded-xl border border-white/10 bg-[#0b1020] p-4"
                          >
                            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span
                                  className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${priorityBadgeClass(
                                    draft.priority
                                  )}`}
                                >
                                  {draft.priority}
                                </span>
                                {item.status === "approved" && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                                    <CheckCircle2 size={11} /> Saved to Tasks
                                  </span>
                                )}
                                {item.status === "dismissed" && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/20 px-2.5 py-0.5 text-[10px] font-semibold text-gray-400">
                                    <XCircle size={11} /> Dismissed
                                  </span>
                                )}
                                {duplicate && (
                                  <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                                    Duplicate in Tasks
                                  </span>
                                )}
                              </div>
                              {item.status === "approved" && (
                                <Link
                                  href="/tasks"
                                  className="text-xs font-semibold text-blue-400 hover:underline"
                                >
                                  Open Tasks →
                                </Link>
                              )}
                            </div>

                            {item.status === "pending" ? (
                              <div className="space-y-2.5">
                                <input
                                  type="text"
                                  value={draft.title}
                                  onChange={(e) =>
                                    updateDraft(item.id, { title: e.target.value })
                                  }
                                  className="w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-xs text-white outline-none focus:border-blue-400"
                                />
                                <textarea
                                  rows={2}
                                  value={draft.description}
                                  onChange={(e) =>
                                    updateDraft(item.id, {
                                      description: e.target.value,
                                    })
                                  }
                                  className="w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-xs text-white outline-none focus:border-blue-400"
                                />
                                <div className="grid gap-2 sm:grid-cols-4">
                                  <div className="space-y-1">
                                    <select
                                      aria-label="Assign participant account"
                                      value={draft.assigned_to}
                                      onChange={(e) => {
                                        const nextUid = e.target.value;
                                        const chosen = assignees.find(
                                          (a) => a.user_id === nextUid
                                        );
                                        updateDraft(item.id, {
                                          assigned_to: nextUid,
                                          suggested_owner: chosen
                                            ? chosen.display_name
                                            : draft.suggested_owner,
                                        });
                                      }}
                                      className="w-full rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-1.5 text-xs text-white outline-none"
                                    >
                                      <option value="">Unassigned / Custom</option>
                                      {assignees.map((a) => (
                                        <option key={a.user_id} value={a.user_id}>
                                          {formatAssigneeOptionLabel(a)}
                                        </option>
                                      ))}
                                    </select>
                                    <input
                                      type="text"
                                      placeholder="Owner name"
                                      value={draft.suggested_owner}
                                      onChange={(e) =>
                                        updateDraft(item.id, {
                                          suggested_owner: e.target.value,
                                        })
                                      }
                                      className="w-full rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-1 text-[11px] text-white outline-none"
                                    />
                                  </div>
                                  <select
                                    value={draft.project_id}
                                    onChange={(e) =>
                                      updateDraft(item.id, {
                                        project_id: e.target.value,
                                      })
                                    }
                                    className="rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-1.5 text-xs text-white outline-none"
                                  >
                                    <option value="">No project</option>
                                    {projects.map((p) => (
                                      <option key={p.id} value={p.id}>
                                        {p.name}
                                      </option>
                                    ))}
                                  </select>
                                  <select
                                    value={draft.priority}
                                    onChange={(e) =>
                                      updateDraft(item.id, {
                                        priority: e.target
                                          .value as DraftActionItem["priority"],
                                      })
                                    }
                                    className="rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-1.5 text-xs text-white outline-none"
                                  >
                                    <option value="low">Low</option>
                                    <option value="medium">Medium</option>
                                    <option value="high">High</option>
                                    <option value="urgent">Urgent</option>
                                  </select>
                                  <input
                                    type="date"
                                    value={draft.due_date}
                                    onChange={(e) =>
                                      updateDraft(item.id, {
                                        due_date: e.target.value,
                                      })
                                    }
                                    className="rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-1.5 text-xs text-white outline-none"
                                  />
                                </div>
                                <div className="flex gap-2">
                                  <button
                                    type="button"
                                    disabled={busy || duplicate}
                                    onClick={() => void approveActionItem(item)}
                                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-40"
                                  >
                                    {busy ? (
                                      <Loader2 size={12} className="animate-spin" />
                                    ) : (
                                      <CheckCircle2 size={12} />
                                    )}
                                    Approve &amp; Save to Tasks
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void dismissActionItem(item)}
                                    className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-gray-300 hover:text-white"
                                  >
                                    Dismiss
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="text-xs">
                                <p className="font-semibold text-white">{item.title}</p>
                                <p className="mt-1 text-gray-400">
                                  Owner: {item.suggested_owner || "Unassigned"} · Due:{" "}
                                  {item.due_date || "Not set"}
                                </p>
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              </>
            )}
          </div>

          {/* Right Column: Meeting Transcript & Private Recording History */}
          <aside className="space-y-6">
            <section className="rounded-2xl border border-white/10 bg-[#151c30] p-5 shadow-xl">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold">Transcript History</h2>
                  <p className="text-xs text-gray-400">
                    {savedTranscripts.length} saved transcript
                    {savedTranscripts.length === 1 ? "" : "s"}
                  </p>
                </div>
              </div>

              <div className="mt-3 flex items-center gap-2 rounded-lg border border-white/10 bg-[#0b1020] px-3 py-2">
                <Search size={13} className="text-gray-400" />
                <input
                  value={historySearch}
                  onChange={(e) => setHistorySearch(e.target.value)}
                  placeholder="Search saved transcripts..."
                  className="w-full bg-transparent text-xs text-white outline-none placeholder:text-gray-500"
                />
              </div>

              {filteredHistoryTranscripts.length === 0 ? (
                <p className="mt-4 rounded-xl border border-dashed border-white/10 bg-[#0b1020] p-4 text-center text-xs text-gray-400">
                  No saved transcripts match.
                </p>
              ) : (
                <div className="mt-4 max-h-[380px] space-y-2.5 overflow-y-auto pr-1">
                  {filteredHistoryTranscripts.map((tr) => {
                    const meeting = meetingsById.get(tr.meeting_id);
                    const linkedInsight = insights.find(
                      (i) => i.transcript_id === tr.id
                    );
                    return (
                      <div
                        key={tr.id}
                        className="rounded-xl border border-white/10 bg-[#0b1020] p-3.5 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate font-semibold text-white">
                              {meeting?.title || "Meeting"}
                            </p>
                            <p className="mt-0.5 text-[11px] text-gray-400">
                              {tr.word_count} words ·{" "}
                              {new Date(tr.created_at).toLocaleString()}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => void deleteSavedTranscript(tr)}
                            className="text-gray-500 hover:text-rose-400"
                            title="Delete transcript"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>

                        {linkedInsight && (
                          <p className="mt-2 line-clamp-2 text-[11px] text-gray-300">
                            {linkedInsight.summary}
                          </p>
                        )}

                        <div className="mt-2.5 flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => openSavedTranscript(tr)}
                            className="rounded-md bg-blue-600/20 px-2.5 py-1 text-[11px] font-semibold text-blue-300 hover:bg-blue-600/30"
                          >
                            Open in Editor
                          </button>
                          <Link
                            href="/meetings"
                            className="rounded-md border border-white/10 px-2.5 py-1 text-[11px] text-gray-300 hover:text-white"
                          >
                            Meeting
                          </Link>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Private Recording Storage History */}
            <section className="rounded-2xl border border-white/10 bg-[#151c30] p-5 shadow-xl">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="flex items-center gap-2 text-base font-bold">
                    <Volume2 size={16} className="text-indigo-400" />
                    Private Audio Recordings
                  </h2>
                  <p className="text-xs text-gray-400">
                    Short-lived signed playback URLs only
                  </p>
                </div>
              </div>

              {!storageAvailable ? (
                <p className="mt-3 text-xs text-gray-400">
                  Run <code>supabase/voice_recordings_storage.sql</code> to enable
                  private cloud audio storage.
                </p>
              ) : savedRecordings.length === 0 ? (
                <p className="mt-3 rounded-xl border border-dashed border-white/10 bg-[#0b1020] p-4 text-center text-xs text-gray-400">
                  No saved audio recordings yet.
                </p>
              ) : (
                <div className="mt-3 max-h-[300px] space-y-2.5 overflow-y-auto pr-1">
                  {savedRecordings.map((rec) => {
                    const signedUrl = signedAudioUrls[rec.id];
                    const meeting = meetingsById.get(rec.meeting_id);
                    return (
                      <div
                        key={rec.id}
                        className="rounded-xl border border-white/10 bg-[#0b1020] p-3 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate font-semibold text-white">
                              {rec.file_name}
                            </p>
                            <p className="mt-0.5 text-[11px] text-gray-400">
                              {meeting?.title || "Meeting"} ·{" "}
                              {formatFileSize(rec.file_size_bytes)}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => void deleteSavedRecording(rec)}
                            className="text-gray-500 hover:text-rose-400"
                            title="Delete recording"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>

                        {signedUrl ? (
                          <audio controls src={signedUrl} className="mt-2 w-full" />
                        ) : (
                          <button
                            type="button"
                            disabled={loadingSignedId === rec.id}
                            onClick={() => void loadSignedRecordingUrl(rec)}
                            className="mt-2 inline-flex items-center gap-1.5 rounded-md bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/20"
                          >
                            {loadingSignedId === rec.id ? (
                              <Loader2 size={11} className="animate-spin" />
                            ) : (
                              <Play size={11} />
                            )}
                            Load Private Audio
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}
