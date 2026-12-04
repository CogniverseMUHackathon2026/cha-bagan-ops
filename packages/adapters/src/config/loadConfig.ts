// Loads platform configuration from a JSON file (later also from the DB, so the UI can edit it).

import { readFileSync } from "node:fs";
import type { PlatformConfig } from "@ops/core";

export function loadPlatformConfig(path: string): PlatformConfig {
  return JSON.parse(readFileSync(path, "utf-8")) as PlatformConfig;
}
