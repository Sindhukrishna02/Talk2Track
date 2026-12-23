"use client";

import { useState } from "react";
import { useMediaDeviceSelect } from "@livekit/components-react";
import {
  Camera,
  LayoutGrid,
  Loader2,
  Lock,
  Mic,
  Settings,
  Shield,
  Sparkles,
  Unlock,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { muteAllRoomParticipants, updateRoomControls } from "@/lib/api";

export type MeetingLayoutMode = "grid" | "focus" | "sidebar";

export default function MeetingSettingsModal({
  roomId,
  isHost,
  layoutMode,
  onLayoutChange,
  isLocked,
  waitingRoomEnabled,
  participantChatEnabled,
  whiteboardPermission,
  annotationPermission,
  onControlsUpdated,
  getFreshAccessToken,
  onBroadcastControl,
  onClose,
}: {
  roomId: string;
  isHost: boolean;
  layoutMode: MeetingLayoutMode;
  onLayoutChange: (mode: MeetingLayoutMode) => void;
  isLocked: boolean;
  waitingRoomEnabled: boolean;
  participantChatEnabled: boolean;
  whiteboardPermission: "all" | "host_only";
  annotationPermission: "presenter_and_host" | "host_only" | "all";
  onControlsUpdated: (next: {
    isLocked: boolean;
    waitingRoomEnabled: boolean;
    participantChatEnabled: boolean;
    whiteboardPermission: "all" | "host_only";
    annotationPermission: "presenter_and_host" | "host_only" | "all";
  }) => void;
  getFreshAccessToken: () => Promise<string | null>;
  onBroadcastControl: (msg: Record<string, unknown>) => void;
  onClose: () => void;
}) {
  const [deviceError, setDeviceError] = useState("");
  const micSelect = useMediaDeviceSelect({
    kind: "audioinput",
    onError: (e) => setDeviceError(e.message),
  });
  const camSelect = useMediaDeviceSelect({
    kind: "videoinput",
    onError: (e) => setDeviceError(e.message),
  });
  const speakerSelect = useMediaDeviceSelect({
    kind: "audiooutput",
    onError: (e) => setDeviceError(e.message),
  });

  const [savingHost, setSavingHost] = useState(false);
  const [mutingAll, setMutingAll] = useState(false);
  const [statusNotice, setStatusNotice] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  async function saveHostPatch(patch: {
    isLocked?: boolean;
    waitingRoomEnabled?: boolean;
    participantChatEnabled?: boolean;
    whiteboardPermission?: "all" | "host_only";
    annotationPermission?: "presenter_and_host" | "host_only" | "all";
  }) {
    if (!isHost) return;
    setSavingHost(true);
    setErrorMsg("");
    setStatusNotice("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      const nextLocked = patch.isLocked ?? isLocked;
      const nextWaiting = patch.waitingRoomEnabled ?? waitingRoomEnabled;
      const nextChat = patch.participantChatEnabled ?? participantChatEnabled;
      const nextWb = patch.whiteboardPermission ?? whiteboardPermission;
      const nextAnn = patch.annotationPermission ?? annotationPermission;

      const res = await updateRoomControls({
        accessToken: token,
        roomId,
        isLocked: nextLocked,
        waitingRoomEnabled: nextWaiting,
        participantChatEnabled: nextChat,
        whiteboardPermission: nextWb,
        annotationPermission: nextAnn,
      });

      onControlsUpdated({
        isLocked: res.is_locked,
        waitingRoomEnabled: res.waiting_room_enabled,
        participantChatEnabled: res.participant_chat_enabled,
        whiteboardPermission: res.collaboration_settings.whiteboard_permission,
        annotationPermission: res.collaboration_settings.annotation_permission,
      });
      onBroadcastControl({
        type: "room_controls",
        isLocked: res.is_locked,
        participantChatEnabled: res.participant_chat_enabled,
        whiteboardPermission: res.collaboration_settings.whiteboard_permission,
        annotationPermission: res.collaboration_settings.annotation_permission,
      });
      setStatusNotice(
        res.migration_needed
          ? "Updated live controls (run supabase/meeting_collaboration.sql to persist lock settings)."
          : "Meeting controls updated."
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to update controls.");
    } finally {
      setSavingHost(false);
    }
  }

  async function handleMuteAll() {
    if (!isHost) return;
    setMutingAll(true);
    setErrorMsg("");
    setStatusNotice("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      const res = await muteAllRoomParticipants({ accessToken: token, roomId });
      onBroadcastControl({ type: "mute_all" });
      setStatusNotice(`Muted ${res.muted_tracks} active participant microphone(s).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Unable to mute all participants.");
    } finally {
      setMutingAll(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm">
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl border border-white/10 bg-[#151c30] p-6 text-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 pb-3">
          <h2 className="flex items-center gap-2 text-base font-bold">
            <Settings size={17} className="text-indigo-400" />
            Meeting Settings &amp; Devices
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-gray-400 hover:text-white"
          >
            <X size={17} />
          </button>
        </div>

        <div className="mt-4 space-y-5 text-xs">
          {(errorMsg || deviceError) && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-rose-200">
              {errorMsg || deviceError}
            </div>
          )}
          {statusNotice && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-200">
              {statusNotice}
            </div>
          )}

          {/* Layout Selector */}
          <section className="space-y-2">
            <h3 className="flex items-center gap-1.5 font-semibold text-gray-300">
              <LayoutGrid size={14} className="text-indigo-400" /> Display Layout
            </h3>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  ["grid", "Gallery Grid"],
                  ["focus", "Speaker Focus"],
                  ["sidebar", "Top Carousel"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => onLayoutChange(mode)}
                  className={`rounded-xl border px-3 py-2 font-semibold transition ${
                    layoutMode === mode
                      ? "border-indigo-400 bg-indigo-600 text-white"
                      : "border-white/10 bg-[#0b1020] text-gray-300 hover:border-white/25"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </section>

          {/* Audio/Video Device Selection */}
          <section className="space-y-3 rounded-xl border border-white/10 bg-[#0b1020] p-4">
            <p className="font-semibold text-gray-200">Audio &amp; Video Hardware</p>

            <div>
              <label className="mb-1 flex items-center gap-1.5 text-gray-400">
                <Mic size={12} /> Microphone
              </label>
              <select
                value={micSelect.activeDeviceId}
                onChange={(e) => void micSelect.setActiveMediaDevice(e.target.value)}
                className="w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-white"
              >
                {micSelect.devices.length === 0 && (
                  <option value="">Default Microphone</option>
                )}
                {micSelect.devices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Microphone (${d.deviceId.slice(0, 6)})`}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 flex items-center gap-1.5 text-gray-400">
                <Camera size={12} /> Camera
              </label>
              <select
                value={camSelect.activeDeviceId}
                onChange={(e) => void camSelect.setActiveMediaDevice(e.target.value)}
                className="w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-white"
              >
                {camSelect.devices.length === 0 && <option value="">Default Camera</option>}
                {camSelect.devices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Camera (${d.deviceId.slice(0, 6)})`}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 flex items-center gap-1.5 text-gray-400">
                <Volume2 size={12} /> Speaker / Output
              </label>
              <select
                value={speakerSelect.activeDeviceId}
                onChange={(e) => void speakerSelect.setActiveMediaDevice(e.target.value)}
                className="w-full rounded-lg border border-white/10 bg-[#151c30] px-3 py-2 text-white"
              >
                {speakerSelect.devices.length === 0 && (
                  <option value="">Browser Default Speaker</option>
                )}
                {speakerSelect.devices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Speaker (${d.deviceId.slice(0, 6)})`}
                  </option>
                ))}
              </select>
            </div>
          </section>

          {/* Virtual Background Capability Note */}
          <section className="rounded-xl border border-indigo-400/20 bg-indigo-500/10 p-3.5 text-indigo-100">
            <p className="flex items-center gap-1.5 font-semibold text-indigo-200">
              <Sparkles size={14} /> Virtual Background Status
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-indigo-100/80">
              AI background segmentation / person cutout requires{" "}
              <span className="font-mono">@livekit/track-processors</span> and MediaPipe WASM
              model assets, which are not installed in this bundle. Standard camera feed is active
              with zero fake blur overlays.
            </p>
          </section>

          {/* Host Security & Moderation Controls */}
          {isHost && (
            <section className="space-y-3 rounded-xl border border-amber-500/25 bg-amber-500/5 p-4">
              <p className="flex items-center gap-1.5 font-bold text-amber-300">
                <Shield size={14} /> Host Security &amp; Moderation Controls
              </p>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={savingHost}
                  onClick={() => void saveHostPatch({ isLocked: !isLocked })}
                  className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl px-3 py-2 font-semibold ${
                    isLocked
                      ? "bg-amber-500 text-slate-950"
                      : "border border-white/15 bg-[#0b1020] text-white"
                  }`}
                >
                  {isLocked ? <Lock size={13} /> : <Unlock size={13} />}
                  {isLocked ? "Meeting Locked (Unlock)" : "Lock Meeting"}
                </button>

                <button
                  type="button"
                  disabled={mutingAll}
                  onClick={() => void handleMuteAll()}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/15 px-3 py-2 font-semibold text-rose-200 hover:bg-rose-500/25"
                >
                  {mutingAll ? (
                    <Loader2 size={13} className="animate-spin" />
                  ) : (
                    <VolumeX size={13} />
                  )}
                  Mute All Microphones
                </button>
              </div>

              <label className="flex items-center justify-between gap-2 text-gray-200">
                <span>Enable waiting room for new joiners</span>
                <input
                  type="checkbox"
                  checked={waitingRoomEnabled}
                  disabled={savingHost}
                  onChange={(e) =>
                    void saveHostPatch({ waitingRoomEnabled: e.target.checked })
                  }
                />
              </label>

              <label className="flex items-center justify-between gap-2 text-gray-200">
                <span>Allow participants to send chat messages</span>
                <input
                  type="checkbox"
                  checked={participantChatEnabled}
                  disabled={savingHost}
                  onChange={(e) =>
                    void saveHostPatch({ participantChatEnabled: e.target.checked })
                  }
                />
              </label>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-gray-400">
                    Whiteboard Access
                  </label>
                  <select
                    value={whiteboardPermission}
                    disabled={savingHost}
                    onChange={(e) =>
                      void saveHostPatch({
                        whiteboardPermission: e.target.value as "all" | "host_only",
                      })
                    }
                    className="w-full rounded-lg border border-white/10 bg-[#0b1020] px-2.5 py-1.5 text-white"
                  >
                    <option value="all">Everyone Can Edit</option>
                    <option value="host_only">Host Only</option>
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] text-gray-400">
                    Screen Annotations
                  </label>
                  <select
                    value={annotationPermission}
                    disabled={savingHost}
                    onChange={(e) =>
                      void saveHostPatch({
                        annotationPermission: e.target.value as
                          | "presenter_and_host"
                          | "host_only"
                          | "all",
                      })
                    }
                    className="w-full rounded-lg border border-white/10 bg-[#0b1020] px-2.5 py-1.5 text-white"
                  >
                    <option value="presenter_and_host">Presenter &amp; Host</option>
                    <option value="all">All Participants</option>
                    <option value="host_only">Host Only</option>
                  </select>
                </div>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
