import { Suspense } from "react";
import { History } from "lucide-react";
import { ChangeHistoryView } from "@/components/pages/gitops";
import { PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Change History · GitOps · Cha-Bagan Ops" };

export default function Page() {
  return (
    <PageFrame wide>
      <PageHeader eyebrow="GitOps · Change History" icon={History} title="Who changed what." muted="Field by field.">
        Field-level changes read from Git history: the author (human, bot or service account), who merged it, and the exact before and after values.
      </PageHeader>
      <Suspense fallback={<Sk w="100%" h={120} className="mt-8" />}>
        <Body />
      </Suspense>
    </PageFrame>
  );
}

/** Session check inside the Suspense boundary (the page shell is prerendered; the cookie is read per request). */
async function Body() {
  const user = await requirePageUser("/gitops/changes");
  void user;
  return <ChangeHistoryView />;
}
