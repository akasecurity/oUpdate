// URL credential scrub for text that reaches a log or a stop detail. Shared: the reviewer adapter and the apply run both use it.

// Config-derived text that leaves this adapter (the reason in a thrown error, ready()'s diagnostic) is kept in a budget
// stop's detail, the results store and logs, so a base URL's credentials must not reach it. Never applied to a model's
// answer: that is the model reading package content, and rewriting it could change its verdict line.
// A base is shown by shownBase, which never prints a base it cannot rebuild. Header values are never quoted. Each other
// piece of text (one base's reason) is scrubbed on its own, never the joined message, so an @ in one entry cannot reach
// into the next: token by token (split on whitespace), in each authority (from :// to the next / or the token's end, a ? or
// # in a password included) everything up to its last @ first, then from the token's first scheme:// the query and fragment
// to the token's end. Linear. The reviewer's name is plain by construction (the spec refuses one that is not).
// Known limits: in free text a URL with a space in it is not read as one URL, a "/" inside a userinfo ends the authority
// early, and a URL with no path whose query holds an @ (http://h?k=a@b) loses its host instead (shown as http://b). Only
// shownBase protects bases (and checkBaseUrl refuses an ambiguous one at config time); Bun's fetch errors do not quote URLs,
// so what is left for scrub is our own text.
export function scrub(s: string): string {
  return s.split(/(\s+)/).map(scrubToken).join("");
}
function scrubToken(t: string): string {
  let i = t.indexOf("://");
  if (i < 0) return t;
  const first = i;
  let out = "";
  let from = 0;
  while (i >= 0) {
    const start = i + 3;
    let end = start;
    let at = -1;
    for (; end < t.length && t[end] !== "/"; end++) if (t[end] === "@") at = end;
    out += t.slice(from, start);
    from = at >= 0 ? at + 1 : start;
    // From the stop: when it is the first / of the next scheme's ://, that :// starts one character before it.
    i = t.indexOf("://", Math.max(end - 1, start));
  }
  // The text before the first :// is unchanged, so `first` still points at it.
  const done = out + t.slice(from);
  const q = done.slice(first).search(/[?#]/);
  return q >= 0 ? done.slice(0, first + q) : done;
}
