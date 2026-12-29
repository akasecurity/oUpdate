// Runs the real command line with a stand-in `claude` that only records its pid and waits, sends it SIGINT, and says what was left.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 500 && !ok(); i++) await Bun.sleep(10);
  return ok();
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function interrupted(home: string, args: string[], presses: 1 | 2): Promise<{ code: number; readerAlive: boolean; left: string[] }> {
  const bin = join(home, "bin");
  const tmp = join(home, "tmp");
  const pidFile = join(home, "reader.pid");
  mkdirSync(bin);
  mkdirSync(tmp);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho $$ > '${pidFile}.new' && mv '${pidFile}.new' '${pidFile}'\nexec sleep 15\n`);
  chmodSync(join(bin, "claude"), 0o755);
  // Only the stand-in and the system's own folders are on PATH: a real `claude` is not found.
  const p = Bun.spawn([process.execPath, `${import.meta.dir}/../../src/cli.ts`, ...args], { env: { HOME: home, TMPDIR: tmp, PATH: `${bin}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe" });
  let said = "";
  const reading = (async () => {
    for await (const chunk of p.stdout) said += new TextDecoder().decode(chunk);
  })();
  if (!(await until(() => existsSync(pidFile)))) {
    p.kill("SIGKILL");
    await reading;
    throw new Error(`the reader never started: ${said}${await new Response(p.stderr).text()}`);
  }
  const reader = Number(readFileSync(pidFile, "utf8"));
  p.kill("SIGINT");
  if (presses === 2) {
    await until(() => said.includes("interrupted:"));
    p.kill("SIGINT");
  }
  const code = await p.exited;
  const readerAlive = !(await until(() => !alive(reader)));
  if (readerAlive) process.kill(reader, "SIGKILL");
  return { code, readerAlive, left: readdirSync(tmp).filter((n) => n.startsWith("oupdate-")) };
}
