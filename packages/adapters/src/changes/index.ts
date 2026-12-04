// R10 change sources: one adapter per source (Git, GitOps, Kubernetes audit, feature flags) behind the core's
// ChangeEventSource port; vendor formats are normalised to ConfigRevision at this boundary.
export * from "./native";
export * from "./sources";
export * from "./fixtureFeed";
