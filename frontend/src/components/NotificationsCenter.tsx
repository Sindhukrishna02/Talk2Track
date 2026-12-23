"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  ArrowLeft,
  Bell,
  BellRing,
  CalendarClock,
  CheckCheck,
  CheckCircle2,
  Loader2,
  Mail,
  RefreshCw,
  Settings,
  SlidersHorizontal,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  getNotificationsStatus,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  NotificationRow,
  runDueReminders,
  SystemCapabilitiesResponse,
} from "@/lib/api";

function eventBadge(eventType: string) {
  switch (eventType) {
    case "task_overdue":
      return "bg-red-50 text-red-700 border-red-200";
    case "task_approaching":
    case "meeting_reminder":
      return "bg-amber-50 text-amber-700 border-amber-200";
    case "task_completed":
      return "bg-emerald-50 text-emerald-700 border-emerald-200";
    default:
      return "bg-indigo-50 text-indigo-700 border-indigo-200";
  }
}

export default function NotificationsCenter() {
  const supabase = useMemo(() => createClient(), []);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [items, setItems] = useState<NotificationRow[]>([]);
  const [migrationNeeded, setMigrationNeeded] = useState(false);
  const [emailCapabilities, setEmailCapabilities] = useState<
    SystemCapabilitiesResponse["notifications"] | null
  >(null);
  const [filter, setFilter] = useState<"all" | "unread">("all");

  const loadData = useCallback(async () => {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session) {
      throw new Error("Session expired. Please sign in again.");
    }
    const [listRes, statusRes] = await Promise.all([
      listNotifications({ accessToken: session.access_token }),
      getNotificationsStatus({ accessToken: session.access_token }),
    ]);
    return { listRes, statusRes };
  }, [supabase]);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const { listRes, statusRes } = await loadData();
      setItems(listRes.notifications || []);
      setMigrationNeeded(Boolean(listRes.migration_needed || statusRes.migration_needed));
      setEmailCapabilities(statusRes.capabilities || null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load notifications.");
    } finally {
      setLoading(false);
    }
  }, [loadData]);

  useEffect(() => {
    let active = true;
    loadData()
      .then(({ listRes, statusRes }) => {
        if (!active) return;
        setItems(listRes.notifications || []);
        setMigrationNeeded(Boolean(listRes.migration_needed || statusRes.migration_needed));
        setEmailCapabilities(statusRes.capabilities || null);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load notifications.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadData]);

  const unreadCount = useMemo(
    () => items.filter((item) => !item.is_read).length,
    [items]
  );

  const visibleItems = useMemo(() => {
    if (filter === "unread") {
      return items.filter((item) => !item.is_read);
    }
    return items;
  }, [filter, items]);

  async function handleMarkRead(id: string) {
    setError(null);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) throw new Error("Sign in required.");
      await markNotificationRead({ accessToken: session.access_token, notificationId: id });
      setItems((prev) =>
        prev.map((item) =>
          item.id === id
            ? { ...item, is_read: true, read_at: new Date().toISOString() }
            : item
        )
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to update notification.");
    }
  }

  async function handleMarkAllRead() {
    setError(null);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) throw new Error("Sign in required.");
      await markAllNotificationsRead({ accessToken: session.access_token });
      const now = new Date().toISOString();
      setItems((prev) => prev.map((item) => ({ ...item, is_read: true, read_at: now })));
      setNotice("All notifications marked as read.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to mark all as read.");
    }
  }

  async function handleRunReminders() {
    setScanning(true);
    setError(null);
    setNotice(null);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) throw new Error("Sign in required.");
      const res = await runDueReminders({ accessToken: session.access_token });
      setNotice(
        `Reminder scan complete: ${res.created} new alert${res.created === 1 ? "" : "s"} created (${res.overdue} overdue, ${res.approaching} approaching tasks, ${res.meetings} upcoming meetings).`
      );
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to run reminder scan.");
    } finally {
      setScanning(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#f7f8fc] text-slate-900">
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-6 py-4">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              <ArrowLeft className="h-4 w-4" />
              Dashboard
            </Link>
            <div>
              <h1 className="text-lg font-semibold text-slate-900">
                Notifications &amp; Deadline Alerts
              </h1>
              <p className="text-xs text-slate-500">
                {unreadCount} unread alert{unreadCount === 1 ? "" : "s"} across tasks and meetings
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleRunReminders}
              disabled={scanning || migrationNeeded}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
            >
              {scanning ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CalendarClock className="h-3.5 w-3.5" />
              )}
              Check Due Reminders Now
            </button>
            <button
              type="button"
              onClick={handleMarkAllRead}
              disabled={unreadCount === 0}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <CheckCheck className="h-3.5 w-3.5" />
              Mark All Read
            </button>
            <Link
              href="/settings"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <Settings className="h-3.5 w-3.5" />
              Preferences
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-5 px-6 py-6">
        {migrationNeeded && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div>
                <p className="font-semibold">Notifications schema migration required</p>
                <p className="mt-1 text-xs">
                  Run <span className="font-mono">supabase/enterprise_platform.sql</span> in your
                  Supabase SQL Editor to enable persistent notifications and reminder preferences.
                </p>
              </div>
            </div>
          </div>
        )}

        {emailCapabilities && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600">
            <div className="flex items-center gap-2">
              <Mail className="h-4 w-4 text-indigo-600" />
              <span>
                Email reminders:{" "}
                <strong className="text-slate-900">
                  {emailCapabilities.email_configured
                    ? `Enabled (${emailCapabilities.email_provider})`
                    : "In-app only (Resend env vars not configured)"}
                </strong>
              </span>
            </div>
            <div className="flex items-center gap-3">
              <span>
                Background scheduler:{" "}
                <strong className="text-slate-900">
                  {emailCapabilities.scheduler_background_enabled ? "Active (15m interval)" : "Disabled"}
                </strong>
              </span>
              <button
                type="button"
                onClick={reload}
                className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1 text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw className="h-3 w-3" />
                Refresh
              </button>
            </div>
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

        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1 rounded-lg border border-slate-200 bg-white p-1">
            <button
              type="button"
              onClick={() => setFilter("all")}
              className={`rounded-md px-3 py-1.5 text-xs font-medium ${
                filter === "all" ? "bg-indigo-600 text-white" : "text-slate-600 hover:bg-slate-100"
              }`}
            >
              All ({items.length})
            </button>
            <button
              type="button"
              onClick={() => setFilter("unread")}
              className={`rounded-md px-3 py-1.5 text-xs font-medium ${
                filter === "unread"
                  ? "bg-indigo-600 text-white"
                  : "text-slate-600 hover:bg-slate-100"
              }`}
            >
              Unread ({unreadCount})
            </button>
          </div>
          <Link
            href="/settings"
            className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Manage timezone &amp; alert lead time
          </Link>
        </div>

        {loading ? (
          <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white py-16 text-sm text-slate-500">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading notifications...
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white px-6 py-14 text-center">
            <Bell className="mx-auto h-8 w-8 text-slate-300" />
            <p className="mt-3 text-sm font-medium text-slate-700">
              {filter === "unread"
                ? "You are all caught up — zero unread notifications."
                : "No notifications yet."}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Alerts appear here automatically when tasks are assigned, updated, approaching deadlines,
              or overdue.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            {visibleItems.map((item) => (
              <div
                key={item.id}
                className={`flex flex-wrap items-start justify-between gap-4 px-5 py-4 transition ${
                  item.is_read ? "bg-white" : "bg-indigo-50/40"
                }`}
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {!item.is_read && <BellRing className="h-4 w-4 text-indigo-600" />}
                    <span className="text-sm font-semibold text-slate-900">{item.title}</span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${eventBadge(
                        item.event_type
                      )}`}
                    >
                      {item.event_type.replaceAll("_", " ")}
                    </span>
                    {item.email_sent && (
                      <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                        Email sent
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-slate-600">{item.message}</p>
                  <p className="text-xs text-slate-400">
                    {new Date(item.created_at).toLocaleString()}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  {item.task_id && (
                    <Link
                      href="/tasks"
                      className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      View Tasks
                    </Link>
                  )}
                  {item.meeting_id && !item.task_id && (
                    <Link
                      href="/meetings"
                      className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      View Meeting
                    </Link>
                  )}
                  {!item.is_read && (
                    <button
                      type="button"
                      onClick={() => handleMarkRead(item.id)}
                      className="rounded-lg bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                    >
                      Mark Read
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
