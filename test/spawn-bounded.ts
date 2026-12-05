// A child process run by a test, bounded: Bun.spawnSync blocks the event loop, so the runner's own test timeout cannot fire during it, and a
// child that hangs would stop the whole run. A child that is killed at its timeout throws here, so the test turns red and names the command.
export function spawnBounded(cmd: string[], opts: { cwd?: string; timeoutMs: number; stdout?: "pipe"; stderr?: "pipe" }) {
  const { timeoutMs, ...rest } = opts;
  const r = Bun.spawnSync(cmd, { ...rest, timeout: timeoutMs });
  if (r.exitedDueToTimeout || r.exitCode === null) throw new Error(`timed out after ${timeoutMs} ms: ${cmd.slice(0, 3).join(" ")}`);
  return r;
}
