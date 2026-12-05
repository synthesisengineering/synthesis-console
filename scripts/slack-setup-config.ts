import { Database } from "bun:sqlite";
import {
  closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  COLLECTION_STYLE, EVENT_ID, SCALAR_STYLE, dump, getScalarValue, load, parseEvents,
  type Event, type ScalarEvent,
} from "js-yaml";
import { recoveryPath, setupDirectory } from "../src/slack-setup-state.js";

type Workspace = { workspace_url: string; team_id: string };
type Config = { sources: Array<{ name: string; demo?: boolean; slack?: Record<string, unknown> }> };
type Edit = { start: number; end: number; value: string };
type Branch = { event: Event; children: Branch[] };
export class CredentialStoreInterrupted extends Error {}

// The parser's offsets let two scalar edits preserve the rest of the document byte for byte.
function syntaxTree(raw: string): Branch {
  const stack: Branch[] = [];
  let root: Branch | undefined;
  for (const event of parseEvents(raw, {})) {
    if (event.type === EVENT_ID.POP) { stack.pop(); continue; }
    const node = { event, children: [] };
    stack.at(-1)?.children.push(node);
    root ??= node;
    if (event.type !== EVENT_ID.SCALAR && event.type !== EVENT_ID.ALIAS) stack.push(node);
  }
  if (!root?.children[0]) throw new Error("Console configuration has no YAML document.");
  return root.children[0];
}

function pair(raw: string, node: Branch, name: string): { key: ScalarEvent; value: Branch } | undefined {
  if (node.event.type !== EVENT_ID.MAPPING) return;
  for (let i = 0; i < node.children.length; i += 2) {
    const key = node.children[i].event;
    if (key.type === EVENT_ID.SCALAR && getScalarValue(raw, key) === name)
      return { key, value: node.children[i + 1] };
  }
}

function replaceScalar(raw: string, key: ScalarEvent, event: Event, value: string): Edit[] {
  const plain = dump(value, { lineWidth: -1 }).trimEnd();
  if (event.type === EVENT_ID.ALIAS) return [{ start: event.anchorStart - 1, end: event.anchorEnd, value: plain }];
  if (event.type !== EVENT_ID.SCALAR) throw new Error("A workspace setting must be a YAML scalar.");
  const colon = raw.indexOf(":", key.valueEnd);
  const { valueStart: start, valueEnd: end, style } = event;
  if (start < 0) return [{ start: colon + 1, end: colon + 1, value: " " + plain }];
  if (style === SCALAR_STYLE.SINGLE_QUOTED) return [{ start, end, value: value.replace(/'/g, "''") }];
  if (style === SCALAR_STYLE.DOUBLE_QUOTED) return [{ start, end, value: JSON.stringify(value).slice(1, -1) }];
  if (style === SCALAR_STYLE.LITERAL_BLOCK || style === SCALAR_STYLE.FOLDED_BLOCK) {
    const prefix = raw.slice(colon + 1, start);
    const marker = /[|>][0-9+-]*(?=[ \t#\r\n]|$)/.exec(prefix);
    if (!marker) throw new Error("Cannot locate the block scalar for the selected source.");
    const at = colon + 1 + marker.index;
    return [{ start: at, end: at + marker[0].length, value: plain }, { start, end, value: "" }];
  }
  return [{ start, end, value: plain }];
}

export function updatedConsoleYaml(raw: string, sourceName: string, envName: string, workspace: Workspace): string {
  const data = load(raw) as Config;
  const index = data?.sources?.findIndex(source => source.name === sourceName) ?? -1;
  const source = data?.sources?.[index];
  if (!source || source.demo || source.slack?.user_token_env !== envName ||
      data.sources.filter(item => item.name === sourceName).length !== 1)
    throw new Error("The selected source's configuration changed. Recheck it before setup.");
  const selected = { ...source, slack: { ...source.slack, ...workspace } };
  const expected = { ...data, sources: data.sources.map((item, i) => i === index ? selected : item) };
  const sources = pair(raw, syntaxTree(raw), "sources")?.value;
  const selectedNode = sources?.children[index];
  const slack = selectedNode && pair(raw, selectedNode, "slack")?.value;
  if (!slack) throw new Error("The selected source needs its own Slack configuration.");
  const edits: Edit[] = [];
  if (slack.event.type === EVENT_ID.ALIAS) {
    edits.push({ start: slack.event.anchorStart - 1, end: slack.event.anchorEnd, value: JSON.stringify(selected.slack) });
  } else if (slack.event.type === EVENT_ID.MAPPING) {
    const missing: string[] = [];
    for (const [name, value] of Object.entries(workspace)) {
      const existing = pair(raw, slack, name);
      if (existing) edits.push(...replaceScalar(raw, existing.key, existing.value.event, value));
      else missing.push(name + ": " + dump(value, { lineWidth: -1 }).trimEnd());
    }
    if (missing.length) {
      const flow = slack.event.style === COLLECTION_STYLE.FLOW;
      const at = slack.event.start + (flow ? 1 : 0);
      const newLine = raw.includes("\r\n") ? "\r\n" : "\n";
      const indent = raw.slice(raw.lastIndexOf("\n", at - 1) + 1, at);
      const separator = flow ? ", " : newLine + indent;
      edits.push({ start: at, end: at, value: missing.join(separator) + separator });
    }
  } else throw new Error("The selected source needs a Slack mapping.");
  let result = raw;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
  if (!isDeepStrictEqual(load(result), expected))
    throw new Error("Updating this configuration would change another source or setting. No update was applied.");
  return result;
}

function createFile(path: string, contents: string, mode: number): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, contents);
    fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function unlinkIfPresent(path: string): void {
  try {
    if (!lstatSync(path).isFile()) throw new Error(`Unexpected setup recovery entry: ${path}`);
    unlinkSync(path);
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** SQLite holds the system writer lock. A per-source marker keeps an interrupted update visible to readers. */
export function updateConsoleYaml(
  configPath: string, sourceName: string, envName: string, workspace: Workspace,
  store: (() => void) | undefined, replaceFile = renameSync,
): void {
  const target = realpathSync(configPath);
  const directory = setupDirectory(configPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = new Database(join(directory, "writer.lock"), { create: true });
  try {
    try { lock.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE"); }
    catch (error) {
      if ((error as {code?: string}).code === "SQLITE_BUSY") throw new Error("Another console setup is in progress. Retry when it finishes.");
      throw error;
    }
    applyUpdate(target, directory, sourceName, envName, workspace, store, replaceFile);
  } finally { lock.close(); }
}

function applyUpdate(
  target: string, directory: string, sourceName: string, envName: string, workspace: Workspace,
  store: (() => void) | undefined, replaceFile: typeof renameSync,
): void {
  const before = lstatSync(target);
  if (!before.isFile()) throw new Error("Console configuration must be a regular file.");
  const previous = readFileSync(target, "utf8");
  const candidate = updatedConsoleYaml(previous, sourceName, envName, workspace);
  const pending = recoveryPath(directory, sourceName);
  const original = join(pending, "original.yaml"), next = join(pending, "next.yaml"), backup = join(pending, "previous.yaml");
  let fresh = false;
  try { mkdirSync(pending, { mode: 0o700 }); fresh = true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!lstatSync(pending).isDirectory()) throw new Error(`Unexpected recovery record at ${pending}.`);
  }
  // An interrupted attempt retains its private original. Never replace another file in the directory.
  for (const entry of readdirSync(pending, { withFileTypes: true })) {
    if (!entry.isFile() || !["original.yaml", "next.yaml", "previous.yaml"].includes(entry.name))
      throw new Error(`Unexpected recovery entry in ${pending}. Records were preserved.`);
  }
  const clear = () => {
    unlinkIfPresent(next);
    unlinkIfPresent(backup);
    unlinkIfPresent(original);
    rmdirSync(pending);
    syncDirectory(directory);
  };
  let published = false;
  try {
    try { createFile(original, previous, 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    unlinkIfPresent(next);
    unlinkIfPresent(backup);
    createFile(next, candidate, before.mode & 0o777);
    createFile(backup, previous, before.mode & 0o777);
    syncDirectory(pending);
    syncDirectory(directory);
    const current = lstatSync(target);
    if (current.dev !== before.dev || current.ino !== before.ino || readFileSync(target, "utf8") !== previous)
      throw new Error("The console configuration changed during setup.");
    const staged = statSync(next);
    replaceFile(next, target);
    published = true;
    try {
      syncDirectory(dirname(target));
      store?.();
    } catch (error) {
      if (error instanceof CredentialStoreInterrupted) throw error;
      const active = lstatSync(target);
      if (active.dev !== staged.dev || active.ino !== staged.ino || readFileSync(target, "utf8") !== candidate)
        throw new Error(`The active file changed. The prior configuration is at ${original}.`, { cause: error });
      replaceFile(backup, target);
      syncDirectory(dirname(target));
      published = false;
      throw error;
    }
  } catch (error) {
    if (fresh && !published) clear();
    if (published)
      throw new Error(`Setup remains paused for ${sourceName}. Previous configuration: ${original}. Retry setup for this source.`, { cause: error });
    throw error;
  }
  clear();
}
