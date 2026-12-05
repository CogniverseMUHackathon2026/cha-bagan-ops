import { GitPullRequestArrow } from "lucide-react";
import { GitOpsSettings } from "@/components/gitops-settings";
import { PageFrame, PageHeader } from "@/components/pages/frame";

export const metadata = { title: "GitOps · Cha-Bagan Ops" };

/** Settings → GitOps: the repository the platform opens remediation PRs on, and what each controller reports. */
export default function GitOpsSettingsPage() {
  return (
    <PageFrame wide>
      <PageHeader eyebrow="Settings · GitOps" icon={GitPullRequestArrow} title="Fix config through Git." muted="Never against the controller.">
        Connect the repository a GitOps controller syncs. A fix to an object it owns becomes a pull request on an ops/… branch: CI runs, a
        human approves the exact diff, the merge is synced by the controller, and recovery is measured on fresh telemetry before anyone
        closes the incident.
      </PageHeader>
      <GitOpsSettings />
    </PageFrame>
  );
}
