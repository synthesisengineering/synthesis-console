import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "js-yaml";

const setupModule = new URL("./setup-slack.ts", import.meta.url).href;
const recoveryModule = new URL("./slack-setup-config.ts", import.meta.url).href;
const configModule = new URL("../src/config.ts", import.meta.url).href;
const original = [
  "# Whole-file note", "sources:", "  - name: catalog", "    root: /catalog",
  "    slack: # keep this catalog note", "      # keep the local mapping note",
  "      user_token_env: CATALOG_SAMPLE", "      workspace_url: 'old.example' # preserve host note",
  "      team_id: TOLD1 # preserve team note", "  - name: shelves", "    root: /shelves",
  "    slack: {user_token_env: SHELVES_SAMPLE, workspace_url: shelves.example, team_id: TPEER}",
  "port: 5555 # keep the port", "",
].join("\n");
let home: string;
let settings: string;
let driver: string;
let records: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "catalog-setup-cutover-"));
  settings = join(home, ".synthesis", "console.yaml");
  records = join(home, "catalog-records.json");
  driver = join(home, "fixture.ts");
  mkdirSync(join(home, ".synthesis"));
  writeFileSync(settings, original);
  writeFileSync(records, JSON.stringify({catalog: "previous catalog record", shelves: "shelves record"}));
  writeFileSync(driver, `
    import { readFileSync, renameSync, writeFileSync } from "node:fs";
    import { configureSlackSource } from ${JSON.stringify(setupModule)};
    import * as recovery from ${JSON.stringify(recoveryModule)};
    import * as appConfig from ${JSON.stringify(configModule)};
    const [mode, source = "catalog"] = process.argv.slice(2);
    const selectedSource = (name) => ({
      name, root: process.cwd(), slack: {user_token_env: name === "catalog" ? "CATALOG_SAMPLE" : "SHELVES_SAMPLE"}
    });
    const recordPath = ${JSON.stringify(records)};
    const result = ${JSON.stringify(join(home, "result.json"))};
    const fakeRuntime = {
      env: process.env, platform: "darwin", account: () => "catalog-reader", setupPending: appConfig.slackSetupPending,
      run: () => {throw new Error("unexpected call to the fake credential reader");}
    };
    const readLabels = () => ["catalog", "shelves"].map(name => appConfig.getSlackToken(selectedSource(name), fakeRuntime) ?? null);
    if (mode === "read") {
      writeFileSync(result, JSON.stringify(readLabels()));
    } else {
      const store = (selected) => {
        writeFileSync(result, JSON.stringify(readLabels()));
        if (mode === "refused" || mode === "rollback-error") throw new Error("fixture store unavailable");
        if (mode === "interrupted") process.exit(23);
        if (mode === "nested") {
          const other = Bun.spawnSync([process.execPath, import.meta.path, "saved", "shelves"], {env: process.env, timeout: 3000});
          writeFileSync(${JSON.stringify(join(home, "nested.json"))}, JSON.stringify({status: other.exitCode, error: other.stderr.toString()}));
        }
        const rows = JSON.parse(readFileSync(recordPath, "utf8"));
        rows[selected] = "updated " + selected + " record";
        writeFileSync(recordPath, JSON.stringify(rows));
        if (mode === "unconfirmed") throw new recovery.CredentialStoreInterrupted("fixture process interrupted");
        return "updated";
      };
      let fileChanges = 0;
      const replaceFile = (staged, target) => {
        fileChanges++;
        if (mode === "write-error") throw new Error("fixture config directory unavailable");
        if (mode === "rollback-error" && fileChanges === 2) throw new Error("fixture rollback unavailable");
        renameSync(staged, target);
      };
      configureSlackSource(source, source === "catalog" ? "CATALOG_SAMPLE" : "SHELVES_SAMPLE",
        {workspace_url: source + ".example", team_id: source === "catalog" ? "TNEW2" : "TPEER2"},
        {platform: "darwin", skipZshrc: true, store, replaceFile});
    }
  `);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(mode: string, source = "catalog") {
  return Bun.spawnSync([process.execPath, driver, mode, source], {
    cwd: home, env: {
      HOME: home, PATH: "/usr/bin:/bin", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      CATALOG_SAMPLE: "catalog environment label", SHELVES_SAMPLE: "shelves environment label",
    }, timeout: 8000, stdout: "pipe", stderr: "pipe",
  });
}
function labels() {
  return JSON.parse(readFileSync(join(home, "result.json"), "utf8"));
}
function state() {
  return (load(readFileSync(settings, "utf8")) as {sources: {slack: {team_id: string}}[]}).sources.map(src => src.slack.team_id);
}

test("rotation preserves YAML comments, peer sources and port, and holds only the selected source", () => {
  const rotated = run("saved");
  expect(rotated.exitCode).toBe(0);
  expect(readFileSync(settings, "utf8")).toBe(original.replace("old.example", "catalog.example").replace("TOLD1", "TNEW2"));
  expect(state()).toEqual(["TNEW2", "TPEER"]);
  expect(labels()).toEqual([null, "shelves environment label"]);
});

test("ordinary quoted source, flow mapping and missing scalar retain their surrounding comments", () => {
  const flow = original.replace("  - name: catalog", "  - name: 'catalog' # selected source")
    .replace(/    slack: # keep this catalog note\n[\s\S]*?    team_id: TOLD1 # preserve team note/,
      '    slack: {user_token_env: CATALOG_SAMPLE, team_id: "TOLD1"} # inline catalog');
  writeFileSync(settings, flow);
  expect(run("saved").exitCode).toBe(0);
  expect(state()).toEqual(["TNEW2", "TPEER"]);
  const updated = readFileSync(settings, "utf8");
  expect(updated).toContain("'catalog' # selected source");
  expect(updated).toContain("# inline catalog");
  expect(updated.split("  - name: shelves")[1]).toBe(flow.split("  - name: shelves")[1]);
});

test("a store refusal restores exact prior bytes and prior record; a fresh retry succeeds", () => {
  const refused = run("refused");
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr.toString()).toContain("fixture store unavailable");
  expect(readFileSync(settings, "utf8")).toBe(original);
  expect(JSON.parse(readFileSync(records, "utf8")).catalog).toBe("previous catalog record");
  expect(run("read").exitCode).toBe(0);
  expect(labels()).toEqual(["catalog environment label", "shelves environment label"]);
  expect(run("saved").exitCode).toBe(0);
  expect(state()).toEqual(["TNEW2", "TPEER"]);
});

test("a configuration write error leaves the old pair intact without invoking storage", () => {
  const failed = run("write-error");
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr.toString()).toContain("fixture config directory unavailable");
  expect(readFileSync(settings, "utf8")).toBe(original);
  expect(JSON.parse(readFileSync(records, "utf8")).catalog).toBe("previous catalog record");
  expect(existsSync(join(home, "result.json"))).toBe(false);
  expect(run("read").exitCode).toBe(0);
  expect(labels()).toEqual(["catalog environment label", "shelves environment label"]);
});

test("an interrupted update keeps its hold through a failed retry and preserves independent updates", () => {
  expect(run("interrupted").exitCode).toBe(23);
  expect(run("read").exitCode).toBe(0);
  expect(labels()).toEqual([null, "shelves environment label"]);
  expect(run("saved", "shelves").exitCode).toBe(0);
  expect(run("refused").exitCode).not.toBe(0);
  expect(run("read").exitCode).toBe(0);
  expect(labels()).toEqual([null, "shelves environment label"]);
  expect(run("saved").exitCode).toBe(0);
  expect(state()).toEqual(["TNEW2", "TPEER2"]);
  expect(run("read").exitCode).toBe(0);
  expect(labels()).toEqual(["catalog environment label", "shelves environment label"]);
  expect(readdirSync(join(home, ".synthesis/.synthesis-console-slack-setup"))).toEqual(["writer.lock"]);
});

test("an unavailable rollback preserves the original configuration for the source until recovery", () => {
  const failed = run("rollback-error");
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr.toString()).toContain("Setup remains paused");
  const directory = join(home, ".synthesis/.synthesis-console-slack-setup");
  const marker = readdirSync(directory).find(name => name.endsWith(".pending"));
  expect(marker).toBeDefined();
  expect(readFileSync(join(directory, marker!, "original.yaml"), "utf8")).toBe(original);
  expect(run("read").exitCode).toBe(0);
  expect(labels()).toEqual([null, "shelves environment label"]);
  expect(run("saved").exitCode).toBe(0);
  expect(state()).toEqual(["TNEW2", "TPEER"]);
  expect(readdirSync(directory)).toEqual(["writer.lock"]);
});

test("an interrupted store child with an unconfirmed outcome holds the selected source until retry", () => {
  expect(run("unconfirmed").exitCode).not.toBe(0);
  expect(JSON.parse(readFileSync(records, "utf8")).catalog).toBe("updated catalog record");
  expect(run("read").exitCode).toBe(0);
  expect(labels()).toEqual([null, "shelves environment label"]);
  expect(run("saved").exitCode).toBe(0);
  expect(state()).toEqual(["TNEW2", "TPEER"]);
});

test("a simultaneous second writer retries without losing either source update", () => {
  expect(run("nested").exitCode).toBe(0);
  const other = JSON.parse(readFileSync(join(home, "nested.json"), "utf8"));
  expect(other.status).not.toBe(0);
  expect(other.error).toMatch(/setup.*(active|running|in progress)/i);
  expect(state()).toEqual(["TNEW2", "TPEER"]);
  expect(run("saved", "shelves").exitCode).toBe(0);
  expect(state()).toEqual(["TNEW2", "TPEER2"]);
});

test("invalid existing YAML is preserved before invoking any storage callback", () => {
  const duplicate = original + "port: 4444\n";
  writeFileSync(settings, duplicate);
  expect(run("saved").exitCode).not.toBe(0);
  expect(readFileSync(settings, "utf8")).toBe(duplicate);
  expect(existsSync(join(home, "result.json"))).toBe(false);
});
