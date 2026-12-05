import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { findSource, getSlackToken, loadConfig, slackSetupPending, type SlackTokenRuntime } from "../src/config.js";
import { planRoutes } from "../src/routes/plans.js";
import { configureSlackSource } from "./setup-slack.js";

const path = "/plans/catalog/2026-11-18";
const earlierHost = "old-catalog.example", proposedHost = "new-catalog.example", peerHost = "shelves.example";

function setupFixture(home: string) {
  mkdirSync(join(home, ".synthesis"));
  const sources: string[] = [];
  for (const [name, host, team] of [["catalog", earlierHost, "TOLD1"], ["shelves", peerHost, "TPEER"]]) {
    const root = join(home, name);
    mkdirSync(join(root, "plans"), { recursive: true });
    writeFileSync(join(root, "plans/2026-11-18.md"), "# Catalog\n\n## Inventory\n\n**Send to:** D1234567\n\nCount the shelves.\n");
    sources.push(`  - name: ${name}\n    root: ${root}\n    default_active: true\n    plans_dir: plans\n    slack:\n      user_token_env: ${name.toUpperCase()}_SAMPLE\n      workspace_url: ${host}\n      team_id: ${team}`);
  }
  writeFileSync(join(home, ".synthesis/console.yaml"), "sources:\n" + sources.join("\n") + "\n");
}

async function fixture(mode: string) {
  const initial = loadConfig(), initialCatalog = findSource(initial.sources, "catalog")!, peer = findSource(initial.sources, "shelves")!;
  const records = { catalog: "earlier catalog entry", shelves: "independent shelves entry" };
  const calls: string[] = [];
  let beforeLookup: (() => string | void) | undefined;
  const fake: SlackTokenRuntime = {
    platform: "darwin", env: {}, account: () => "catalog-reader", setupPending: slackSetupPending,
    run: (_command, args) => {
      const name = args[args.indexOf("-s") + 1].replace("synthesis-console-slack-", "");
      calls.push(name);
      const observed = beforeLookup?.();
      return {status: 0, stdout: observed ?? records[name as keyof typeof records]};
    },
  };
  const app = planRoutes(initial, fake);
  const inspect = async (response: Response | Promise<Response>) => {
    const settled = await response, html = await settled.text();
    return {status: settled.status, old: html.includes(earlierHost), current: html.includes(proposedHost), peer: html.includes(peerHost)};
  };
  const before = await inspect(app.request(path));
  const preview = await app.request(path + "/draft/0/preflight");
  const callsBefore = calls.length;
  const rotate = (store: () => "updated") => configureSlackSource("catalog", "CATALOG_SAMPLE",
    {workspace_url: proposedHost, team_id: "TNEW2"}, {platform: "darwin", skipZshrc: true, store});
  if (mode === "invalid") {
    writeFileSync(join(homedir(), ".synthesis/console.yaml"), "sources: [\n");
    return {page: await inspect(app.request(path)), result: getSlackToken(initialCatalog, fake) ?? null, calls};
  }
  if (["mid-read", "restored-mid-read", "peer-mid-read"].includes(mode)) {
    beforeLookup = () => {
      beforeLookup = undefined;
      rotate(() => { records.catalog = "updated catalog entry"; return "updated"; });
      if (mode === "restored-mid-read") {
        const observed = records.catalog;
        configureSlackSource("catalog", "CATALOG_SAMPLE", {workspace_url: earlierHost, team_id: "TOLD1"}, {
          platform: "darwin", skipZshrc: true, store: () => { records.catalog = "restored catalog entry"; return "updated"; },
        });
        return observed;
      }
    };
    return {result: getSlackToken(mode === "peer-mid-read" ? peer : initialCatalog, fake) ?? null, peer: getSlackToken(peer, fake), calls};
  }
  let tentative = initial, pendingPage: Response | Promise<Response> | undefined;
  let pendingPreview: Response | Promise<Response> | undefined;
  let pendingPeer: Response | Promise<Response> | undefined;
  let pendingRecord: string | undefined, peerRecord: string | undefined;
  try {
    rotate(() => {
      tentative = loadConfig();
      pendingPage = app.request(path);
      pendingPreview = app.request(path + "/draft/0/preflight");
      pendingPeer = app.request(path.replace("catalog", "shelves"));
      pendingRecord = getSlackToken(initialCatalog, fake);
      peerRecord = getSlackToken(peer, fake);
      if (mode === "refused") throw new Error("fixture storage refused");
      records.catalog = "updated catalog entry";
      return "updated";
    });
  } catch (error) {
    if (mode !== "refused" || !(error instanceof Error) || error.message !== "fixture storage refused") throw error;
  }
  const older = mode === "refused" ? tentative : initial;
  const olderApp = mode === "refused" ? planRoutes(tentative, fake) : app;
  return {
    before, preview: preview.status, callsBefore,
    pending: await inspect(pendingPage!), pendingPreview: (await pendingPreview!).status,
    pendingPeer: await inspect(pendingPeer!), pendingRecord: pendingRecord ?? null, peerRecord,
    after: await inspect(olderApp.request(path)), peerAfter: await inspect(olderApp.request(path.replace("catalog","shelves"))),
    staleRecord: getSlackToken(findSource(older.sources,"catalog")!, fake) ?? null,
    currentRecord: getSlackToken(findSource(loadConfig().sources,"catalog")!, fake), calls,
  };
}

if (process.argv[2] === "--reader-fixture") {
  writeFileSync(join(homedir(), "result.json"), JSON.stringify(await fixture(process.argv[3])));
} else {
  for (const mode of ["saved", "refused", "mid-read", "restored-mid-read", "peer-mid-read", "invalid"]) {
    test(`a running source reader checks its committed workspace: ${mode}`, () => {
      const home = mkdtempSync(join(tmpdir(),"catalog-running-reader-"));
      try {
        setupFixture(home);
        const proc = Bun.spawnSync([process.execPath, import.meta.path, "--reader-fixture", mode], {
          cwd: home, env: {HOME: home, PATH: "/usr/bin:/bin", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0"},
          timeout: 8000, stdout: "pipe", stderr: "pipe",
        });
        expect(proc.exitCode).toBe(0);
        const result = JSON.parse(readFileSync(join(home,"result.json"),"utf8"));
        if (mode === "invalid" || mode.endsWith("mid-read")) {
          if (mode === "restored-mid-read") expect(result.result).toBe("restored catalog entry");
          else if (mode === "peer-mid-read") expect(result.result).toBe("independent shelves entry");
          else expect(result.result).toBeNull();
          if (mode === "invalid") { expect(result.page.status).toBe(503); expect(result.calls).toEqual([]); }
          else expect(result.peer).toBe("independent shelves entry");
          return;
        }
        expect(result.before).toEqual({status: 200, old: true, current: false, peer: false});
        expect(result.preview).toBe(200);
        expect(result.callsBefore).toBe(0);
        expect(result.after).toEqual({status: 200, old: mode === "refused", current: mode === "saved", peer: false});
        expect(result.staleRecord).toBeNull();
        expect(result.currentRecord).toBe(mode === "refused" ? "earlier catalog entry" : "updated catalog entry");
        expect(result.pending).toEqual({status: 503, old: false, current: false, peer: false});
        expect(result.pendingPreview).toBe(503);
        expect(result.pendingRecord).toBeNull();
        expect(result.peerRecord).toBe("independent shelves entry");
        expect(result.pendingPeer).toEqual({status: 200, old: false, current: false, peer: true});
        expect(result.peerAfter).toEqual(result.pendingPeer);
      } finally { rmSync(home, {recursive: true, force: true}); }
    });
  }
}
