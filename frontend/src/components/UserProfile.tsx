"use client";

import { useEffect, useState } from "react";
import { LogOut } from "lucide-react";
import { createClient } from "@/lib/supabase/client";

type UserProfileProps = {
  variant: "sidebar" | "avatar";
};

let isRedirectingToLogin = false;

function navigateToLogin(replace = false) {
  if (isRedirectingToLogin) return;
  if (window.location.pathname === "/login") return;
  isRedirectingToLogin = true;
  if (replace) {
    window.location.replace("/login");
  } else {
    window.location.assign("/login");
  }
}

export default function UserProfile({ variant }: UserProfileProps) {
  const [name, setName] = useState("Loading...");
  const [email, setEmail] = useState("");
  const [initials, setInitials] = useState("U");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let isMounted = true;
    isRedirectingToLogin = false;
    const supabase = createClient();

    function applyUser(user: { email?: string; user_metadata?: { full_name?: string } }) {
      const fullName =
        user.user_metadata?.full_name ||
        user.email?.split("@")[0] ||
        "User";

      const letters = fullName
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((part: string) => part[0])
        .join("")
        .toUpperCase();

      if (!isMounted) return;
      setName(fullName);
      setEmail(user.email || "");
      setInitials(letters || "U");
    }

    async function loadUser() {
      try {
        const { data, error } = await supabase.auth.getUser();

        if (!isMounted) return;

        if (error || !data.user) {
          navigateToLogin(true);
          return;
        }

        applyUser(data.user);
      } catch {
        if (!isMounted) return;
        navigateToLogin(true);
      }
    }

    void loadUser();

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (!isMounted) return;

      if (event === "SIGNED_OUT") {
        navigateToLogin(false);
        return;
      }

      if (session?.user) {
        applyUser(session.user);
      }
    });

    return () => {
      isMounted = false;
      subscription.unsubscribe();
    };
  }, [variant]);

  async function handleSignOut() {
    setLoading(true);

    const supabase = createClient();
    const { error } = await supabase.auth.signOut();

    if (error) {
      await supabase.auth.signOut({ scope: "local" });
    }

    navigateToLogin(false);
  }

  if (variant === "avatar") {
    return (
      <div
        title={`${name} (${email})`}
        className="flex h-9 w-9 items-center justify-center rounded-full bg-indigo-100 text-xs font-bold text-indigo-700"
      >
        {initials}
      </div>
    );
  }

  return (
    <div className="mt-4 rounded-xl bg-white/5 p-3">
      <div className="flex items-center gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-indigo-400 text-xs font-bold text-white">
          {initials}
        </div>

        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-semibold text-white">
            {name}
          </p>
          <p className="truncate text-[10px] text-slate-400">
            {email}
          </p>
        </div>
      </div>

      <button
        onClick={handleSignOut}
        disabled={loading}
        className="mt-3 flex w-full items-center gap-2 rounded-lg px-2 py-2 text-xs text-slate-400 transition hover:bg-white/10 hover:text-white disabled:opacity-50"
      >
        <LogOut size={15} />
        {loading ? "Signing out..." : "Sign out"}
      </button>
    </div>
  );
}
