// The options and operands of the wrappers that run the word after them (timeout, nice, stdbuf, ionice, setsid, chrt, caffeinate, arch), one table read by every reader that steps past such a wrapper (the install closure and the shell reader, as src/sudo-opts.ts is for sudo): flag (no value), val (takes the next word), attached (value in the word), operands (words after the
// options: timeout's duration, chrt's priority). Anything else starting with a dash is an option the table does not know.
import { table } from "./table.ts";
export const WRAP_STEP: Record<string, WrapStep> = table<Record<string, WrapStep>>({
  timeout: { sf: "fpv", sv: "sk", lf: ["foreground", "preserve-status", "verbose"], lv: ["signal", "kill-after"], operands: 1 },
  nice: { flag: /^--?[0-9]+$/, sv: "n", lv: ["adjustment"], operands: 0 },
  stdbuf: { sv: "ioe", lv: ["input", "output", "error"], operands: 0 },
  ionice: { sf: "t", sv: "cn", lf: ["ignore"], lv: ["class", "classdata"], operands: 0 },
  setsid: { sf: "cfw", lf: ["ctty", "fork", "wait"], operands: 0 },
  chrt: { flag: /^(?:-b|-f|-i|-o|-r|-R|-d|-m|-v|--batch|--fifo|--idle|--other|--rr|--reset-on-fork|--deadline|--m(?:ax)|--verbose)$/, operands: 1, digits: true },
  caffeinate: { sf: "dimsu", sv: "tw", operands: 0 },
  arch: { flag: /^-(?:arm64|arm64e|x86_64|x86_64h|i386|32|64|c)$/, sv: "de", val: /^-arch$/, attached: /^-arch=.*$/, operands: 0 },
});
// flock FILE CMD: read by the sink reader only (flock is a launcher word of the stage reader, which walks it by its own rules, so it is not in WRAP_STEP). -c takes the command as a string, so no command word follows: it is no entry here, and an option the table does not know stops the step.
export const FLOCK_STEP: WrapStep = { sf: "sexuonF", sv: "wE", lf: ["shared", "exclusive", "unlock", "nonblock", "nb", "no-fork", "close", "verbose"], lv: ["timeout", "wait", "conflict-exit-code"], operands: 1 };
// How the table reads a wrapper's options: sf and sv are the short flags and the short value options (they cluster: `timeout -fs KILL`, `caffeinate -it 5`, with the value attached or the next word),
// lf and lv the long ones (a unique prefix is enough, `--fore`, and a value is `--name=v` or the next word), flag, val and attached the words that are matched whole.
// operands: the words after the options (timeout's duration, chrt's priority); digits: the operand is stepped only when it is all digits (util-linux chrt: -o, -b, -i and -d take none).
export interface WrapStep { sf?: string; sv?: string; lf?: string[]; lv?: string[]; flag?: RegExp; val?: RegExp; attached?: RegExp; operands: number; digits?: boolean }
// The index after a table wrapper's options and operands: the command word; undefined when the step must stop (an option the table does not know, an unresolved value or operand,
// nothing after them): the line is then read from the wrapper on, as before.
let wrapStepCalls = 0;
/** How many times a table wrapper was stepped (a count of work for the tests: a line of nested bodies grows it linearly, not exponentially). */
export function wrapStepCount(): number {
  return wrapStepCalls;
}
export function wrapStep(name: string, w: string[], from: number, lenient = false, table: WrapStep = WRAP_STEP[name]!): number | undefined {
  wrapStepCalls++;
  const t = table;
  const open = (x: string): boolean => /[$`\u0005]/.test(x);
  let i = from;
  while (i < w.length && w[i]!.startsWith("-") && w[i] !== "--") {
    const o = w[i]!;
    if (t.flag?.test(o)) i++;
    else if (t.val?.test(o)) {
      if (i + 1 >= w.length || open(w[i + 1]!)) return undefined;
      i += 2;
    } else if (t.attached?.test(o)) i++;
    else if (o.startsWith("--")) {
      const eq = o.indexOf("=");
      const key = o.slice(2, eq < 0 ? undefined : eq);
      const hits = [...(t.lf ?? []).map((n) => [n, false] as const), ...(t.lv ?? []).map((n) => [n, true] as const)].filter(([n]) => key !== "" && n.startsWith(key));
      if (hits.length !== 1 || (!hits[0]![1] && eq >= 0)) {
        if (!lenient) return undefined;
        i++;
        continue;
      }
      if (!hits[0]![1]) {
        i++;
      } else if (eq >= 0) i++;
      else {
        if (i + 1 >= w.length || open(w[i + 1]!)) return undefined;
        i += 2;
      }
    } else if (/^-[A-Za-z0-9]+$/.test(o) && (t.sf !== undefined || t.sv !== undefined)) {
      let next = 1;
      for (let k = 1; k < o.length; k++) {
        const c = o[k]!;
        if (t.sf?.includes(c)) continue;
        if (!t.sv?.includes(c)) return undefined;
        if (k + 1 < o.length) break; // the rest of the word is its value
        if (i + 1 >= w.length || open(w[i + 1]!)) return undefined;
        next = 2;
      }
      i += next;
    } else if (lenient) i++;
    else return undefined;
  }
  if (w[i] === "--") i++;
  for (let k = 0; k < t.operands; k++, i++) {
    if (i >= w.length || open(w[i]!)) return undefined;
    if (t.digits && !/^[0-9]+$/.test(w[i]!)) break;
  }
  return i < w.length ? i : undefined;
}
