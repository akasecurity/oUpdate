// Whether SIGHUP was ignored when this process started (`nohup`, `trap '' HUP`, a supervisor that ignores it). A process that then registers its own SIGHUP handler turns the ignore into a stop, so
// `nohup oupdate ...` did not protect the run. Bun has no API for a signal's disposition and its spawn resets SIGHUP in children, so the mask is read from the OS:
//   Linux  /proc/self/status, the SigIgn mask (bit 0 is signal 1).
//   macOS  sysctl kern.proc.pid.<pid> through libSystem: the kinfo_proc's extern_proc.p_sigignore (offset 232, LP64; the test with a real ignoring child fails if the layout ever moves).
// Anything else, or any read that fails, is `undefined` (unknown), and the caller keeps its old behavior (handle the signal).
import { readFileSync } from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";

const P_SIGIGNORE_OFFSET = 232;

/** The SigIgn line of a Linux /proc/<pid>/status, as a mask. */
export function parseSigIgn(status: string): bigint | undefined {
  const m = /^SigIgn:\s*([0-9a-fA-F]+)$/m.exec(status);
  return m ? BigInt(`0x${m[1]}`) : undefined;
}

/** The ignored-signal mask of the process `pid` as the OS reports it (bit n-1 is signal n), or undefined when it cannot be read. */
export function readIgnoredMask(platform: string = process.platform, pid: number = process.pid): bigint | undefined {
  try {
    if (platform === "linux") {
      return parseSigIgn(readFileSync(`/proc/${pid}/status`, "utf8"));
    }
    if (platform === "darwin") {
      const lib = dlopen("/usr/lib/libSystem.B.dylib", { sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 } });
      const mib = new Int32Array([1 /* CTL_KERN */, 14 /* KERN_PROC */, 1 /* KERN_PROC_PID */, pid]);
      const buf = new Uint8Array(1024);
      const len = new BigUint64Array([BigInt(buf.length)]);
      if (lib.symbols.sysctl(ptr(mib), 4, ptr(buf), ptr(len), null, 0n) !== 0) return undefined;
      if (Number(len[0]) < P_SIGIGNORE_OFFSET + 4) return undefined;
      const dv = new DataView(buf.buffer);
      return BigInt(dv.getUint32(P_SIGIGNORE_OFFSET, true));
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** True or false when the OS said, undefined when it could not be read. */
export function sighupIgnored(platform?: string, pid?: number): boolean | undefined {
  const m = readIgnoredMask(platform, pid);
  return m === undefined ? undefined : (m & 1n) === 1n;
}

/** Read once, when this module loads (the first thing a run does), before any handler of ours changes the disposition. */
export const SIGHUP_IGNORED_AT_START = sighupIgnored();

/** The stop signals to handle: SIGHUP is left out when it was ignored at the start, so an ignored hangup stays ignored. */
export function stopSignalsToHandle<T extends string>(all: readonly T[], hupIgnored: boolean | undefined): T[] {
  return all.filter((s) => !(s === "SIGHUP" && hupIgnored === true));
}
