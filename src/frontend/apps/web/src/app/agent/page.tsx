import { Suspense } from "react";
import AppLoading from "@/shared/components/common/AppLoading";
import AgentWorkspace from "@/features/agent/components/AgentWorkspace";

// AgentWorkspace đọc ?s= bằng useSearchParams: Next.js cần ranh giới Suspense để dựng tĩnh trang này.
export default function AgentPage() {
  return (
    <Suspense fallback={<AppLoading variant="page" />}>
      <AgentWorkspace />
    </Suspense>
  );
}
