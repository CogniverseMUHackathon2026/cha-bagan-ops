import { Suspense } from "react";
import { FileSearch } from "lucide-react";
import { ExplorerView } from "@/components/pages/gitops";
import { PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Repository Explorer · GitOps · Cha-Bagan Ops" };

export default function Page() {
  return (
    <PageFrame wide>
      <PageHeader eyebrow="GitOps · Repository Explorer" icon={FileSearch} title="Browse the manifests." muted="As committed.">
        Tree, file preview with YAML highlighting, the Kubernetes objects in each file, and its commit history. Secret-looking values are redacted in previews.
      </PageHeader>
      <Suspense fallback={<Sk w="100%" h={120} className="mt-8" />}>
        <Body />
      </Suspense>
    </PageFrame>
  );
}

/** Session check inside the Suspense boundary (the page shell is prerendered; the cookie is read per request). */
async function Body() {
  const user = await requirePageUser("/gitops/explorer");
  void user;
  return <ExplorerView />;
}
