#!/usr/bin/env bun
/**
 * setup-slack — one-shot Slack integration setup.
 *
 * Reads a user OAuth token (xoxp-...), validates it via auth.test, derives
 * workspace_url and team_id from the response, writes them into the source's
 * slack: block in ~/.synthesis/console.yaml, stores its item on macOS,
 * and runs sync-slack-directory to populate the
 * users/channels YAML files.
 *
 * Usage:
 *   bun run scripts/setup-slack.ts <source-name>
 *     (token read from the env var named in source.slack.user_token_env;
 *      set it before running, e.g.
 *      SLACK_USER_TOKEN_RAJIV='xoxp-...' bun run scripts/setup-slack.ts personal)
 *
 *   bun run scripts/setup-slack.ts <source-name> --no-zshrc
 *     (keep the shell profile as supplied)
 */
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "fs";
import { homedir, userInfo } from "os";
import { join } from "path";
import { fileURLToPath } from "node:url";
import type { renameSync } from "node:fs";
import { spawnSync } from "child_process";
import { loadConfig, findSource, slackKeychainService } from "../src/config.js";
import { CredentialStoreInterrupted, updateConsoleYaml } from "./slack-setup-config.js";

const ZSHRC = join(homedir(), ".zshrc");
const CONSOLE_YAML = join(homedir(), ".synthesis", "console.yaml");
interface AuthTestResponse {
  ok: boolean;
  url?: string;        // e.g. "https://rajivpant.slack.com/"
  team?: string;       // e.g. "Rajiv Pant"
  user?: string;       // e.g. "rajiv"
  team_id?: string;    // e.g. "T01234567"
  user_id?: string;    // e.g. "U0AG66Z95KM"
  error?: string;
}

async function authTest(token: string): Promise<AuthTestResponse> {
  const res = await fetch("https://slack.com/api/auth.test", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
  return (await res.json()) as AuthTestResponse;
}

function workspaceUrlFromAuthTest(at: AuthTestResponse): string | undefined {
  if (!at.url) return undefined;
  // url is "https://<workspace>.slack.com/"; we want "<workspace>.slack.com"
  const m = at.url.match(/^https?:\/\/([^/]+)/);
  return m ? m[1] : undefined;
}

/**
 * Store the token in the macOS Keychain under a stable service name. Uses -U
 * to update an existing item rather than fail. The token never lands on disk
 * outside the Keychain's encrypted store — Spotlight, Time Machine, and
 * accidentally-shared screenshots can't expose it.
 */
function storeTokenInKeychain(sourceName: string, token: string): "added" | "updated" {
  const service = slackKeychainService(sourceName);
  const account = userInfo().username;

  // Check if the item already exists.
  const existed =
    spawnSync("/usr/bin/security", ["find-generic-password", "-a", account, "-s", service], {
      encoding: "utf-8",
    }).status === 0;

  const res = spawnSync(
    "/usr/bin/security",
    [
      "add-generic-password",
      "-a", account,
      "-s", service,
      "-w", token,
      "-U", // update if exists
      "-T", "/usr/bin/security", // allow security CLI to read without prompting
      "-T", "", // also allow Apple-signed system processes (launchd) to read
      "-j", "Slack user OAuth token for synthesis-console (auto-managed by setup-slack)",
    ],
    { encoding: "utf-8" }
  );
  if (res.status === null && (res.signal || res.pid > 0)) {
    throw new CredentialStoreInterrupted("macOS did not confirm the Keychain replacement.");
  }
  if (res.status !== 0) {
    throw new Error(`security add-generic-password failed: ${res.stderr}`);
  }
  return existed ? "updated" : "added";
}

/**
 * Ensure ~/.zshrc has an export line that fetches the token from the Keychain
 * via the security CLI at shell init. The literal token is NEVER written to
 * zshrc — only the security command that reads it. So zshrc remains safe to
 * back up, index, and share (the secret stays encrypted in the Keychain).
 */
function ensureZshrcExport(sourceName: string, envName: string): "added" | "updated" | "already-present" {
  const service = slackKeychainService(sourceName);
  const exportLine =
    `export ${envName}="$(/usr/bin/security find-generic-password -a "$USER" -s "${service}" -w 2>/dev/null)"`;
  let existing = "";
  if (existsSync(ZSHRC)) existing = readFileSync(ZSHRC, "utf-8");

  const exportRe = new RegExp(`^export\\s+${envName}=.*$`, "m");
  if (exportRe.test(existing)) {
    if (existing.match(exportRe)![0] === exportLine) return "already-present";
    const updated = existing.replace(exportRe, exportLine);
    writeFileSync(ZSHRC, updated, "utf-8");
    return "updated";
  }
  const block =
    (existing.endsWith("\n") || existing.length === 0 ? "" : "\n") +
    `\n# Slack user token for synthesis-console (auto-managed by setup-slack; reads from Keychain)\n${exportLine}\n`;
  appendFileSync(ZSHRC, block, "utf-8");
  return "added";
}

function runSyncSlack(sourceName: string, env: NodeJS.ProcessEnv): boolean {
  const here = fileURLToPath(new URL("./sync-slack-directory.ts", import.meta.url));
  const res = spawnSync(process.execPath, ["run", here, sourceName], {
    stdio: "inherit",
    env,
  });
  return res.status === 0;
}

/** Apply the workspace details returned by auth.test and the source's macOS setup choices. */
export function configureSlackSource(
  sourceName: string,
  envName: string,
  workspace: { workspace_url: string; team_id: string },
  options: { platform: NodeJS.Platform; skipZshrc: boolean; store(source: string): "added" | "updated"; replaceFile?: typeof renameSync },
): void {
  console.log(`Updating ${CONSOLE_YAML}...`);
  const store = options.platform === "darwin" ? () => {
    console.log("Storing the source's token in the macOS Keychain...");
    const stored = options.store(sourceName);
    console.log(`  ${slackKeychainService(sourceName)}: ${stored}.`);
  } : undefined;
  updateConsoleYaml(CONSOLE_YAML, sourceName, envName, workspace, store, options.replaceFile);
  console.log(`  Wrote workspace_url and team_id under sources[${sourceName}].slack.`);
  if (options.platform === "darwin" && !options.skipZshrc) {
    const result = ensureZshrcExport(sourceName, envName);
    console.log(`  ${envName} shell export: ${result}.`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sourceName = args[0];
  const flags = new Set(args.slice(1));
  const skipZshrc = flags.has("--no-zshrc");
  const skipSync = flags.has("--no-sync");

  const usage = "Usage: synthesis-console setup-slack <source-name> [--no-zshrc] [--no-sync]";
  if (sourceName === "--help" || sourceName === "-h") { console.log(usage); return; }
  if (!sourceName) {
    console.error(usage);
    process.exit(1);
  }

  const config = loadConfig();
  const src = findSource(config.sources, sourceName);
  if (!src) {
    console.error(`Source "${sourceName}" not found in ${CONSOLE_YAML}.`);
    process.exit(1);
  }
  if (src.demo) {
    console.error("Demo sources are read-only.");
    process.exit(1);
  }
  if (!src.slack || !src.slack.user_token_env) {
    console.error(
      `Source "${sourceName}" has no slack.user_token_env declared. Add it to ${CONSOLE_YAML} first.`
    );
    process.exit(1);
  }

  const envName = src.slack.user_token_env;
  const token = process.env[envName];
  if (!token) {
    console.error(
      `Env var ${envName} is unset. Run with the token in env, e.g.:\n` +
      `  ${envName}='xoxp-...' bun run scripts/setup-slack.ts ${sourceName}`
    );
    process.exit(1);
  }
  if (!token.startsWith("xoxp-")) {
    console.error(
      `Token doesn't start with "xoxp-". Direct send requires a USER OAuth token, not a bot token (xoxb-).`
    );
    process.exit(1);
  }

  console.log(`Validating token against Slack...`);
  const at = await authTest(token);
  if (!at.ok) {
    console.error(`auth.test failed: ${at.error}`);
    process.exit(1);
  }
  const workspaceUrl = workspaceUrlFromAuthTest(at);
  if (!workspaceUrl || !at.team_id) {
    console.error("auth.test response missing url or team_id; cannot proceed.");
    console.error(JSON.stringify(at, null, 2));
    process.exit(1);
  }
  console.log(`  Authenticated as ${at.user} on ${at.team} (${at.team_id})`);
  console.log(`  Workspace URL: ${workspaceUrl}`);

  configureSlackSource(sourceName, envName, { workspace_url: workspaceUrl, team_id: at.team_id }, {
    platform: process.platform, skipZshrc, store: (source) => storeTokenInKeychain(source, token),
  });

  if (!skipSync) {
    console.log(`Running sync-slack-directory...`);
    const ok = runSyncSlack(sourceName, { ...process.env, [envName]: token });
    if (!ok) {
      console.error(`sync-slack-directory failed.`);
      process.exit(1);
    }
  } else {
    console.log(`Skipping sync (--no-sync).`);
  }

  console.log(`\nDone. Visit http://localhost:5555/plans to see Slack-aware drafts.`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
