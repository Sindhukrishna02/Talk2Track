"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Download,
  FileAudio,
  Film,
  Loader2,
  Mic,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Video,
  X,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  EgressCapabilityStatus,
  EgressRecordingRow,
  getEgressRecordingDownloadUrl,
  listAllRecordings,
  UploadedRecordingRow,
} from "@/lib/api";

type MeetingMeta = {
  id: string;
  title: string;
  scheduled_at?: string | null;
};

function formatBytes(bytes: number | null | undefined) {
  if (!bytes || bytes <= 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(seconds: number | null | undefined) {
  if (!seconds || seconds <= 0) return "—";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}m ${secs}s`;
}

function egressStatusBadge(status: EgressRecordingRow["status"]) {
  switch (status) {
    case "complete":
      return "bg-emerald-50 text-emerald-700 border-emerald-200";
    case "active":
    case "starting":
      return "bg-rose-50 text-rose-700 border-rose-200";
    case "ending":
      return "bg-amber-50 text-amber-700 border-amber-200";
    default:
      return "bg-red-50 text-red-700 border-red-200";
  }
}

export default function RecordingsManager() {
  const supabase = useMemo(() => createClient(), []);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [egressRows, setEgressRows] = useState<EgressRecordingRow[]>([]);
  const [uploadedRows, setUploadedRows] = useState<UploadedRecordingRow[]>([]);
  const [capability, setCapability] = useState<EgressCapabilityStatus | null>(null);
  const [missingTables, setMissingTables] = useState<string[]>([]);
  const [meetingsMap, setMeetingsMap] = useState<Record<string, MeetingMeta>>({});
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"all" | "egress" | "uploaded">("all");
  const [activeAudioUrl, setActiveAudioUrl] = useState<{
    title: string;
    url: string;
    isVideo: boolean;
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<UploadedRecordingRow | null>(null);

  const fetchAll = useCallback(async () => {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session) {
      throw new Error("Your session has expired. Please sign in again.");
    }

    const [recordingsRes, meetingsRes] = await Promise.all([
      listAllRecordings({ accessToken: session.access_token }),
      supabase.from("meetings").select("id, title, scheduled_at"),
    ]);

    const nextMap: Record<string, MeetingMeta> = {};
    for (const row of (meetingsRes.data || []) as MeetingMeta[]) {
      nextMap[row.id] = row;
    }

    return { recordingsRes, nextMap };
  }, [supabase]);

  const reload = useCallback(async () => {
    setError(null);
    setNotice(null);
    try {
      const { recordingsRes, nextMap } = await fetchAll();
      setEgressRows(recordingsRes.egress_recordings || []);
      setUploadedRows(recordingsRes.uploaded_recordings || []);
      setCapability(recordingsRes.capability || null);
      setMissingTables(recordingsRes.missing_tables || []);
      setMeetingsMap(nextMap);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load recordings.");
    } finally {
      setLoading(false);
    }
  }, [fetchAll]);

  useEffect(() => {
    let active = true;
    fetchAll()
      .then(({ recordingsRes, nextMap }) => {
        if (!active) return;
        setEgressRows(recordingsRes.egress_recordings || []);
        setUploadedRows(recordingsRes.uploaded_recordings || []);
        setCapability(recordingsRes.capability || null);
        setMissingTables(recordingsRes.missing_tables || []);
        setMeetingsMap(nextMap);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load recordings.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchAll]);

  const hasPendingEgress = useMemo(
    () =>
      egressRows.some(
        (r) => r.status === "starting" || r.status === "active" || r.status === "ending"
      ),
    [egressRows]
  );

  useEffect(() => {
    if (!hasPendingEgress) return;
    const timer = window.setInterval(() => {
      void reload();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [hasPendingEgress, reload]);

  const filteredEgress = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return egressRows;
    return egressRows.filter((row) => {
      const mTitle = meetingsMap[row.meeting_id]?.title?.toLowerCase() || "";
      return (
        mTitle.includes(q) ||
        row.room_name.toLowerCase().includes(q) ||
        row.status.toLowerCase().includes(q)
      );
    });
  }, [egressRows, meetingsMap, query]);

  const filteredUploaded = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return uploadedRows;
    return uploadedRows.filter((row) => {
      const mTitle = meetingsMap[row.meeting_id]?.title?.toLowerCase() || "";
      return (
        mTitle.includes(q) ||
        row.file_name.toLowerCase().includes(q) ||
        row.source_kind.toLowerCase().includes(q)
      );
    });
  }, [uploadedRows, meetingsMap, query]);

  async function handleEgressPlayback(row: EgressRecordingRow, downloadOnly: boolean) {
    setBusyId(row.id);
    setError(null);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) throw new Error("Sign in required.");

      const res = await getEgressRecordingDownloadUrl({
        accessToken: session.access_token,
        egressRowId: row.id,
      });
      if (downloadOnly) {
        window.open(res.url, "_blank", "noopener,noreferrer");
      } else {
        setActiveAudioUrl({
          title: meetingsMap[row.meeting_id]?.title || row.room_name,
          url: res.url,
          isVideo: true,
        });
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Unable to generate signed playback URL for this recording."
      );
    } finally {
      setBusyId(null);
    }
  }

  async function handleUploadedPlayback(row: UploadedRecordingRow, downloadOnly: boolean) {
    setBusyId(row.id);
    setError(null);
    try {
      const { data, error: signErr } = await supabase.storage
        .from("meeting-recordings")
        .createSignedUrl(row.storage_path, 600);
      if (signErr || !data?.signedUrl) {
        throw new Error(
          signErr?.message ||
            "Unable to sign private recording URL. Ensure voice_recordings_storage.sql is applied."
        );
      }
      if (downloadOnly) {
        window.open(data.signedUrl, "_blank", "noopener,noreferrer");
      } else {
        setActiveAudioUrl({
          title: `${meetingsMap[row.meeting_id]?.title || "Meeting"} — ${row.file_name}`,
          url: data.signedUrl,
          isVideo: row.mime_type.startsWith("video/"),
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to play recording.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteUploaded(row: UploadedRecordingRow) {
    setBusyId(row.id);
    setError(null);
    try {
      if (row.storage_path) {
        await supabase.storage.from("meeting-recordings").remove([row.storage_path]);
      }
      const { error: delErr } = await supabase
        .from("meeting_recordings")
        .delete()
        .eq("id", row.id);
      if (delErr) throw new Error(delErr.message);

      setUploadedRows((prev) => prev.filter((item) => item.id !== row.id));
      setConfirmDelete(null);
      setNotice(`Deleted recording "${row.file_name}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to delete recording.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="min-h-screen bg-[#f7f8fc] text-slate-900">
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-6 py-4">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              <ArrowLeft className="h-4 w-4" />
              Dashboard
            </Link>
            <div>
              <h1 className="text-lg font-semibold text-slate-900">Meeting Recordings</h1>
              <p className="text-xs text-slate-500">
                Consent-based LiveKit video recordings and uploaded meeting audio files
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Link
              href="/live-transcription"
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              <Mic className="h-3.5 w-3.5" />
              Record / Transcribe Audio
            </Link>
            <button
              type="button"
              onClick={reload}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-6 py-6">
        {capability && !capability.configured && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
              <div className="space-y-1">
                <p className="font-semibold">
                  LiveKit Egress cloud video recording is not fully configured yet
                </p>
                <p className="text-xs text-amber-800">{capability.message}</p>
                {capability.missing_env.length > 0 && (
                  <p className="text-xs font-mono text-amber-900">
                    Missing backend env: {capability.missing_env.join(", ")}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        {missingTables.length > 0 && (
          <div className="rounded-xl border border-blue-200 bg-blue-50 p-4 text-xs text-blue-900">
            <p className="font-semibold">Database tables pending migration:</p>
            <p className="mt-1">
              Run <span className="font-mono">supabase/enterprise_platform.sql</span> and{" "}
              <span className="font-mono">supabase/voice_recordings_storage.sql</span> in Supabase
              SQL Editor to enable persistent metadata for:{" "}
              <span className="font-mono">{missingTables.join(", ")}</span>.
            </p>
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        {notice && (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
            <CheckCircle2 className="h-4 w-4" />
            {notice}
          </div>
        )}

        {activeAudioUrl && (
          <div className="rounded-xl border border-indigo-200 bg-white p-4 shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-indigo-600" />
                <span className="text-sm font-semibold text-slate-900">
                  Signed Playback: {activeAudioUrl.title}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveAudioUrl(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {activeAudioUrl.isVideo ? (
              <video controls autoPlay className="max-h-96 w-full rounded-lg bg-black" src={activeAudioUrl.url} />
            ) : (
              <audio controls autoPlay className="w-full" src={activeAudioUrl.url} />
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1 rounded-lg border border-slate-200 bg-white p-1">
            {(
              [
                ["all", `All (${egressRows.length + uploadedRows.length})`],
                ["egress", `Video Meetings (${egressRows.length})`],
                ["uploaded", `Audio Captures (${uploadedRows.length})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  tab === key
                    ? "bg-indigo-600 text-white"
                    : "text-slate-600 hover:bg-slate-100"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-72">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search meeting or file..."
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm focus:border-indigo-500 focus:outline-none"
            />
          </div>
        </div>

        {loading ? (
          <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white py-16 text-sm text-slate-500">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading recordings...
          </div>
        ) : (
          <div className="space-y-6">
            {(tab === "all" || tab === "egress") && (
              <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
                <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
                  <div className="flex items-center gap-2">
                    <Film className="h-4 w-4 text-indigo-600" />
                    <h2 className="text-sm font-semibold text-slate-900">
                      LiveKit Video Meeting Recordings
                    </h2>
                  </div>
                  <span className="text-xs text-slate-500">
                    {filteredEgress.length} recording{filteredEgress.length === 1 ? "" : "s"}
                  </span>
                </div>

                {filteredEgress.length === 0 ? (
                  <div className="px-5 py-10 text-center text-sm text-slate-500">
                    No video meeting recordings yet. Hosts can start consent-based recording inside
                    any live video room.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {filteredEgress.map((row) => (
                      <div
                        key={row.id}
                        className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
                      >
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-slate-900">
                              {meetingsMap[row.meeting_id]?.title || row.room_name}
                            </span>
                            <span
                              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium capitalize ${egressStatusBadge(
                                row.status
                              )}`}
                            >
                              {row.status}
                            </span>
                            {row.consent_acknowledged && (
                              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600">
                                Consent verified
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                            <span>Started {new Date(row.started_at).toLocaleString()}</span>
                            <span>Duration: {formatDuration(row.duration_seconds)}</span>
                            <span>Size: {formatBytes(row.file_size_bytes)}</span>
                            {row.storage_provider && (
                              <span>Storage: {row.storage_provider.toUpperCase()}</span>
                            )}
                          </div>
                          {row.error_message && (
                            <p className="text-xs text-red-600">{row.error_message}</p>
                          )}
                        </div>

                        <div className="flex items-center gap-2">
                          {row.status === "complete" && row.file_location && (
                            <>
                              <button
                                type="button"
                                disabled={busyId === row.id}
                                onClick={() => handleEgressPlayback(row, false)}
                                className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                              >
                                <Play className="h-3.5 w-3.5" />
                                Play
                              </button>
                              <button
                                type="button"
                                disabled={busyId === row.id}
                                onClick={() => handleEgressPlayback(row, true)}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                              >
                                <Download className="h-3.5 w-3.5" />
                                Download
                              </button>
                            </>
                          )}
                          <Link
                            href={`/live-transcription?meetingId=${encodeURIComponent(row.meeting_id)}${
                              row.status === "complete"
                                ? `&egressId=${encodeURIComponent(row.id)}`
                                : ""
                            }`}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Video className="h-3.5 w-3.5" />
                            Transcribe / AI
                          </Link>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {(tab === "all" || tab === "uploaded") && (
              <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
                <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
                  <div className="flex items-center gap-2">
                    <FileAudio className="h-4 w-4 text-indigo-600" />
                    <h2 className="text-sm font-semibold text-slate-900">
                      Private Audio Recordings &amp; Uploads
                    </h2>
                  </div>
                  <span className="text-xs text-slate-500">
                    {filteredUploaded.length} file{filteredUploaded.length === 1 ? "" : "s"}
                  </span>
                </div>

                {filteredUploaded.length === 0 ? (
                  <div className="px-5 py-10 text-center text-sm text-slate-500">
                    No private audio captures saved yet. Record or upload meeting audio in{" "}
                    <Link href="/live-transcription" className="font-medium text-indigo-600 hover:underline">
                      Live Transcription
                    </Link>
                    .
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {filteredUploaded.map((row) => (
                      <div
                        key={row.id}
                        className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
                      >
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-slate-900">
                              {meetingsMap[row.meeting_id]?.title || "Untitled Meeting"}
                            </span>
                            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                              {row.source_kind}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                            <span className="font-mono">{row.file_name}</span>
                            <span>{formatBytes(row.file_size_bytes)}</span>
                            <span>Duration: {formatDuration(row.duration_seconds)}</span>
                            <span>{new Date(row.created_at).toLocaleString()}</span>
                          </div>
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={busyId === row.id}
                            onClick={() => handleUploadedPlayback(row, false)}
                            className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                          >
                            <Play className="h-3.5 w-3.5" />
                            Play
                          </button>
                          <button
                            type="button"
                            disabled={busyId === row.id}
                            onClick={() => handleUploadedPlayback(row, true)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Download className="h-3.5 w-3.5" />
                            Download
                          </button>
                          <Link
                            href={`/live-transcription?meetingId=${encodeURIComponent(row.meeting_id)}`}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            AI Summary
                          </Link>
                          <button
                            type="button"
                            disabled={busyId === row.id}
                            onClick={() => setConfirmDelete(row)}
                            className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </main>

      {confirmDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <h3 className="text-base font-semibold text-slate-900">Delete Recording?</h3>
            <p className="mt-2 text-sm text-slate-600">
              This will permanently remove <span className="font-mono">{confirmDelete.file_name}</span>{" "}
              from private storage and your recording history. Saved transcripts and extracted tasks
              will remain intact.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDelete(null)}
                className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyId === confirmDelete.id}
                onClick={() => handleDeleteUploaded(confirmDelete)}
                className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-60"
              >
                {busyId === confirmDelete.id ? "Deleting..." : "Delete Recording"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
