import { Suspense } from "react";
import { GitPullRequest } from "lucide-react";
import { PullRequestsView } from "@/components/pages/gitops";
import { PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Pull Requests · GitOps · Cha-Bagan Ops" };

export default function Page() {
  return (
    <PageFrame wide>
      <PageHeader eyebrow="GitOps · Pull Requests" icon={GitPullRequest} title="Fixes as pull requests." muted="Approved by a human.">
        The remediation saga: safety validation → fix branch + PR → admin approval → CI → merge → GitOps sync → runtime verification. Nothing is pushed to the default branch directly.
      </PageHeader>
      <Suspense fallback={<Sk w="100%" h={120} className="mt-8" />}>
        <Body />
      </Suspense>
    </PageFrame>
  );
}

/** Session check inside the Suspense boundary (the page shell is prerendered; the cookie is read per request). */
async function Body() {
  const user = await requirePageUser("/gitops/pull-requests");
  return <PullRequestsView isAdmin={user.role === "admin"} />;
}
