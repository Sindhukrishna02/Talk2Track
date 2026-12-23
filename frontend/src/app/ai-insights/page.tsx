import { Suspense } from "react";
import AiMeetingIntelligence from "@/components/AiMeetingIntelligence";

export default function AiInsightsPage() {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-[#0b1020] text-sm text-gray-300">
          Loading AI Meeting Intelligence...
        </main>
      }
    >
      <AiMeetingIntelligence />
    </Suspense>
  );
}
