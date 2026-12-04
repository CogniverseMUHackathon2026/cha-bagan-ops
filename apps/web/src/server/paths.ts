import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

let root: string | null = null;

/** The monorepo root (the folder holding pnpm-workspace.yaml), wherever the server was started from. */
export function repoRoot(): string {
  if (root) return root;
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return (root = dir);
    const up = dirname(dir);
    if (up === dir) throw new Error("Could not find the repository root (pnpm-workspace.yaml)");
    dir = up;
  }
}

export const repoPath = (...parts: string[]) => resolve(repoRoot(), ...parts);
