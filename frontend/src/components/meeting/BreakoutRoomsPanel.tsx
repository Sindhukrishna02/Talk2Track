"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { useDataChannel } from "@livekit/components-react";
import { ArrowRightLeft, DoorOpen, Layers, Loader2, Plus, X } from "lucide-react";
import {
  BreakoutRoomRow,
  closeAllBreakoutRooms,
  createRoomBreakouts,
  joinBreakoutRoomToken,
  listRoomBreakouts,
} from "@/lib/api";

type ParticipantSummary = {
  identity: string;
  name: string;
};

type BreakoutSyncMsg =
  | { type: "opened"; rooms: BreakoutRoomRow[]; sender: string }
  | { type: "closed"; sender: string };

export default function BreakoutRoomsPanel({
  roomId,
  isHost,
  participantIdentity,
  participants,
  activeBreakoutId,
  getFreshAccessToken,
  onEnterBreakout,
  onReturnToMain,
  onClose,
}: {
  roomId: string;
  isHost: boolean;
  participantIdentity: string;
  participants: ParticipantSummary[];
  activeBreakoutId: string | null;
  getFreshAccessToken: () => Promise<string | null>;
  onEnterBreakout: (payload: {
    breakoutId: string;
    breakoutName: string;
    livekitUrl: string;
    token: string;
  }) => void;
  onReturnToMain: () => void;
  onClose: () => void;
}) {
  const [rooms, setRooms] = useState<BreakoutRoomRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [migrationNeeded, setMigrationNeeded] = useState(false);

  const [draftRooms, setDraftRooms] = useState<
    { name: string; assigned: string[] }[]
  >([
    { name: "Breakout Room 1", assigned: [] },
    { name: "Breakout Room 2", assigned: [] },
  ]);

  const loadBreakouts = useCallback(async () => {
    const token = await getFreshAccessToken();
    if (!token) return null;
    return listRoomBreakouts({ accessToken: token, roomId });
  }, [getFreshAccessToken, roomId]);

  useEffect(() => {
    let active = true;
    loadBreakouts()
      .then((res) => {
        if (!active || !res) return;
        setRooms(res.breakout_rooms || []);
        setMigrationNeeded(Boolean(res.migration_needed));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadBreakouts]);

  const handleBreakoutMessage = useCallback(
    (msg: { payload: Uint8Array }) => {
      try {
        const payload = JSON.parse(new TextDecoder().decode(msg.payload)) as BreakoutSyncMsg;
        if (payload.type === "opened") {
          setRooms(payload.rooms);
        } else if (payload.type === "closed") {
          setRooms([]);
          if (activeBreakoutId) {
            onReturnToMain();
          }
        }
      } catch {
        // Ignore malformed payloads
      }
    },
    [activeBreakoutId, onReturnToMain]
  );

  const { send } = useDataChannel("breakout_sync", handleBreakoutMessage);

  function toggleAssign(roomIdx: number, identity: string) {
    setDraftRooms((prev) =>
      prev.map((r, idx) => {
        if (idx === roomIdx) {
          const exists = r.assigned.includes(identity);
          return {
            ...r,
            assigned: exists
              ? r.assigned.filter((id) => id !== identity)
              : [...r.assigned, identity],
          };
        }
        return { ...r, assigned: r.assigned.filter((id) => id !== identity) };
      })
    );
  }

  function autoAssignEvenly() {
    const nonHosts = participants.filter((p) => p.identity !== participantIdentity);
    setDraftRooms((prev) => {
      const next = prev.map((r) => ({ ...r, assigned: [] as string[] }));
      nonHosts.forEach((p, idx) => {
        next[idx % next.length].assigned.push(p.identity);
      });
      return next;
    });
  }

  async function handleCreateRooms(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      const res = await createRoomBreakouts({
        accessToken: token,
        roomId,
        rooms: draftRooms.map((d) => ({
          name: d.name.trim() || "Breakout Room",
          assigned_identities: d.assigned,
        })),
      });
      setRooms(res.breakout_rooms);
      const bytes = new TextEncoder().encode(
        JSON.stringify({
          type: "opened",
          rooms: res.breakout_rooms,
          sender: participantIdentity,
        })
      );
      await send(bytes, { reliable: true }).catch(() => {});
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create breakout rooms.");
    } finally {
      setBusy(false);
    }
  }

  async function handleJoinBreakout(breakoutId: string) {
    setBusy(true);
    setError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      const res = await joinBreakoutRoomToken({
        accessToken: token,
        roomId,
        breakoutId,
      });
      onEnterBreakout({
        breakoutId: res.breakout_id,
        breakoutName: res.breakout_name,
        livekitUrl: res.livekit_url,
        token: res.token,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to join breakout room.");
    } finally {
      setBusy(false);
    }
  }

  async function handleCloseAll() {
    setBusy(true);
    setError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      await closeAllBreakoutRooms({ accessToken: token, roomId });
      setRooms([]);
      const bytes = new TextEncoder().encode(
        JSON.stringify({ type: "closed", sender: participantIdentity })
      );
      await send(bytes, { reliable: true }).catch(() => {});
      if (activeBreakoutId) {
        onReturnToMain();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to close breakout rooms.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="flex w-full shrink-0 flex-col border-l border-white/10 bg-[#111827] text-white sm:w-80">
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
        <h2 className="flex items-center gap-2 text-sm font-bold">
          <Layers size={16} className="text-indigo-400" />
          Breakout Rooms
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="text-gray-400 hover:text-white"
        >
          <X size={16} />
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
        {migrationNeeded && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-amber-200">
            Run <span className="font-mono">supabase/meeting_collaboration.sql</span> to enable
            persistent breakout rooms.
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-rose-200">
            {error}
          </div>
        )}

        {activeBreakoutId && (
          <button
            type="button"
            onClick={onReturnToMain}
            className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-3 py-2 font-bold text-slate-950 hover:bg-amber-400"
          >
            <ArrowRightLeft size={14} /> Return to Main Meeting
          </button>
        )}

        {loading ? (
          <div className="flex items-center gap-2 text-gray-400">
            <Loader2 size={14} className="animate-spin" /> Loading breakout rooms...
          </div>
        ) : rooms.length > 0 ? (
          <div className="space-y-3">
            {rooms.map((bo) => {
              const isAssigned = bo.assigned_identities.includes(participantIdentity);
              const isCurrent = activeBreakoutId === bo.id;
              return (
                <div
                  key={bo.id}
                  className={`rounded-xl border p-3 ${
                    isCurrent
                      ? "border-emerald-500/40 bg-emerald-500/10"
                      : "border-white/10 bg-[#0b1020]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-white">{bo.name}</span>
                    <span className="text-[11px] text-gray-400">
                      {bo.assigned_identities.length} assigned
                    </span>
                  </div>
                  {(isHost || isAssigned) && !isCurrent && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleJoinBreakout(bo.id)}
                      className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-600 py-1.5 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                    >
                      <DoorOpen size={13} /> Join Room
                    </button>
                  )}
                </div>
              );
            })}

            {isHost && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCloseAll()}
                className="w-full rounded-xl bg-rose-600 py-2 font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
              >
                Close All Breakout Rooms
              </button>
            )}
          </div>
        ) : isHost ? (
          <form onSubmit={handleCreateRooms} className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="font-semibold text-gray-300">Setup Rooms</p>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={autoAssignEvenly}
                  className="rounded-lg border border-white/15 px-2 py-1 text-[11px] text-indigo-300 hover:bg-white/5"
                >
                  Auto-Assign
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setDraftRooms((prev) => [
                      ...prev,
                      { name: `Breakout Room ${prev.length + 1}`, assigned: [] },
                    ])
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-white/15 px-2 py-1 text-[11px] text-gray-200 hover:bg-white/5"
                >
                  <Plus size={11} /> Add
                </button>
              </div>
            </div>

            {draftRooms.map((d, idx) => (
              <div
                key={idx}
                className="space-y-2 rounded-xl border border-white/10 bg-[#0b1020] p-3"
              >
                <input
                  type="text"
                  value={d.name}
                  onChange={(e) =>
                    setDraftRooms((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, name: e.target.value } : item
                      )
                    )
                  }
                  className="w-full rounded-lg border border-white/10 bg-[#151c30] px-2.5 py-1.5 text-xs text-white"
                />
                <div className="max-h-28 space-y-1 overflow-y-auto">
                  {participants.map((p) => (
                    <label
                      key={p.identity}
                      className="flex items-center gap-2 text-[11px] text-gray-300"
                    >
                      <input
                        type="checkbox"
                        checked={d.assigned.includes(p.identity)}
                        onChange={() => toggleAssign(idx, p.identity)}
                      />
                      <span className="truncate">{p.name}</span>
                    </label>
                  ))}
                </div>
              </div>
            ))}

            <button
              type="submit"
              disabled={busy || migrationNeeded}
              className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-indigo-600 py-2 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {busy && <Loader2 size={14} className="animate-spin" />}
              Open Breakout Rooms
            </button>
          </form>
        ) : (
          <p className="rounded-xl border border-dashed border-white/10 bg-[#0b1020] p-4 text-center text-gray-400">
            No breakout rooms are open right now.
          </p>
        )}
      </div>
    </aside>
  );
}
