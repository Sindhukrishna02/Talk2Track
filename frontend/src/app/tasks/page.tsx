import { Suspense } from "react";
import { redirect } from "next/navigation";
import TasksIntelligencePanel from "@/components/TasksIntelligencePanel";
import { createClient } from "@/lib/supabase/server";

export default async function TasksPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=/tasks");
  }

  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-[#f7f8fc] text-sm text-slate-600">
          Loading Intelligent Tasks...
        </main>
      }
    >
      <TasksIntelligencePanel />
    </Suspense>
  );
}
