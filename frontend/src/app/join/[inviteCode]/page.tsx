import { redirect } from "next/navigation";
import VideoMeetingRoom from "@/components/VideoMeetingRoom";
import { createClient } from "@/lib/supabase/server";

export default async function JoinVideoMeetingPage({
  params,
}: {
  params: Promise<{ inviteCode: string }>;
}) {
  const { inviteCode } = await params;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect(`/login?next=${encodeURIComponent(`/join/${inviteCode}`)}`);
  }

  return <VideoMeetingRoom inviteCode={inviteCode} />;
}
