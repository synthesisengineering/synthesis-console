import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "./config.js";
import { planRoutes } from "./routes/plans.js";

const catalog: config.Source = { name: "catalog", root: "/unused", slack: { user_token_env: "CATALOG_SLACK_FIXTURE" } };

function fixture(platform: NodeJS.Platform = "darwin", env: NodeJS.ProcessEnv = {}, output = "catalog value\n", status = 0) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const credentials = {
    platform, env, account: () => "catalog-reader",
    run(command: string, args: string[]) {
      calls.push({ command, args });
      return { status, stdout: output };
    },
  };
  return { credentials, calls };
}

test("a configured macOS source resolves only its own Slack item and account on request", () => {
  const { credentials, calls } = fixture();
  expect(config.getSlackToken(catalog, credentials)).toBe("catalog value");
  expect(calls).toEqual([{ command: "/usr/bin/security", args: [
    "find-generic-password", "-a", "catalog-reader", "-s", "synthesis-console-slack-catalog", "-w",
  ] }]);
  expect(credentials.env).toEqual({});
  expect(config.getSlackToken({ ...catalog, name: "shelves" }, credentials)).toBe("catalog value");
  expect(calls[1]?.args).toContain("synthesis-console-slack-shelves");
});

test("the source's environment value takes precedence on both platforms", () => {
  for (const platform of ["darwin", "linux"] as const) {
    const { credentials, calls } = fixture(platform, { CATALOG_SLACK_FIXTURE: "catalog environment" });
    expect(config.getSlackToken(catalog, credentials)).toBe("catalog environment");
    expect(calls).toEqual([]);
  }
});

test("demo and unconfigured sources, Linux without its variable and a missing item do not return a token", () => {
  const { credentials, calls } = fixture("darwin", { CATALOG_SLACK_FIXTURE: "demo environment" });
  expect(config.getSlackToken({ ...catalog, demo: true }, credentials)).toBeUndefined();
  expect(config.getSlackToken({ ...catalog, slack: {} }, credentials)).toBeUndefined();
  expect(calls).toEqual([]);
  const linux = fixture("linux");
  expect(config.getSlackToken(catalog, linux.credentials)).toBeUndefined();
  expect(linux.calls).toEqual([]);
  const missing = fixture("darwin", {}, "unusable output", 44);
  expect(config.getSlackToken(catalog, missing.credentials)).toBeUndefined();
  expect(missing.calls.length).toBe(1);
});

test("configuration status reads no credential, including on demo sources", () => {
  const mac = fixture();
  expect(config.slackTokenConfigured(catalog, mac.credentials)).toBe(true);
  expect(config.slackTokenConfigured({ ...catalog, demo: true }, mac.credentials)).toBe(false);
  expect(config.slackTokenConfigured({ ...catalog, slack: {} }, mac.credentials)).toBe(false);
  expect(config.slackTokenConfigured(catalog, fixture("linux").credentials)).toBe(false);
  expect(config.slackTokenConfigured(catalog, fixture("linux", { CATALOG_SLACK_FIXTURE: "catalog" }).credentials)).toBe(true);
  expect(mac.calls).toEqual([]);
});

test("Linux previews check the variable name without reading its value", () => {
  let reads = 0;
  const env = Object.defineProperty({}, "CATALOG_SLACK_FIXTURE", {
    enumerable: true,
    get() { reads++; return "catalog fixture"; },
  });
  const linux = fixture("linux", env);
  expect(config.slackTokenConfigured(catalog, linux.credentials)).toBe(true);
  expect(reads).toBe(0);
  expect(linux.calls).toEqual([]);
  const empty = fixture("linux", { CATALOG_SLACK_FIXTURE: "" });
  expect(config.slackTokenConfigured(catalog, empty.credentials)).toBe(true);
  expect(config.getSlackToken(catalog, empty.credentials)).toBeUndefined();
});

test("a page, preview and unconfirmed draft use configuration alone; a confirmed request reports a missing item", async () => {
  const home = mkdtempSync(join(tmpdir(), "catalog-slack-page-"));
  const source = { ...catalog, root: home, plans_dir: "plans", default_active: true };
  const credentials = fixture("darwin", {}, "", 44);
  const plan = "# Catalog\n\n## Inventory\n\n**Send to:** C1234567\n\nCount the shelves.\n";
  const file = join(home, "plans", "2026-11-18.md");
  try {
    mkdirSync(join(home, "plans"));
    writeFileSync(file, plan);
    const app = planRoutes({ sources: [source], port: 0, demoMode: false }, credentials.credentials);
    const path = "/plans/catalog/2026-11-18";
    expect((await app.request(path)).status).toBe(200);
    const preview = await app.request(path + "/draft/0/preflight");
    expect(preview.status).toBe(200);
    expect((await preview.json()).tokenConfigured).toBe(true);
    expect(credentials.calls).toEqual([]);
    const post = (confirmed: boolean) => app.request(path + "/draft/0/send", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirmed }),
    });
    expect((await post(false)).status).toBe(400);
    expect(credentials.calls).toEqual([]);
    expect((await post(true)).status).toBe(403);
    expect(credentials.calls.length).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(plan);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
