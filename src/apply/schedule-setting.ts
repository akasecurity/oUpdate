// apply.schedule: the one daily time oUpdate's own LaunchDaemon runs at. `oupdate host --schedule` (src/host/schedule.ts) makes the host match it.

export interface ScheduleSetting {
  /** HH:MM, local time. */
  at: string;
  /** A second daily start, HH:MM; the job then passes --skip-if-ok-today, so it works only when today has no settled run. */
  again?: string;
  /** The plist's label and file name. */
  label: string;
  /** The account the job runs as; absent: the account that runs `oupdate host --schedule`. */
  user?: string;
}

export const DEFAULT_SCHEDULE_LABEL = "local.oupdate.apply";
// A letter or digit first: "." and ".." would make the job's root folder the folder above it.
export const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const KEYS = ["again", "at", "label", "user"];
const USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** The config's `schedule` object, validated; absent gives undefined (nothing is scheduled by oUpdate). */
export function parseSchedule(v: unknown, where: string): ScheduleSetting | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${where} must be an object`);
  const o = v as Record<string, unknown>;
  if (Object.hasOwn(o, "replaces")) throw new Error(`${where}.replaces is not in this version: turn the old job off by hand first (sudo launchctl disable system/<its label>, then sudo launchctl bootout system/<its label>; \`launchctl print-disabled system\` shows it as disabled) and remove the key`);
  for (const k of Object.keys(o)) if (!KEYS.includes(k)) throw new Error(`${where}: unknown key ${k}`);
  const text = (k: string): string | undefined => {
    if (o[k] === undefined) return undefined;
    if (typeof o[k] !== "string" || !o[k]) throw new Error(`${where}.${k} must be a non-empty string`);
    return o[k] as string;
  };
  const at = text("at");
  if (at === undefined) throw new Error(`${where}.at is required (HH:MM)`);
  const m = /^(\d\d):(\d\d)$/.exec(at);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`${where}.at takes HH:MM from 00:00 to 23:59, got ${JSON.stringify(at)}`);
  const again = text("again");
  if (again !== undefined) {
    const n = /^(\d\d):(\d\d)$/.exec(again);
    if (!n || Number(n[1]) > 23 || Number(n[2]) > 59) throw new Error(`${where}.again takes HH:MM from 00:00 to 23:59, got ${JSON.stringify(again)}`);
    if (again === at) throw new Error(`${where}.again must differ from ${where}.at`);
  }
  const label = text("label") ?? DEFAULT_SCHEDULE_LABEL;
  if (!LABEL_RE.test(label)) throw new Error(`${where}.label takes letters, digits, "." and "-" only, a letter or digit first (it becomes the plist's file name), got ${JSON.stringify(label)}`);
  const user = text("user");
  if (user !== undefined && !USER_RE.test(user)) throw new Error(`${where}.user must be one account name (letters, digits, ".", "_" and "-"), got ${JSON.stringify(user)}`);
  if (user === "root") throw new Error(`${where}.user cannot be root: the job runs oUpdate's code, and root never runs that`);
  return { at, ...(again !== undefined ? { again } : {}), label, ...(user !== undefined ? { user } : {}) };
}
