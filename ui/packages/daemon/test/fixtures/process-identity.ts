// Linux process identity for lifetime assertions (DMN-1066, DMN-1095, DMN-1652, TRM-200).
// A zombie has already exited, and a reused PID must not match the original process.

import { readFileSync } from "node:fs";

export interface ProcessIdentity {
  pid: number;
  startTime: string;
}

type ReadStat = (pid: number) => string;
const procStat: ReadStat = (pid) => readFileSync(`/proc/${pid}/stat`, "utf8");

/** The start time of a non-zombie Linux process, in clock ticks since boot. */
function liveProcessStartTime(stat: string): string | undefined {
  // Field 2 (comm) can contain spaces and right parentheses; field 3 (state) starts after the last ')'.
  const endOfComm = stat.lastIndexOf(") ");
  const [state, ...fields] = stat
    .slice(endOfComm + 2)
    .trimEnd()
    .split(" ");
  const startTime = fields[18]; // Field 22, after fields 1–3 and 18 intervening fields.
  if (endOfComm === -1 || !state || startTime === undefined || !/^\d+$/.test(startTime)) {
    throw new Error("malformed /proc process stat");
  }
  return state === "Z" ? undefined : startTime;
}

function readLiveProcessStartTime(pid: number, readStat: ReadStat): string | undefined {
  try {
    return liveProcessStartTime(readStat(pid));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ESRCH") return undefined; // Reaped during the read.
    throw error;
  }
}

export function captureLiveProcess(pid: number, readStat: ReadStat = procStat): ProcessIdentity {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`invalid PID: ${pid}`);
  const startTime = readLiveProcessStartTime(pid, readStat);
  if (startTime === undefined) throw new Error(`process ${pid} was not live when capturing its identity`);
  return { pid, startTime };
}

export function isSameLiveProcess({ pid, startTime }: ProcessIdentity, readStat: ReadStat = procStat): boolean {
  return readLiveProcessStartTime(pid, readStat) === startTime;
}

/** Returns the identities still live at the last poll, without a second read for the assertion. */
export async function processesStillLive(processes: ProcessIdentity[], timeoutMs = 5_000): Promise<ProcessIdentity[]> {
  const deadline = performance.now() + timeoutMs;
  const live = (process: ProcessIdentity) => isSameLiveProcess(process);
  let remaining = processes.filter(live);
  while (remaining.length > 0 && performance.now() < deadline) {
    await Bun.sleep(20);
    remaining = remaining.filter(live);
  }
  return remaining;
}
