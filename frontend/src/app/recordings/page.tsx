import { Suspense } from "react";
import { redirect } from "next/navigation";
import RecordingsManager from "@/components/RecordingsManager";
import { createClient } from "@/lib/supabase/server";

export default async function RecordingsPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=/recordings");
  }

  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-[#f7f8fc] text-sm text-slate-600">
          Loading Meeting Recordings...
        </main>
      }
    >
      <RecordingsManager />
    </Suspense>
  );
}
