import { Suspense } from "react";
import { Sparkles } from "lucide-react";
import { RecommendationsView } from "@/components/pages/gitops";
import { PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "AI Recommendations · GitOps · Cha-Bagan Ops" };

export default function Page() {
  return (
    <PageFrame wide>
      <PageHeader eyebrow="GitOps · AI Recommendations" icon={Sparkles} title="Incident × repository." muted="Evidence or nothing.">
        Correlate an incident run&apos;s telemetry with this repository&apos;s history. The recommendation is schema-validated: invented evidence ids, values not from history, or a fix aimed at the failing caller are rejected.
      </PageHeader>
      <Suspense fallback={<Sk w="100%" h={120} className="mt-8" />}>
        <Body />
      </Suspense>
    </PageFrame>
  );
}

/** Session check inside the Suspense boundary (the page shell is prerendered; the cookie is read per request). */
async function Body() {
  const user = await requirePageUser("/gitops/recommendations");
  void user;
  return <RecommendationsView />;
}
