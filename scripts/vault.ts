/**
 * Brings an Obsidian vault (a folder of Markdown notes) into a library as a tree, through the
 * running server's op API, and keeps it up to date: run it again whenever the notes change. How
 * notes become nodes, and what a sync keeps, is in src/core/vault.ts.
 *
 *   npm run vault -- <folder> [--title T] [--library L]   sync a vault (the first time, name its folder)
 *   npm run vault                                        sync every vault synced before again
 *   npm run vault -- --watch                             …and again whenever one of their notes changes
 *
 *   --title T      the tree's title (default: the folder's name); a note at the vault's root with
 *                  this name is the top's text
 *   --library L    the library, by id or name (default: the first)
 *   --overwrite    write the vault's text over text edited in Explicata, where both changed
 *   --dry-run      say what would change, change nothing
 *   --verbose      list every link to a note the vault does not have
 *
 * The server must be running (npm run dev or npm start); EX_SERVER, else PORT (4747), says where.
 * What each vault was synced to, and what was written, is kept in EX_DATA/vaults/ (EX_DATA is
 * .data by default); delete a vault's file there to start it over as a new tree.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, watch, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import type { NodeId, Op, Snap } from "../src/core/model";
import { slugify } from "../src/core/text";
import { planNotes, planStructure, readVault, type SyncState, type VaultFile } from "../src/core/vault";

interface Saved extends SyncState {
  source: string;
  title: string;
  library: string;
}

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const valued = new Set(["--title", "--library"]);
const positional = args.filter((a, i) => !a.startsWith("--") && !valued.has(args[i - 1]));

const SERVER = (process.env.EX_SERVER ?? `http://localhost:${process.env.PORT ?? 4747}`).replace(/\/$/, "");
const STATE_DIR = join(process.env.EX_DATA ?? ".data", "vaults");
const AUTHOR = "vault";

async function api<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(SERVER + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error(`No Explicata server at ${SERVER}: start it (npm run dev), or set EX_SERVER.`);
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(`${path}: ${res.status} ${data.error ?? res.statusText}`);
  return data;
}

function readFiles(root: string): VaultFile[] {
  const out: VaultFile[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".")) continue; // .obsidian, .trash, .git
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.toLowerCase().endsWith(".md")) out.push({ path: relative(root, path).split("\\").join("/"), text: readFileSync(path, "utf8") });
    }
  };
  walk(root);
  return out;
}

const stateFiles = () => (existsSync(STATE_DIR) ? readdirSync(STATE_DIR).filter((f) => f.endsWith(".json")).map((f) => join(STATE_DIR, f)) : []);
const load = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Saved;
function save(file: string, s: Saved) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(s, null, 1));
  renameSync(`${file}.tmp`, file);
}

/** The library named by id or title, else the first. */
async function library(name?: string): Promise<{ id: string; title: string }> {
  const { libraries } = await api<{ libraries: { id: string; title: string }[] }>("/api/libraries");
  if (!name) return libraries[0];
  const hit = libraries.find((l) => l.id === name) ?? libraries.find((l) => l.title.toLowerCase() === name.toLowerCase());
  if (!hit) throw new Error(`No library "${name}". There are: ${libraries.map((l) => `${l.title} (${l.id})`).join(", ")}`);
  return hit;
}

const tree = (lib: string) => api<Snap>(`/api/l/${lib}/tree`);
const apply = (lib: string, ops: Op[], message: string) => api<{ created: NodeId[] }>(`/api/l/${lib}/ops`, { ops, message, author: AUTHOR, actor: "llm" });

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function syncOne(file: string, s: Saved) {
  if (!existsSync(s.source)) throw new Error(`${s.source} is not there any more (remembered in ${file}).`);
  const { top, unresolved, notes } = readVault(readFiles(s.source), s.title);
  const snap = await tree(s.library);
  const first = !s.nodes[""] || !snap.nodes[s.nodes[""].id];
  if (!Object.keys(s.nodes).length) {
    const clash = snap.nodes[snap.root].children.find((c) => snap.nodes[c].title === s.title);
    if (clash) throw new Error(`The library already has a tree called “${s.title}” that this vault did not write. Delete it, or sync under another --title.`);
  }

  const plan = planStructure(snap, snap.root, top, s, { overwrite: flag("overwrite") });
  const r = plan.report;
  const said = [r.added && `${r.added} added`, r.changed && `${r.changed} changed`, r.moved && `${r.moved} moved`, r.removed && `${r.removed} removed`].filter(Boolean).join(", ");
  console.log(`“${s.title}” ← ${s.source}: ${count(notes, "note")}; ${said || "no sections to change"}`);
  if (r.removedOwn) console.log(`  ${count(r.removedOwn, "section")} made in Explicata went with nodes removed from the vault (the library's history can bring them back).`);
  if (r.kept.length) console.log(`  Kept as edited in Explicata (the vault's text is unchanged): ${r.kept.join("; ")}`);
  if (r.conflicts.length) console.log(`  Edited in Explicata and changed in the vault, so left as they are (--overwrite writes the vault's): ${r.conflicts.join("; ")}`);
  if (unresolved.length) {
    const shown = flag("verbose") ? unresolved : unresolved.slice(0, 8);
    console.log(`  ${count(unresolved.length, "link")} to notes the vault does not have, left as words: ${shown.join(", ")}${shown.length < unresolved.length ? ", … (--verbose lists them all)" : ""}`);
  }
  if (flag("dry-run")) return;

  if (plan.ops.length) {
    const verb = first ? "Import" : "Sync";
    const { created } = await apply(s.library, plan.ops, `${verb} “${s.title}” from its vault${said ? `: ${said}` : ""}`);
    Object.assign(s, plan.next(created));
    save(file, s);
  }
  const after = await tree(s.library);
  const links = planNotes(after, top, s, plan.skipped);
  if (links.ops.length) {
    const { created } = await apply(s.library, links.ops, `Link “${s.title}” from its vault: the links and footnotes of ${count(links.nodes, "section")}`);
    Object.assign(s, links.next(created));
    save(file, s);
    console.log(`  Links and footnotes written on ${count(links.nodes, "section")}.`);
  }
  if (first) console.log(`  Open it at ${SERVER}/l/${s.library}/n/${s.nodes[""].id}`);
}

async function main() {
  const jobs: { file: string; state: Saved }[] = [];
  if (positional.length) {
    for (const p of positional) {
      const source = resolve(p.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
      if (!existsSync(source) || !statSync(source).isDirectory()) throw new Error(`${source} is not a folder.`);
      const before = stateFiles().map(load).find((x) => x.source === source);
      const title = option("title") ?? before?.title ?? basename(source);
      const lib = option("library") || !before ? (await library(option("library"))).id : before.library;
      // One file per tree: a new title or library is a new tree, and the old one stays as it is.
      const file = join(STATE_DIR, `${slugify(title) || "vault"}-${lib}.json`);
      const saved = existsSync(file) ? load(file) : undefined;
      if (saved && saved.source !== source) throw new Error(`“${title}” in that library is already synced from ${saved.source}.`);
      jobs.push({ file, state: saved ?? { source, title, library: lib, nodes: {} } });
    }
  } else {
    for (const f of stateFiles()) jobs.push({ file: f, state: load(f) });
    if (!jobs.length) throw new Error("No vault synced yet. Name one: npm run vault -- <folder> --title <title>");
  }

  for (const j of jobs) await syncOne(j.file, j.state);
  if (!flag("watch")) return;

  // Watch: sync a vault again a moment after its notes stop changing, one sync at a time.
  let queue = Promise.resolve();
  for (const j of jobs) {
    let timer: NodeJS.Timeout | undefined;
    watch(j.state.source, { recursive: true }, (_event, name) => {
      if (name && (!name.toLowerCase().endsWith(".md") || name.split(/[\\/]/).some((p) => p.startsWith(".")))) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        queue = queue.then(() => syncOne(j.file, load(j.file)).catch((err) => console.error(`  ${err instanceof Error ? err.message : err}`)));
      }, 1500);
    });
  }
  console.log(`Watching ${jobs.map((j) => j.state.source).join(", ")} (Ctrl-C stops).`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
