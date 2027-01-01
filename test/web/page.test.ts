// OUP-914: what the page says (web/page/view.js) and that it draws it as text (web/page/render.js). Example data only.
import { describe, expect, test } from "bun:test";
import { render } from "../../src/web/page/render.js";
import { size, view } from "../../src/web/page/view.js";

const NOW = new Date(2026, 9, 22, 8, 10);
const iso = (h: number, m = 0, day = 22) => new Date(2026, 9, day, h, m).toISOString();
const claim = { kind: "served", by: "model server", why: "loaded at start", until: "2027-01-12" };
const entry = (id: string, o: Record<string, unknown> = {}) => ({ id, bytes: 4e9, sharedBytes: 0, modified: null, source: null, claims: [] as unknown[], unclaimed: true, removable: true, ...o });
const models = (entries: unknown[], o: Record<string, unknown> = {}) => ({ state: "listed", readAt: iso(2), roots: [{ path: "/srv/models", state: "read" }], claimSources: [{ kind: "served", state: "read", path: null }], entries, left: 0, clonesDetected: false, ...o });
const RUN = { started: iso(2), ended: iso(2, 14), rc: 1, ok: false, settled: true, appVersion: "0.0.0", upgraded: ["jq"], failed: ["node", "git"] };
const status = (o: Record<string, unknown> = {}) => ({
  format: "oupdate.status",
  version: 1,
  generatedAt: iso(8, 10),
  computer: "example",
  now: "idle",
  disk: { totalBytes: 494e9, freeBytes: 3.99e9 },
  nextRun: null,
  lastRun: RUN,
  failed: [{ name: "node", text: "No space left on device" }, { name: "git", text: null }],
  held: [] as unknown[],
  behind: [{ name: "node", days: 21, checked: true, from: "24.9", to: "24.12" }, { name: "git", days: 56, checked: false, from: null, to: "2.52" }],
  models: models([]),
  left: { held: 0, behind: 0, failed: 0, upgraded: 0 },
  ...o,
});
const v = (o: Record<string, unknown> = {}) => view(status(o), NOW)!;

describe("behind, disk and last night", () => {
  test("all behind failed, days and bar widths, free space rounded down", () => {
    const s = v().software;
    expect(s.headline).toBe("Two could not update");
    expect(s.rows.map((r) => [r.width, r.days, r.versions, r.failed])).toEqual([[75, 21, "24.9 to 24.12", true], [100, 56, "to 2.52", true]]);
    expect(s.lines[0]).toBe("3.9 of 494 GB of the disk are free.");
  });
  test("one that did not fail, or one cut from the list, is only behind", () => {
    expect(v({ lastRun: { ...RUN, failed: ["node"] } }).software.headline).toBe("Two are behind");
    const cut = v({ left: { held: 0, behind: 3, failed: 0, upgraded: 0 } }).software;
    expect(cut.headline).toBe("Five are behind");
    expect(cut.more).toBe("3 more behind are not listed. The list is not complete.");
  });
  test("up to date only with nothing held or failed; no reading is not known", () => {
    const fine = { behind: [], failed: [], lastRun: { ...RUN, rc: 0, ok: true, failed: [] } };
    expect(v(fine).software.headline).toBe("Everything is up to date");
    expect(v({ ...fine, held: [{ name: "a", from: null, to: null, reason: null }] }).software.headline).toBe("Nothing is listed as behind");
    expect(v({ behind: null }).software.headline).toBe("What is behind is not known");
  });
  test("a failure without a line says so", () => {
    const l = v().last;
    expect([l.title, l.headline]).toEqual(["Last night", "2 failed, 1 updated"]);
    expect(l.failed.map((f) => f.text)).toEqual(["No space left on device", "Why it failed is not recorded"]);
  });
  test("an old run is not last night, and a run that ended badly says so", () => {
    const l = v({ failed: [], lastRun: { ...RUN, started: iso(2, 0, 20), ended: iso(2, 14, 20), failed: [] } }).last;
    expect(l.title).toBe("Last run");
    expect(l.notes).toEqual(["The run did not end well (exit code 1)."]);
  });
  test("held: why, what the review saw, undo and whether a yes can release it", () => {
    const h = v({
      held: [
        { name: "openssh", from: "9.9", to: "10.2", reason: { code: "held", text: "new main version" }, findings: null, undo: null, canAllow: null },
        { name: "tool", from: "3.1", to: "3.2", reason: null, findings: "downloads another program", undo: "no", canAllow: false },
      ],
    }).held.cards;
    expect(h[0]).toEqual({ title: "openssh 9.9 to 10.2", why: "new main version", findings: null, undo: "Not known", locked: false });
    expect(h[1]).toEqual({ title: "tool 3.1 to 3.2", why: null, findings: "downloads another program", undo: "No", locked: true });
  });
  test("another format or version is not read", () => {
    expect(view(status({ version: 2 }), NOW)).toBeNull();
    expect(view({ version: 1 }, NOW)).toBeNull();
  });
});

describe("model copies", () => {
  const listed = (entries: unknown[], o: Record<string, unknown> = {}) => v({ models: models(entries, o) }).models;
  test("nobody claims only when unclaimed is exactly true and there is no claim", () => {
    const m = listed([entry("/m/free"), entry("/m/null", { unclaimed: null }), entry("/m/false", { unclaimed: false }), entry("/m/text", { unclaimed: "true" }), entry("/m/held", { claims: [claim] })]);
    expect(m.groups.map((g) => [g.title, g.rows.map((r) => r.name)])).toEqual([["Nobody claims", ["free"]], ["Not known", ["null", "false", "text"]], ["Claimed", ["held"]]]);
    expect(m.groups[2]!.rows[0]!.claims).toEqual(["model server: loaded at start, until 2027-01-12"]);
    expect(m.title).toBe("At least 4 GB of model copies that nobody claims");
    expect(v({ models: models([entry("/m/held", { claims: [claim] })]) }).software.lines).not.toContain("Model copies below can make room.");
  });
  test("a complete list gives the sum as it is", () => {
    const m = listed([entry("/m/a", { bytes: 41e9 }), entry("/m/b", { bytes: 19e9 })]);
    expect([m.title, m.total, m.notes]).toEqual(["60 GB of model copies that nobody claims", "60 GB of copies", []]);
  });
  test("a cut or partial list says it is not complete", () => {
    const cut = listed([entry("/m/a")], { left: 7 });
    expect(cut.title).toStartWith("At least ");
    expect(cut.notes).toEqual(["7 more are not listed. The list is not complete."]);
    expect(listed([], { state: "partial" }).title).toBe("Not known which model copies are in use");
    expect(listed([], { roots: [{ path: "/x", state: "unreadable" }] }).notes[0]).toStartWith("The list is not complete");
  });
  test("an unreadable claim list, and all claimed", () => {
    const one = [entry("/m/a", { claims: [claim], unclaimed: false })];
    const m = listed(one, { claimSources: [{ kind: null, state: "unreadable", path: "/c" }] });
    expect(m.title).toBe("Not known which model copies are in use");
    expect(m.notes).toEqual(["One of the lists of what is in use could not be read."]);
    expect(listed(one).title).toBe("Every model copy is claimed");
  });
  test("sizes", () => {
    expect([size(4e9), size(4.25e9), size(41.4e9), size(5e8), size(null)]).toEqual(["4 GB", "4.3 GB", "41 GB", "500 MB", "size not known"]);
  });
});

describe("old readings are not told as now", () => {
  const two = [entry("/m/free", { bytes: 41e9 }), entry("/m/held", { claims: [claim], unclaimed: false })];
  const old = (day: number, o: Record<string, unknown> = {}) => models(two, { readAt: iso(2, 0, day), ...o });

  test("the header is dated by the last run, not by a renewed generatedAt", () => {
    const page = v({ generatedAt: iso(8, 10), lastRun: { ...RUN, started: iso(2, 0, 20), ended: iso(2, 14, 20) } });
    expect(page.readAt).toMatch(/^As of Oct 20, 2:14\sAM$/);
    expect(v({ lastRun: null }).readAt).toBe("No run has finished yet");
  });
  test("a current listing says when, and nobody claims", () => {
    const m = v({ models: old(22) }).models;
    expect(m.listed).toMatch(/^Listed Oct 22, 2:00\sAM\.$/);
    expect(m.title).toBe("41 GB of model copies that nobody claims");
  });
  test("a listing over 24 hours old, or from before the last run, says what was", () => {
    for (const [listing, run] of [[old(20), { ...RUN, started: iso(2, 0, 20), ended: iso(2, 14, 20) }], [old(22, { readAt: iso(1) }), RUN]] as const) {
      const page = v({ models: listing, lastRun: run });
      expect(page.models.title).toMatch(/^41 GB of model copies was unclaimed when listed Oct 2[02]$/);
      expect(page.models.listed).toEndWith("This listing is old.");
      expect(page.models.groups.map((g) => g.title)).toEqual([expect.stringMatching(/^Was unclaimed when listed Oct/), "Was claimed"]);
      expect(JSON.stringify(page)).not.toMatch(/nobody claims/i);
      expect(page.software.lines).not.toContain("Model copies below can make room.");
    }
  });
  test("an undated listing is old", () => {
    const m = v({ models: old(22, { readAt: null }) }).models;
    expect([m.title, m.listed]).toEqual(["41 GB of model copies was unclaimed when last listed", "When this was listed is not known."]);
  });
  test("up to date needs a current reading", () => {
    const fine = { behind: [], failed: [], lastRun: { ...RUN, rc: 0, ok: true, failed: [] } };
    const stale = { ...fine, lastRun: { ...fine.lastRun, started: iso(2, 0, 20), ended: iso(2, 14, 20) } };
    expect(v(stale).software.headline).toBe("Nothing was behind at the last run");
    expect(v({ ...fine, now: "running" }).software.headline).toBe("Nothing was behind at the last run");
  });
  test("an old reading is told in the past, with its own date on the bars and no passed next run", () => {
    const s = v({ lastRun: { ...RUN, started: iso(2, 0, 20), ended: iso(2, 14, 20), failed: [] }, nextRun: iso(2, 0, 21) }).software;
    expect([s.headline, s.lines, s.today]).toEqual(["Two were behind", ["3.9 of 494 GB of the disk were free."], "Oct 20"]);
    expect(v().software.today).toBe("Today");
  });
  test("the listing's time is drawn", () => {
    const root = new El("main");
    render(doc, root, v({ models: old(22) }));
    expect(root.text()).toContain("Listed Oct 22");
  });
});

describe("what the design read asked for", () => {
  const behind = (from: string, to: string) => v({ behind: [{ name: "x", days: 0, checked: true, from, to }] }).software.rows[0]!.versions;
  test("a build hash after a comma is not shown", () => {
    expect(behind("1.2,aaaa", "1.3,bbbb")).toBe("1.2 to 1.3");
    expect(behind("1.3,aaaa", "1.3,bbbb")).toBe("1.3, a newer build");
  });
  test("of several installed versions only the newest is shown", () => {
    expect(behind("1.9.0, 1.10.1, 1.2.4", "1.11.0")).toBe("1.10.1 to 1.11.0");
  });
  test("a short run in the morning is one time and the last run, not last night", () => {
    const at = iso(7);
    const l = v({ lastRun: { ...RUN, started: at, ended: at } }).last;
    expect(l.title).toBe("Last run");
    expect(l.times).toMatch(/^7:00\sAM$/);
    expect(v().readAt).toMatch(/^As of 2:14\sAM$/);
  });
  test("an unknown disk is said only where model folders are set up", () => {
    const line = "Free disk space is not known.";
    expect(v({ disk: null, models: models([], { state: "not-configured" }) }).software.lines).not.toContain(line);
    expect(v({ disk: null }).software.lines).toContain(line);
  });
  test("a row not checked names the same run as the card", () => {
    const text = (at: string) => {
      const root = new El("main");
      render(doc, root, v({ lastRun: { ...RUN, started: at, ended: at }, behind: [{ name: "x", days: 3, checked: false, from: "1", to: "2" }] }));
      return root.text();
    };
    expect(text(iso(2))).toContain("Not checked last night");
    expect(text(iso(7))).toContain("Not checked at the last run");
    expect(text(iso(7))).not.toContain("last night");
  });
  test("a row of today says so, and the wide axis says ago", () => {
    const root = new El("main");
    render(doc, root, v({ behind: [{ name: "x", days: 0, checked: true, from: "1", to: "2" }] }));
    expect(root.all().filter((n) => n.className === "nu").map((n) => n.text())).toEqual(["new today"]);
    expect(root.all().filter((n) => n.className === "ago").map((n) => n.text())).toEqual([" ago"]);
  });
});

/** Just enough of a DOM: elements keep their children; writing markup is an error. */
class El {
  children: (El | string)[] = [];
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  className = "";
  constructor(readonly tag: string) {}
  append(...kids: (El | string)[]) {
    this.children.push(...kids);
  }
  replaceChildren(...kids: (El | string)[]) {
    this.children = kids;
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  set innerHTML(_: string) {
    throw new Error("markup written");
  }
  set outerHTML(_: string) {
    throw new Error("markup written");
  }
  insertAdjacentHTML() {
    throw new Error("markup written");
  }
  all(): El[] {
    return [this, ...this.children.flatMap((c) => (typeof c === "string" ? [] : c.all()))];
  }
  text(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.text())).join("|");
  }
}
const doc = { createElement: (tag: string) => new El(tag), createElementNS: (_: string, tag: string) => new El(tag) };

describe("drawing", () => {
  const bad = "<img src=x onerror=alert(1)>";
  const draw = () => {
    const root = new El("main");
    render(doc, root, v({
      computer: bad,
      held: [{ name: bad, from: "1", to: "2", reason: { text: `${bad} reason` }, findings: `${bad} saw`, undo: "yes", canAllow: true }],
      models: models([entry(`/m/${bad}`, { claims: [{ ...claim, by: bad }], unclaimed: false })]),
      failed: [{ name: bad, text: `${bad} failed` }],
    }));
    return root;
  };
  test("a reading dated ahead of the clock is not current", () => {
    const page = view(status({ models: models([entry("/m/a")], { readAt: iso(2, 0, 30) }) }), NOW)!;
    expect(page.models.listed).toEndWith("This listing is old.");
  });
  test("names, paths and reasons are text, never markup or elements", () => {
    const root = draw();
    for (const part of [`${bad} reason`, `${bad} saw`, `/m/${bad}`, `${bad} failed`]) expect(root.text()).toContain(part);
    expect(root.all().map((n) => n.tag)).not.toContain("img");
  });
  test("read only: nothing to press or tick", () => {
    const tags = draw().all().map((n) => n.tag);
    for (const tag of ["button", "input", "a", "form", "select"]) expect(tags).not.toContain(tag);
  });
  test("a bar is as wide as its days", () => {
    expect(draw().all().filter((n) => n.tag === "i" && n.style.width).map((n) => n.style.width)).toEqual(["75%", "100%"]);
  });
});
