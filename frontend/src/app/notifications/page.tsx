import { Suspense } from "react";
import { redirect } from "next/navigation";
import NotificationsCenter from "@/components/NotificationsCenter";
import { createClient } from "@/lib/supabase/server";

export default async function NotificationsPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=/notifications");
  }

  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-[#f7f8fc] text-sm text-slate-600">
          Loading Notifications...
        </main>
      }
    >
      <NotificationsCenter />
    </Suspense>
  );
}
