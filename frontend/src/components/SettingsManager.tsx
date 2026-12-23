"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Bell,
  CheckCircle2,
  Clock,
  Cpu,
  Film,
  Loader2,
  Mail,
  Mic,
  Save,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  getNotificationPreferences,
  getSystemCapabilities,
  NotificationPreferences,
  SystemCapabilitiesResponse,
  updateNotificationPreferences,
} from "@/lib/api";

const COMMON_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
];

export default function SettingsManager() {
  const supabase = useMemo(() => createClient(), []);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [userEmail, setUserEmail] = useState("");
  const [fullName, setFullName] = useState("");
  const [capabilities, setCapabilities] = useState<SystemCapabilitiesResponse | null>(null);
  const [prefs, setPrefs] = useState<NotificationPreferences>({
    in_app_enabled: true,
    email_enabled: true,
    reminder_hours_before: 24,
    overdue_alerts_enabled: true,
    timezone: "UTC",
  });

  const loadSettings = useCallback(async () => {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session) {
      throw new Error("Session expired. Please sign in again.");
    }

    const [capRes, prefRes, userRes] = await Promise.all([
      getSystemCapabilities().catch(() => null),
      getNotificationPreferences({ accessToken: session.access_token }).catch(() => null),
      supabase.auth.getUser(),
    ]);

    const user = userRes.data.user;
    return {
      capRes,
      prefRes,
      email: user?.email || "",
      name:
        (user?.user_metadata?.full_name as string | undefined) ||
        (user?.user_metadata?.name as string | undefined) ||
        "",
    };
  }, [supabase]);

  useEffect(() => {
    let active = true;
    loadSettings()
      .then((res) => {
        if (!active) return;
        setCapabilities(res.capRes);
        if (res.prefRes) setPrefs(res.prefRes);
        setUserEmail(res.email);
        setFullName(res.name);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load settings.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadSettings]);

  const timezoneOptions = useMemo(() => {
    const set = new Set(COMMON_TIMEZONES);
    if (prefs.timezone) set.add(prefs.timezone);
    try {
      const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (browserTz) set.add(browserTz);
    } catch {
      // Ignore environments without Intl timezone lookup.
    }
    return Array.from(set);
  }, [prefs.timezone]);

  async function handleSavePreferences(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) throw new Error("Sign in required.");

      const saved = await updateNotificationPreferences({
        accessToken: session.access_token,
        prefs,
      });
      setPrefs(saved);

      if (fullName.trim()) {
        await supabase.auth.updateUser({
          data: { full_name: fullName.trim() },
        });
      }

      setNotice("Settings and notification preferences saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save preferences.");
    } finally {
      setSaving(false);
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
                Workspace Settings &amp; Integrations
              </h1>
              <p className="text-xs text-slate-500">
                Account profile, reminder preferences, timezone, and backend service status
              </p>
            </div>
          </div>

          <Link
            href="/notifications"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Bell className="h-3.5 w-3.5" />
            Notifications Center
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-6 px-6 py-6">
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

        {loading ? (
          <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white py-16 text-sm text-slate-500">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading settings...
          </div>
        ) : (
          <div className="grid gap-6 lg:grid-cols-3">
            <form
              onSubmit={handleSavePreferences}
              className="space-y-5 rounded-xl border border-slate-200 bg-white p-6 shadow-sm lg:col-span-2"
            >
              <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
                <UserCheck className="h-4 w-4 text-indigo-600" />
                <h2 className="text-sm font-semibold text-slate-900">
                  Account &amp; Notification Preferences
                </h2>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-slate-600">Account Email</label>
                  <input
                    type="email"
                    value={userEmail}
                    disabled
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600">Display Name</label>
                  <input
                    type="text"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Your name"
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="flex items-center gap-1.5 text-xs font-medium text-slate-600">
                    <Clock className="h-3.5 w-3.5 text-slate-400" />
                    Reminder Timezone
                  </label>
                  <select
                    value={prefs.timezone}
                    onChange={(e) => setPrefs((p) => ({ ...p, timezone: e.target.value }))}
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                  >
                    {timezoneOptions.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-600">
                    Remind Before Deadline (hours)
                  </label>
                  <select
                    value={prefs.reminder_hours_before}
                    onChange={(e) =>
                      setPrefs((p) => ({
                        ...p,
                        reminder_hours_before: Number(e.target.value),
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                  >
                    {[1, 4, 12, 24, 48, 72].map((hrs) => (
                      <option key={hrs} value={hrs}>
                        {hrs} hour{hrs === 1 ? "" : "s"} before
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-3 rounded-xl border border-slate-100 bg-slate-50/70 p-4">
                <label className="flex items-center justify-between gap-3 text-sm">
                  <span>
                    <span className="font-medium text-slate-800">In-app notifications</span>
                    <span className="block text-xs text-slate-500">
                      Store persistent alerts for task assignments, updates, and reminders
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={prefs.in_app_enabled}
                    onChange={(e) =>
                      setPrefs((p) => ({ ...p, in_app_enabled: e.target.checked }))
                    }
                    className="h-4 w-4 accent-indigo-600"
                  />
                </label>

                <label className="flex items-center justify-between gap-3 text-sm">
                  <span>
                    <span className="font-medium text-slate-800">Email deadline alerts</span>
                    <span className="block text-xs text-slate-500">
                      Send reminder emails via Resend when email delivery is configured on the server
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={prefs.email_enabled}
                    onChange={(e) =>
                      setPrefs((p) => ({ ...p, email_enabled: e.target.checked }))
                    }
                    className="h-4 w-4 accent-indigo-600"
                  />
                </label>

                <label className="flex items-center justify-between gap-3 text-sm">
                  <span>
                    <span className="font-medium text-slate-800">Overdue task alerts</span>
                    <span className="block text-xs text-slate-500">
                      Trigger automatic notifications when pending tasks pass their due date
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={prefs.overdue_alerts_enabled}
                    onChange={(e) =>
                      setPrefs((p) => ({ ...p, overdue_alerts_enabled: e.target.checked }))
                    }
                    className="h-4 w-4 accent-indigo-600"
                  />
                </label>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                >
                  {saving ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Save className="h-4 w-4" />
                  )}
                  Save Preferences
                </button>
              </div>
            </form>

            <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
                <ShieldCheck className="h-4 w-4 text-indigo-600" />
                <h2 className="text-sm font-semibold text-slate-900">Backend Readiness</h2>
              </div>

              {!capabilities ? (
                <p className="text-xs text-red-600">
                  Unable to reach the FastAPI backend to inspect live capabilities.
                </p>
              ) : (
                <div className="space-y-3 text-xs">
                  <div className="rounded-lg border border-slate-100 p-3">
                    <div className="flex items-center justify-between font-medium text-slate-900">
                      <span className="flex items-center gap-1.5">
                        <Cpu className="h-3.5 w-3.5 text-indigo-600" />
                        Gemini AI Intelligence
                      </span>
                      <span
                        className={
                          capabilities.ai.configured ? "text-emerald-600" : "text-amber-600"
                        }
                      >
                        {capabilities.ai.configured ? "Ready" : "Missing Key"}
                      </span>
                    </div>
                    <p className="mt-1 text-slate-500">Model: {capabilities.ai.model}</p>
                  </div>

                  <div className="rounded-lg border border-slate-100 p-3">
                    <div className="flex items-center justify-between font-medium text-slate-900">
                      <span className="flex items-center gap-1.5">
                        <Mic className="h-3.5 w-3.5 text-indigo-600" />
                        Audio Transcription
                      </span>
                      <span
                        className={
                          capabilities.voice.configured ? "text-emerald-600" : "text-amber-600"
                        }
                      >
                        {capabilities.voice.configured ? "Ready" : "Unavailable"}
                      </span>
                    </div>
                    <p className="mt-1 text-slate-500">
                      Max upload: {capabilities.voice.max_file_size_mb} MB
                    </p>
                  </div>

                  <div className="rounded-lg border border-slate-100 p-3">
                    <div className="flex items-center justify-between font-medium text-slate-900">
                      <span className="flex items-center gap-1.5">
                        <Film className="h-3.5 w-3.5 text-indigo-600" />
                        LiveKit Egress Storage
                      </span>
                      <span
                        className={
                          capabilities.egress.configured ? "text-emerald-600" : "text-amber-600"
                        }
                      >
                        {capabilities.egress.configured
                          ? capabilities.egress.storage_provider?.toUpperCase() || "Ready"
                          : "Needs Storage Env"}
                      </span>
                    </div>
                    {capabilities.egress.missing_env.length > 0 && (
                      <p className="mt-1 font-mono text-[11px] text-amber-700">
                        Missing: {capabilities.egress.missing_env.join(", ")}
                      </p>
                    )}
                  </div>

                  <div className="rounded-lg border border-slate-100 p-3">
                    <div className="flex items-center justify-between font-medium text-slate-900">
                      <span className="flex items-center gap-1.5">
                        <Mail className="h-3.5 w-3.5 text-indigo-600" />
                        Email Reminders
                      </span>
                      <span
                        className={
                          capabilities.notifications.email_configured
                            ? "text-emerald-600"
                            : "text-amber-600"
                        }
                      >
                        {capabilities.notifications.email_configured ? "Resend Ready" : "In-App Only"}
                      </span>
                    </div>
                    {capabilities.notifications.missing_env.length > 0 && (
                      <p className="mt-1 font-mono text-[11px] text-amber-700">
                        Missing: {capabilities.notifications.missing_env.join(", ")}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
