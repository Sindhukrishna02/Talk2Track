"use client";

import { MouseEvent as ReactMouseEvent, useCallback, useEffect, useRef, useState } from "react";
import { useDataChannel } from "@livekit/components-react";
import { Highlighter, Lock, Pen, Trash2, Unlock } from "lucide-react";

type AnnotationStroke = {
  id: string;
  mode: "pen" | "highlight";
  color: string;
  points: { x: number; y: number }[];
};

const CANVAS_W = 1600;
const CANVAS_H = 900;

export default function ScreenAnnotationOverlay({
  isHost,
  isPresenter,
  participantIdentity,
  annotationPermission,
  onPermissionChange,
}: {
  isHost: boolean;
  isPresenter: boolean;
  participantIdentity: string;
  annotationPermission: "presenter_and_host" | "host_only" | "all";
  onPermissionChange: (perm: "presenter_and_host" | "host_only" | "all") => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [annotating, setAnnotating] = useState(false);
  const [mode, setMode] = useState<"pen" | "highlight">("pen");
  const [color, setColor] = useState("#facc15");
  const [strokes, setStrokes] = useState<AnnotationStroke[]>([]);
  const [preview, setPreview] = useState<AnnotationStroke | null>(null);
  const drawingRef = useRef(false);

  const canAnnotate =
    isHost ||
    annotationPermission === "all" ||
    (annotationPermission === "presenter_and_host" && isPresenter);

  const handleAnnotationMessage = useCallback(
    (msg: { payload: Uint8Array }) => {
      try {
        const payload = JSON.parse(new TextDecoder().decode(msg.payload)) as {
          type: "stroke" | "clear" | "permission";
          stroke?: AnnotationStroke;
          permission?: "presenter_and_host" | "host_only" | "all";
          sender: string;
        };
        if (payload.sender === participantIdentity) return;
        if (payload.type === "stroke" && payload.stroke) {
          const incoming = payload.stroke;
          setStrokes((prev) => [...prev, incoming]);
        } else if (payload.type === "clear") {
          setStrokes([]);
        } else if (payload.type === "permission" && payload.permission) {
          onPermissionChange(payload.permission);
        }
      } catch {
        // Ignore malformed payloads
      }
    },
    [onPermissionChange, participantIdentity]
  );

  const { send } = useDataChannel("screen_annotation", handleAnnotationMessage);

  const emit = useCallback(
    (payload: Record<string, unknown>) => {
      const bytes = new TextEncoder().encode(
        JSON.stringify({ ...payload, sender: participantIdentity })
      );
      void send(bytes, { reliable: true }).catch(() => {});
    },
    [participantIdentity, send]
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);

    const all = preview ? [...strokes, preview] : strokes;
    for (const s of all) {
      if (s.points.length === 0) continue;
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.mode === "highlight" ? 22 : 5;
      ctx.globalAlpha = s.mode === "highlight" ? 0.35 : 0.95;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(s.points[0].x, s.points[0].y);
      for (let i = 1; i < s.points.length; i += 1) {
        ctx.lineTo(s.points[i].x, s.points[i].y);
      }
      ctx.stroke();
      ctx.restore();
    }
  }, [preview, strokes]);

  function getPoint(e: ReactMouseEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) * CANVAS_W) / rect.width,
      y: ((e.clientY - rect.top) * CANVAS_H) / rect.height,
    };
  }

  function handleDown(e: ReactMouseEvent<HTMLCanvasElement>) {
    if (!annotating || !canAnnotate) return;
    drawingRef.current = true;
    const pt = getPoint(e);
    setPreview({
      id: `ann-${Date.now()}`,
      mode,
      color,
      points: [pt],
    });
  }

  function handleMove(e: ReactMouseEvent<HTMLCanvasElement>) {
    if (!drawingRef.current) return;
    const pt = getPoint(e);
    setPreview((prev) =>
      prev ? { ...prev, points: [...prev.points, pt] } : null
    );
  }

  function handleUp() {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    if (preview) {
      const done = preview;
      setPreview(null);
      setStrokes((prev) => [...prev, done]);
      emit({ type: "stroke", stroke: done });
    }
  }

  function handleClear() {
    if (!canAnnotate && !isHost) return;
    setStrokes([]);
    emit({ type: "clear" });
  }

  function cyclePermission() {
    if (!isHost) return;
    const next: "presenter_and_host" | "host_only" | "all" =
      annotationPermission === "presenter_and_host"
        ? "all"
        : annotationPermission === "all"
        ? "host_only"
        : "presenter_and_host";
    onPermissionChange(next);
    emit({ type: "permission", permission: next });
  }

  return (
    <div className="pointer-events-none absolute inset-0 z-20">
      <canvas
        ref={canvasRef}
        width={CANVAS_W}
        height={CANVAS_H}
        onMouseDown={handleDown}
        onMouseMove={handleMove}
        onMouseUp={handleUp}
        onMouseLeave={handleUp}
        className={`h-full w-full ${
          annotating && canAnnotate ? "pointer-events-auto cursor-crosshair" : "pointer-events-none"
        }`}
      />

      <div className="pointer-events-auto absolute right-3 top-3 flex flex-wrap items-center gap-1.5 rounded-xl border border-white/15 bg-[#111827]/90 px-2.5 py-1.5 text-xs text-white shadow-xl backdrop-blur">
        {canAnnotate && (
          <>
            <button
              type="button"
              onClick={() => setAnnotating((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-semibold ${
                annotating ? "bg-indigo-600 text-white" : "bg-white/10 text-gray-200"
              }`}
            >
              <Pen size={12} /> {annotating ? "Drawing On" : "Annotate"}
            </button>

            {annotating && (
              <>
                <button
                  type="button"
                  onClick={() => setMode("pen")}
                  className={`rounded-lg p-1.5 ${
                    mode === "pen" ? "bg-indigo-600" : "bg-white/10"
                  }`}
                  title="Draw"
                >
                  <Pen size={12} />
                </button>
                <button
                  type="button"
                  onClick={() => setMode("highlight")}
                  className={`rounded-lg p-1.5 ${
                    mode === "highlight" ? "bg-amber-500 text-slate-950" : "bg-white/10"
                  }`}
                  title="Highlight"
                >
                  <Highlighter size={12} />
                </button>
                {["#facc15", "#ef4444", "#38bdf8", "#4ade80"].map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setColor(c)}
                    className={`h-4 w-4 rounded-full border ${
                      color === c ? "border-white scale-110" : "border-transparent"
                    }`}
                    style={{ backgroundColor: c }}
                  />
                ))}
              </>
            )}

            <button
              type="button"
              onClick={handleClear}
              className="inline-flex items-center gap-1 rounded-lg bg-rose-500/20 px-2 py-1 text-rose-200 hover:bg-rose-500/30"
              title="Clear screen annotations"
            >
              <Trash2 size={12} />
            </button>
          </>
        )}

        {isHost && (
          <button
            type="button"
            onClick={cyclePermission}
            className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2 py-1 text-[11px] text-gray-200 hover:bg-white/10"
            title="Cycle annotation permissions"
          >
            {annotationPermission === "host_only" ? <Lock size={11} /> : <Unlock size={11} />}
            {annotationPermission.replaceAll("_", " ")}
          </button>
        )}
      </div>
    </div>
  );
}
