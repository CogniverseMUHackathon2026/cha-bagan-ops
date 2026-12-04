import { Suspense } from "react";
import { GitBranch } from "lucide-react";
import { GitOpsOverview } from "@/components/pages/gitops";
import { PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Overview · GitOps · Cha-Bagan Ops" };

export default function Page() {
  return (
    <PageFrame wide>
      <PageHeader eyebrow="GitOps · Overview" icon={GitBranch} title="GitOps, connected." muted="Repositories, findings and fix PRs.">
        Connected Git repositories, the latest configuration scans, AI recommendations and remediation pull requests, counted from what the platform has stored.
      </PageHeader>
      <Suspense fallback={<Sk w="100%" h={120} className="mt-8" />}>
        <Body />
      </Suspense>
    </PageFrame>
  );
}

/** Session check inside the Suspense boundary (the page shell is prerendered; the cookie is read per request). */
async function Body() {
  const user = await requirePageUser("/gitops");
  void user;
  return <GitOpsOverview />;
}
