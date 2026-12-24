"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  CarouselLayout,
  ConnectionStateToast,
  FocusLayout,
  FocusLayoutContainer,
  GridLayout,
  LiveKitRoom,
  ParticipantTile,
  RoomAudioRenderer,
  useChat,
  useConnectionQualityIndicator,
  useConnectionState,
  useDataChannel,
  useLocalParticipant,
  useParticipants,
  useTracks,
} from "@livekit/components-react";
import "@livekit/components-styles";
import { ConnectionQuality, ConnectionState, DisconnectReason, Track } from "livekit-client";
import {
  AlertTriangle,
  ArrowLeft,
  Captions,
  Check,
  CheckSquare,
  Clock3,
  Copy,
  Crown,
  Disc,
  Hand,
  Layers,
  Loader2,
  Lock,
  Maximize2,
  MessageSquare,
  Mic,
  MicOff,
  Minimize2,
  MonitorUp,
  PencilRuler,
  PhoneOff,
  Power,
  RefreshCw,
  Send,
  Settings,
  Shield,
  Smile,
  UserCheck,
  UserMinus,
  Users,
  UserX,
  Video,
  VideoOff,
  VolumeX,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import BreakoutRoomsPanel from "@/components/meeting/BreakoutRoomsPanel";
import CollaborativeWhiteboard from "@/components/meeting/CollaborativeWhiteboard";
import LiveCaptionsController from "@/components/meeting/LiveCaptionsOverlay";
import MeetingSettingsModal, {
  MeetingLayoutMode,
} from "@/components/meeting/MeetingSettingsModal";
import ScreenAnnotationOverlay from "@/components/meeting/ScreenAnnotationOverlay";
import {
  AccessibleTaskRow,
  admitVideoParticipant,
  assignWorkspaceTask,
  EgressCapabilityStatus,
  endVideoRoom,
  formatAssigneeOptionLabel,
  getRoomRecordingStatus,
  getVideoRoomParticipants,
  getVideoRoomStatus,
  joinVideoRoom,
  listAccessibleTasks,
  listWorkspaceAssignees,
  muteVideoParticipant,
  rejectVideoParticipant,
  removeVideoParticipant,
  setRoomParticipantPermissions,
  startRoomRecording,
  stopRoomRecording,
  updateAccessibleTaskStatus,
  validateVideoInvite,
  VideoParticipantRow,
  VideoRoomInviteInfo,
  WorkspaceAssignee,
} from "@/lib/api";
import { createClient } from "@/lib/supabase/client";
import { buildMeetingInviteUrl, copyTextToClipboard } from "@/lib/clipboard";
import {
  getValidAccessToken,
  type SupabaseAuthClientLike,
} from "@/lib/supabase/session";
import { formatDuration } from "@/lib/voice";

type Phase =
  | "loading"
  | "invalid"
  | "ended"
  | "rejected"
  | "removed"
  | "lobby"
  | "waiting"
  | "in_room"
  | "left";

type ActiveSidebar = "none" | "participants" | "chat" | "breakout" | "tasks";

type FloatingReaction = {
  id: string;
  emoji: string;
  senderName: string;
};

const REACTION_EMOJIS = ["👍", "👏", "❤️", "😂", "🎉", "🔥"];

function describeMediaError(err: unknown, kind: "camera" | "microphone" | "screen"): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    if (kind === "screen") {
      return "Screen sharing permission was cancelled or denied.";
    }
    return `${kind === "camera" ? "Camera" : "Microphone"} permission was denied. Allow access in your browser site settings.`;
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return `No ${kind} device was detected on your computer.`;
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return `Your ${kind} is currently busy in another application.`;
  }
  return err instanceof Error ? err.message : `Unable to toggle ${kind}.`;
}

export default function VideoMeetingRoom({ inviteCode }: { inviteCode: string }) {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);

  const [phase, setPhase] = useState<Phase>("loading");
  const [errorMsg, setErrorMsg] = useState("");
  const [inviteInfo, setInviteInfo] = useState<VideoRoomInviteInfo | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [joining, setJoining] = useState(false);

  // Pre-join device preferences & local preview
  const [joinWithMic, setJoinWithMic] = useState(true);
  const [joinWithCam, setJoinWithCam] = useState(true);
  const [previewError, setPreviewError] = useState("");
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewStreamRef = useRef<MediaStream | null>(null);

  // Active room / session credentials (never expose API secret; only short-lived JWT)
  const [roomId, setRoomId] = useState<string | null>(null);
  const [meetingId, setMeetingId] = useState<string | null>(null);
  const [livekitUrl, setLivekitUrl] = useState<string | null>(null);
  const [roomToken, setRoomToken] = useState<string | null>(null);
  const [isHost, setIsHost] = useState(false);
  const [participantChatEnabled, setParticipantChatEnabled] = useState(true);
  const [waitingRoomEnabled, setWaitingRoomEnabled] = useState(true);
  const [meetingTitle, setMeetingTitle] = useState("Video Meeting");
  const [activeBreakout, setActiveBreakout] = useState<{
    breakoutId: string;
    breakoutName: string;
    livekitUrl: string;
    token: string;
  } | null>(null);

  const stopPreviewStream = useCallback(() => {
    if (previewStreamRef.current) {
      previewStreamRef.current.getTracks().forEach((t) => t.stop());
      previewStreamRef.current = null;
    }
    if (previewVideoRef.current) {
      previewVideoRef.current.srcObject = null;
    }
  }, []);

  const getFreshAccessToken = useCallback(async (): Promise<string | null> => {
    const token = await getValidAccessToken(
      supabase as unknown as SupabaseAuthClientLike,
      { minValiditySeconds: 30 }
    );
    if (!token) {
      router.replace(`/login?next=${encodeURIComponent(`/join/${inviteCode}`)}`);
      return null;
    }
    return token;
  }, [inviteCode, router, supabase]);

  // Initial invite validation
  useEffect(() => {
    let active = true;
    async function init() {
      try {
        const [{ data: userData, error: userErr }, freshToken] =
          await Promise.all([
            supabase.auth.getUser(),
            getValidAccessToken(supabase as unknown as SupabaseAuthClientLike),
          ]);
        if (!active) return;

        if (userErr || !userData.user || !freshToken) {
          router.replace(`/login?next=${encodeURIComponent(`/join/${inviteCode}`)}`);
          return;
        }

        const defaultName =
          (userData.user.user_metadata?.full_name as string | undefined)?.trim() ||
          userData.user.email?.split("@")[0] ||
          "Participant";

        const info = await validateVideoInvite({
          accessToken: freshToken,
          inviteCode,
        });
        if (!active) return;

        setInviteInfo(info);
        setRoomId(info.room_id);
        setMeetingId(info.meeting_id);
        setIsHost(info.is_host);
        setParticipantChatEnabled(info.participant_chat_enabled);
        setWaitingRoomEnabled(info.waiting_room_enabled);
        setMeetingTitle(info.title || "Video Meeting");
        setDisplayName(info.display_name || defaultName);

        if (
          info.room_status === "ended" ||
          info.room_status === "cancelled" ||
          info.meeting_status === "completed" ||
          info.meeting_status === "cancelled"
        ) {
          setPhase("ended");
          return;
        }
        if (!info.is_host && info.admission_status === "rejected") {
          setPhase("rejected");
          return;
        }
        if (!info.is_host && info.admission_status === "removed") {
          setPhase("removed");
          return;
        }
        if (!info.is_host && info.admission_status === "waiting") {
          setPhase("waiting");
          return;
        }

        setPhase("lobby");
      } catch (err) {
        if (!active) return;
        setErrorMsg(
          err instanceof Error
            ? err.message
            : "Invitation link is invalid or unavailable."
        );
        setPhase("invalid");
      }
    }

    void init();
    return () => {
      active = false;
      stopPreviewStream();
    };
  }, [inviteCode, router, stopPreviewStream, supabase]);

  // Pre-join camera/mic preview when in lobby
  useEffect(() => {
    if (phase !== "lobby") {
      stopPreviewStream();
      return;
    }

    let active = true;
    async function startPreview() {
      if (!joinWithCam && !joinWithMic) {
        stopPreviewStream();
        return;
      }
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        setPreviewError("Media devices API is unavailable in this browser.");
        return;
      }
      try {
        stopPreviewStream();
        const stream = await navigator.mediaDevices.getUserMedia({
          video: joinWithCam,
          audio: joinWithMic,
        });
        if (!active) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        previewStreamRef.current = stream;
        if (previewVideoRef.current && joinWithCam) {
          previewVideoRef.current.srcObject = stream;
        }
        setPreviewError("");
      } catch (err) {
        if (!active) return;
        setPreviewError(
          describeMediaError(err, joinWithCam ? "camera" : "microphone")
        );
      }
    }

    void startPreview();
    return () => {
      active = false;
      stopPreviewStream();
    };
  }, [joinWithCam, joinWithMic, phase, stopPreviewStream]);

  // Waiting-room polling
  useEffect(() => {
    if (phase !== "waiting" || !roomId) return;

    let active = true;
    const poll = async () => {
      try {
        const token = await getFreshAccessToken();
        if (!token || !active) return;
        const status = await getVideoRoomStatus({
          accessToken: token,
          roomId,
          issueToken: true,
        });
        if (!active) return;

        if (status.ended) {
          setPhase("ended");
          return;
        }
        if (status.admission_status === "rejected") {
          setPhase("rejected");
          return;
        }
        if (status.admission_status === "removed") {
          setPhase("removed");
          return;
        }
        if (
          status.admission_status === "active" &&
          status.token &&
          status.livekit_url
        ) {
          setRoomToken(status.token);
          setLivekitUrl(status.livekit_url);
          setIsHost(status.is_host);
          setParticipantChatEnabled(status.participant_chat_enabled);
          setPhase("in_room");
        }
      } catch {
        // Keep polling on transient network blips
      }
    };

    const timer = window.setInterval(() => void poll(), 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [getFreshAccessToken, phase, roomId]);

  async function handleJoinSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setErrorMsg("");
    const cleanName = displayName.trim();
    if (!cleanName) {
      setErrorMsg("Please enter a display name before joining.");
      return;
    }

    setJoining(true);
    stopPreviewStream();
    try {
      const accessToken = await getFreshAccessToken();
      if (!accessToken) return;

      const res = await joinVideoRoom({
        accessToken,
        inviteCode,
        displayName: cleanName,
      });

      setRoomId(res.room_id);
      setMeetingId(res.meeting_id);
      setIsHost(res.role === "host");
      setParticipantChatEnabled(res.participant_chat_enabled);
      setWaitingRoomEnabled(res.waiting_room_enabled);
      setMeetingTitle(res.meeting_title || meetingTitle);

      if (res.joined && res.token && res.livekit_url) {
        setRoomToken(res.token);
        setLivekitUrl(res.livekit_url);
        setPhase("in_room");
      } else {
        setPhase("waiting");
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Unable to join the video meeting.";
      if (message.toLowerCase().includes("declined")) {
        setPhase("rejected");
      } else if (message.toLowerCase().includes("removed")) {
        setPhase("removed");
      } else if (message.toLowerCase().includes("ended")) {
        setPhase("ended");
      } else {
        setErrorMsg(message);
      }
    } finally {
      setJoining(false);
    }
  }

  const handleRoomDisconnected = useCallback(
    async (reason?: DisconnectReason) => {
      if (activeBreakout) {
        setActiveBreakout(null);
        return;
      }
      setRoomToken(null);
      if (reason === DisconnectReason.PARTICIPANT_REMOVED) {
        setPhase("removed");
        return;
      }
      if (reason === DisconnectReason.ROOM_DELETED) {
        setPhase("ended");
        return;
      }
      if (roomId) {
        try {
          const accessToken = await getFreshAccessToken();
          if (accessToken) {
            const status = await getVideoRoomStatus({
              accessToken,
              roomId,
            });
            if (status.ended) {
              setPhase("ended");
              return;
            }
            if (status.admission_status === "removed") {
              setPhase("removed");
              return;
            }
          }
        } catch {
          // Fall back to left screen
        }
      }
      setPhase((prev) => (prev === "in_room" ? "left" : prev));
    },
    [activeBreakout, getFreshAccessToken, roomId]
  );

  // Terminal / status screens
  if (phase === "loading") {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center bg-[#0b1020] p-6 text-white">
        <Loader2 size={32} className="animate-spin text-indigo-400" />
        <p className="mt-4 text-sm text-gray-300">Validating meeting invitation...</p>
      </main>
    );
  }

  if (
    phase === "invalid" ||
    phase === "ended" ||
    phase === "rejected" ||
    phase === "removed" ||
    phase === "left"
  ) {
    const title =
      phase === "ended"
        ? "Meeting Has Ended"
        : phase === "rejected"
        ? "Join Request Declined"
        : phase === "removed"
        ? "Removed from Meeting"
        : phase === "left"
        ? "You Left the Meeting"
        : "Invalid Invitation Link";

    const subtitle =
      phase === "ended"
        ? "This meeting has been ended by the host or marked completed."
        : phase === "rejected"
        ? "The meeting host declined your request to join this session."
        : phase === "removed"
        ? "You were removed from this meeting by the host."
        : phase === "left"
        ? `You disconnected from "${meetingTitle}".`
        : errorMsg || "This invitation link is invalid, expired, or no longer accessible.";

    return (
      <main className="flex min-h-screen items-center justify-center bg-[#0b1020] p-6 text-white">
        <div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#151c30] p-7 text-center shadow-2xl">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-white/5 text-indigo-300">
            {phase === "left" ? <PhoneOff size={22} /> : <AlertTriangle size={22} />}
          </div>
          <h1 className="mt-4 text-xl font-bold">{title}</h1>
          <p className="mt-2 text-sm text-gray-400">{subtitle}</p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            {phase === "left" && (
              <button
                type="button"
                onClick={() => setPhase("lobby")}
                className="rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-indigo-500"
              >
                Rejoin Meeting
              </button>
            )}
            <Link
              href="/meetings"
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-[#0b1020] px-4 py-2.5 text-xs font-semibold text-gray-200 hover:text-white"
            >
              <ArrowLeft size={14} /> Back to Meetings
            </Link>
          </div>
        </div>
      </main>
    );
  }

  if (phase === "waiting") {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#0b1020] p-6 text-white">
        <div className="w-full max-w-md rounded-2xl border border-indigo-500/30 bg-[#151c30] p-8 text-center shadow-2xl">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-500/20 text-indigo-300">
            <Clock3 size={26} className="animate-pulse" />
          </div>
          <h1 className="mt-4 text-xl font-bold">{meetingTitle}</h1>
          <p className="mt-2 text-sm text-gray-300">
            You are in the waiting room as <strong>{displayName}</strong>.
          </p>
          <p className="mt-2 text-xs text-gray-400">
            Please wait while the host admits you. You will enter the video room automatically once approved.
          </p>
          <div className="mt-6 flex items-center justify-center gap-2 text-xs text-indigo-300">
            <Loader2 size={14} className="animate-spin" /> Checking admission status...
          </div>
          <Link
            href="/meetings"
            className="mt-6 inline-flex items-center gap-1.5 text-xs text-gray-400 hover:text-white"
          >
            <ArrowLeft size={13} /> Leave waiting room
          </Link>
        </div>
      </main>
    );
  }

  if (phase === "lobby") {
    return (
      <main className="min-h-screen bg-[#0b1020] px-4 py-8 text-white md:px-8">
        <div className="mx-auto max-w-4xl">
          <Link
            href="/meetings"
            className="inline-flex items-center gap-2 text-xs font-semibold text-indigo-300 hover:text-white"
          >
            <ArrowLeft size={14} /> Back to Meetings
          </Link>

          <div className="mt-5 grid gap-6 lg:grid-cols-[1.2fr_1fr]">
            {/* Camera / Audio Pre-Join Preview */}
            <section className="rounded-2xl border border-white/10 bg-[#151c30] p-5 shadow-2xl">
              <div className="relative flex aspect-video items-center justify-center overflow-hidden rounded-xl bg-[#0b1020]">
                {joinWithCam && !previewError ? (
                  <video
                    ref={previewVideoRef}
                    autoPlay
                    muted
                    playsInline
                    className="h-full w-full -scale-x-100 object-cover"
                  />
                ) : (
                  <div className="flex flex-col items-center text-center text-gray-400">
                    <VideoOff size={36} />
                    <p className="mt-2 text-xs">
                      {previewError || "Camera is turned off"}
                    </p>
                  </div>
                )}
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => setJoinWithMic((v) => !v)}
                  className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold transition ${
                    joinWithMic
                      ? "bg-white/10 text-white hover:bg-white/15"
                      : "bg-rose-600/25 text-rose-300 hover:bg-rose-600/35"
                  }`}
                >
                  {joinWithMic ? <Mic size={15} /> : <MicOff size={15} />}
                  {joinWithMic ? "Mic On" : "Mic Muted"}
                </button>

                <button
                  type="button"
                  onClick={() => setJoinWithCam((v) => !v)}
                  className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold transition ${
                    joinWithCam
                      ? "bg-white/10 text-white hover:bg-white/15"
                      : "bg-rose-600/25 text-rose-300 hover:bg-rose-600/35"
                  }`}
                >
                  {joinWithCam ? <Video size={15} /> : <VideoOff size={15} />}
                  {joinWithCam ? "Camera On" : "Camera Off"}
                </button>
              </div>
            </section>

            {/* Meeting Details & Join Form */}
            <form
              onSubmit={handleJoinSubmit}
              className="flex flex-col justify-between rounded-2xl border border-white/10 bg-[#151c30] p-6 shadow-2xl"
            >
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-indigo-500/20 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-300">
                    {inviteInfo?.is_host ? "Host Entry" : "Invited Participant"}
                  </span>
                  {inviteInfo?.waiting_room_enabled && !inviteInfo.is_host && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2.5 py-0.5 text-[11px] font-semibold text-amber-300">
                      <Shield size={11} /> Waiting Room Enabled
                    </span>
                  )}
                </div>

                <h1 className="mt-3 text-2xl font-bold">{meetingTitle}</h1>
                {inviteInfo?.description && (
                  <p className="mt-2 text-xs leading-5 text-gray-400">
                    {inviteInfo.description}
                  </p>
                )}

                <div className="mt-4 space-y-1.5 rounded-xl border border-white/10 bg-[#0b1020] p-3.5 text-xs text-gray-300">
                  <p>
                    <span className="text-gray-500">Host:</span>{" "}
                    {inviteInfo?.host_display_name || "Host"}
                  </p>
                  {inviteInfo?.scheduled_at && (
                    <p>
                      <span className="text-gray-500">Scheduled:</span>{" "}
                      {new Date(inviteInfo.scheduled_at).toLocaleString()}
                    </p>
                  )}
                </div>

                <label className="mt-5 block text-xs font-semibold text-gray-300">
                  Your display name
                  <input
                    type="text"
                    required
                    maxLength={80}
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Enter your name"
                    className="mt-1.5 w-full rounded-xl border border-white/10 bg-[#0b1020] px-3.5 py-2.5 text-sm text-white outline-none focus:border-indigo-400"
                  />
                </label>

                {errorMsg && (
                  <p className="mt-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
                    {errorMsg}
                  </p>
                )}
              </div>

              <button
                type="submit"
                disabled={joining}
                className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 py-3 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
              >
                {joining ? (
                  <>
                    <Loader2 size={16} className="animate-spin" /> Joining...
                  </>
                ) : inviteInfo?.waiting_room_enabled && !inviteInfo.is_host ? (
                  "Request to Join Meeting"
                ) : (
                  "Join Video Meeting"
                )}
              </button>
            </form>
          </div>
        </div>
      </main>
    );
  }

  // In-room LiveKit Video Conference
  if (!roomToken || !livekitUrl || !roomId) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#0b1020] text-sm text-gray-300">
        Connecting to LiveKit room...
      </main>
    );
  }

  const activeUrl = activeBreakout ? activeBreakout.livekitUrl : livekitUrl;
  const activeToken = activeBreakout ? activeBreakout.token : roomToken;

  return (
    <LiveKitRoom
      key={activeBreakout ? activeBreakout.breakoutId : "main-room"}
      serverUrl={activeUrl}
      token={activeToken}
      connect={true}
      audio={joinWithMic}
      video={joinWithCam}
      onDisconnected={(reason) => void handleRoomDisconnected(reason)}
      onError={(err) => setErrorMsg(err.message)}
      data-lk-theme="default"
      className="flex h-screen flex-col overflow-hidden bg-[#0b1020] text-white"
    >
      <RoomAudioRenderer />
      <ConnectionStateToast />
      <ActiveMeetingStage
        roomId={roomId}
        meetingId={meetingId}
        inviteCode={inviteCode}
        meetingTitle={
          activeBreakout
            ? `${meetingTitle} · ${activeBreakout.breakoutName}`
            : meetingTitle
        }
        isHost={isHost}
        hostIdentity={inviteInfo?.host_identity || ""}
        initialParticipantChatEnabled={participantChatEnabled}
        initialWaitingRoomEnabled={waitingRoomEnabled}
        activeBreakoutId={activeBreakout?.breakoutId || null}
        externalError={errorMsg}
        onClearExternalError={() => setErrorMsg("")}
        getFreshAccessToken={getFreshAccessToken}
        onEnterBreakout={(payload) => setActiveBreakout(payload)}
        onReturnToMain={() => setActiveBreakout(null)}
        onEnded={() => setPhase("ended")}
        onRemoved={() => setPhase("removed")}
        onLeft={() => setPhase("left")}
      />
    </LiveKitRoom>
  );
}

function ActiveMeetingStage({
  roomId,
  meetingId,
  inviteCode,
  meetingTitle,
  isHost,
  hostIdentity,
  initialParticipantChatEnabled,
  initialWaitingRoomEnabled,
  activeBreakoutId,
  externalError,
  onClearExternalError,
  getFreshAccessToken,
  onEnterBreakout,
  onReturnToMain,
  onEnded,
  onRemoved,
  onLeft,
}: {
  roomId: string;
  meetingId: string | null;
  inviteCode: string;
  meetingTitle: string;
  isHost: boolean;
  hostIdentity: string;
  initialParticipantChatEnabled: boolean;
  initialWaitingRoomEnabled: boolean;
  activeBreakoutId: string | null;
  externalError: string;
  onClearExternalError: () => void;
  getFreshAccessToken: () => Promise<string | null>;
  onEnterBreakout: (payload: {
    breakoutId: string;
    breakoutName: string;
    livekitUrl: string;
    token: string;
  }) => void;
  onReturnToMain: () => void;
  onEnded: () => void;
  onRemoved: () => void;
  onLeft: () => void;
}) {
  const connectionState = useConnectionState();
  const participants = useParticipants();
  const {
    localParticipant,
    isMicrophoneEnabled,
    isCameraEnabled,
    isScreenShareEnabled,
  } = useLocalParticipant();
  const { quality: connectionQuality } = useConnectionQualityIndicator({
    participant: localParticipant,
  });

  const tracks = useTracks(
    [
      { source: Track.Source.Camera, withPlaceholder: true },
      { source: Track.Source.ScreenShare, withPlaceholder: false },
    ],
    { onlySubscribed: false }
  );

  const screenShareTracks = tracks.filter(
    (t) => t.source === Track.Source.ScreenShare
  );
  const cameraTracks = tracks.filter((t) => t.source === Track.Source.Camera);

  const { chatMessages, send, isSending } = useChat();
  const [chatInput, setChatInput] = useState("");
  const [chatError, setChatError] = useState("");
  const [unreadCount, setUnreadCount] = useState(0);
  const lastSeenMsgCountRef = useRef(0);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const [sidebar, setSidebar] = useState<ActiveSidebar>("none");
  const [roomAssignees, setRoomAssignees] = useState<WorkspaceAssignee[]>([]);
  const [roomTasks, setRoomTasks] = useState<AccessibleTaskRow[]>([]);
  const [tasksLoading, setTasksLoading] = useState(false);
  const [assigningTask, setAssigningTask] = useState(false);
  const [taskPanelError, setTaskPanelError] = useState("");
  const [taskPanelNotice, setTaskPanelNotice] = useState("");
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskDescription, setNewTaskDescription] = useState("");
  const [newTaskPriority, setNewTaskPriority] = useState("medium");
  const [newTaskDueDate, setNewTaskDueDate] = useState("");
  const [newTaskAssigneeId, setNewTaskAssigneeId] = useState("");
  const [controlError, setControlError] = useState("");
  const [copiedInvite, setCopiedInvite] = useState(false);
  useEffect(() => {
    if (!copiedInvite) return;
    const timer = window.setTimeout(() => {
      setCopiedInvite(false);
    }, 2500);
    return () => {
      window.clearTimeout(timer);
    };
  }, [copiedInvite]);
  const [meetingSeconds, setMeetingSeconds] = useState(0);
  const [endingMeeting, setEndingMeeting] = useState(false);

  // Host management state
  const [waitingList, setWaitingList] = useState<VideoParticipantRow[]>([]);
  const [activeDbParticipants, setActiveDbParticipants] = useState<
    VideoParticipantRow[]
  >([]);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);

  // LiveKit Egress recording & participant consent notification state
  const [recordingActive, setRecordingActive] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [plannedRecordingMinutes, setPlannedRecordingMinutes] = useState("5");
  const [recordingNotice, setRecordingNotice] = useState("");
  const [egressCapability, setEgressCapability] =
    useState<EgressCapabilityStatus | null>(null);
  const [consentModalOpen, setConsentModalOpen] = useState(false);
  const [consentChecked, setConsentChecked] = useState(false);
  const [recordingBusy, setRecordingBusy] = useState(false);

  // Collaboration & additional meeting control states
  const [whiteboardOpen, setWhiteboardOpen] = useState(false);
  const [captionsEnabled, setCaptionsEnabled] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reactionsPickerOpen, setReactionsPickerOpen] = useState(false);
  const [layoutMode, setLayoutMode] = useState<MeetingLayoutMode>("grid");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isLocked, setIsLocked] = useState(false);
  const [waitingRoomEnabled, setWaitingRoomEnabled] = useState(
    initialWaitingRoomEnabled
  );
  const [participantChatEnabled, setParticipantChatEnabled] = useState(
    initialParticipantChatEnabled
  );
  const [whiteboardPermission, setWhiteboardPermission] = useState<
    "all" | "host_only"
  >("all");
  const [annotationPermission, setAnnotationPermission] = useState<
    "presenter_and_host" | "host_only" | "all"
  >("presenter_and_host");
  const [raisedHands, setRaisedHands] = useState<Record<string, string>>({});
  const [floatingReactions, setFloatingReactions] = useState<FloatingReaction[]>([]);
  const [restrictedIdentities, setRestrictedIdentities] = useState<
    Record<string, boolean>
  >({});

  const hadActiveRecordingRef = useRef(false);

  const handleRecordingSignal = useCallback((msg: { payload: Uint8Array }) => {
    try {
      const decoded = JSON.parse(new TextDecoder().decode(msg.payload)) as {
        active?: boolean;
        notice?: string;
      };
      if (typeof decoded.active === "boolean") {
        hadActiveRecordingRef.current = decoded.active;
        setRecordingActive(decoded.active);
      }
      if (decoded.notice) {
        setRecordingNotice(decoded.notice);
      }
    } catch {
      // Ignore malformed payloads
    }
  }, []);

  const { send: sendRecordingSignal } = useDataChannel(
    "recording_status",
    handleRecordingSignal
  );

  const spawnFloatingReaction = useCallback((emoji: string, senderName: string) => {
    const id = `rx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setFloatingReactions((prev) => [...prev.slice(-8), { id, emoji, senderName }]);
    window.setTimeout(() => {
      setFloatingReactions((prev) => prev.filter((item) => item.id !== id));
    }, 3200);
  }, []);

  const handleReactionHandMessage = useCallback(
    (msg: { payload: Uint8Array }) => {
      try {
        const payload = JSON.parse(new TextDecoder().decode(msg.payload)) as {
          type: "reaction" | "hand";
          emoji?: string;
          raised?: boolean;
          identity: string;
          name: string;
        };
        if (payload.type === "reaction" && payload.emoji) {
          spawnFloatingReaction(payload.emoji, payload.name || "Participant");
        } else if (payload.type === "hand" && payload.identity) {
          setRaisedHands((prev) => {
            const next = { ...prev };
            if (payload.raised) {
              next[payload.identity] = payload.name || "Participant";
            } else {
              delete next[payload.identity];
            }
            return next;
          });
        }
      } catch {
        // Ignore malformed payloads
      }
    },
    [spawnFloatingReaction]
  );

  const { send: sendReactionHand } = useDataChannel(
    "reactions_hand",
    handleReactionHandMessage
  );

  const handleRoomControlMessage = useCallback(
    (msg: { payload: Uint8Array }) => {
      try {
        const payload = JSON.parse(new TextDecoder().decode(msg.payload)) as {
          type: string;
          isLocked?: boolean;
          participantChatEnabled?: boolean;
          whiteboardPermission?: "all" | "host_only";
          annotationPermission?: "presenter_and_host" | "host_only" | "all";
        };
        if (payload.type === "room_controls") {
          if (typeof payload.isLocked === "boolean") setIsLocked(payload.isLocked);
          if (typeof payload.participantChatEnabled === "boolean") {
            setParticipantChatEnabled(payload.participantChatEnabled);
          }
          if (payload.whiteboardPermission) {
            setWhiteboardPermission(payload.whiteboardPermission);
          }
          if (payload.annotationPermission) {
            setAnnotationPermission(payload.annotationPermission);
          }
        } else if (payload.type === "mute_all" && !isHost) {
          void localParticipant.setMicrophoneEnabled(false).catch(() => {});
        }
      } catch {
        // Ignore
      }
    },
    [isHost, localParticipant]
  );

  const { send: sendRoomControl } = useDataChannel(
    "room_controls",
    handleRoomControlMessage
  );

  const refreshMeetingTasks = useCallback(async () => {
    const token = await getFreshAccessToken();
    if (!token) return;
    setTasksLoading(true);
    setTaskPanelError("");
    try {
      const [assigneesRes, tasksRes] = await Promise.all([
        listWorkspaceAssignees({ accessToken: token, roomId }),
        listAccessibleTasks({ accessToken: token }),
      ]);
      setRoomAssignees(assigneesRes.assignees || []);
      const filtered = (tasksRes.tasks || []).filter((t) =>
        meetingId ? t.source_meeting_id === meetingId : true
      );
      setRoomTasks(filtered);
    } catch (err) {
      setTaskPanelError(
        err instanceof Error ? err.message : "Unable to load meeting tasks."
      );
    } finally {
      setTasksLoading(false);
    }
  }, [getFreshAccessToken, meetingId, roomId]);

  useEffect(() => {
    if (sidebar !== "tasks") return;
    let active = true;
    void (async () => {
      const token = await getFreshAccessToken();
      if (!active || !token) return;
      setTasksLoading(true);
      setTaskPanelError("");
      try {
        const [assigneesRes, tasksRes] = await Promise.all([
          listWorkspaceAssignees({ accessToken: token, roomId }),
          listAccessibleTasks({ accessToken: token }),
        ]);
        if (!active) return;
        setRoomAssignees(assigneesRes.assignees || []);
        const filtered = (tasksRes.tasks || []).filter((t) =>
          meetingId ? t.source_meeting_id === meetingId : true
        );
        setRoomTasks(filtered);
      } catch (err) {
        if (!active) return;
        setTaskPanelError(
          err instanceof Error ? err.message : "Unable to load meeting tasks."
        );
      } finally {
        if (active) setTasksLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [sidebar, participants.length, getFreshAccessToken, meetingId, roomId]);

  async function handleAssignMeetingTask(e: FormEvent) {
    e.preventDefault();
    if (!newTaskTitle.trim() || assigningTask) return;
    setAssigningTask(true);
    setTaskPanelError("");
    setTaskPanelNotice("");
    try {
      const token = await getFreshAccessToken();
      if (!token) throw new Error("Session expired. Refresh and sign in again.");
      const selectedAssignee = newTaskAssigneeId
        ? roomAssignees.find((a) => a.user_id === newTaskAssigneeId)
        : undefined;
      const res = await assignWorkspaceTask({
        accessToken: token,
        title: newTaskTitle.trim(),
        description: newTaskDescription.trim(),
        priority: newTaskPriority,
        status: "todo",
        due_date: newTaskDueDate || null,
        source_meeting_id: meetingId,
        room_id: roomId,
        assigned_to: selectedAssignee?.user_id || null,
        assignee_name: selectedAssignee?.display_name || null,
      });
      setRoomTasks((prev) => [res.task, ...prev.filter((t) => t.id !== res.task.id)]);
      setNewTaskTitle("");
      setNewTaskDescription("");
      setNewTaskDueDate("");
      setNewTaskAssigneeId("");
      setTaskPanelNotice(
        selectedAssignee
          ? `Assigned "${res.task.title}" to ${selectedAssignee.display_name}.`
          : `Created meeting task "${res.task.title}".`
      );
    } catch (err) {
      setTaskPanelError(
        err instanceof Error ? err.message : "Unable to assign task."
      );
    } finally {
      setAssigningTask(false);
    }
  }

  async function handleMeetingTaskStatus(taskId: string, nextStatus: string) {
    setTaskPanelError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) throw new Error("Session expired.");
      const res = await updateAccessibleTaskStatus({
        accessToken: token,
        taskId,
        status: nextStatus,
      });
      setRoomTasks((prev) =>
        prev.map((t) => (t.id === taskId ? { ...t, ...res.task } : t))
      );
    } catch (err) {
      setTaskPanelError(
        err instanceof Error ? err.message : "Unable to update task status."
      );
    }
  }

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  // Live meeting duration timer
  useEffect(() => {
    const timer = window.setInterval(() => {
      setMeetingSeconds((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Track active recording duration & warn host before hitting storage limit
  useEffect(() => {
    if (!recordingActive) {
      const resetTimer = window.setTimeout(() => setRecordingSeconds(0), 0);
      return () => window.clearTimeout(resetTimer);
    }
    const timer = window.setInterval(() => {
      setRecordingSeconds((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [recordingActive]);

  // Track unread chat messages when chat drawer is closed
  useEffect(() => {
    if (sidebar === "chat") {
      lastSeenMsgCountRef.current = chatMessages.length;
      const resetTimer = window.setTimeout(() => setUnreadCount(0), 0);
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
      return () => window.clearTimeout(resetTimer);
    } else if (chatMessages.length > lastSeenMsgCountRef.current) {
      const diff = chatMessages.length - lastSeenMsgCountRef.current;
      const badgeTimer = window.setTimeout(() => setUnreadCount(diff), 0);
      return () => window.clearTimeout(badgeTimer);
    }
  }, [chatMessages.length, sidebar]);

  // Poll host waiting room & participant DB rows when host
  const refreshHostParticipants = useCallback(async () => {
    if (!isHost) return;
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      const res = await getVideoRoomParticipants({ accessToken: token, roomId });
      setWaitingList(res.waiting);
      setActiveDbParticipants(res.active);
    } catch {
      // Ignore transient poll errors
    }
  }, [getFreshAccessToken, isHost, roomId]);

  useEffect(() => {
    if (!isHost) return;
    const initial = window.setTimeout(() => void refreshHostParticipants(), 100);
    const interval = window.setInterval(() => void refreshHostParticipants(), 3000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [isHost, refreshHostParticipants]);

  // Host Egress recording status sync
  const refreshRecordingStatus = useCallback(async () => {
    if (!isHost) return;
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      const res = await getRoomRecordingStatus({ accessToken: token, roomId });
      setEgressCapability(res.capability);
      const isRec = res.recordings.some(
        (r) => r.status === "starting" || r.status === "active"
      );
      const wasActive = hadActiveRecordingRef.current;
      hadActiveRecordingRef.current = isRec;
      setRecordingActive(isRec);

      if (wasActive && !isRec) {
        const latest = res.recordings[0];
        let notice = "Recording stopped.";
        if (latest?.status === "complete") {
          notice = "Recording completed and saved.";
        } else if (latest?.status === "ending") {
          notice = "Recording stopped and finalizing upload...";
        } else if (latest?.status === "failed") {
          notice = latest.error_message || "Recording failed.";
          setControlError(notice);
        }
        setRecordingNotice(notice);
        const bytes = new TextEncoder().encode(
          JSON.stringify({ active: false, notice })
        );
        await sendRecordingSignal(bytes, { reliable: true }).catch(() => {});
      }
    } catch {
      // Ignore if migration not applied yet
    }
  }, [getFreshAccessToken, isHost, roomId, sendRecordingSignal]);

  useEffect(() => {
    if (!isHost) return;
    const initial = window.setTimeout(() => void refreshRecordingStatus(), 200);
    return () => window.clearTimeout(initial);
  }, [isHost, refreshRecordingStatus]);

  // Keep host UI synchronized while a LiveKit Egress job is active
  useEffect(() => {
    if (!isHost || !recordingActive) return;
    const interval = window.setInterval(() => void refreshRecordingStatus(), 6000);
    return () => window.clearInterval(interval);
  }, [isHost, recordingActive, refreshRecordingStatus]);

  // Periodic room status check for non-host participants (detect host ending/removal)
  useEffect(() => {
    if (isHost) return;
    const interval = window.setInterval(async () => {
      try {
        const token = await getFreshAccessToken();
        if (!token) return;
        const status = await getVideoRoomStatus({ accessToken: token, roomId });
        if (status.ended) {
          onEnded();
        } else if (status.admission_status === "removed") {
          onRemoved();
        }
      } catch {
        // Ignore transient network errors
      }
    }, 6000);
    return () => window.clearInterval(interval);
  }, [getFreshAccessToken, isHost, onEnded, onRemoved, roomId]);

  async function toggleMic() {
    setControlError("");
    try {
      await localParticipant.setMicrophoneEnabled(!isMicrophoneEnabled);
    } catch (err) {
      setControlError(describeMediaError(err, "microphone"));
    }
  }

  async function toggleCamera() {
    setControlError("");
    try {
      await localParticipant.setCameraEnabled(!isCameraEnabled);
    } catch (err) {
      setControlError(describeMediaError(err, "camera"));
    }
  }

  async function toggleScreenShare() {
    setControlError("");
    try {
      await localParticipant.setScreenShareEnabled(!isScreenShareEnabled);
    } catch (err) {
      setControlError(describeMediaError(err, "screen"));
    }
  }

  async function handleSendChat(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setChatError("");
    const text = chatInput.trim();
    if (!text) return;
    if (!isHost && !participantChatEnabled) {
      setChatError("Chat has been disabled by the host.");
      return;
    }
    try {
      await send(text);
      setChatInput("");
    } catch (err) {
      setChatError(
        err instanceof Error ? err.message : "Unable to send chat message."
      );
    }
  }

  async function handleAdmit(participantId: string) {
    setBusyActionId(participantId);
    setControlError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      await admitVideoParticipant({ accessToken: token, roomId, participantId });
      await refreshHostParticipants();
    } catch (err) {
      setControlError(
        err instanceof Error ? err.message : "Unable to admit participant."
      );
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleReject(participantId: string) {
    setBusyActionId(participantId);
    setControlError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      await rejectVideoParticipant({ accessToken: token, roomId, participantId });
      await refreshHostParticipants();
    } catch (err) {
      setControlError(
        err instanceof Error ? err.message : "Unable to reject participant."
      );
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleMuteRemote(identity: string) {
    setBusyActionId(identity);
    setControlError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      await muteVideoParticipant({
        accessToken: token,
        roomId,
        participantIdentity: identity,
      });
    } catch (err) {
      setControlError(
        err instanceof Error ? err.message : "Unable to mute participant."
      );
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleRemoveRemote(participantId: string, name: string) {
    if (!window.confirm(`Remove "${name}" from this meeting?`)) return;
    setBusyActionId(participantId);
    setControlError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      await removeVideoParticipant({ accessToken: token, roomId, participantId });
      await refreshHostParticipants();
    } catch (err) {
      setControlError(
        err instanceof Error ? err.message : "Unable to remove participant."
      );
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleEndMeetingForAll() {
    if (
      !window.confirm(
        "End this meeting for all participants? Everyone will be disconnected."
      )
    ) {
      return;
    }
    setEndingMeeting(true);
    setControlError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      await endVideoRoom({ accessToken: token, roomId });
      onEnded();
    } catch (err) {
      setControlError(
        err instanceof Error ? err.message : "Unable to end meeting."
      );
      setEndingMeeting(false);
    }
  }

  async function handleConfirmStartRecording() {
    if (!consentChecked) return;
    setRecordingBusy(true);
    setControlError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      await startRoomRecording({
        accessToken: token,
        roomId,
        consentAcknowledged: true,
      });
      hadActiveRecordingRef.current = true;
      setRecordingActive(true);
      setConsentModalOpen(false);
      setConsentChecked(false);
      const notice = "Recording started by host with participant consent.";
      setRecordingNotice(notice);
      const bytes = new TextEncoder().encode(
        JSON.stringify({ active: true, notice })
      );
      await sendRecordingSignal(bytes, { reliable: true }).catch(() => {});
    } catch (err) {
      await refreshRecordingStatus().catch(() => {});
      setControlError(
        err instanceof Error ? err.message : "Unable to start recording."
      );
      setConsentModalOpen(false);
    } finally {
      setRecordingBusy(false);
    }
  }

  async function handleStopRecording() {
    setRecordingBusy(true);
    setControlError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      const res = await stopRoomRecording({ accessToken: token, roomId });
      hadActiveRecordingRef.current = false;
      setRecordingActive(false);
      const notice =
        res.status === "complete" || res.already_stopped
          ? res.message || "Recording already completed and saved."
          : "Recording stopped by host.";
      setRecordingNotice(notice);
      const bytes = new TextEncoder().encode(
        JSON.stringify({ active: false, notice })
      );
      await sendRecordingSignal(bytes, { reliable: true }).catch(() => {});
    } catch (err) {
      await refreshRecordingStatus().catch(() => {});
      setControlError(
        err instanceof Error ? err.message : "Unable to stop recording."
      );
    } finally {
      setRecordingBusy(false);
    }
  }

  async function handleCopyInvite() {
    const url = buildMeetingInviteUrl({ inviteCode });
    if (!url) {
      setCopiedInvite(false);
      setControlError("Meeting invitation link is unavailable.");
      return;
    }

    const ok = await copyTextToClipboard(url);
    if (!ok) {
      setCopiedInvite(false);
      setControlError("Unable to copy the link. Please copy it manually.");
      return;
    }

    setControlError("");
    setCopiedInvite(true);
  }

  function handleSendReaction(emoji: string) {
    const name = localParticipant.name || localParticipant.identity || "You";
    spawnFloatingReaction(emoji, name);
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        type: "reaction",
        emoji,
        identity: localParticipant.identity,
        name,
      })
    );
    void sendReactionHand(bytes, { reliable: false }).catch(() => {});
    setReactionsPickerOpen(false);
  }

  function handleToggleHand(targetIdentity?: string, forceLower?: boolean) {
    const id = targetIdentity || localParticipant.identity;
    const currentlyRaised = Boolean(raisedHands[id]);
    const nextRaised = forceLower ? false : !currentlyRaised;
    const name =
      (targetIdentity ? raisedHands[targetIdentity] : localParticipant.name) || id;

    setRaisedHands((prev) => {
      const next = { ...prev };
      if (nextRaised) {
        next[id] = name;
      } else {
        delete next[id];
      }
      return next;
    });

    const bytes = new TextEncoder().encode(
      JSON.stringify({
        type: "hand",
        raised: nextRaised,
        identity: id,
        name,
      })
    );
    void sendReactionHand(bytes, { reliable: true }).catch(() => {});
  }

  async function handleToggleParticipantPermission(
    identity: string,
    allowMedia: boolean
  ) {
    setBusyActionId(identity);
    setControlError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      await setRoomParticipantPermissions({
        accessToken: token,
        roomId,
        participantIdentity: identity,
        canPublish: allowMedia,
        canPublishData: allowMedia,
      });
      setRestrictedIdentities((prev) => ({ ...prev, [identity]: !allowMedia }));
    } catch (err) {
      setControlError(
        err instanceof Error ? err.message : "Failed to update participant permissions."
      );
    } finally {
      setBusyActionId(null);
    }
  }

  async function toggleFullscreenMode() {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Ignore fullscreen denial
    }
  }

  const networkQualityLabel =
    connectionQuality === ConnectionQuality.Excellent
      ? "Excellent"
      : connectionQuality === ConnectionQuality.Good
      ? "Good"
      : connectionQuality === ConnectionQuality.Poor
      ? "Poor"
      : connectionQuality === ConnectionQuality.Lost
      ? "Lost"
      : "Checking";

  const participantSummaries = useMemo(
    () =>
      participants.map((p) => ({
        identity: p.identity,
        name: p.name || p.identity,
      })),
    [participants]
  );

  const raisedHandEntries = Object.entries(raisedHands);

  const dbParticipantByIdentity = useMemo(
    () =>
      new Map(
        activeDbParticipants.map((row) => [row.participant_identity, row])
      ),
    [activeDbParticipants]
  );

  const connectionLabel =
    connectionState === ConnectionState.Connected
      ? "Connected"
      : connectionState === ConnectionState.Reconnecting
      ? "Reconnecting..."
      : connectionState === ConnectionState.Connecting
      ? "Connecting..."
      : "Disconnected";

  const activeError = controlError || externalError;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Top Meeting Header */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-white/10 bg-[#111827] px-4 py-3 md:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-600">
            <Video size={18} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-sm font-bold md:text-base">
                {meetingTitle}
              </h1>
              {isHost && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-300">
                  <Crown size={10} /> Host
                </span>
              )}
            </div>
            <div className="flex items-center gap-3 text-[11px] text-gray-400">
              <span className="inline-flex items-center gap-1 font-mono">
                <Clock3 size={11} /> {formatDuration(meetingSeconds)}
              </span>
              <span
                className={`inline-flex items-center gap-1 font-semibold ${
                  connectionState === ConnectionState.Connected
                    ? "text-emerald-400"
                    : connectionState === ConnectionState.Reconnecting
                    ? "text-amber-300"
                    : "text-rose-400"
                }`}
              >
                {connectionState === ConnectionState.Connected ? (
                  <Wifi size={11} />
                ) : (
                  <WifiOff size={11} />
                )}
                {connectionLabel} ({networkQualityLabel})
              </span>
              <span>{participants.length} connected</span>
              {isLocked && (
                <span className="inline-flex items-center gap-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                  <Lock size={10} /> Locked
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {recordingActive && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/20 px-2.5 py-1 text-[11px] font-bold text-rose-200">
              <span className="h-2 w-2 animate-pulse rounded-full bg-rose-400" />
              Recording
            </span>
          )}
          <button
            type="button"
            onClick={() => void toggleFullscreenMode()}
            title={isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
            className="rounded-lg border border-white/10 bg-[#151c30] p-1.5 text-gray-200 hover:border-indigo-400/50 hover:text-white"
          >
            {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title="Meeting settings & devices"
            className="rounded-lg border border-white/10 bg-[#151c30] p-1.5 text-gray-200 hover:border-indigo-400/50 hover:text-white"
          >
            <Settings size={14} />
          </button>
          <button
            type="button"
            onClick={() => void handleCopyInvite()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#151c30] px-3 py-1.5 text-xs font-semibold text-gray-200 hover:border-indigo-400/50 hover:text-white"
          >
            {copiedInvite ? <Check size={13} /> : <Copy size={13} />}
            {copiedInvite ? "Link copied!" : "Copy Invite"}
          </button>
        </div>
      </header>

      {isHost && raisedHandEntries.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/15 px-4 py-2 text-xs text-amber-100">
          <div className="flex flex-wrap items-center gap-2">
            <Hand size={14} className="text-amber-300" />
            <span className="font-semibold">Raised Hands:</span>
            {raisedHandEntries.map(([id, name]) => (
              <span
                key={id}
                className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/20 px-2.5 py-0.5 text-[11px] font-medium"
              >
                {name}
                <button
                  type="button"
                  onClick={() => handleToggleHand(id, true)}
                  className="text-amber-200 hover:text-white"
                  title="Lower hand"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      {recordingNotice && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/15 px-4 py-2 text-xs text-amber-200">
          <span className="flex flex-wrap items-center gap-2">
            <Disc size={13} className={recordingActive ? "animate-pulse text-rose-400" : ""} />
            <span>{recordingNotice}</span>
            {recordingActive &&
              isHost &&
              egressCapability?.encoding_profile &&
              recordingSeconds >=
                Math.max(
                  60,
                  egressCapability.encoding_profile.recommended_max_minutes * 60 - 60
                ) && (
                <span className="rounded-md bg-rose-500/30 px-2 py-0.5 text-[11px] font-semibold text-rose-100">
                  Approaching ~{egressCapability.encoding_profile.max_file_size_mb} MB upload limit (
                  {Math.floor(recordingSeconds / 60)}m {recordingSeconds % 60}s recorded) — stop soon to prevent upload failure.
                </span>
              )}
          </span>
          <button
            type="button"
            onClick={() => setRecordingNotice("")}
            aria-label="Dismiss recording notice"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {activeError && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-rose-500/30 bg-rose-500/15 px-4 py-2 text-xs text-rose-200">
          <span>{activeError}</span>
          <button
            type="button"
            onClick={() => {
              setControlError("");
              onClearExternalError();
            }}
            aria-label="Dismiss alert"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Main Content Area: Video Stage + Optional Sidebar */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Video Grid / Screen Share Spotlight + Floating Reactions + Screen Annotations */}
        <div className="relative min-w-0 flex-1 overflow-hidden p-3 md:p-4">
          {screenShareTracks.length > 0 ? (
            <div className="relative h-full w-full">
              <FocusLayoutContainer className="h-full">
                <CarouselLayout tracks={cameraTracks}>
                  <ParticipantTile />
                </CarouselLayout>
                <FocusLayout trackRef={screenShareTracks[0]} />
              </FocusLayoutContainer>
              <ScreenAnnotationOverlay
                isHost={isHost}
                isPresenter={
                  screenShareTracks[0]?.participant?.identity ===
                  localParticipant.identity
                }
                participantIdentity={localParticipant.identity}
                annotationPermission={annotationPermission}
                onPermissionChange={setAnnotationPermission}
              />
            </div>
          ) : layoutMode === "focus" && cameraTracks.length > 0 ? (
            <FocusLayoutContainer className="h-full">
              <CarouselLayout tracks={cameraTracks}>
                <ParticipantTile />
              </CarouselLayout>
              <FocusLayout
                trackRef={
                  cameraTracks.find((t) => t.participant?.isSpeaking) ||
                  cameraTracks[0]
                }
              />
            </FocusLayoutContainer>
          ) : layoutMode === "sidebar" && cameraTracks.length > 0 ? (
            <div className="flex h-full flex-col gap-3">
              <div className="h-32 shrink-0">
                <CarouselLayout tracks={cameraTracks}>
                  <ParticipantTile />
                </CarouselLayout>
              </div>
              <div className="min-h-0 flex-1">
                <GridLayout tracks={cameraTracks} className="h-full">
                  <ParticipantTile />
                </GridLayout>
              </div>
            </div>
          ) : (
            <GridLayout tracks={cameraTracks} className="h-full">
              <ParticipantTile />
            </GridLayout>
          )}

          {floatingReactions.length > 0 && (
            <div className="pointer-events-none absolute bottom-6 left-1/2 z-30 flex -translate-x-1/2 flex-wrap justify-center gap-2">
              {floatingReactions.map((rx) => (
                <div
                  key={rx.id}
                  className="flex items-center gap-1.5 rounded-full border border-white/15 bg-slate-900/90 px-3 py-1.5 text-sm shadow-2xl backdrop-blur"
                >
                  <span className="text-lg">{rx.emoji}</span>
                  <span className="text-xs font-medium text-gray-200">
                    {rx.senderName}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Participants / Host Controls Sidebar */}
        {sidebar === "participants" && (
          <aside className="flex w-full shrink-0 flex-col border-l border-white/10 bg-[#111827] sm:w-80">
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
              <h2 className="flex items-center gap-2 text-sm font-bold">
                <Users size={16} className="text-indigo-400" />
                Participants ({participants.length})
              </h2>
              <button
                type="button"
                onClick={() => setSidebar("none")}
                className="text-gray-400 hover:text-white"
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto p-4">
              {/* Host-only Waiting Room Queue */}
              {isHost && (
                <div>
                  <p className="mb-2 flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-amber-300">
                    <span>Waiting Room ({waitingList.length})</span>
                  </p>
                  {waitingList.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-white/10 bg-[#0b1020] p-3 text-xs text-gray-400">
                      No participants waiting for admission.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {waitingList.map((w) => (
                        <div
                          key={w.id}
                          className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs"
                        >
                          <p className="font-semibold text-white">
                            {w.display_name}
                          </p>
                          <div className="mt-2 flex gap-2">
                            <button
                              type="button"
                              disabled={busyActionId === w.id}
                              onClick={() => void handleAdmit(w.id)}
                              className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-emerald-600 py-1.5 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                            >
                              <UserCheck size={12} /> Admit
                            </button>
                            <button
                              type="button"
                              disabled={busyActionId === w.id}
                              onClick={() => void handleReject(w.id)}
                              className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-rose-600/80 py-1.5 font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                            >
                              <UserX size={12} /> Reject
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Connected Participants */}
              <div>
                <p className="mb-2 text-[11px] font-bold uppercase tracking-wider text-gray-400">
                  In Meeting ({participants.length})
                </p>
                <div className="space-y-2">
                  {participants.map((p) => {
                    const isLocal = p.identity === localParticipant.identity;
                    const dbRow = dbParticipantByIdentity.get(p.identity);
                    const pIsHost = Boolean(
                      (hostIdentity && p.identity === hostIdentity) ||
                        dbRow?.role === "host" ||
                        (isLocal && isHost)
                    );
                    const micMuted = !p.isMicrophoneEnabled;
                    const camOff = !p.isCameraEnabled;
                    const display = p.name || p.identity;

                    return (
                      <div
                        key={p.identity}
                        className={`rounded-xl border p-3 text-xs ${
                          p.isSpeaking
                            ? "border-emerald-400/50 bg-emerald-500/10"
                            : "border-white/10 bg-[#0b1020]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate font-semibold text-white">
                              {display} {isLocal && "(You)"}
                            </p>
                            {pIsHost && (
                              <span className="mt-0.5 inline-flex items-center gap-1 text-[10px] font-bold text-amber-300">
                                <Crown size={10} /> Host
                              </span>
                            )}
                            {p.isSpeaking && (
                              <span className="mt-0.5 ml-1.5 inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-300">
                                Speaking
                              </span>
                            )}
                            {raisedHands[p.identity] && (
                              <span className="mt-0.5 ml-1.5 inline-flex items-center gap-1 text-[10px] font-semibold text-amber-300">
                                <Hand size={10} /> Hand Raised
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 text-gray-400">
                            {micMuted ? (
                              <MicOff size={14} className="text-rose-400" />
                            ) : (
                              <Mic size={14} className="text-emerald-400" />
                            )}
                            {camOff ? (
                              <VideoOff size={14} className="text-gray-500" />
                            ) : (
                              <Video size={14} className="text-indigo-400" />
                            )}
                          </div>
                        </div>

                        {isHost && !isLocal && (
                          <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-white/10 pt-2">
                            {!micMuted && (
                              <button
                                type="button"
                                disabled={busyActionId === p.identity}
                                onClick={() => void handleMuteRemote(p.identity)}
                                className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-white/10 bg-[#151c30] py-1 text-[11px] font-medium text-gray-200 hover:text-white disabled:opacity-50"
                              >
                                <VolumeX size={12} /> Mute
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busyActionId === p.identity}
                              onClick={() =>
                                void handleToggleParticipantPermission(
                                  p.identity,
                                  Boolean(restrictedIdentities[p.identity])
                                )
                              }
                              className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-white/10 bg-[#151c30] py-1 text-[11px] font-medium text-gray-200 hover:text-white disabled:opacity-50"
                            >
                              <Shield size={12} />
                              {restrictedIdentities[p.identity] ? "Allow Media" : "Restrict"}
                            </button>
                            {dbRow && (
                              <button
                                type="button"
                                disabled={busyActionId === dbRow.id}
                                onClick={() =>
                                  void handleRemoveRemote(dbRow.id, display)
                                }
                                className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                              >
                                <UserMinus size={12} /> Remove
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </aside>
        )}

        {/* Real-Time Chat Sidebar */}
        {sidebar === "chat" && (
          <aside className="flex w-full shrink-0 flex-col border-l border-white/10 bg-[#111827] sm:w-80">
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
              <h2 className="flex items-center gap-2 text-sm font-bold">
                <MessageSquare size={16} className="text-indigo-400" />
                Meeting Chat
              </h2>
              <button
                type="button"
                onClick={() => setSidebar("none")}
                className="text-gray-400 hover:text-white"
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto p-4">
              {chatMessages.length === 0 ? (
                <p className="rounded-xl border border-dashed border-white/10 bg-[#0b1020] p-4 text-center text-xs text-gray-400">
                  No messages yet. Messages sent here are visible only to participants in this meeting.
                </p>
              ) : (
                chatMessages.map((msg) => {
                  const isOwn = msg.from?.identity === localParticipant.identity;
                  const senderName =
                    msg.from?.name || msg.from?.identity || "Participant";
                  return (
                    <div
                      key={msg.id || `${msg.timestamp}-${senderName}`}
                      className={`flex flex-col ${
                        isOwn ? "items-end" : "items-start"
                      }`}
                    >
                      <span className="mb-1 text-[10px] text-gray-400">
                        {isOwn ? "You" : senderName} ·{" "}
                        {new Date(msg.timestamp).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                      <div
                        className={`max-w-[85%] rounded-2xl px-3.5 py-2 text-xs leading-5 ${
                          isOwn
                            ? "bg-indigo-600 text-white"
                            : "bg-[#151c30] text-gray-100"
                        }`}
                      >
                        {msg.message}
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={chatEndRef} />
            </div>

            <form
              onSubmit={handleSendChat}
              className="border-t border-white/10 p-3"
            >
              {chatError && (
                <p className="mb-2 text-[11px] text-rose-400">{chatError}</p>
              )}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  disabled={!isHost && !participantChatEnabled}
                  placeholder={
                    !isHost && !participantChatEnabled
                      ? "Chat disabled by host"
                      : "Send a message..."
                  }
                  className="min-w-0 flex-1 rounded-xl border border-white/10 bg-[#0b1020] px-3 py-2 text-xs text-white outline-none focus:border-indigo-400 disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={
                    isSending ||
                    !chatInput.trim() ||
                    (!isHost && !participantChatEnabled)
                  }
                  className="inline-flex items-center justify-center rounded-xl bg-indigo-600 px-3 py-2 text-white hover:bg-indigo-500 disabled:opacity-40"
                  aria-label="Send message"
                >
                  <Send size={14} />
                </button>
              </div>
            </form>
          </aside>
        )}

        {sidebar === "breakout" && (
          <BreakoutRoomsPanel
            roomId={roomId}
            isHost={isHost}
            participantIdentity={localParticipant.identity}
            participants={participantSummaries}
            activeBreakoutId={activeBreakoutId}
            getFreshAccessToken={getFreshAccessToken}
            onEnterBreakout={onEnterBreakout}
            onReturnToMain={onReturnToMain}
            onClose={() => setSidebar("none")}
          />
        )}

        {sidebar === "tasks" && (
          <aside className="flex w-full shrink-0 flex-col border-l border-white/10 bg-[#111827] sm:w-88">
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
              <h2 className="flex items-center gap-2 text-sm font-bold">
                <CheckSquare size={16} className="text-indigo-400" />
                Meeting Tasks
              </h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void refreshMeetingTasks()}
                  disabled={tasksLoading}
                  className="text-gray-400 hover:text-white disabled:opacity-50"
                  title="Refresh meeting tasks and participants"
                >
                  <RefreshCw size={14} className={tasksLoading ? "animate-spin" : ""} />
                </button>
                <button
                  type="button"
                  onClick={() => setSidebar("none")}
                  className="text-gray-400 hover:text-white"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-4">
              {taskPanelError && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-200">
                  {taskPanelError}
                </div>
              )}
              {taskPanelNotice && (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs text-emerald-200">
                  {taskPanelNotice}
                </div>
              )}

              {isHost && (
                <form
                  onSubmit={handleAssignMeetingTask}
                  className="space-y-2.5 rounded-xl border border-white/10 bg-[#0b1020] p-3"
                >
                  <p className="text-[11px] font-bold uppercase tracking-wider text-indigo-300">
                    Assign Task to Participant
                  </p>
                  <input
                    type="text"
                    required
                    value={newTaskTitle}
                    onChange={(e) => setNewTaskTitle(e.target.value)}
                    placeholder="Task title *"
                    className="w-full rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-1.5 text-xs text-white outline-none focus:border-indigo-400"
                  />
                  <textarea
                    rows={2}
                    value={newTaskDescription}
                    onChange={(e) => setNewTaskDescription(e.target.value)}
                    placeholder="Instructions or acceptance criteria"
                    className="w-full rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-1.5 text-xs text-white outline-none focus:border-indigo-400"
                  />
                  <select
                    value={newTaskAssigneeId}
                    onChange={(e) => setNewTaskAssigneeId(e.target.value)}
                    className="w-full rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-1.5 text-xs text-white outline-none focus:border-indigo-400"
                  >
                    <option value="">Unassigned (meeting note)</option>
                    {roomAssignees.map((a) => (
                      <option key={a.user_id} value={a.user_id}>
                        {formatAssigneeOptionLabel(a)}
                      </option>
                    ))}
                  </select>
                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={newTaskPriority}
                      onChange={(e) => setNewTaskPriority(e.target.value)}
                      className="rounded-lg border border-white/10 bg-[#151c30] px-2 py-1.5 text-xs text-white outline-none"
                    >
                      <option value="low">Low priority</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                      <option value="urgent">Urgent</option>
                    </select>
                    <input
                      type="date"
                      value={newTaskDueDate}
                      onChange={(e) => setNewTaskDueDate(e.target.value)}
                      className="rounded-lg border border-white/10 bg-[#151c30] px-2 py-1.5 text-xs text-white outline-none"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={assigningTask || !newTaskTitle.trim()}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                  >
                    {assigningTask ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <CheckSquare size={13} />
                    )}
                    Assign Task
                  </button>
                </form>
              )}

              <div>
                <div className="mb-2 flex items-center justify-between">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-gray-400">
                    Meeting Tasks ({roomTasks.length})
                  </p>
                  <Link
                    href="/tasks"
                    target="_blank"
                    className="text-[11px] font-medium text-indigo-400 hover:underline"
                  >
                    Open Tasks Board
                  </Link>
                </div>

                {tasksLoading && roomTasks.length === 0 ? (
                  <p className="rounded-xl border border-white/10 bg-[#0b1020] p-3 text-center text-xs text-gray-400">
                    Loading meeting tasks...
                  </p>
                ) : roomTasks.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-white/10 bg-[#0b1020] p-3 text-center text-xs text-gray-400">
                    {isHost
                      ? "Assign tasks above during the discussion — assigned team members will see them immediately in their Tasks page."
                      : "No tasks assigned to you for this meeting yet."}
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {roomTasks.map((t) => (
                      <div
                        key={t.id}
                        className="rounded-xl border border-white/10 bg-[#0b1020] p-3 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <p className="font-semibold text-white">{t.title}</p>
                          <span className="shrink-0 rounded-full bg-white/10 px-2 py-0.5 text-[10px] capitalize text-gray-200">
                            {t.priority}
                          </span>
                        </div>
                        {t.description && (
                          <p className="mt-1 line-clamp-2 text-[11px] text-gray-400">
                            {t.description}
                          </p>
                        )}
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-300">
                          <span>
                            Assignee: {t.assignee_name || "Unassigned"}
                            {t.is_assigned_to_me ? " (You)" : ""}
                          </span>
                          {t.due_date && (
                            <span className="text-gray-400">
                              Due {t.due_date.slice(0, 10)}
                            </span>
                          )}
                        </div>
                        <select
                          aria-label={`Status for ${t.title}`}
                          value={t.status || "todo"}
                          onChange={(e) =>
                            void handleMeetingTaskStatus(t.id, e.target.value)
                          }
                          className="mt-2 w-full rounded-lg border border-white/10 bg-[#151c30] px-2 py-1 text-[11px] text-white outline-none"
                        >
                          <option value="todo">To do</option>
                          <option value="in_progress">In progress</option>
                          <option value="completed">Completed</option>
                        </select>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </aside>
        )}
      </div>

      <LiveCaptionsController
        enabled={captionsEnabled}
        onToggle={() => setCaptionsEnabled(false)}
        participantIdentity={localParticipant.identity}
        participantName={localParticipant.name || localParticipant.identity || "Speaker"}
        isMicEnabled={isMicrophoneEnabled}
      />

      {/* Bottom Control Bar */}
      <footer className="relative flex shrink-0 flex-wrap items-center justify-center gap-2 border-t border-white/10 bg-[#111827] px-3 py-2.5">
        {reactionsPickerOpen && (
          <div className="absolute bottom-16 z-40 flex items-center gap-1.5 rounded-2xl border border-white/15 bg-[#151c30] px-3 py-2 shadow-2xl">
            {REACTION_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => handleSendReaction(emoji)}
                className="rounded-lg p-1.5 text-lg transition hover:scale-125 hover:bg-white/10"
              >
                {emoji}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          onClick={() => void toggleMic()}
          className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold transition ${
            isMicrophoneEnabled
              ? "bg-white/10 text-white hover:bg-white/20"
              : "bg-rose-600 text-white hover:bg-rose-500"
          }`}
        >
          {isMicrophoneEnabled ? <Mic size={16} /> : <MicOff size={16} />}
          <span className="hidden sm:inline">
            {isMicrophoneEnabled ? "Mute" : "Unmute"}
          </span>
        </button>

        <button
          type="button"
          onClick={() => void toggleCamera()}
          className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold transition ${
            isCameraEnabled
              ? "bg-white/10 text-white hover:bg-white/20"
              : "bg-rose-600 text-white hover:bg-rose-500"
          }`}
        >
          {isCameraEnabled ? <Video size={16} /> : <VideoOff size={16} />}
          <span className="hidden sm:inline">
            {isCameraEnabled ? "Stop Video" : "Start Video"}
          </span>
        </button>

        <button
          type="button"
          onClick={() => void toggleScreenShare()}
          className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold transition ${
            isScreenShareEnabled
              ? "bg-emerald-600 text-white hover:bg-emerald-500"
              : "bg-white/10 text-white hover:bg-white/20"
          }`}
        >
          <MonitorUp size={16} />
          <span className="hidden sm:inline">
            {isScreenShareEnabled ? "Stop Share" : "Share Screen"}
          </span>
        </button>

        <button
          type="button"
          onClick={() =>
            setSidebar((s) => (s === "participants" ? "none" : "participants"))
          }
          className={`relative inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold transition ${
            sidebar === "participants"
              ? "bg-indigo-600 text-white"
              : "bg-white/10 text-white hover:bg-white/20"
          }`}
        >
          <Users size={16} />
          <span className="hidden sm:inline">
            Participants ({participants.length})
          </span>
          {isHost && waitingList.length > 0 && (
            <span className="rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold text-slate-950">
              {waitingList.length}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setSidebar((s) => (s === "chat" ? "none" : "chat"))}
          className={`relative inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold transition ${
            sidebar === "chat"
              ? "bg-indigo-600 text-white"
              : "bg-white/10 text-white hover:bg-white/20"
          }`}
        >
          <MessageSquare size={16} />
          <span className="hidden sm:inline">Chat</span>
          {unreadCount > 0 && (
            <span className="rounded-full bg-indigo-400 px-1.5 py-0.5 text-[10px] font-bold text-slate-950">
              {unreadCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setWhiteboardOpen(true)}
          className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs font-semibold transition ${
            whiteboardOpen
              ? "bg-indigo-600 text-white"
              : "bg-white/10 text-white hover:bg-white/20"
          }`}
        >
          <PencilRuler size={15} />
          <span className="hidden lg:inline">Whiteboard</span>
        </button>

        <button
          type="button"
          onClick={() => setReactionsPickerOpen((v) => !v)}
          className="inline-flex items-center gap-2 rounded-xl bg-white/10 px-3.5 py-2.5 text-xs font-semibold text-white transition hover:bg-white/20"
        >
          <Smile size={15} />
          <span className="hidden xl:inline">React</span>
        </button>

        <button
          type="button"
          onClick={() => handleToggleHand()}
          className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs font-semibold transition ${
            raisedHands[localParticipant.identity]
              ? "bg-amber-500 text-slate-950"
              : "bg-white/10 text-white hover:bg-white/20"
          }`}
        >
          <Hand size={15} />
          <span className="hidden xl:inline">
            {raisedHands[localParticipant.identity] ? "Lower Hand" : "Raise Hand"}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setCaptionsEnabled((v) => !v)}
          className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs font-semibold transition ${
            captionsEnabled
              ? "bg-indigo-600 text-white"
              : "bg-white/10 text-white hover:bg-white/20"
          }`}
        >
          <Captions size={15} />
          <span className="hidden xl:inline">Captions</span>
        </button>

        <button
          type="button"
          onClick={() =>
            setSidebar((s) => (s === "breakout" ? "none" : "breakout"))
          }
          className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs font-semibold transition ${
            sidebar === "breakout" || activeBreakoutId
              ? "bg-indigo-600 text-white"
              : "bg-white/10 text-white hover:bg-white/20"
          }`}
        >
          <Layers size={15} />
          <span className="hidden xl:inline">Breakouts</span>
        </button>

        <button
          type="button"
          onClick={() => setSidebar((s) => (s === "tasks" ? "none" : "tasks"))}
          className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs font-semibold transition ${
            sidebar === "tasks"
              ? "bg-indigo-600 text-white"
              : "bg-white/10 text-white hover:bg-white/20"
          }`}
        >
          <CheckSquare size={15} />
          <span className="hidden xl:inline">Tasks</span>
        </button>

        <button
          type="button"
          onClick={onLeft}
          className="inline-flex items-center gap-2 rounded-xl bg-slate-700 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-600"
        >
          <PhoneOff size={16} />
          <span className="hidden sm:inline">Leave</span>
        </button>

        {isHost && (
          <button
            type="button"
            disabled={recordingBusy}
            onClick={() => {
              if (recordingActive) {
                void handleStopRecording();
              } else {
                setConsentChecked(false);
                setConsentModalOpen(true);
              }
            }}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition disabled:opacity-50 ${
              recordingActive
                ? "bg-rose-600 hover:bg-rose-500"
                : "bg-white/10 hover:bg-white/20"
            }`}
          >
            {recordingBusy ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <Disc size={15} />
            )}
            <span className="hidden sm:inline">
              {recordingActive ? "Stop Recording" : "Record"}
            </span>
          </button>
        )}

        {isHost && (
          <button
            type="button"
            disabled={endingMeeting}
            onClick={() => void handleEndMeetingForAll()}
            className="inline-flex items-center gap-2 rounded-xl bg-rose-700 px-4 py-2.5 text-xs font-semibold text-white hover:bg-rose-600 disabled:opacity-50"
          >
            {endingMeeting ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <Power size={15} />
            )}
            <span>End for Everyone</span>
          </button>
        )}
      </footer>

      {consentModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#151c30] p-6 text-white shadow-2xl">
            <h2 className="flex items-center gap-2 text-lg font-bold">
              <Disc size={18} className="text-rose-400" />
              Start Consent-Based Recording
            </h2>
            <p className="mt-2 text-xs leading-5 text-gray-300">
              All participants in the meeting will be notified immediately that
              LiveKit Egress recording has started. Ensure everyone has given
              permission to be recorded.
            </p>
            {egressCapability && !egressCapability.configured && (
              <div className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                {egressCapability.message}
              </div>
            )}
            {egressCapability?.encoding_profile && (() => {
              const prof = egressCapability.encoding_profile;
              const mins = Math.max(0, Number.parseFloat(plannedRecordingMinutes) || 0);
              const estMb = Math.round(mins * prof.estimated_mb_per_min * 10) / 10;
              const overLimit = estMb > prof.max_file_size_mb;
              const nearLimit = !overLimit && estMb >= prof.max_file_size_mb * 0.85;
              return (
                <div className="mt-3 space-y-2 rounded-xl border border-white/10 bg-[#0b1020] p-3 text-xs text-gray-300">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white">
                      Storage-Optimized Profile ({prof.height}p · {prof.framerate} fps)
                    </span>
                    <span className="text-[11px] text-indigo-300">
                      ~{prof.estimated_mb_per_min} MB/min
                    </span>
                  </div>
                  <p className="text-[11px] text-gray-400">
                    {prof.video_bitrate_kbps} kbps H.264 video + {prof.audio_bitrate_kbps} kbps AAC audio.
                    Recommended safe length: up to{" "}
                    <strong className="text-white">{prof.recommended_max_minutes} min</strong>{" "}
                    ({prof.max_file_size_mb} MB max upload limit).
                  </p>
                  <label className="flex items-center justify-between gap-2 pt-1 text-[11px] text-gray-200">
                    <span>Expected duration (min):</span>
                    <input
                      type="number"
                      min={1}
                      max={180}
                      value={plannedRecordingMinutes}
                      onChange={(e) => setPlannedRecordingMinutes(e.target.value)}
                      className="w-20 rounded-lg border border-white/15 bg-[#151c30] px-2 py-1 text-right text-xs text-white outline-none focus:border-indigo-400"
                    />
                  </label>
                  {mins > 0 && (
                    <p
                      className={`text-[11px] font-medium ${
                        overLimit
                          ? "text-rose-300"
                          : nearLimit
                          ? "text-amber-300"
                          : "text-emerald-300"
                      }`}
                    >
                      Estimated size: ~{estMb} MB / {prof.max_file_size_mb} MB limit
                      {overLimit
                        ? " — exceeds limit and upload may fail with HTTP 413."
                        : nearLimit
                        ? " — close to upload limit; keep recording concise."
                        : " — within safe upload limit."}
                    </p>
                  )}
                </div>
              );
            })()}
            <label className="mt-4 flex items-start gap-2.5 text-xs text-gray-200">
              <input
                type="checkbox"
                checked={consentChecked}
                onChange={(e) => setConsentChecked(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                I confirm all meeting participants have been informed and consent
                to recording this session.
              </span>
            </label>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConsentModalOpen(false)}
                className="rounded-xl border border-white/15 px-4 py-2 text-xs font-semibold text-gray-300 hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  !consentChecked ||
                  recordingBusy ||
                  Boolean(egressCapability && !egressCapability.configured)
                }
                onClick={() => void handleConfirmStartRecording()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
              >
                {recordingBusy ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Disc size={13} />
                )}
                Start Recording
              </button>
            </div>
          </div>
        </div>
      )}

      {whiteboardOpen && (
        <CollaborativeWhiteboard
          roomId={roomId}
          meetingId={meetingId}
          meetingTitle={meetingTitle}
          isHost={isHost}
          participantIdentity={localParticipant.identity}
          whiteboardPermission={whiteboardPermission}
          onPermissionChange={setWhiteboardPermission}
          getFreshAccessToken={getFreshAccessToken}
          onClose={() => setWhiteboardOpen(false)}
        />
      )}

      {settingsOpen && (
        <MeetingSettingsModal
          roomId={roomId}
          isHost={isHost}
          layoutMode={layoutMode}
          onLayoutChange={setLayoutMode}
          isLocked={isLocked}
          waitingRoomEnabled={waitingRoomEnabled}
          participantChatEnabled={participantChatEnabled}
          whiteboardPermission={whiteboardPermission}
          annotationPermission={annotationPermission}
          onControlsUpdated={(next) => {
            setIsLocked(next.isLocked);
            setWaitingRoomEnabled(next.waitingRoomEnabled);
            setParticipantChatEnabled(next.participantChatEnabled);
            setWhiteboardPermission(next.whiteboardPermission);
            setAnnotationPermission(next.annotationPermission);
          }}
          getFreshAccessToken={getFreshAccessToken}
          onBroadcastControl={(msg) => {
            const bytes = new TextEncoder().encode(JSON.stringify(msg));
            void sendRoomControl(bytes, { reliable: true }).catch(() => {});
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}
