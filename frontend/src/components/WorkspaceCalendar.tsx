"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  addMonths,
  eachDayOfInterval,
  endOfMonth,
  format,
  isSameDay,
  startOfMonth,
  subMonths,
} from "date-fns";
import {
  ArrowLeft,
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Clock,
  Globe,
  ListTodo,
  Loader2,
  Plus,
  RefreshCw,
  Video,
  X,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";

type MeetingItem = {
  id: string;
  title: string;
  scheduled_at: string;
  duration_minutes: number | null;
  status: string | null;
  meeting_link?: string | null;
  description?: string | null;
};

type TaskDeadlineItem = {
  id: string;
  title: string;
  due_date: string;
  priority: string | null;
  status: string | null;
  assignee_name?: string | null;
};

export default function WorkspaceCalendar() {
  const supabase = useMemo(() => createClient(), []);
  const [month, setMonth] = useState(new Date());
  const [selectedDay, setSelectedDay] = useState<Date>(new Date());
  const [meetings, setMeetings] = useState<MeetingItem[]>([]);
  const [tasks, setTasks] = useState<TaskDeadlineItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [rescheduleTarget, setRescheduleTarget] = useState<MeetingItem | null>(null);
  const [rescheduleValue, setRescheduleValue] = useState("");
  const [saving, setSaving] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newTime, setNewTime] = useState("10:00");
  const [newDuration, setNewDuration] = useState("30");

  const timezone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  }, []);

  const days = useMemo(
    () => eachDayOfInterval({ start: startOfMonth(month), end: endOfMonth(month) }),
    [month]
  );

  const leadingOffset = useMemo(() => startOfMonth(month).getDay(), [month]);

  const fetchMonthItems = useCallback(
    async (targetMonth: Date) => {
      const mStart = startOfMonth(targetMonth);
      const mEnd = endOfMonth(targetMonth);
      const startIso = mStart.toISOString();
      const endIso = mEnd.toISOString();
      const startDate = format(mStart, "yyyy-MM-dd");
      const endDate = format(mEnd, "yyyy-MM-dd");

      const [meetingsRes, tasksRes] = await Promise.all([
        supabase
          .from("meetings")
          .select("id, title, scheduled_at, duration_minutes, status, meeting_link, description")
          .gte("scheduled_at", startIso)
          .lte("scheduled_at", endIso)
          .order("scheduled_at", { ascending: true }),
        supabase
          .from("tasks")
          .select("id, title, due_date, priority, status, assignee_name")
          .gte("due_date", startDate)
          .lte("due_date", endDate)
          .order("due_date", { ascending: true }),
      ]);

      return {
        meetings: (meetingsRes.data || []) as MeetingItem[],
        tasks: (tasksRes.data || []) as TaskDeadlineItem[],
        error: meetingsRes.error?.message || tasksRes.error?.message || null,
      };
    },
    [supabase]
  );

  const reload = useCallback(async () => {
    setError(null);
    const res = await fetchMonthItems(month);
    setMeetings(res.meetings);
    setTasks(res.tasks);
    if (res.error) setError(res.error);
    setLoading(false);
  }, [fetchMonthItems, month]);

  useEffect(() => {
    let active = true;
    fetchMonthItems(month)
      .then((res) => {
        if (!active) return;
        setMeetings(res.meetings);
        setTasks(res.tasks);
        if (res.error) setError(res.error);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchMonthItems, month]);

  const dayMeetings = useMemo(
    () => meetings.filter((m) => isSameDay(new Date(m.scheduled_at), selectedDay)),
    [meetings, selectedDay]
  );

  const dayTasks = useMemo(
    () =>
      tasks.filter((t) => {
        if (!t.due_date) return false;
        return t.due_date.slice(0, 10) === format(selectedDay, "yyyy-MM-dd");
      }),
    [tasks, selectedDay]
  );

  async function handleReschedule(e: FormEvent) {
    e.preventDefault();
    if (!rescheduleTarget || !rescheduleValue) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const iso = new Date(rescheduleValue).toISOString();
      const { error: upErr } = await supabase
        .from("meetings")
        .update({ scheduled_at: iso, status: "scheduled" })
        .eq("id", rescheduleTarget.id);
      if (upErr) throw new Error(upErr.message);

      setRescheduleTarget(null);
      setNotice(`Rescheduled "${rescheduleTarget.title}".`);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reschedule meeting.");
    } finally {
      setSaving(false);
    }
  }

  async function handleCancelMeeting(item: MeetingItem) {
    if (!window.confirm(`Cancel meeting "${item.title}"?`)) return;
    setError(null);
    setNotice(null);
    const { error: upErr } = await supabase
      .from("meetings")
      .update({ status: "cancelled" })
      .eq("id", item.id);
    if (upErr) {
      setError(upErr.message);
      return;
    }
    setNotice(`Cancelled "${item.title}".`);
    await reload();
  }

  async function handleQuickSchedule(e: FormEvent) {
    e.preventDefault();
    if (!newTitle.trim()) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw new Error("Sign in required.");

      const dateStr = format(selectedDay, "yyyy-MM-dd");
      const scheduledIso = new Date(`${dateStr}T${newTime}:00`).toISOString();

      const { error: insErr } = await supabase.from("meetings").insert({
        owner_id: user.id,
        title: newTitle.trim(),
        scheduled_at: scheduledIso,
        duration_minutes: Number(newDuration) || 30,
        status: "scheduled",
      });
      if (insErr) throw new Error(insErr.message);

      setNewTitle("");
      setCreateOpen(false);
      setNotice("Meeting scheduled.");
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to schedule meeting.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="min-h-screen bg-[#f7f8fc] p-6 text-slate-900">
      <div className="mx-auto max-w-6xl space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              <ArrowLeft className="h-4 w-4" />
              Dashboard
            </Link>
            <div>
              <h1 className="text-lg font-bold text-slate-900">
                Calendar &amp; Task Deadlines
              </h1>
              <p className="flex items-center gap-1.5 text-xs text-slate-500">
                <Globe className="h-3.5 w-3.5" />
                Local timezone: <strong className="text-slate-700">{timezone}</strong>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setMonth((m) => subMonths(m, 1))}
              className="rounded-lg border border-slate-200 bg-white p-2 text-slate-700 hover:bg-slate-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                const now = new Date();
                setMonth(now);
                setSelectedDay(now);
              }}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              {format(month, "MMMM yyyy")}
            </button>
            <button
              type="button"
              onClick={() => setMonth((m) => addMonths(m, 1))}
              className="rounded-lg border border-slate-200 bg-white p-2 text-slate-700 hover:bg-slate-50"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={reload}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              <Plus className="h-3.5 w-3.5" />
              Schedule Meeting
            </button>
          </div>
        </header>

        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
            {notice}
          </div>
        )}

        <div className="grid gap-5 lg:grid-cols-3">
          <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm lg:col-span-2">
            <div className="mb-3 grid grid-cols-7 text-center text-xs font-semibold uppercase tracking-wide text-slate-400">
              {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((label) => (
                <div key={label} className="py-1">
                  {label}
                </div>
              ))}
            </div>

            {loading ? (
              <div className="flex items-center justify-center py-24 text-sm text-slate-500">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Loading schedule...
              </div>
            ) : (
              <div className="grid grid-cols-7 gap-2">
                {Array.from({ length: leadingOffset }).map((_, idx) => (
                  <div key={`pad-${idx}`} className="min-h-24 rounded-xl bg-slate-50/50" />
                ))}
                {days.map((day) => {
                  const dateKey = format(day, "yyyy-MM-dd");
                  const dayMs = meetings.filter((m) =>
                    isSameDay(new Date(m.scheduled_at), day)
                  );
                  const dayTs = tasks.filter(
                    (t) => t.due_date && t.due_date.slice(0, 10) === dateKey
                  );
                  const isSelected = isSameDay(day, selectedDay);
                  const isToday = isSameDay(day, new Date());

                  return (
                    <button
                      key={day.toISOString()}
                      type="button"
                      onClick={() => setSelectedDay(day)}
                      className={`min-h-24 rounded-xl border p-2 text-left transition ${
                        isSelected
                          ? "border-indigo-500 bg-indigo-50/40 ring-1 ring-indigo-500"
                          : "border-slate-200 bg-white hover:border-slate-300"
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span
                          className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold ${
                            isToday ? "bg-indigo-600 text-white" : "text-slate-700"
                          }`}
                        >
                          {format(day, "d")}
                        </span>
                        {dayMs.length + dayTs.length > 0 && (
                          <span className="text-[10px] font-medium text-slate-400">
                            {dayMs.length + dayTs.length}
                          </span>
                        )}
                      </div>

                      <div className="mt-1.5 space-y-1">
                        {dayMs.slice(0, 2).map((m) => (
                          <div
                            key={m.id}
                            className={`truncate rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              m.status === "cancelled"
                                ? "bg-slate-100 text-slate-400 line-through"
                                : "bg-indigo-50 text-indigo-700"
                            }`}
                          >
                            {format(new Date(m.scheduled_at), "HH:mm")} {m.title}
                          </div>
                        ))}
                        {dayTs.slice(0, 2).map((t) => (
                          <div
                            key={t.id}
                            className={`truncate rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              t.status === "completed"
                                ? "bg-emerald-50 text-emerald-700 line-through"
                                : "bg-amber-50 text-amber-800"
                            }`}
                          >
                            Due: {t.title}
                          </div>
                        ))}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <aside className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <p className="text-xs font-medium text-slate-400">Selected Date</p>
                <h2 className="text-base font-semibold text-slate-900">
                  {format(selectedDay, "EEEE, MMM d, yyyy")}
                </h2>
              </div>
              <CalendarIcon className="h-5 w-5 text-indigo-600" />
            </div>

            <div className="space-y-2.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <Video className="h-3.5 w-3.5" />
                Meetings ({dayMeetings.length})
              </h3>
              {dayMeetings.length === 0 ? (
                <p className="text-xs text-slate-400">No meetings scheduled for this date.</p>
              ) : (
                dayMeetings.map((m) => (
                  <div
                    key={m.id}
                    className="space-y-2 rounded-xl border border-slate-100 bg-slate-50/70 p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span
                        className={`text-sm font-semibold ${
                          m.status === "cancelled"
                            ? "text-slate-400 line-through"
                            : "text-slate-900"
                        }`}
                      >
                        {m.title}
                      </span>
                      <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-medium capitalize text-slate-600">
                        {m.status || "scheduled"}
                      </span>
                    </div>
                    <p className="flex items-center gap-1 text-xs text-slate-500">
                      <Clock className="h-3.5 w-3.5" />
                      {format(new Date(m.scheduled_at), "p")} ({m.duration_minutes || 30}m)
                    </p>
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {m.meeting_link &&
                        m.meeting_link.startsWith("/join/") &&
                        m.status !== "cancelled" &&
                        m.status !== "completed" && (
                          <Link
                            href={m.meeting_link}
                            className="rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                          >
                            Join Video
                          </Link>
                        )}
                      {m.status !== "cancelled" && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setRescheduleTarget(m);
                              const d = new Date(m.scheduled_at);
                              const local = new Date(
                                d.getTime() - d.getTimezoneOffset() * 60000
                              )
                                .toISOString()
                                .slice(0, 16);
                              setRescheduleValue(local);
                            }}
                            className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                          >
                            Reschedule
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCancelMeeting(m)}
                            className="rounded-md border border-rose-200 bg-white px-2.5 py-1 text-[11px] font-medium text-rose-600 hover:bg-rose-50"
                          >
                            Cancel
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="space-y-2.5 border-t border-slate-100 pt-4">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <ListTodo className="h-3.5 w-3.5" />
                Task Deadlines ({dayTasks.length})
              </h3>
              {dayTasks.length === 0 ? (
                <p className="text-xs text-slate-400">No task deadlines on this date.</p>
              ) : (
                dayTasks.map((t) => (
                  <Link
                    key={t.id}
                    href="/tasks"
                    className="block rounded-xl border border-slate-100 bg-amber-50/50 p-3 hover:border-amber-200"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900">{t.title}</span>
                      <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-medium capitalize text-slate-600">
                        {t.status || "todo"}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-slate-500">
                      Priority: {t.priority || "medium"}
                      {t.assignee_name ? ` · Owner: ${t.assignee_name}` : ""}
                    </p>
                  </Link>
                ))
              )}
            </div>
          </aside>
        </div>
      </div>

      {rescheduleTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleReschedule}
            className="w-full max-w-sm space-y-4 rounded-2xl bg-white p-5 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Reschedule Meeting</h3>
              <button
                type="button"
                onClick={() => setRescheduleTarget(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-slate-600">{rescheduleTarget.title}</p>
            <input
              type="datetime-local"
              required
              value={rescheduleValue}
              onChange={(e) => setRescheduleValue(e.target.value)}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRescheduleTarget(null)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white"
              >
                {saving ? "Saving..." : "Save Time"}
              </button>
            </div>
          </form>
        </div>
      )}

      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleQuickSchedule}
            className="w-full max-w-sm space-y-4 rounded-2xl bg-white p-5 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                Schedule on {format(selectedDay, "MMM d, yyyy")}
              </h3>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600">Title</label>
              <input
                type="text"
                required
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Weekly Sync"
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-600">Time</label>
                <input
                  type="time"
                  required
                  value={newTime}
                  onChange={(e) => setNewTime(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600">Duration (min)</label>
                <input
                  type="number"
                  min={5}
                  value={newDuration}
                  onChange={(e) => setNewDuration(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white"
              >
                {saving ? "Scheduling..." : "Save Meeting"}
              </button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}
