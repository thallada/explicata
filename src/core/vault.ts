/**
 * An Obsidian vault (a folder of Markdown notes) as a tree of the library, and the ops that bring
 * a tree written from it up to date with the vault again. No DOM or node dependencies:
 * scripts/vault.ts reads the files and talks to the server; the tests run it on a Doc.
 *
 * The tree:
 *
 *   top                the vault, titled by the caller; a note at the vault's root with that name is its text
 *     note             a note at the vault's root
 *     folder           "04 Heating" is "Heating"; its map of content ("Heating MOC", "Heating",
 *                      "index" or "README") is its text, and that note's sections come first
 *       note           ordered as the folder's map of content first mentions them, the rest by name
 *         ## section   heading depth is tree depth; a first section called Summary is the note's own text
 *
 * Folders whose name starts with "_" (as "_meta") come last. Frontmatter is left out but for a
 * line of status, confidence, relevance and the date verified. The text keeps *emphasis* and
 * `code`, the only inline markup a body has (bold becomes emphasis). A list item or a table row is
 * a paragraph of its own; a row reads "*first cell* · Header: cell · …". A [[wikilink]] (to a
 * note, a note's #heading, or by an alias) and a [text](link) or a bare address become links on
 * their words; a footnote reference becomes "[1]" with the footnote as a note on it. A link to a
 * note the vault does not have is left as its words, and reported.
 *
 * Keeping it up to date: every node of the tree has a key (a note's file name, or its path where
 * two notes share a name; a folder's path with "/"; "#" and the headings down to a section), and the caller keeps, per key, the node's id and a
 * hash of the title and text last written there (SyncState). planStructure compares the vault with
 * the library and the state: what is new is created, what changed in the vault is updated in
 * place (so the node keeps its id, and the notes and links made on it in Explicata stay), what
 * moved is moved, and what left the vault is deleted. Text edited in Explicata is never written
 * over: if the vault's text is unchanged it is kept, and if both changed it is reported, unless
 * `overwrite`. Nodes made in Explicata under the tree's nodes are left where they are, after the
 * vault's. planNotes then writes the links and footnotes of every node whose text or links changed,
 * once the nodes they point at have ids.
 */
import { nodeRef } from "./links";
import type { NodeId, Op, Snap } from "./model";
import { wikiRefOf, type Ref } from "./ref";
import { digest, type Range } from "./text";

export interface VaultFile {
  /** Relative to the vault, with "/" between folders. */
  path: string;
  text: string;
}

/** Where a link goes: a node of this tree, by its key, or a target elsewhere. */
export type VTarget = { kind: "key"; key: string } | Ref;

export interface VLink {
  range: Range;
  target: VTarget;
}

/** A footnote: a note on its reference, with links of its own. */
export interface VNote {
  range: Range;
  body: string;
  links: VLink[];
}

export interface VNode {
  key: string;
  title: string;
  body: string;
  links: VLink[];
  notes: VNote[];
  children: VNode[];
}

export interface Vault {
  top: VNode;
  /** Link targets that name no note in the vault, each once. */
  unresolved: string[];
  /** How many notes were read. */
  notes: number;
}

// ---- reading the vault ----

interface Note {
  path: string;
  name: string;
  dir: string;
  meta: Record<string, string | string[]>;
  lines: string[];
}

interface RawSection {
  title: string;
  level: number;
  lines: string[];
  children: RawSection[];
  key: string;
}

interface Parsed {
  intro: string[];
  sections: RawSection[];
  footnotes: Map<string, string>;
  h1?: string;
}

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FOOTNOTE_DEF = /^\[\^([^\]]+)\]:\s?(.*)$/;

/** Frontmatter: `key: value` and `key:` followed by `- item` lines. Enough for what notes carry. */
function frontmatter(text: string): { meta: Record<string, string | string[]>; rest: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { meta: {}, rest: text };
  const meta: Record<string, string | string[]> = {};
  let list: string | null = null;
  for (const line of m[1].split(/\r?\n/)) {
    const item = /^\s+-\s+(.*)$/.exec(line) ?? (list ? /^-\s+(.*)$/.exec(line) : null);
    if (item && list) {
      (meta[list] as string[]).push(unquote(item[1]));
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (!kv) continue;
    if (kv[2] === "") {
      list = kv[1];
      meta[list] = [];
    } else {
      list = null;
      meta[kv[1]] = unquote(kv[2]);
    }
  }
  return { meta, rest: text.slice(m[0].length) };
}
const unquote = (s: string) => (/^(["']).*\1$/.test(s) ? s.slice(1, -1) : s);
const metaStr = (n: Note, k: string) => (typeof n.meta[k] === "string" ? (n.meta[k] as string) : "");
const metaList = (n: Note, k: string) => (Array.isArray(n.meta[k]) ? (n.meta[k] as string[]) : n.meta[k] ? [n.meta[k] as string] : []);

/** A note's lines as its title, its text before the first heading, its sections and its footnotes. */
function parseNote(lines: string[]): Parsed {
  const out: Parsed = { intro: [], sections: [], footnotes: new Map() };
  const stack: RawSection[] = [];
  let fence: string | null = null;
  let footnote: string | null = null;
  for (const line of lines) {
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1] === fence) fence = null;
    } else if (f) {
      fence = f[1];
    } else {
      // A footnote's definition, and the indented lines that continue it.
      if (footnote && /^\s+\S/.test(line)) {
        out.footnotes.set(footnote, `${out.footnotes.get(footnote)} ${line.trim()}`);
        continue;
      }
      footnote = null;
      const def = FOOTNOTE_DEF.exec(line);
      if (def) {
        footnote = def[1];
        out.footnotes.set(footnote, def[2].trim());
        continue;
      }
      const h = HEADING.exec(line);
      if (h) {
        const level = h[1].length;
        if (level === 1 && out.h1 === undefined && !stack.length && !out.intro.some((l) => l.trim())) {
          out.h1 = h[2];
          continue;
        }
        const sec: RawSection = { title: h[2], level, lines: [], children: [], key: "" };
        while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
        (stack.length ? stack[stack.length - 1].children : out.sections).push(sec);
        stack.push(sec);
        continue;
      }
    }
    (stack.length ? stack[stack.length - 1].lines : out.intro).push(line);
  }
  // A first section called Summary, with nothing before it, is the note's own text.
  const first = out.sections[0];
  if (first && !first.children.length && /^summary$/i.test(first.title.trim()) && !out.intro.some((l) => l.trim())) {
    out.intro = first.lines;
    out.sections.shift();
  }
  return out;
}

// ---- blocks: paragraphs from lines ----

interface Block {
  text: string;
  /** Code: its characters are kept as they are, nothing in it is a link. */
  raw?: boolean;
}

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const BULLETS = ["•", "◦", "▪"];

/** A table row's cells, split at pipes outside code and wikilinks; `\|` is a pipe in a cell. */
function cells(row: string): string[] {
  let r = row.trim();
  if (r.startsWith("|")) r = r.slice(1);
  if (r.endsWith("|") && !r.endsWith("\\|")) r = r.slice(0, -1);
  const out: string[] = [];
  let cur = "";
  let code = false;
  let wiki = 0;
  for (let i = 0; i < r.length; i++) {
    const c = r[i];
    if (c === "\\" && r[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (c === "`") code = !code;
    else if (!code && r.startsWith("[[", i)) wiki++;
    else if (!code && wiki && r.startsWith("]]", i)) wiki--;
    if (c === "|" && !code && !wiki) {
      out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

const emphasised = (s: string) => (s && !/[*`]/.test(s) ? `*${s}*` : s);

function tableBlocks(rows: string[]): Block[] {
  const hasHeader = rows.length > 1 && TABLE_SEP.test(rows[1]);
  const header = hasHeader ? cells(rows[0]) : [];
  const body = (hasHeader ? rows.slice(2) : rows).filter((r) => !TABLE_SEP.test(r));
  return body
    .map((row) => {
      const c = cells(row);
      const parts: string[] = [];
      if (c.length <= 2 && !header[1]) {
        const [a = "", b = ""] = c;
        return { text: a && b ? `${emphasised(a)}: ${b}` : emphasised(a || b) };
      }
      if (c[0]) parts.push(emphasised(c[0]));
      for (let j = 1; j < c.length; j++) if (c[j]) parts.push(header[j] ? `${header[j]}: ${c[j]}` : c[j]);
      return { text: parts.join(" · ") };
    })
    .filter((b) => b.text);
}

/** A section's lines as paragraphs. */
function blocks(lines: string[]): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  let item = false; // the open paragraph is a list item, which an unindented line may continue
  const flush = () => {
    const text = para.join(" ").replace(/\s+/g, " ").trim();
    if (text) out.push({ text });
    para = [];
    item = false;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\t/g, "    ");
    const f = FENCE.exec(line);
    if (f) {
      flush();
      for (i++; i < lines.length && !(FENCE.exec(lines[i])?.[1] === f[1]); i++) {
        const l = lines[i].replace(/\t/g, "    ").trimEnd();
        if (!l.trim()) continue;
        const kept = l.replace(/^ +/, (s) => " ".repeat(s.length));
        out.push({ text: l.includes("`") ? kept : `\`${kept}\``, raw: true });
      }
      continue;
    }
    if (!line.trim() || RULE.test(line)) {
      flush();
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      flush();
      const rows: string[] = [];
      for (; i < lines.length && lines[i].trimStart().startsWith("|"); i++) rows.push(lines[i]);
      i--;
      out.push(...tableBlocks(rows));
      continue;
    }
    if (line.trimStart().startsWith(">")) {
      flush();
      const quoted: string[] = [];
      for (; i < lines.length && lines[i].trimStart().startsWith(">"); i++) quoted.push(lines[i].trimStart().replace(/^>\s?/, ""));
      i--;
      // A callout's first line, "[!info] Title", is a label of its own.
      const callout = /^\[!(\w+)\][+-]?\s*(.*)$/.exec(quoted[0] ?? "");
      if (callout) {
        quoted.shift();
        const label = callout[2].trim() || callout[1][0].toUpperCase() + callout[1].slice(1);
        out.push({ text: emphasised(label) });
      }
      out.push(...blocks(quoted));
      continue;
    }
    const li = LIST.exec(line);
    if (li) {
      flush();
      const level = Math.floor(li[1].length / 2);
      let text = li[3];
      const task = /^\[([ xX])\]\s+(.*)$/.exec(text);
      if (task) text = `${task[1] === " " ? "☐" : "☑"} ${task[2]}`;
      const mark = /^\d/.test(li[2]) ? li[2].replace(")", ".") : BULLETS[Math.min(level, BULLETS.length - 1)];
      para = [task && !/^\d/.test(li[2]) ? text : `${mark} ${text}`];
      item = true;
      continue;
    }
    if (item && /^\s/.test(lines[i]) && para.length) {
      para.push(line.trim());
      continue;
    }
    if (item) flush();
    para.push(line.trim());
  }
  flush();
  return out;
}

// ---- inline markup ----

interface Inline {
  text: string;
  links: VLink[];
  footnotes: { range: Range; id: string }[];
}

type Resolve = (target: string) => VTarget | null;

/** Code spans, link addresses, bare addresses and wikilinks: what emphasis markers must not be looked for in. */
const PROTECTED = /`[^`\n]*`|\]\([^)\s]*\)|https?:\/\/[^\s)>\]]+|\[\[[^\]]*\]\]/g;

/** Bold as emphasis, strikethrough and highlights as plain text, `<br>` as a space; nothing changed inside code or addresses. */
function normaliseMarks(s: string): string {
  const fix = (t: string) =>
    t
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, "*$1*")
      .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "*$1*")
      .replace(/(?<![\w\\])__(?=\S)(.+?)(?<=\S)__(?!\w)/g, "*$1*")
      .replace(/(?<![\w\\])_(?=\S)(.+?)(?<=\S)_(?!\w)/g, "*$1*")
      .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1")
      .replace(/==(?=\S)(.+?)(?<=\S)==/g, "$1");
  let out = "";
  let last = 0;
  PROTECTED.lastIndex = 0;
  for (let m; (m = PROTECTED.exec(s)); ) {
    out += fix(s.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + fix(s.slice(last));
}

/** Where the bracket opened at s[open] closes, or -1. */
function closing(s: string, open: number, a: string, b: string): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === a) depth++;
    else if (s[i] === b && --depth === 0) return i;
  }
  return -1;
}

const isAttachment = (target: string) => /\.(?!md$)[A-Za-z0-9]{2,5}$/i.test(target.split("#")[0].trim());
const baseName = (p: string) => p.replace(/^.*\//, "");

function webTarget(url: string): Ref {
  return wikiRefOf(url) ?? { kind: "url", url };
}

/** One paragraph's Markdown as text with markup the body knows, and its links and footnote references. */
export function inline(src: string, resolve: Resolve): Inline {
  const s = normaliseMarks(src);
  const out: Inline = { text: "", links: [], footnotes: [] };
  const link = (text: string, target: VTarget | null) => {
    const start = out.text.length;
    out.text += text;
    if (target && text.trim()) out.links.push({ range: [start, out.text.length], target });
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > i) {
        out.text += s.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (c === "\\" && /[!-/:-@[-`{-~]/.test(s[i + 1] ?? "")) {
      out.text += s[i + 1];
      i += 2;
      continue;
    }
    const embed = s.startsWith("![[", i);
    if (embed || s.startsWith("[[", i)) {
      const from = i + (embed ? 3 : 2);
      const end = s.indexOf("]]", from);
      if (end > 0) {
        const inner = s.slice(from, end);
        const bar = inner.indexOf("|");
        const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
        const alias = bar < 0 ? "" : inner.slice(bar + 1).trim();
        i = end + 2;
        if (isAttachment(target)) {
          // A picture or another file: named, since a body has no pictures.
          if (embed) out.text += `(${alias || baseName(target)})`;
          else out.text += alias || baseName(target);
          continue;
        }
        const [file, ...heads] = target.split("#");
        const shown = alias || (file ? [file.trim(), ...heads.map((h) => h.trim())].filter(Boolean).join(" › ") : heads.join(" › ").trim());
        link(shown, resolve(target));
        continue;
      }
    }
    if (c === "!" && s[i + 1] === "[") {
      const close = closing(s, i + 1, "[", "]");
      if (close > 0 && s[close + 1] === "(") {
        const end = closing(s, close + 1, "(", ")");
        if (end > 0) {
          const alt = s.slice(i + 2, close).trim();
          if (alt) out.text += `(${alt})`;
          i = end + 1;
          continue;
        }
      }
    }
    if (c === "[" && s[i + 1] === "^") {
      const end = s.indexOf("]", i);
      if (end > 0 && !/\s/.test(s.slice(i + 2, end))) {
        const id = s.slice(i + 2, end);
        const start = out.text.length;
        out.text += `[${id}]`;
        out.footnotes.push({ range: [start, out.text.length], id });
        i = end + 1;
        continue;
      }
    }
    if (c === "[") {
      const close = closing(s, i, "[", "]");
      if (close > 0 && s[close + 1] === "(") {
        const end = closing(s, close + 1, "(", ")");
        if (end > 0) {
          const text = inline(s.slice(i + 1, close), () => null).text;
          let url = s.slice(close + 2, end).trim().replace(/^<(.*)>$/, "$1");
          url = url.replace(/\s+"[^"]*"$/, "");
          let target: VTarget | null = null;
          if (/^https?:\/\//i.test(url)) target = webTarget(url);
          else if (!/^[a-z][a-z0-9+.-]*:/i.test(url) && url) {
            let path = url;
            try {
              path = decodeURIComponent(url);
            } catch {
              /* keep it as written */
            }
            if (!isAttachment(path)) target = resolve(path.replace(/\.md(?=#|$)/i, "").replace(/^(\.\.?\/)+/, ""));
          }
          link(text, target);
          i = end + 1;
          continue;
        }
      }
    }
    if ((c === "h" || c === "H") && /^https?:\/\//i.test(s.slice(i, i + 8)) && !/[\w/]/.test(s[i - 1] ?? "")) {
      let url = /^https?:\/\/[^\s<>\]]+/i.exec(s.slice(i))![0];
      // Punctuation after an address is the sentence's, and a closing bracket is only its own if it opened one.
      for (;;) {
        if (/[.,;:!?'"*]$/.test(url)) url = url.slice(0, -1);
        else if (url.endsWith(")") && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) url = url.slice(0, -1);
        else break;
      }
      link(url, webTarget(url));
      i += url.length;
      continue;
    }
    out.text += c;
    i++;
  }
  return out;
}

/** Paragraphs as one body, the links and footnote references placed at their offsets in it. */
function joinBlocks(bs: Block[], resolve: Resolve): Inline {
  const out: Inline = { text: "", links: [], footnotes: [] };
  for (const b of bs) {
    const p: Inline = b.raw ? { text: b.text, links: [], footnotes: [] } : inline(b.text, resolve);
    const text = p.text.trim();
    if (!text) continue;
    const lead = p.text.length - p.text.trimStart().length;
    const at = (out.text ? out.text.length + 2 : 0) - lead;
    out.text += (out.text ? "\n\n" : "") + text;
    const shift = (r: Range): Range => [r[0] + at, r[1] + at];
    for (const l of p.links) out.links.push({ ...l, range: shift(l.range) });
    for (const f of p.footnotes) out.footnotes.push({ ...f, range: shift(f.range) });
  }
  // Ranges past the trimmed ends are dropped rather than left pointing outside the text.
  const ok = (r: Range) => r[0] >= 0 && r[1] <= out.text.length && r[1] > r[0];
  out.links = out.links.filter((l) => ok(l.range));
  out.footnotes = out.footnotes.filter((f) => ok(f.range));
  return out;
}

const plainTitle = (md: string) =>
  inline(md, () => null)
    .text.replace(/[*`]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** "04 Heating" is "Heating", "_meta" is "Meta". */
function folderTitle(name: string): string {
  const t = name.replace(/^\d+[\s._-]+(?=\S)/, "").replace(/^_+/, "").trim() || name;
  return t[0].toUpperCase() + t.slice(1);
}

const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
/** By name, numbers in order, "_folders" last. */
const byName = (a: string, b: string) => Number(a.startsWith("_")) - Number(b.startsWith("_")) || natural.compare(a, b);

/** Read a vault: every .md file, as the tree described at the top of this file. */
export function readVault(files: VaultFile[], title: string): Vault {
  const notes: Note[] = files
    .filter((f) => /\.md$/i.test(f.path))
    .map((f) => {
      const path = f.path.replace(/\\/g, "/").replace(/^\.?\//, "");
      const { meta, rest } = frontmatter(f.text.replace(/^﻿/, ""));
      const lines = rest.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "").split("\n");
      const slash = path.lastIndexOf("/");
      return { path, name: baseName(path).replace(/\.md$/i, ""), dir: slash < 0 ? "" : path.slice(0, slash), meta, lines };
    })
    .sort((a, b) => byName(a.path, b.path));

  // Folders that hold notes, at any depth below them.
  const dirs = new Set<string>([""]);
  for (const n of notes) for (let d = n.dir; d; d = d.includes("/") ? d.slice(0, d.lastIndexOf("/")) : "") dirs.add(d);
  const dirKey = (d: string) => (d ? `${d}/` : "");
  const dirTitle = (d: string) => (d ? folderTitle(baseName(d)) : title);

  // The note that is a folder's own text (or the top's), which then has the folder's key.
  const owner = new Map<string, Note>();
  for (const d of dirs) {
    const t = dirTitle(d).toLowerCase();
    const names = d ? [`${t} moc`, t, baseName(d).toLowerCase(), `${baseName(d).toLowerCase()} moc`, "index", "readme"] : [t];
    const here = notes.filter((n) => n.dir === d);
    for (const name of names) {
      const n = here.find((x) => x.name.toLowerCase() === name);
      if (n) {
        owner.set(d, n);
        break;
      }
    }
  }
  const ownerOf = new Map([...owner].map(([d, n]) => [n, d]));
  // A note's key is its file name where that is unique in the vault, so a note moved to another folder keeps its node.
  const named = new Map<string, number>();
  for (const n of notes) named.set(n.name.toLowerCase(), (named.get(n.name.toLowerCase()) ?? 0) + 1);
  const keyOf = (n: Note) => (ownerOf.has(n) ? dirKey(ownerOf.get(n)!) : named.get(n.name.toLowerCase())! > 1 ? n.path : `${n.name}.md`);

  const parsed = new Map<Note, Parsed>(notes.map((n) => [n, parseNote(n.lines)]));
  // Section keys, unique among siblings: "Notes", "Notes~2".
  const sectionsByNote = new Map<Note, RawSection[]>();
  for (const n of notes) {
    const all: RawSection[] = [];
    const walk = (secs: RawSection[], prefix: string) => {
      const seen = new Map<string, number>();
      for (const s of secs) {
        const t = plainTitle(s.title) || "Untitled";
        const k = (seen.get(t) ?? 0) + 1;
        seen.set(t, k);
        s.key = `${prefix}${prefix.endsWith("#") ? "" : "/"}${t.replace(/[/~]/g, "-")}${k > 1 ? `~${k}` : ""}`;
        all.push(s);
        walk(s.children, s.key);
      }
    };
    walk(parsed.get(n)!.sections, `${keyOf(n)}#`);
    sectionsByNote.set(n, all);
  }

  // Link targets: a path, a file name, then an alias, then a title, ignoring case.
  const byPath = new Map<string, Note>();
  const byFile = new Map<string, Note>();
  const byAlias = new Map<string, Note>();
  for (const n of notes) {
    byPath.set(n.path.replace(/\.md$/i, "").toLowerCase(), n);
    if (!byFile.has(n.name.toLowerCase())) byFile.set(n.name.toLowerCase(), n);
  }
  for (const n of notes) {
    for (const a of [...metaList(n, "aliases"), ...metaList(n, "alias")]) if (!byAlias.has(a.toLowerCase())) byAlias.set(a.toLowerCase(), n);
  }
  for (const n of notes) {
    const t = metaStr(n, "title").toLowerCase();
    if (t && !byAlias.has(t)) byAlias.set(t, n);
  }
  const unresolved = new Set<string>();
  const resolverFor =
    (from: Note): Resolve =>
    (target) => {
      const [file, ...rest] = target.split("#");
      const want = file.trim().replace(/\.md$/i, "").toLowerCase();
      let n: Note | undefined = from;
      if (want) {
        n = byPath.get(want) ?? (want.includes("/") ? notes.find((x) => x.path.replace(/\.md$/i, "").toLowerCase().endsWith(`/${want}`)) : undefined) ?? byFile.get(baseName(want)) ?? byAlias.get(want);
      }
      if (!n) {
        unresolved.add(file.trim());
        return null;
      }
      const head = rest
        .filter((h) => h && !h.startsWith("^"))
        .pop()
        ?.trim()
        .toLowerCase();
      const sec = head ? sectionsByNote.get(n)!.find((s) => plainTitle(s.title).toLowerCase() === head) : undefined;
      return { kind: "key", key: sec ? sec.key : keyOf(n) };
    };

  /** A note's status line: what the frontmatter says of how far to trust it. */
  const status = (n: Note): Block[] => {
    const parts = [metaStr(n, "status"), metaStr(n, "confidence") && `confidence ${metaStr(n, "confidence")}`, metaStr(n, "relevance") && `relevance ${metaStr(n, "relevance")}`, metaStr(n, "verified") ? `verified ${metaStr(n, "verified")}` : metaStr(n, "updated") && `updated ${metaStr(n, "updated")}`].filter(Boolean);
    return parts.length ? [{ text: `*${parts.join(" · ")}*` }] : [];
  };

  const build = (key: string, title: string, bs: Block[], footnotes: Map<string, string>, resolve: Resolve, children: VNode[]): VNode => {
    const body = joinBlocks(bs, resolve);
    const vnotes: VNote[] = [];
    for (const f of body.footnotes) {
      const def = footnotes.get(f.id);
      if (def === undefined) continue;
      const fb = joinBlocks([{ text: def }], resolve);
      if (fb.text) vnotes.push({ range: f.range, body: fb.text, links: fb.links });
    }
    return { key, title, body: body.text, links: body.links, notes: vnotes, children };
  };
  const sectionNode = (s: RawSection, footnotes: Map<string, string>, resolve: Resolve): VNode =>
    build(s.key, plainTitle(s.title) || "Untitled", blocks(s.lines), footnotes, resolve, s.children.map((c) => sectionNode(c, footnotes, resolve)));
  const noteParts = (n: Note) => {
    const p = parsed.get(n)!;
    const resolve = resolverFor(n);
    return { p, resolve, sections: p.sections.map((s) => sectionNode(s, p.footnotes, resolve)) };
  };
  const noteNode = (n: Note): VNode => {
    const { p, resolve, sections } = noteParts(n);
    const title = plainTitle(p.h1 ?? "") || metaStr(n, "title") || n.name;
    return build(keyOf(n), title, [...blocks(p.intro), ...status(n)], p.footnotes, resolve, sections);
  };

  const folderNode = (d: string): VNode => {
    const own = owner.get(d);
    const parts = own && noteParts(own);
    const node = parts ? build(dirKey(d), dirTitle(d), [...blocks(parts.p.intro), ...status(own)], parts.p.footnotes, parts.resolve, parts.sections) : build(dirKey(d), dirTitle(d), [], new Map(), () => null, []);
    // Its notes and folders, as its own note first mentions them (a folder through its own note,
    // whose key is the folder's), the rest by name.
    const order = new Map<string, number>();
    walk(node, (v) => {
      for (const l of [...v.links, ...v.notes.flatMap((x) => x.links)]) if (l.target.kind === "key" && !order.has(l.target.key)) order.set(l.target.key, order.size);
    });
    const rank = (key: string) => order.get(key) ?? Infinity;
    const subdirs = [...dirs].filter((x) => x && (x.includes("/") ? x.slice(0, x.lastIndexOf("/")) : "") === d);
    const items = [
      ...subdirs.map((x) => ({ name: baseName(x), key: dirKey(x), make: () => folderNode(x) })),
      ...notes.filter((n) => n.dir === d && n !== own).map((n) => ({ name: n.name, key: keyOf(n), make: () => noteNode(n) })),
    ].sort((a, b) => rank(a.key) - rank(b.key) || byName(a.name, b.name));
    node.children.push(...items.map((x) => x.make()));
    return node;
  };

  const top = folderNode("");
  return { top, unresolved: [...unresolved].sort(byName), notes: notes.length };
}

// ---- keeping the tree up to date ----

export interface SyncEntry {
  id: NodeId;
  /** Hash of the title and text last written to the node, or found there and kept. */
  hash: string;
  /** The links and footnotes the sync made on it, and a hash of what they were made from. */
  notes?: NodeId[];
  notesHash?: string;
}

/** What a sync remembers of the tree it wrote, by key ("" is the top). */
export interface SyncState {
  nodes: Record<string, SyncEntry>;
}

export interface SyncReport {
  added: number;
  changed: number;
  moved: number;
  removed: number;
  /** Nodes made in Explicata that went with a node removed from the vault. */
  removedOwn: number;
  /** Titles of nodes edited in Explicata whose text was kept (the vault's had not changed). */
  kept: string[];
  /** Titles of nodes edited in Explicata whose text was kept although the vault's changed too. */
  conflicts: string[];
}

export interface StructurePlan {
  ops: Op[];
  /** The key of each node the ops create, in order: the server's `created` lists their ids the same way. */
  creates: string[];
  report: SyncReport;
  /** Keys whose text was not written (kept or in conflict): their links are left as they are too. */
  skipped: Set<string>;
  /** The state once the ops are applied, given the ids the server created. */
  next(created: NodeId[]): SyncState;
}

const contentHash = (title: string, body: string) => digest(`${title}\u0000${body}`);

function walk(v: VNode, fn: (v: VNode) => void) {
  fn(v);
  for (const c of v.children) walk(c, fn);
}

/**
 * The ops that bring the tree up to date with the vault: one commit. The top is made the last
 * child of `under`; after that it stays wherever it is put.
 */
export function planStructure(snap: Snap, under: NodeId, top: VNode, state: SyncState, opts: { overwrite?: boolean } = {}): StructurePlan {
  const ops: Op[] = [];
  const creates: string[] = [];
  const report: SyncReport = { added: 0, changed: 0, moved: 0, removed: 0, removedOwn: 0, kept: [], conflicts: [] };
  const skipped = new Set<string>();
  const next: Record<string, SyncEntry> = {};
  const placed = new Set<NodeId>();
  const written = new Set<NodeId>(); // created or updated: blessed by the op itself
  const blessUp = new Set<NodeId>();
  const blessDown = new Set<NodeId>();

  // Children lists and parents as they will be after the ops so far, so each index is right when it is applied.
  const kids = new Map<NodeId, NodeId[]>();
  const parentNow = new Map<NodeId, NodeId>();
  const childrenOf = (p: NodeId) => {
    let c = kids.get(p);
    if (!c) kids.set(p, (c = p.startsWith("$") ? [] : [...snap.nodes[p].children]));
    return c;
  };
  const parentOf = (id: NodeId) => parentNow.get(id) ?? snap.nodes[id]?.parent ?? null;

  const existing = (key: string): NodeId | undefined => {
    const id = state.nodes[key]?.id;
    return id && snap.nodes[id]?.kind === "section" && id !== snap.root ? id : undefined;
  };

  const place = (v: VNode, parent: NodeId, prev: NodeId | null): NodeId => {
    const c = childrenOf(parent);
    const at = () => (prev ? c.indexOf(prev) + 1 : 0);
    let id = existing(v.key);
    const want = contentHash(v.title, v.body);
    if (!id) {
      id = `$${creates.length}` as NodeId;
      creates.push(v.key);
      // The top goes last among the sections of what it is under; anything else after its previous sibling.
      const index = v.key === "" && !prev ? c.length : at();
      c.splice(index, 0, id);
      ops.push({ op: "create", parent, index, kind: "section", title: v.title, body: v.body });
      report.added++;
      written.add(id);
      blessUp.add(parent);
      next[v.key] = { id, hash: want };
    } else {
      const from = parentOf(id)!;
      // The top stays wherever it has been put; everything under it follows the vault.
      if (v.key !== "") {
        const fc = childrenOf(from);
        const was = fc.indexOf(id);
        if (was >= 0) fc.splice(was, 1);
        const index = at();
        c.splice(index, 0, id);
        if (from !== parent || index !== was) {
          ops.push({ op: "move", id, parent, index });
          report.moved++;
          blessUp.add(from);
          blessUp.add(parent);
          parentNow.set(id, parent);
        }
      }
      const n = snap.nodes[id];
      const cur = contentHash(n.title, n.body);
      const last = state.nodes[v.key]?.hash;
      let hash = want;
      if (want !== cur) {
        if (cur === last || opts.overwrite) {
          ops.push({ op: "update", id, title: v.title, body: v.body });
          report.changed++;
          written.add(id);
          blessUp.add(parent);
        } else {
          hash = last ?? cur;
          skipped.add(v.key);
          (want === last ? report.kept : report.conflicts).push(v.title);
        }
      }
      next[v.key] = { ...state.nodes[v.key], id, hash };
    }
    placed.add(id);
    let p: NodeId | null = null;
    const mine: NodeId[] = [];
    for (const ch of v.children) mine.push((p = place(ch, id, p)));
    if (written.has(id)) for (const ch of mine) blessDown.add(ch);
    return id;
  };
  place(top, under, null);

  // What left the vault: deleted, but not a node whose ancestor is deleted with it.
  const wanted = new Set<string>();
  walk(top, (v) => wanted.add(v.key));
  const gone = new Set<NodeId>();
  for (const [key, e] of Object.entries(state.nodes)) {
    if (!wanted.has(key) && snap.nodes[e.id] && !placed.has(e.id) && e.id !== snap.root) gone.add(e.id);
  }
  const synced = new Set<NodeId>(Object.values(state.nodes).flatMap((e) => [e.id, ...(e.notes ?? [])]));
  const doomed = (id: NodeId) => {
    for (let x = parentOf(id); x; x = parentOf(x)) if (gone.has(x)) return true;
    return false;
  };
  const deleted = new Set<NodeId>();
  for (const id of gone) {
    if (doomed(id)) continue;
    ops.push({ op: "delete", id });
    const parent = parentOf(id);
    if (parent) blessUp.add(parent);
    const subtree = [id];
    for (let i = 0; i < subtree.length; i++) {
      deleted.add(subtree[i]);
      // Children moved out by the ops above are not deleted with it.
      subtree.push(...snap.nodes[subtree[i]].children.filter((c) => parentOf(c) === subtree[i]));
    }
  }
  for (const id of deleted) {
    if (gone.has(id)) report.removed++;
    else if (!synced.has(id) && snap.nodes[id].kind === "section") report.removedOwn++;
  }

  for (const id of blessUp) if (!written.has(id) && !deleted.has(id) && (id.startsWith("$") || snap.nodes[id])) ops.push({ op: "bless", id, dir: "up" });
  for (const id of blessDown) if (!written.has(id) && !deleted.has(id)) ops.push({ op: "bless", id, dir: "down" });

  return {
    ops,
    creates,
    report,
    skipped,
    next(created) {
      const nodes: Record<string, SyncEntry> = {};
      for (const [key, e] of Object.entries(next)) {
        const id = e.id.startsWith("$") ? created[Number(e.id.slice(1))] : e.id;
        if (id) nodes[key] = { ...e, id };
      }
      return { nodes };
    },
  };
}

/**
 * The ops that write the links and footnotes of every node whose text or links changed, once
 * planStructure's ops are applied (`snap` and `state` from after them): the ones made before on
 * such a node are deleted, and the new ones made. One commit. Returns the state with them recorded.
 */
export function planNotes(snap: Snap, top: VNode, state: SyncState, skipped: Set<string>): { ops: Op[]; nodes: number; next(created: NodeId[]): SyncState } {
  const ops: Op[] = [];
  let created = 0;
  let nodes = 0;
  const made = new Map<string, NodeId[]>(); // key → placeholders of its new top-level notes
  const hashes = new Map<string, string>();

  const target = (t: VTarget): Ref | null => {
    if (t.kind !== "key") return t;
    const id = state.nodes[t.key]?.id;
    return id && snap.nodes[id] ? nodeRef(snap, id) : null;
  };
  // Only the node a target names counts for whether links changed, not the titles on the way to it.
  const ident = (r: Ref) => (r.kind === "node" ? `n:${r.id}` : r.kind === "url" ? `u:${r.url}` : `w:${r.lang}:${r.title}`);

  walk(top, (v) => {
    const e = state.nodes[v.key];
    if (!e || skipped.has(v.key)) return;
    const n = snap.nodes[e.id];
    if (!n || n.body !== v.body) return;
    const links = v.links.map((l) => ({ range: l.range, ref: target(l.target) })).filter((l): l is { range: Range; ref: Ref } => !!l.ref);
    const notes = v.notes.map((x) => ({ range: x.range, body: x.body, links: x.links.map((l) => ({ range: l.range, ref: target(l.target) })).filter((l): l is { range: Range; ref: Ref } => !!l.ref) }));
    const said = (r: Range) => v.body.slice(r[0], r[1]);
    const hash = digest(
      JSON.stringify([
        links.map((l) => [l.range, said(l.range), ident(l.ref)]),
        notes.map((x) => [x.range, said(x.range), x.body, x.links.map((l) => [l.range, ident(l.ref)])]),
      ]),
    );
    const before = (e.notes ?? []).filter((id) => snap.nodes[id]?.parent === e.id);
    if (e.notesHash === hash && before.length === (e.notes ?? []).length) return;
    made.set(v.key, []);
    hashes.set(v.key, hash);
    if (!before.length && !links.length && !notes.length) return;
    nodes++;
    for (const id of before) ops.push({ op: "delete", id });
    const mine: NodeId[] = [];
    const create = (op: Op) => {
      ops.push(op);
      return `$${created++}` as NodeId;
    };
    for (const l of links) mine.push(create({ op: "create", parent: e.id, kind: "note", anchors: [l.range], ref: l.ref }));
    for (const x of notes) {
      const id = create({ op: "create", parent: e.id, kind: "note", anchors: [x.range], form: "note", lens: "source", body: x.body });
      mine.push(id);
      for (const l of x.links) create({ op: "create", parent: id, kind: "note", anchors: [l.range], ref: l.ref });
    }
    made.set(v.key, mine);
    hashes.set(v.key, hash);
  });

  return {
    ops,
    nodes,
    next(ids) {
      const out: Record<string, SyncEntry> = {};
      for (const [key, e] of Object.entries(state.nodes)) {
        const mine = made.get(key);
        out[key] = mine ? { ...e, notes: mine.map((p) => ids[Number(p.slice(1))]).filter(Boolean), notesHash: hashes.get(key) } : e;
      }
      return { nodes: out };
    },
  };
}
