import { Suspense } from "react";
import { redirect } from "next/navigation";
import ReportsAnalytics from "@/components/ReportsAnalytics";
import { createClient } from "@/lib/supabase/server";

export default async function ReportsPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=/reports");
  }

  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-[#f7f8fc] text-sm text-slate-600">
          Loading Reports &amp; Analytics...
        </main>
      }
    >
      <ReportsAnalytics />
    </Suspense>
  );
}
