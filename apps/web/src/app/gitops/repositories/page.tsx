import { Suspense } from "react";
import { FolderGit2 } from "lucide-react";
import { RepositoriesView } from "@/components/pages/gitops";
import { PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Repositories · GitOps · Cha-Bagan Ops" };

export default function Page() {
  return (
    <PageFrame wide>
      <PageHeader eyebrow="GitOps · Repositories" icon={FolderGit2} title="Connected repositories." muted="One branch each, analysed.">
        Pick the branch to analyse, see the GitOps application roots found in the repository and the last scan.
      </PageHeader>
      <Suspense fallback={<Sk w="100%" h={120} className="mt-8" />}>
        <Body />
      </Suspense>
    </PageFrame>
  );
}

/** Session check inside the Suspense boundary (the page shell is prerendered; the cookie is read per request). */
async function Body() {
  const user = await requirePageUser("/gitops/repositories");
  void user;
  return <RepositoriesView />;
}
