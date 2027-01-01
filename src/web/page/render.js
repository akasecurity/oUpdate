// Draws view.js's result. Every value from the status goes in as a text node or an attribute value, never as markup:
// names, paths and reasons are not trusted.

const SVG = "http://www.w3.org/2000/svg";

export function render(doc, root, model) {
  /** An element with a class and children; a string child becomes text. */
  const el = (tag, cls, ...kids) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    node.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
    return node;
  };
  const icon = (cls, d) => {
    const svg = doc.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", cls);
    svg.setAttribute("aria-hidden", "true");
    const path = doc.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    svg.append(path);
    return svg;
  };
  const cross = () => icon("ic no", "M6 6l12 12M18 6L6 18");
  const tick = () => icon("ic ok", "M5 12.5l4.5 4.5L19 7.5");

  const software = () => {
    const sw = model.software;
    const label = (r) => [r.failed ? cross() : null, el("b", "", r.name), ` ${r.versions}`];
    const run = model.last.title === "Last night" ? "last night" : "at the last run";
    const note = (r) => (r.checked ? null : el("small", "", `Not checked ${run}`));
    const row = (r) => {
      const bar = el("i", "");
      bar.style.width = `${r.width}%`;
      // A short bar has its name beside it; fitBars moves one that does not fit.
      const inside = r.width > 40;
      const name = el("span", inside ? "lab" : "lab out", ...label(r), r.checked ? null : `, not checked ${run}`);
      if (inside) bar.append(name);
      const lane = el("div", r.checked ? "lane" : "lane old", bar, inside ? null : name);
      return el("li", "br", el("p", "pn", ...label(r), note(r)), lane, r.days === 0 ? el("p", "nu", "new today") : el("p", "nu", el("b", "", String(r.days)), r.days === 1 ? "day" : "days"));
    };
    const axis = el("div", "br axr", el("div", "ax", el("span", "", "4 weeks", el("i", "ago", " ago")), el("span", "", "3"), el("span", "", "2"), el("span", "", "1"), el("span", "", model.software.today)));
    return el(
      "section",
      "cell bh",
      el("div", "ch", icon("pc", "M3 4.5h18V16H3zM8.5 20h7M12 16v4"), el("span", "", el("b", "", model.computer), el("small", "", "This computer")), el("em", "", model.readAt)),
      el("h2", "", sw.headline),
      el("p", "lb", sw.lines.join(" ")),
      sw.rows.length ? el("ul", "bl", ...sw.rows.map(row)) : null,
      sw.rows.length ? axis : null,
      sw.more ? el("p", "cut", sw.more) : null,
    );
  };

  const fact = (title, text) => el("div", "fa", el("b", "", title), el("span", "", text));
  const held = () => [
    ...model.held.cards.map((h) =>
      el(
        "section",
        h.locked ? "cell hl" : "cell hl you",
        el("h3", "", "Held back"),
        el("h2", "", h.title),
        el("p", "lb", h.why === null ? "Why it is held is not recorded." : "oUpdate gives no advice. Why it held this:"),
        h.why === null ? null : el("p", "lb why", h.why),
        h.findings ? fact("What the review saw", h.findings) : null,
        fact("Can it be undone", h.undo),
        h.locked ? el("p", "lb", el("b", "", "A yes can't release it.")) : null,
      ),
    ),
    model.held.more ? el("section", "cell hl", el("p", "cut", model.held.more)) : null,
  ];

  const models = () => {
    const m = model.models;
    const segment = (s) => {
      const i = el("i", s.kind, el("span", "", s.label));
      i.style.flexGrow = String(s.bytes);
      i.setAttribute("title", s.label);
      return i;
    };
    const item = (r) =>
      el(
        "li",
        "mr",
        el("span", "mn", el("b", "", r.name), ...r.claims.map((c) => el("small", "who", c)), el("small", "", r.path)),
        el("span", "gb", r.size),
      );
    let bar = null;
    if (m.bar.length) {
      bar = el("div", "br2", ...m.bar.map(segment));
      // The same figures stand in the lists below.
      bar.setAttribute("aria-hidden", "true");
    }
    return el(
      "section",
      "cell md",
      el("h2", "", m.title),
      m.listed ? el("p", "cut", m.listed) : null,
      ...m.notes.map((n) => el("p", "cut", n)),
      bar,
      m.total ? el("p", "tot", m.total) : null,
      el("div", m.groups.length > 1 ? "mls" : "mls one", ...m.groups.map((g) => el("div", g.kind, el("h3", "", g.title), el("ul", "", ...g.rows.map(item))))),
    );
  };

  const last = () => {
    const l = model.last;
    return el(
      "section",
      "cell la",
      el("h3", "", l.title, l.times ? el("span", "", l.times) : null),
      el("h2", "", l.headline),
      ...l.notes.map((n) => el("p", "cut", n)),
      el(
        "ul",
        "",
        ...l.failed.map((f) => el("li", "", cross(), el("b", "", f.name, el("small", "", f.text)))),
        ...l.updated.map((name) => el("li", "", tick(), el("b", "", name))),
      ),
      l.more ? el("p", "cut", l.more) : null,
    );
  };

  root.replaceChildren(el("div", "main", software(), models()), el("div", "side", ...held().filter(Boolean), last()));
}

/** A name stands in its bar where it fits, else beside it; in the bar of the copies else not at all. */
export function fitBars(root) {
  for (const bar of root.querySelectorAll(".lane i")) {
    const label = bar.querySelector("span");
    if (label && label.scrollWidth > bar.clientWidth) {
      label.className = "lab out";
      bar.after(label);
    }
  }
  for (const label of root.querySelectorAll(".br2 span")) if (label.scrollWidth > label.clientWidth) label.remove();
}
