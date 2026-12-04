import { Suspense } from "react";
import { ScanSearch } from "lucide-react";
import { AnalysisView } from "@/components/pages/gitops";
import { PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Configuration Analysis · GitOps · Cha-Bagan Ops" };

export default function Page() {
  return (
    <PageFrame wide>
      <PageHeader eyebrow="GitOps · Configuration Analysis" icon={ScanSearch} title="What the configuration says." muted="And what it cannot tell.">
        Every manifest on the branch parsed and checked: syntax, Kubernetes, Istio, Helm, Kustomize, GitOps ownership, committed secrets. A value is only called wrong with evidence; a suggested value comes from history or nowhere.
      </PageHeader>
      <Suspense fallback={<Sk w="100%" h={120} className="mt-8" />}>
        <Body />
      </Suspense>
    </PageFrame>
  );
}

/** Session check inside the Suspense boundary (the page shell is prerendered; the cookie is read per request). */
async function Body() {
  const user = await requirePageUser("/gitops/analysis");
  void user;
  return <AnalysisView />;
}
