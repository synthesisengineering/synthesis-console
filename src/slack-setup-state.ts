import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function setupDirectory(configPath: string): string {
  return join(dirname(realpathSync(configPath)), ".synthesis-console-slack-setup");
}

export function recoveryPath(directory: string, source: string): string {
  return join(directory, createHash("sha256").update(source).digest("hex") + ".pending");
}

/** A setup in progress or interrupted holds only the affected source. */
export function slackSetupPending(source: string): boolean {
  try {
    const directory = setupDirectory(join(homedir(), ".synthesis", "console.yaml"));
    lstatSync(recoveryPath(directory, source));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}
