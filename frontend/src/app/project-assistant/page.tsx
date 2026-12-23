import { Suspense } from "react";
import ProjectAssistant from "@/components/ProjectAssistant";

export default function ProjectAssistantPage() {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-[#0b1020] text-sm text-gray-300">
          Loading Project Intelligence Assistant...
        </main>
      }
    >
      <ProjectAssistant />
    </Suspense>
  );
}
