import { Suspense } from "react";
import { redirect } from "next/navigation";
import SettingsManager from "@/components/SettingsManager";
import { createClient } from "@/lib/supabase/server";

export default async function SettingsPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=/settings");
  }

  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-[#f7f8fc] text-sm text-slate-600">
          Loading Settings...
        </main>
      }
    >
      <SettingsManager />
    </Suspense>
  );
}
