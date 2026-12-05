import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const setup = new URL("./setup-slack.ts", import.meta.url).href;
for (const [title, platform, mode] of [
  ["macOS applies verified source details", "darwin", "configured"],
  ["Linux applies verified source details", "linux", "configured"],
  ["a configured demo stays read-only", "darwin", "demo"],
  ["ordinary catalog text fails token validation", "darwin", "invalid"],
] as const) {
  test(`setup in a private fixture home: ${title}`, () => {
    const home = mkdtempSync(join(tmpdir(), "catalog-console-setup-"));
    try {
      const settingsDir = join(home, ".synthesis");
      const agents = join(home, "Library/LaunchAgents");
      mkdirSync(settingsDir);
      mkdirSync(agents, { recursive: true });
      const settings = join(settingsDir, "console.yaml");
      const yaml = [
        "sources:", "  - name: catalog", `    root: ${home}`, `    demo: ${mode === "demo"}`,
        "    slack:", "      user_token_env: CATALOG_SETUP_SAMPLE", "",
      ].join("\n");
      writeFileSync(settings, yaml);
      const manifest = join(settingsDir, "keychain-tokens.txt");
      const plist = join(agents, "org.synthesisengineering.console.plist");
      const shell = join(home, ".zshrc");
      for (const path of [manifest, plist, shell]) writeFileSync(path, "original local file\n");
      const driver = join(home, "setup-fixture.ts");
      writeFileSync(driver, `
        import { configureSlackSource } from ${JSON.stringify(setup)};
        configureSlackSource("catalog", "CATALOG_SETUP_SAMPLE", {
          workspace_url: "catalog.example", team_id: "T00001"
        }, {
          platform: ${JSON.stringify(platform)}, skipZshrc: false,
          store: (source) => { console.log("fixture stored " + source); return "updated"; }
        });
      `);
      const command = mode === "configured" ? [process.execPath, driver] : [process.execPath, fileURLToPath(setup), "catalog", "--no-sync"];
      const child = Bun.spawnSync(command, {
        cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", CATALOG_SETUP_SAMPLE: "catalog text" },
        timeout: 5000, stdout: "pipe", stderr: "pipe",
      });
      const stdout = child.stdout.toString();
      const stderr = child.stderr.toString();
      expect(child.exitCode).toBe(mode === "configured" ? 0 : 1);
      if (mode === "demo") expect(stderr).toContain("read-only");
      if (mode === "invalid") expect(stderr).toContain("USER OAuth token");
      expect(stdout.includes("fixture stored catalog")).toBe(mode === "configured" && platform === "darwin");
      const updated = readFileSync(settings, "utf8");
      if (mode !== "configured") expect(updated).toBe(yaml);
      else {
        expect(updated).toContain("workspace_url: catalog.example");
        expect(updated).toContain("team_id: T00001");
      }
      for (const path of [manifest, plist]) expect(readFileSync(path, "utf8")).toBe("original local file\n");
      const profile = readFileSync(shell, "utf8");
      if (platform === "darwin" && mode === "configured") expect(profile).toContain("synthesis-console-slack-catalog");
      else expect(profile).toBe("original local file\n");
      expect(stdout + stderr + profile + updated).not.toContain("catalog text");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
