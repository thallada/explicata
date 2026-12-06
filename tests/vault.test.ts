/** An Obsidian vault as a tree of the library, and syncs that keep it up to date (src/core/vault.ts). */
import { describe, expect, it } from "vitest";
import { Doc, isStale, notesOf, sections, type NodeId, type Snap } from "../src/core/model";
import { inline, planNotes, planStructure, readVault, type SyncReport, type SyncState, type VaultFile, type VNode } from "../src/core/vault";

const note = (title: string, body: string, meta = "status: draft\nconfidence: high") => `---\ntitle: ${title}\n${meta}\n---\n# ${title}\n\n${body}\n`;

const VAULT: Record<string, string> = {
  "Bunker.md": "The goals: last for generations.",
  "00 Home.md": note("Home", "Start at [[Heating MOC|Heating]] or [[Masonry Heaters#Sizing]]."),
  "04 Heating/Heating MOC.md": note("Heating MOC", "## Summary\nSpace heating.\n\n## Reading order\n1. [[Wood Stoves]]: start here.\n2. [[Masonry Heaters]]: then this.\n"),
  "04 Heating/Masonry Heaters.md": note(
    "Masonry Heaters",
    "## Summary\nA **massive** stove that stores heat.[^1]\n\n## Sizing\n| Size | Heat | Cost |\n|---|---|---|\n| Small | 15,000 BTU | $12k |\n\n## Related\n- [[Wood Stoves]]\n  - nested [link](https://example.org/a_b) and https://en.wikipedia.org/wiki/Masonry_heater.\n- [[Nowhere Note]]\n\n[^1]: See https://mha-net.org/ for builders.",
    "aliases:\n  - Kachelofen\nstatus: draft\nconfidence: high",
  ),
  "04 Heating/Wood Stoves.md": note("Wood Stoves", "Certified stoves burn clean. See [[Kachelofen]]."),
  "_meta/Conventions.md": note("Conventions", "How notes are written.\n\n```yaml\n---\ntitle: x\n```"),
};
const files = (v: Record<string, string>): VaultFile[] => Object.entries(v).map(([path, text]) => ({ path, text }));

const find = (v: VNode, title: string): VNode => {
  const stack = [v];
  for (let x; (x = stack.pop()); ) {
    if (x.title === title) return x;
    stack.push(...x.children);
  }
  throw new Error(`no ${title}`);
};
const said = (v: VNode) => v.links.map((l) => [v.body.slice(...l.range), l.target.kind === "key" ? l.target.key : l.target]);

describe("reading a vault", () => {
  const { top, unresolved, notes } = readVault(files(VAULT), "Bunker");

  it("makes the vault one tree: the note named as the vault is the top's text, a folder's map of content is the folder's", () => {
    expect(notes).toBe(6);
    expect(top.title).toBe("Bunker");
    expect(top.body).toBe("The goals: last for generations.");
    expect(top.children.map((c) => c.title)).toEqual(["Home", "Heating", "Meta"]);
    const heating = top.children[1];
    expect(heating.key).toBe("04 Heating/");
    expect(heating.body).toBe("Space heating.\n\n*draft · confidence high*");
    // The map's sections first, then its notes as it first mentions them.
    expect(heating.children.map((c) => c.title)).toEqual(["Reading order", "Wood Stoves", "Masonry Heaters"]);
  });

  it("links wikilinks by name, alias and heading, and leaves a missing note as its words", () => {
    const home = find(top, "Home");
    expect(said(home)).toEqual([
      ["Heating", "04 Heating/"],
      ["Masonry Heaters › Sizing", "Masonry Heaters.md#Sizing"],
    ]);
    expect(said(find(top, "Wood Stoves"))).toEqual([["Kachelofen", "Masonry Heaters.md"]]);
    expect(unresolved).toEqual(["Nowhere Note"]);
    expect(find(top, "Related").body).toContain("• Nowhere Note");
  });

  it("writes the Summary as the note's text, bold as emphasis, footnotes as notes with their own links", () => {
    const m = find(top, "Masonry Heaters");
    expect(m.body).toBe("A *massive* stove that stores heat.[1]\n\n*draft · confidence high*");
    expect(m.notes).toHaveLength(1);
    expect(m.body.slice(...m.notes[0].range)).toBe("[1]");
    expect(m.notes[0].body).toBe("See https://mha-net.org/ for builders.");
    expect(m.notes[0].links.map((l) => [m.notes[0].body.slice(...l.range), l.target])).toEqual([["https://mha-net.org/", { kind: "url", url: "https://mha-net.org/" }]]);
  });

  it("makes table rows and list items paragraphs, and links addresses (Wikipedia's to the article)", () => {
    expect(find(top, "Sizing").body).toBe("*Small* · Heat: 15,000 BTU · Cost: $12k");
    const related = find(top, "Related");
    expect(related.body.split("\n\n")).toEqual(["• Wood Stoves", "◦ nested link and https://en.wikipedia.org/wiki/Masonry_heater.", "• Nowhere Note"]);
    expect(said(related)).toEqual([
      ["Wood Stoves", "Wood Stoves.md"],
      ["link", { kind: "url", url: "https://example.org/a_b" }],
      ["https://en.wikipedia.org/wiki/Masonry_heater", { kind: "wiki", title: "Masonry heater", lang: "en" }],
    ]);
  });

  it("keeps code as code, a line to a paragraph", () => {
    expect(find(top, "Meta").children[0].body).toBe("How notes are written.\n\n`---`\n\n`title: x`\n\n*draft · confidence high*");
  });

  it("reads inline markup without touching addresses or code", () => {
    const r = inline("**a** _b_ `c_d_` [x](https://e.org/f_g_h) ~~old~~ <br> [^n]", () => null);
    expect(r.text).toBe("*a* *b* `c_d_` x old   [n]");
    expect(r.links[0].target).toEqual({ kind: "url", url: "https://e.org/f_g_h" });
    expect(r.footnotes).toEqual([{ range: [r.text.length - 3, r.text.length], id: "n" }]);
  });
});

/** A sync as scripts/vault.ts does it, applying the ops to the doc as the server would. */
function sync(doc: Doc, vault: Record<string, string>, state: SyncState, opts: { overwrite?: boolean } = {}): { state: SyncState; report: SyncReport; ops: number } {
  const { top } = readVault(files(vault), "Bunker");
  const s1 = planStructure(doc.snap(), doc.snap().root, top, state, opts);
  const created = s1.ops.length ? doc.as("vault", () => doc.apply(s1.ops, "sync", { actor: "human" })).created : [];
  const mid = s1.next(created);
  const s2 = planNotes(doc.snap(), top, mid, s1.skipped);
  const made = s2.ops.length ? doc.as("vault", () => doc.apply(s2.ops, "links", { actor: "human" })).created : [];
  return { state: s2.next(made), report: s1.report, ops: s1.ops.length + s2.ops.length };
}

const byTitle = (snap: Snap, title: string): NodeId => {
  const hit = Object.values(snap.nodes).filter((n) => n.title === title && n.kind === "section");
  if (hit.length !== 1) throw new Error(`${hit.length} nodes titled ${title}`);
  return hit[0].id;
};
const linkTargets = (snap: Snap, id: NodeId) => notesOf(snap, id).map((c) => snap.nodes[c]).filter((n) => n.ref && !n.body).map((n) => [n.anchors[0].text, n.ref!.kind === "node" ? snap.nodes[n.ref!.id!].title : n.ref!.kind]);

describe("syncing a vault", () => {
  it("writes the tree under the library root, links pointing at the notes' nodes, nothing stale", () => {
    const doc = Doc.library("t");
    const { state } = sync(doc, VAULT, { nodes: {} });
    const snap = doc.snap();
    const top = state.nodes[""].id;
    expect(snap.nodes[top].parent).toBe(snap.root);
    expect(sections(snap, top).map((c) => snap.nodes[c].title)).toEqual(["Home", "Heating", "Meta"]);
    expect(linkTargets(snap, byTitle(snap, "Home"))).toEqual([
      ["Heating", "Heating"],
      ["Masonry Heaters › Sizing", "Sizing"],
    ]);
    const m = byTitle(snap, "Masonry Heaters");
    const fn = notesOf(snap, m).map((c) => snap.nodes[c]);
    expect(fn).toHaveLength(1);
    expect(fn[0]).toMatchObject({ form: "note", lens: "source", body: "See https://mha-net.org/ for builders." });
    expect(linkTargets(snap, fn[0].id)).toEqual([["https://mha-net.org/", "url"]]);
    expect(Object.keys(snap.nodes).filter((id) => isStale(snap, id as NodeId))).toEqual([]);
  });

  it("changes nothing the second time", () => {
    const doc = Doc.library("t");
    const first = sync(doc, VAULT, { nodes: {} });
    const again = sync(doc, VAULT, first.state);
    expect(again.ops).toBe(0);
    expect(again.state).toEqual(first.state);
  });

  it("updates a changed note in place, keeping its id and a note made on it in Explicata", () => {
    const doc = Doc.library("t");
    const { state } = sync(doc, VAULT, { nodes: {} });
    const wood = byTitle(doc.snap(), "Wood Stoves");
    doc.apply([{ op: "create", parent: wood, kind: "note", quote: "burn clean", form: "note", body: "My own remark." }], "remark");
    const changed = { ...VAULT, "04 Heating/Wood Stoves.md": VAULT["04 Heating/Wood Stoves.md"].replace("Certified stoves", "EPA-certified stoves") };
    const r = sync(doc, changed, state);
    expect(r.report).toMatchObject({ added: 0, changed: 1, moved: 0, removed: 0 });
    const snap = doc.snap();
    expect(byTitle(snap, "Wood Stoves")).toBe(wood);
    expect(snap.nodes[wood].body).toContain("EPA-certified stoves");
    const mine = notesOf(snap, wood).map((c) => snap.nodes[c]).find((n) => n.body === "My own remark.")!;
    expect(mine.anchors[0].text).toBe("burn clean");
    expect(linkTargets(snap, wood)).toEqual([["Kachelofen", "Masonry Heaters"]]);
    expect(Object.keys(snap.nodes).filter((id) => isStale(snap, id as NodeId) && snap.nodes[id as NodeId].kind === "section")).toEqual([]);
  });

  it("adds, moves and removes notes as the vault does, a moved note keeping its node", () => {
    const doc = Doc.library("t");
    const { state } = sync(doc, VAULT, { nodes: {} });
    const masonry = byTitle(doc.snap(), "Masonry Heaters");
    const [mine] = doc.apply([{ op: "create", parent: masonry, title: "My thoughts", body: "Worth it." }], "mine").created;
    const v = { ...VAULT };
    v["_meta/Masonry Heaters.md"] = v["04 Heating/Masonry Heaters.md"];
    delete v["04 Heating/Masonry Heaters.md"];
    delete v["04 Heating/Wood Stoves.md"];
    v["04 Heating/Pellet Stoves.md"] = note("Pellet Stoves", "Need power.");
    const r = sync(doc, v, state);
    expect(r.report).toMatchObject({ added: 1, moved: 1, removed: 1, removedOwn: 0 });
    const snap = doc.snap();
    expect(sections(snap, byTitle(snap, "Heating")).map((c) => snap.nodes[c].title)).toEqual(["Reading order", "Pellet Stoves"]);
    // Moved, not made again: the same node, with the section made under it in Explicata.
    expect(sections(snap, byTitle(snap, "Meta")).map((c) => snap.nodes[c].title)).toEqual(["Conventions", "Masonry Heaters"]);
    expect(byTitle(snap, "Masonry Heaters")).toBe(masonry);
    expect(sections(snap, masonry).map((c) => snap.nodes[c].title)).toEqual(["Sizing", "Related", "My thoughts"]);
    expect(snap.nodes[mine].parent).toBe(masonry);
    // Home's link to Masonry Heaters › Sizing follows it to its new place.
    expect(linkTargets(snap, byTitle(snap, "Home"))).toEqual([
      ["Heating", "Heating"],
      ["Masonry Heaters › Sizing", "Sizing"],
    ]);
  });

  it("keeps a section made in Explicata after the vault's, across syncs and reorders", () => {
    const doc = Doc.library("t");
    let { state } = sync(doc, VAULT, { nodes: {} });
    const heating = byTitle(doc.snap(), "Heating");
    const [mine] = doc.apply([{ op: "create", parent: heating, index: 0, title: "My plan", body: "Masonry first." }], "mine").created;
    const v = { ...VAULT, "04 Heating/Heating MOC.md": VAULT["04 Heating/Heating MOC.md"].replace("1. [[Wood Stoves]]", "0. [[Masonry Heaters]]\n1. [[Wood Stoves]]") };
    ({ state } = sync(doc, v, state));
    const snap = doc.snap();
    expect(sections(snap, heating).map((c) => snap.nodes[c].title)).toEqual(["Reading order", "Masonry Heaters", "Wood Stoves", "My plan"]);
    expect(snap.nodes[mine].body).toBe("Masonry first.");
  });

  it("never writes over text edited in Explicata, unless asked", () => {
    const doc = Doc.library("t");
    let { state } = sync(doc, VAULT, { nodes: {} });
    const wood = byTitle(doc.snap(), "Wood Stoves");
    doc.apply([{ op: "update", id: wood, body: "My rewrite." }], "edit");
    // The vault has not changed: the edit is kept.
    let r = sync(doc, VAULT, state);
    expect(r.report.kept).toEqual(["Wood Stoves"]);
    expect(doc.snap().nodes[wood].body).toBe("My rewrite.");
    state = r.state;
    // Both changed: kept, and reported.
    const v = { ...VAULT, "04 Heating/Wood Stoves.md": VAULT["04 Heating/Wood Stoves.md"].replace("burn clean", "burn very clean") };
    r = sync(doc, v, state);
    expect(r.report.conflicts).toEqual(["Wood Stoves"]);
    expect(doc.snap().nodes[wood].body).toBe("My rewrite.");
    // Asked to: the vault's text, and its links again.
    r = sync(doc, v, r.state, { overwrite: true });
    expect(r.report.changed).toBe(1);
    expect(doc.snap().nodes[wood].body).toContain("burn very clean");
    expect(linkTargets(doc.snap(), wood)).toEqual([["Kachelofen", "Masonry Heaters"]]);
  });

  it("makes the tree again if it was deleted in Explicata", () => {
    const doc = Doc.library("t");
    const { state } = sync(doc, VAULT, { nodes: {} });
    doc.apply([{ op: "delete", id: state.nodes[""].id }], "gone");
    const r = sync(doc, VAULT, state);
    expect(r.report.added).toBe(Object.keys(state.nodes).length);
    expect(sections(doc.snap(), r.state.nodes[""].id)).toHaveLength(3);
  });
});
