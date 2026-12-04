import { Suspense } from "react";
import { Link2 } from "lucide-react";
import { ConnectView } from "@/components/pages/gitops";
import { PageFrame, PageHeader, Sk } from "@/components/pages/frame";
import { requirePageUser } from "@/server/auth/session";

export const metadata = { title: "Connect Repository · GitOps · Cha-Bagan Ops" };

export default function Page() {
  return (
    <PageFrame wide>
      <PageHeader eyebrow="GitOps · Connect Repository" icon={Link2} title="Connect a Git host." muted="Read-only by default.">
        Connect GitHub (OAuth or a fine-grained token) or local bare repositories. Credentials are encrypted on the server and never sent to the browser; write access is granted separately and only used to open fix pull requests.
      </PageHeader>
      <Suspense fallback={<Sk w="100%" h={120} className="mt-8" />}>
        <Body />
      </Suspense>
    </PageFrame>
  );
}

/** Session check inside the Suspense boundary (the page shell is prerendered; the cookie is read per request). */
async function Body() {
  const user = await requirePageUser("/gitops/connect");
  void user;
  return <ConnectView />;
}
