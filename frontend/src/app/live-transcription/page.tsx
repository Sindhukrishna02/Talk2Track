import { Suspense } from "react";
import { redirect } from "next/navigation";
import LiveTranscription from "@/components/LiveTranscription";
import { createClient } from "@/lib/supabase/server";

export default async function LiveTranscriptionPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=/live-transcription");
  }

  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-[#0b1020] text-sm text-gray-300">
          Loading Live Transcription &amp; Voice Intelligence...
        </main>
      }
    >
      <LiveTranscription />
    </Suspense>
  );
}
