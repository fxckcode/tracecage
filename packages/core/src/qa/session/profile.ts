import { loadQaConfig } from "../../config.js";
import type { QaProfile } from "../../config.js";

/** Resolves a named test profile from the authorized project root. */
export function loadQaProfile(root: string, name: string): QaProfile {
  const { profiles } = loadQaConfig(root);
  const profile = Object.hasOwn(profiles, name) ? profiles[name] : undefined;
  if (!profile) {
    throw new Error(
      `Unknown QA profile "${name}" (available: ${Object.keys(profiles).join(", ")})`,
    );
  }
  return profile;
}
