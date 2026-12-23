"use client";

import {
  FormEvent,
  MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDataChannel } from "@livekit/components-react";
import {
  ArrowUpRight,
  BrainCircuit,
  CheckCircle2,
  Circle,
  Download,
  Eraser,
  FileDown,
  Loader2,
  Lock,
  Minus,
  MousePointer,
  Pen,
  Redo2,
  RefreshCw,
  Save,
  Square,
  StickyNote,
  Trash2,
  Type,
  Undo2,
  Unlock,
  X,
} from "lucide-react";
import {
  extractWhiteboardAI,
  getRoomWhiteboard,
  notifyTaskEvent,
  saveRoomWhiteboard,
  WhiteboardAIResponse,
} from "@/lib/api";
import { createClient } from "@/lib/supabase/client";
import {
  buildPdfBytesFromJpegDataUrl,
  drawWhiteboardElements,
  extractWhiteboardText,
  mergeWhiteboardElements,
  Point2D,
  WHITEBOARD_HEIGHT,
  WHITEBOARD_WIDTH,
  WhiteboardElement,
  WhiteboardTool,
} from "@/lib/whiteboard";

const COLORS = [
  "#0f172a",
  "#4f46e5",
  "#dc2626",
  "#059669",
  "#d97706",
  "#0284c7",
  "#9333ea",
];

const STICKY_COLORS = [
  { label: "Yellow", fill: "#fef08a", text: "#713f12" },
  { label: "Mint", fill: "#bbf7d0", text: "#14532d" },
  { label: "Sky", fill: "#bae6fd", text: "#0c4a6e" },
  { label: "Rose", fill: "#fecdd3", text: "#881337" },
];

type WhiteboardOpPayload =
  | { type: "upsert"; element: WhiteboardElement; sender: string }
  | { type: "replace_all"; elements: WhiteboardElement[]; sender: string }
  | { type: "clear"; sender: string }
  | { type: "request_sync"; sender: string }
  | { type: "permission"; permission: "all" | "host_only"; sender: string };

export default function CollaborativeWhiteboard({
  roomId,
  meetingId,
  meetingTitle,
  isHost,
  participantIdentity,
  whiteboardPermission,
  onPermissionChange,
  getFreshAccessToken,
  onClose,
}: {
  roomId: string;
  meetingId: string | null;
  meetingTitle: string;
  isHost: boolean;
  participantIdentity: string;
  whiteboardPermission: "all" | "host_only";
  onPermissionChange: (perm: "all" | "host_only") => void;
  getFreshAccessToken: () => Promise<string | null>;
  onClose: () => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [tool, setTool] = useState<WhiteboardTool>("pen");
  const [color, setColor] = useState("#0f172a");
  const [strokeWidth, setStrokeWidth] = useState(4);
  const [stickyStyle, setStickyStyle] = useState(STICKY_COLORS[0]);

  const [elements, setElements] = useState<WhiteboardElement[]>([]);
  const [history, setHistory] = useState<WhiteboardElement[][]>([]);
  const [redoStack, setRedoStack] = useState<WhiteboardElement[][]>([]);
  const [previewElement, setPreviewElement] = useState<WhiteboardElement | null>(null);
  const [boardTitle, setBoardTitle] = useState("Meeting Whiteboard");
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadingBoard, setLoadingBoard] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [boardNotice, setBoardNotice] = useState("");
  const [boardError, setBoardError] = useState("");
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);

  // Floating text / sticky input state
  const [textDraft, setTextDraft] = useState<{
    x: number;
    y: number;
    kind: "text" | "sticky";
    value: string;
  } | null>(null);

  // AI Whiteboard Extraction state
  const [aiExtracting, setAiExtracting] = useState(false);
  const [aiResult, setAiResult] = useState<WhiteboardAIResponse | null>(null);
  const [savedTaskIndices, setSavedTaskIndices] = useState<Record<number, boolean>>({});
  const [savingTaskIdx, setSavingTaskIdx] = useState<number | null>(null);

  const dragRef = useRef<{
    active: boolean;
    kind: "draw" | "move";
    start: Point2D;
    targetId?: string;
    origX?: number;
    origY?: number;
  } | null>(null);

  const elementsRef = useRef<WhiteboardElement[]>([]);
  const onPermissionChangeRef = useRef(onPermissionChange);
  const getFreshAccessTokenRef = useRef(getFreshAccessToken);
  const sendOpRef = useRef<
    ((payload: Uint8Array, options: { reliable?: boolean }) => Promise<void>) | null
  >(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    elementsRef.current = elements;
  }, [elements]);

  useEffect(() => {
    onPermissionChangeRef.current = onPermissionChange;
  }, [onPermissionChange]);

  useEffect(() => {
    getFreshAccessTokenRef.current = getFreshAccessToken;
  }, [getFreshAccessToken]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canEdit = isHost || whiteboardPermission === "all";

  // Keep DataChannel callback identity stable so 1s parent timer renders never re-subscribe.
  const handleDataChannelMessage = useCallback(
    (msg: { payload: Uint8Array }) => {
      try {
        const payload = JSON.parse(
          new TextDecoder().decode(msg.payload)
        ) as WhiteboardOpPayload;
        if (payload.sender === participantIdentity) return;

        if (payload.type === "upsert") {
          setElements((prev) => {
            const idx = prev.findIndex((e) => e.id === payload.element.id);
            if (idx === -1) return [...prev, payload.element];
            const next = [...prev];
            next[idx] = payload.element;
            return next;
          });
        } else if (payload.type === "replace_all") {
          setElements(payload.elements);
        } else if (payload.type === "clear") {
          setElements([]);
        } else if (payload.type === "permission") {
          onPermissionChangeRef.current(payload.permission);
        } else if (payload.type === "request_sync" && elementsRef.current.length > 0) {
          const bytes = new TextEncoder().encode(
            JSON.stringify({
              type: "replace_all",
              elements: elementsRef.current,
              sender: participantIdentity,
            })
          );
          void sendOpRef.current?.(bytes, { reliable: true }).catch(() => {});
        }
      } catch {
        // Ignore malformed data channel payloads
      }
    },
    [participantIdentity]
  );

  const { send: sendWhiteboardOp } = useDataChannel(
    "whiteboard_ops",
    handleDataChannelMessage
  );

  useEffect(() => {
    sendOpRef.current = sendWhiteboardOp;
  }, [sendWhiteboardOp]);

  const broadcastOp = useCallback((payload: WhiteboardOpPayload) => {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    void sendOpRef.current?.(bytes, { reliable: true }).catch(() => {});
  }, []);

  // Fetch saved whiteboard asynchronously with timeout — never blocks live drawing canvas.
  const loadSavedBoard = useCallback(async () => {
    setLoadingBoard(true);
    setLoadFailed(false);
    setBoardError("");
    try {
      const token = await getFreshAccessTokenRef.current();
      if (!token || !mountedRef.current) return;
      const res = await getRoomWhiteboard({ accessToken: token, roomId });
      if (!mountedRef.current) return;

      if (res.whiteboard) {
        setBoardTitle(res.whiteboard.title || "Meeting Whiteboard");
        const savedElements = (res.whiteboard.elements ||
          []) as unknown as WhiteboardElement[];
        if (savedElements.length > 0) {
          setElements((prev) => mergeWhiteboardElements(savedElements, prev));
        }
        setLastSavedAt(res.whiteboard.updated_at);
      }
      if (res.migration_needed) {
        setBoardNotice(
          "Live whiteboard ready. Run supabase/meeting_collaboration.sql to save boards to database."
        );
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setLoadFailed(true);
      setBoardError(
        err instanceof Error
          ? `${err.message} You can keep drawing live or retry loading saved notes.`
          : "Could not load saved whiteboard. You can continue drawing or retry."
      );
    } finally {
      if (mountedRef.current) setLoadingBoard(false);
    }
  }, [roomId]);

  useEffect(() => {
    const initialFetch = window.setTimeout(() => void loadSavedBoard(), 0);
    return () => {
      window.clearTimeout(initialFetch);
    };
  }, [loadSavedBoard]);

  // Initialize LiveKit peer synchronization separately from canvas rendering and DB fetch.
  useEffect(() => {
    const syncTimer = window.setTimeout(() => {
      broadcastOp({ type: "request_sync", sender: participantIdentity });
    }, 150);
    return () => window.clearTimeout(syncTimer);
  }, [broadcastOp, participantIdentity, roomId]);

  // Render canvas whenever elements or previewElement update
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const renderList = previewElement ? [...elements, previewElement] : elements;
    drawWhiteboardElements(ctx, renderList, WHITEBOARD_WIDTH, WHITEBOARD_HEIGHT);
  }, [elements, previewElement]);

  function getCanvasCoords(e: ReactMouseEvent<HTMLCanvasElement>): Point2D {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = WHITEBOARD_WIDTH / rect.width;
    const scaleY = WHITEBOARD_HEIGHT / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  }

  function commitChange(nextElements: WhiteboardElement[]) {
    setHistory((h) => [...h.slice(-24), elementsRef.current]);
    setRedoStack([]);
    setElements(nextElements);
  }

  function handleCanvasMouseDown(e: ReactMouseEvent<HTMLCanvasElement>) {
    if (!canEdit) {
      setBoardError("Whiteboard editing is currently restricted to the host.");
      return;
    }
    setBoardError("");
    const pt = getCanvasCoords(e);

    if (tool === "text" || tool === "sticky") {
      setTextDraft({ x: pt.x, y: pt.y, kind: tool, value: "" });
      return;
    }

    if (tool === "select") {
      const hit = [...elements]
        .reverse()
        .find((el) => {
          if (el.kind === "sticky") {
            return (
              pt.x >= el.x &&
              pt.x <= el.x + el.width &&
              pt.y >= el.y &&
              pt.y <= el.y + el.height
            );
          }
          if (el.kind === "text") {
            return (
              pt.x >= el.x - 10 &&
              pt.x <= el.x + 260 &&
              pt.y >= el.y - 28 &&
              pt.y <= el.y + 40
            );
          }
          return false;
        });
      if (hit && (hit.kind === "sticky" || hit.kind === "text")) {
        dragRef.current = {
          active: true,
          kind: "move",
          start: pt,
          targetId: hit.id,
          origX: hit.x,
          origY: hit.y,
        };
      }
      return;
    }

    const id = `wb-${participantIdentity.slice(0, 6)}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 6)}`;

    dragRef.current = { active: true, kind: "draw", start: pt };
    if (tool === "pen" || tool === "eraser") {
      setPreviewElement({
        id,
        kind: tool,
        points: [pt],
        color,
        strokeWidth: tool === "eraser" ? Math.max(16, strokeWidth * 2.5) : strokeWidth,
        authorId: participantIdentity,
      });
    } else {
      setPreviewElement({
        id,
        kind: tool,
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
        color,
        strokeWidth,
        authorId: participantIdentity,
      });
    }
  }

  function handleCanvasMouseMove(e: ReactMouseEvent<HTMLCanvasElement>) {
    const drag = dragRef.current;
    if (!drag || !drag.active) return;
    const pt = getCanvasCoords(e);

    if (drag.kind === "move" && drag.targetId) {
      const dx = pt.x - drag.start.x;
      const dy = pt.y - drag.start.y;
      setElements((prev) =>
        prev.map((el) => {
          if (el.id !== drag.targetId) return el;
          if (el.kind === "sticky" || el.kind === "text") {
            return {
              ...el,
              x: (drag.origX || 0) + dx,
              y: (drag.origY || 0) + dy,
            };
          }
          return el;
        })
      );
      return;
    }

    setPreviewElement((prev) => {
      if (!prev) return null;
      if (prev.kind === "pen" || prev.kind === "eraser") {
        return { ...prev, points: [...prev.points, pt] };
      }
      if (
        prev.kind === "rectangle" ||
        prev.kind === "circle" ||
        prev.kind === "line" ||
        prev.kind === "arrow"
      ) {
        return { ...prev, x2: pt.x, y2: pt.y };
      }
      return prev;
    });
  }

  function handleCanvasMouseUp() {
    const drag = dragRef.current;
    if (!drag || !drag.active) return;
    dragRef.current = null;

    if (drag.kind === "move" && drag.targetId) {
      const moved = elementsRef.current.find((e) => e.id === drag.targetId);
      if (moved) {
        broadcastOp({ type: "upsert", element: moved, sender: participantIdentity });
      }
      return;
    }

    if (previewElement) {
      const finalized = previewElement;
      setPreviewElement(null);
      commitChange([...elementsRef.current, finalized]);
      broadcastOp({
        type: "upsert",
        element: finalized,
        sender: participantIdentity,
      });
    }
  }

  function handleTextDraftSubmit(e: FormEvent) {
    e.preventDefault();
    if (!textDraft || !textDraft.value.trim()) {
      setTextDraft(null);
      return;
    }
    const id = `wb-${participantIdentity.slice(0, 6)}-${Date.now()}`;
    const el: WhiteboardElement =
      textDraft.kind === "sticky"
        ? {
            id,
            kind: "sticky",
            x: textDraft.x,
            y: textDraft.y,
            width: 240,
            height: 165,
            text: textDraft.value.trim(),
            fillColor: stickyStyle.fill,
            textColor: stickyStyle.text,
            authorId: participantIdentity,
          }
        : {
            id,
            kind: "text",
            x: textDraft.x,
            y: textDraft.y,
            text: textDraft.value.trim(),
            color,
            fontSize: 22,
            authorId: participantIdentity,
          };

    commitChange([...elementsRef.current, el]);
    broadcastOp({ type: "upsert", element: el, sender: participantIdentity });
    setTextDraft(null);
  }

  function handleUndo() {
    if (!canEdit || history.length === 0) return;
    const prevState = history[history.length - 1];
    setRedoStack((r) => [...r, elementsRef.current]);
    setHistory((h) => h.slice(0, -1));
    setElements(prevState);
    broadcastOp({
      type: "replace_all",
      elements: prevState,
      sender: participantIdentity,
    });
  }

  function handleRedo() {
    if (!canEdit || redoStack.length === 0) return;
    const nextState = redoStack[redoStack.length - 1];
    setHistory((h) => [...h, elementsRef.current]);
    setRedoStack((r) => r.slice(0, -1));
    setElements(nextState);
    broadcastOp({
      type: "replace_all",
      elements: nextState,
      sender: participantIdentity,
    });
  }

  function handleConfirmClear() {
    commitChange([]);
    broadcastOp({ type: "clear", sender: participantIdentity });
    setClearConfirmOpen(false);
  }

  async function handleSaveBoard() {
    setSaving(true);
    setBoardError("");
    setBoardNotice("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      const res = await saveRoomWhiteboard({
        accessToken: token,
        roomId,
        title: boardTitle,
        elements: elementsRef.current as unknown as Record<string, unknown>[],
        extractedText: extractWhiteboardText(elementsRef.current),
      });
      if (res.migration_needed) {
        setBoardError(
          "Run supabase/meeting_collaboration.sql in Supabase SQL Editor to persist whiteboards."
        );
      } else {
        setLastSavedAt(res.whiteboard?.updated_at || new Date().toISOString());
        setBoardNotice("Whiteboard saved to meeting history.");
      }
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : "Failed to save whiteboard.");
    } finally {
      setSaving(false);
    }
  }

  function handleExportPng() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${meetingTitle.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-whiteboard.png`;
      a.click();
      URL.revokeObjectURL(url);
    }, "image/png");
  }

  function handleExportPdf() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const jpegUrl = canvas.toDataURL("image/jpeg", 0.92);
    const pdfBytes = buildPdfBytesFromJpegDataUrl(
      jpegUrl,
      WHITEBOARD_WIDTH,
      WHITEBOARD_HEIGHT
    );
    const blob = new Blob([pdfBytes.buffer as ArrayBuffer], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${meetingTitle.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-whiteboard.pdf`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleTogglePermission() {
    if (!isHost) return;
    const nextPerm = whiteboardPermission === "all" ? "host_only" : "all";
    onPermissionChange(nextPerm);
    broadcastOp({
      type: "permission",
      permission: nextPerm,
      sender: participantIdentity,
    });
  }

  async function handleRunWhiteboardAI() {
    const compiled = extractWhiteboardText(elementsRef.current);
    if (!compiled.trim()) {
      setBoardError(
        "Add sticky notes or text labels to the whiteboard before running AI extraction."
      );
      return;
    }
    setAiExtracting(true);
    setBoardError("");
    try {
      const token = await getFreshAccessToken();
      if (!token) return;
      const res = await extractWhiteboardAI({
        accessToken: token,
        roomId,
        whiteboardText: compiled,
        saveToInsights: true,
      });
      setAiResult(res);
      setSavedTaskIndices({});
    } catch (err) {
      setBoardError(
        err instanceof Error ? err.message : "Failed to extract whiteboard AI insights."
      );
    } finally {
      setAiExtracting(false);
    }
  }

  async function handleApproveActionToTask(idx: number) {
    if (!aiResult) return;
    const item = aiResult.analysis.action_items[idx];
    if (!item) return;
    setSavingTaskIdx(idx);
    setBoardError("");
    try {
      const [{ data: userData }, { data: sessionData }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.auth.getSession(),
      ]);
      if (!userData.user) return;

      const basePayload = {
        owner_id: userData.user.id,
        title: item.title.trim(),
        description: `${item.description || ""}\n\nFrom meeting whiteboard: ${meetingTitle}`.trim(),
        priority: item.priority || "medium",
        status: "todo",
        due_date: item.due_date || null,
      };
      let taskRes = await supabase
        .from("tasks")
        .insert({
          ...basePayload,
          source_meeting_id: meetingId,
          assignee_name: item.suggested_owner || null,
        })
        .select("id")
        .single();

      if (
        taskRes.error &&
        /column|schema cache|pgrst204/i.test(taskRes.error.message || "")
      ) {
        taskRes = await supabase
          .from("tasks")
          .insert(basePayload)
          .select("id")
          .single();
      }
      if (taskRes.error) throw new Error(taskRes.error.message);

      if (taskRes.data && sessionData.session?.access_token) {
        await notifyTaskEvent({
          accessToken: sessionData.session.access_token,
          taskId: taskRes.data.id,
        }).catch(() => undefined);
      }
      setSavedTaskIndices((prev) => ({ ...prev, [idx]: true }));
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : "Unable to save task.");
    } finally {
      setSavingTaskIdx(null);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-[#0b1020]/95 p-3 text-white backdrop-blur md:p-5">
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-2xl border border-white/10 bg-[#111827] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={boardTitle}
            disabled={!canEdit}
            onChange={(e) => setBoardTitle(e.target.value)}
            className="w-44 rounded-lg border border-white/10 bg-[#0b1020] px-2.5 py-1 text-xs font-semibold text-white outline-none focus:border-indigo-400"
          />
          {loadingBoard && (
            <span className="inline-flex items-center gap-1 rounded-full bg-indigo-500/20 px-2.5 py-0.5 text-[11px] font-medium text-indigo-200">
              <Loader2 size={11} className="animate-spin" /> Syncing saved board...
            </span>
          )}
          {lastSavedAt && !loadingBoard && (
            <span className="text-[11px] text-gray-400">
              Saved {new Date(lastSavedAt).toLocaleTimeString()}
            </span>
          )}
          {!canEdit && (
            <span className="rounded-full bg-amber-500/20 px-2.5 py-0.5 text-[11px] font-semibold text-amber-200">
              View Only (Host Locked)
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isHost && (
            <button
              type="button"
              onClick={handleTogglePermission}
              className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-[#151c30] px-2.5 py-1.5 text-xs font-medium text-gray-200 hover:text-white"
            >
              {whiteboardPermission === "all" ? (
                <>
                  <Unlock size={13} className="text-emerald-400" /> Everyone Can Draw
                </>
              ) : (
                <>
                  <Lock size={13} className="text-amber-300" /> Host Only
                </>
              )}
            </button>
          )}
          <button
            type="button"
            disabled={saving || !canEdit}
            onClick={() => void handleSaveBoard()}
            className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
            Save
          </button>
          <button
            type="button"
            onClick={handleExportPng}
            className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-[#151c30] px-2.5 py-1.5 text-xs font-medium hover:bg-white/10"
          >
            <Download size={13} /> PNG
          </button>
          <button
            type="button"
            onClick={handleExportPdf}
            className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-[#151c30] px-2.5 py-1.5 text-xs font-medium hover:bg-white/10"
          >
            <FileDown size={13} /> PDF
          </button>
          {isHost && (
            <button
              type="button"
              disabled={aiExtracting}
              onClick={() => void handleRunWhiteboardAI()}
              className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
            >
              {aiExtracting ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <BrainCircuit size={13} />
              )}
              AI Extract
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-[#151c30] px-2.5 py-1.5 text-xs font-semibold text-gray-200 hover:text-white"
          >
            <X size={14} /> Close
          </button>
        </div>
      </div>

      {/* Tools Bar */}
      <div className="flex flex-wrap items-center gap-2 border-x border-b border-white/10 bg-[#151c30] px-4 py-2">
        {(
          [
            ["select", MousePointer, "Move Sticky/Text"],
            ["pen", Pen, "Pen"],
            ["eraser", Eraser, "Eraser"],
            ["line", Minus, "Line"],
            ["arrow", ArrowUpRight, "Arrow"],
            ["rectangle", Square, "Rectangle"],
            ["circle", Circle, "Circle"],
            ["text", Type, "Text"],
            ["sticky", StickyNote, "Sticky Note"],
          ] as const
        ).map(([key, Icon, label]) => (
          <button
            key={key}
            type="button"
            disabled={!canEdit}
            title={label}
            onClick={() => setTool(key)}
            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              tool === key
                ? "bg-indigo-600 text-white"
                : "bg-white/5 text-gray-300 hover:bg-white/10"
            } disabled:opacity-40`}
          >
            <Icon size={14} />
            <span className="hidden xl:inline">{label}</span>
          </button>
        ))}

        <span className="mx-1 h-5 w-px bg-white/10" />

        {tool === "sticky"
          ? STICKY_COLORS.map((s) => (
              <button
                key={s.label}
                type="button"
                title={`Sticky: ${s.label}`}
                onClick={() => setStickyStyle(s)}
                className={`h-6 w-6 rounded-md border-2 ${
                  stickyStyle.fill === s.fill ? "border-white" : "border-transparent"
                }`}
                style={{ backgroundColor: s.fill }}
              />
            ))
          : COLORS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setColor(c)}
                className={`h-5 w-5 rounded-full border-2 ${
                  color === c ? "border-white scale-110" : "border-white/20"
                }`}
                style={{ backgroundColor: c }}
              />
            ))}

        <select
          aria-label="Brush size"
          value={strokeWidth}
          onChange={(e) => setStrokeWidth(Number(e.target.value))}
          className="ml-1 rounded-lg border border-white/15 bg-[#0b1020] px-2 py-1 text-xs text-white"
        >
          {[2, 4, 8, 14].map((sz) => (
            <option key={sz} value={sz}>
              {sz}px
            </option>
          ))}
        </select>

        <div className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            disabled={!canEdit || history.length === 0}
            onClick={handleUndo}
            title="Undo"
            className="rounded-lg bg-white/5 p-1.5 text-gray-200 hover:bg-white/10 disabled:opacity-40"
          >
            <Undo2 size={14} />
          </button>
          <button
            type="button"
            disabled={!canEdit || redoStack.length === 0}
            onClick={handleRedo}
            title="Redo"
            className="rounded-lg bg-white/5 p-1.5 text-gray-200 hover:bg-white/10 disabled:opacity-40"
          >
            <Redo2 size={14} />
          </button>
          <button
            type="button"
            disabled={!canEdit}
            onClick={() => setClearConfirmOpen(true)}
            title="Clear Board"
            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/15 px-2.5 py-1 text-xs font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-40"
          >
            <Trash2 size={13} /> Clear
          </button>
        </div>
      </div>

      {(boardError || boardNotice) && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 border-x border-b px-4 py-1.5 text-xs ${
            boardError
              ? "border-rose-500/30 bg-rose-500/15 text-rose-200"
              : "border-emerald-500/30 bg-emerald-500/15 text-emerald-200"
          }`}
        >
          <span>{boardError || boardNotice}</span>
          {loadFailed && (
            <button
              type="button"
              onClick={() => void loadSavedBoard()}
              className="inline-flex items-center gap-1 rounded bg-white/10 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-white/20"
            >
              <RefreshCw size={11} /> Retry Load
            </button>
          )}
        </div>
      )}

      {/* Main Canvas + Optional AI Drawer — Canvas renders immediately without waiting for network */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden rounded-b-2xl border-x border-b border-white/10 bg-slate-200">
        <div className="relative flex flex-1 items-center justify-center overflow-auto p-3">
          <div className="relative w-full max-w-6xl shadow-2xl">
            <canvas
              ref={canvasRef}
              width={WHITEBOARD_WIDTH}
              height={WHITEBOARD_HEIGHT}
              onMouseDown={handleCanvasMouseDown}
              onMouseMove={handleCanvasMouseMove}
              onMouseUp={handleCanvasMouseUp}
              onMouseLeave={handleCanvasMouseUp}
              className="aspect-[1600/960] w-full cursor-crosshair rounded-lg bg-white"
            />
          </div>

          {textDraft && (
            <form
              onSubmit={handleTextDraftSubmit}
              className="absolute z-20 flex flex-col gap-2 rounded-xl border border-slate-300 bg-white p-3 text-slate-900 shadow-2xl"
              style={{ top: "18%", left: "50%", transform: "translateX(-50%)" }}
            >
              <p className="text-xs font-semibold">
                {textDraft.kind === "sticky" ? "Add Sticky Note" : "Insert Text"}
              </p>
              <textarea
                autoFocus
                rows={3}
                value={textDraft.value}
                onChange={(e) =>
                  setTextDraft((d) => (d ? { ...d, value: e.target.value } : null))
                }
                placeholder={
                  textDraft.kind === "sticky"
                    ? "Write note, decision, or action item..."
                    : "Enter whiteboard text..."
                }
                className="w-64 rounded-lg border border-slate-200 p-2 text-xs focus:border-indigo-500 focus:outline-none"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setTextDraft(null)}
                  className="rounded-lg border border-slate-200 px-3 py-1 text-xs"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-semibold text-white"
                >
                  Add
                </button>
              </div>
            </form>
          )}
        </div>

        {aiResult && (
          <aside className="w-full max-w-sm overflow-y-auto border-l border-white/10 bg-[#111827] p-4 text-xs">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="flex items-center gap-1.5 text-sm font-bold text-violet-300">
                <BrainCircuit size={16} /> Whiteboard AI Insights
              </h3>
              <button
                type="button"
                onClick={() => setAiResult(null)}
                className="text-gray-400 hover:text-white"
              >
                <X size={15} />
              </button>
            </div>

            {aiResult.analysis.summary_addition && (
              <div className="mb-3 rounded-xl border border-white/10 bg-[#0b1020] p-3">
                <p className="font-semibold text-indigo-300">Summary Addition</p>
                <p className="mt-1 text-gray-200">{aiResult.analysis.summary_addition}</p>
              </div>
            )}

            <div className="mb-3">
              <p className="font-semibold text-gray-300">
                Important Notes ({aiResult.analysis.important_notes.length})
              </p>
              <ul className="mt-1.5 space-y-1 text-gray-300">
                {aiResult.analysis.important_notes.map((note, idx) => (
                  <li key={idx} className="rounded bg-white/5 px-2.5 py-1.5">
                    • {note}
                  </li>
                ))}
              </ul>
            </div>

            <div className="mb-3">
              <p className="font-semibold text-emerald-300">
                Decisions ({aiResult.analysis.decisions.length})
              </p>
              {aiResult.analysis.decisions.length === 0 ? (
                <p className="mt-1 text-gray-500">No explicit decisions written.</p>
              ) : (
                <ul className="mt-1.5 space-y-1.5">
                  {aiResult.analysis.decisions.map((d, idx) => (
                    <li
                      key={idx}
                      className="rounded border border-emerald-500/20 bg-emerald-500/10 p-2 text-emerald-100"
                    >
                      {d.decision}
                      {d.owner ? ` — ${d.owner}` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <p className="font-semibold text-amber-300">
                Action Items ({aiResult.analysis.action_items.length})
              </p>
              {aiResult.analysis.action_items.length === 0 ? (
                <p className="mt-1 text-gray-500">No action items extracted.</p>
              ) : (
                <div className="mt-1.5 space-y-2">
                  {aiResult.analysis.action_items.map((item, idx) => (
                    <div
                      key={idx}
                      className="rounded-xl border border-white/10 bg-[#0b1020] p-2.5"
                    >
                      <p className="font-semibold text-white">{item.title}</p>
                      {item.suggested_owner && (
                        <p className="text-[11px] text-gray-400">
                          Owner: {item.suggested_owner}
                        </p>
                      )}
                      {savedTaskIndices[idx] ? (
                        <span className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-400">
                          <CheckCircle2 size={12} /> Saved to Tasks
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={savingTaskIdx === idx}
                          onClick={() => void handleApproveActionToTask(idx)}
                          className="mt-2 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500"
                        >
                          {savingTaskIdx === idx ? "Saving..." : "Approve & Save to Tasks"}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        )}
      </div>

      {clearConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-white/10 bg-[#151c30] p-5 text-white shadow-2xl">
            <h3 className="text-base font-bold">Clear Entire Whiteboard?</h3>
            <p className="mt-2 text-xs text-gray-300">
              This will clear all strokes, shapes, and sticky notes for everyone currently in the
              meeting. You can use Undo right after if needed.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setClearConfirmOpen(false)}
                className="rounded-lg border border-white/15 px-3 py-1.5 text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmClear}
                className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white"
              >
                Clear Board
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
