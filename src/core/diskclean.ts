import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Reads what the external disk-clean tool knows: its producer doctor and the
 * receipts its clean-up runs leave behind. Read-only: it runs the doctor and
 * reads files, and never changes anything on disk.
 */

export type Loaded<T> = { ok: true; value: T } | { ok: false; reason: string };

export type ProducerKind = "floor" | "target" | "setting" | "count" | "registered_count";
export type ProducerState = "ok" | "fail" | "gap" | "unknown";
export type Route = "self" | "owner" | "reap";

export interface Producer {
  id: string;
  name: string;
  kind: ProducerKind;
  value: number | string | null;
  limit: number | string | null;
  state: ProducerState;
  owner: string;
  ticket: string;
  route: Route;
  fix: string;
}

export interface Free {
  gib: number;
  floor_gib: number;
  target_gib: number;
  gap_gib: number;
  state: string;
}

export interface Doctor {
  measured_at: string;
  free: Free;
  producers: Producer[];
  failing: number;
  unknown: number;
  healthy: boolean;
}

export interface Receipt {
  /** The receipt file or folder name; stable and unique. */
  id: string;
  /** The disk-clean tool that wrote it. */
  tool: string;
  mode: "plan" | "execute";
  /** When the run finished, ms since epoch; null when the receipt does not say. */
  at: number | null;
  /** The run's own state, e.g. "complete", "lock-timeout", "incomplete". */
  state: string;
  refusal: string | null;
  /** Change in free bytes reported by df across the run. Always null for a plan, which proves nothing. */
  freedBytes: number | null;
  /** Items by their final result, e.g. { removed: 6 } or { "would-remove": 6 }. */
  counts: Record<string, number>;
}

export interface DiskCleanSource {
  /** Where the data comes from, for the top line. */
  label: string;
  doctor(): Promise<Loaded<Doctor>>;
  receipts(limit?: number): Promise<Loaded<Receipt[]>>;
  /** Disk capacity in bytes, for the meter. The doctor reports only free space. */
  capacity(): Promise<Loaded<number>>;
  /** Stops a doctor run that is still going. */
  cancel(): void;
}

export const GIB = 2 ** 30;
export const DOCTOR_SCHEMA = "disk-clean.doctor/1";
export const DOCTOR_TIMEOUT_MS = 60_000;
export const DOCTOR_KILL_GRACE_MS = 250;
export const MAX_DOCTOR_STDOUT_BYTES = 4 * 1024 * 1024;
export const MAX_RECEIPT_BYTES = 16 * 1024 * 1024;

const KINDS: ProducerKind[] = ["floor", "target", "setting", "count", "registered_count"];
const STATES: ProducerState[] = ["ok", "fail", "gap", "unknown"];
const ROUTES: Route[] = ["self", "owner", "reap"];

function expand(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

export function skillDir(env: NodeJS.ProcessEnv): string {
  return expand(env.DISK_CLEAN_SKILL_DIR || "~/.agents/skills/disk-clean");
}

export function stateDir(env: NodeJS.ProcessEnv): string {
  return expand(env.DISK_CLEAN_STATE_DIR || "~/.local/state/disk-clean");
}

// ---- doctor -------------------------------------------------------------------

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const scalar = (v: unknown): number | string | null => (num(v) || typeof v === "string" ? v : null);
const oneOf = <T extends string>(v: unknown, allowed: T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback;

/**
 * Turns the doctor's stdout and exit code into a reading. Exit 0 and 1 (some
 * producer fails) both carry the JSON; anything else, or output that is not the
 * expected schema, is unknown and never healthy.
 */
export function parseDoctor(stdout: string, exitCode: number | null): Loaded<Doctor> {
  if (exitCode !== 0 && exitCode !== 1) {
    return { ok: false, reason: exitCode === null ? "doctor was stopped by a signal" : `doctor exited ${exitCode}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: "doctor output is not JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "doctor output is not an object" };
  const r = raw as Record<string, unknown>;
  if (r.schema !== DOCTOR_SCHEMA) return { ok: false, reason: `doctor schema is ${JSON.stringify(r.schema)}, expected ${DOCTOR_SCHEMA}` };
  const f = r.free as Record<string, unknown> | undefined;
  if (!f || !num(f.gib) || !num(f.floor_gib) || !num(f.target_gib)) return { ok: false, reason: "doctor output has no free-space reading" };
  if (f.gib < 0 || f.floor_gib < 0 || f.target_gib < 0) return { ok: false, reason: "doctor free-space reading is negative" };
  if (!Array.isArray(r.producers)) return { ok: false, reason: "doctor output has no producer list" };

  // One bad row makes the whole reading unknown: dropping it could hide a failure.
  if (!r.producers.every((p) => !!p && typeof p === "object" && !Array.isArray(p)))
    return { ok: false, reason: "doctor producer list has an entry that is not an object" };
  const producers: Producer[] = (r.producers as Record<string, unknown>[]).map((p) => ({
      id: str(p.id),
      name: str(p.name, str(p.id, "unnamed")),
      kind: oneOf(p.kind, KINDS, "count"),
      value: scalar(p.value),
      limit: scalar(p.limit),
      state: oneOf(p.state, STATES, "unknown"),
      owner: str(p.owner, "unowned") || "unowned",
      ticket: str(p.ticket),
      route: oneOf(p.route, ROUTES, "owner"),
      fix: str(p.fix),
  }));
  const count = (s: ProducerState) => producers.filter((p) => p.state === s).length;
  // Counted from the rows, never taken from the doctor's own totals: if the two disagree, the rows win.
  const failing = count("fail");
  const unknown = count("unknown");
  return {
    ok: true,
    value: {
      measured_at: str(r.measured_at),
      free: {
        gib: f.gib,
        floor_gib: f.floor_gib,
        target_gib: f.target_gib,
        gap_gib: num(f.gap_gib) && f.gap_gib >= 0 ? f.gap_gib : Math.max(0, f.target_gib - f.gib),
        state: str(f.state, "unknown"),
      },
      producers,
      failing,
      unknown,
      // Healthy only when the doctor says so and nothing is failing or unknown.
      healthy: r.healthy === true && failing === 0 && unknown === 0,
    },
  };
}

/**
 * Runs the doctor script in its own process group so timeouts and cancellations
 * terminate the shell and any child processes it spawned (SIGTERM, then SIGKILL).
 */
export function runDoctor(
  dir: string,
  timeoutMs = DOCTOR_TIMEOUT_MS,
  killGraceMs = DOCTOR_KILL_GRACE_MS,
): { done: Promise<Loaded<Doctor>>; cancel(): void } {
  const script = join(dir, "scripts", "producer-doctor.sh");
  let finish: (result: Loaded<Doctor>) => void = () => {};
  let settled = false;
  let stopReason: string | null = null;
  let timer: NodeJS.Timeout | null = null;
  let graceTimer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let hardTimer: NodeJS.Timeout | null = null;
  const child = spawn("bash", [script, "--json"], { stdio: ["ignore", "pipe", "ignore"], detached: true });

  const clearStopTimers = () => {
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (hardTimer) {
      clearTimeout(hardTimer);
      hardTimer = null;
    }
  };

  const done = new Promise<Loaded<Doctor>>((resolve) => {
    finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      clearStopTimers();
      resolve(result);
    };
  });

  const killGroup = (signal: NodeJS.Signals) => {
    const pid = child.pid;
    if (typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, signal);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "ESRCH") return;
      }
    }
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };

  const groupAlive = (): boolean => {
    const pid = child.pid;
    if (typeof pid !== "number" || pid <= 0) return false;
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException | null)?.code !== "ESRCH";
    }
  };

  const finishIfGone = () => {
    if (stopReason !== null && !groupAlive()) finish({ ok: false, reason: stopReason });
  };

  const stop = (reason: string) => {
    if (settled || stopReason !== null) return;
    stopReason = reason;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    child.stdout?.destroy();
    killGroup("SIGTERM");
    if (!groupAlive()) {
      finish({ ok: false, reason });
      return;
    }
    pollTimer = setInterval(finishIfGone, 20);
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (settled) return;
      if (groupAlive()) killGroup("SIGKILL");
      finishIfGone();
      if (!settled) {
        hardTimer = setTimeout(() => finish({ ok: false, reason }), 200);
      }
    }, Math.max(0, killGraceMs));
  };

  const chunks: Buffer[] = [];
  let stdoutBytes = 0;
  child.stdout?.on("data", (chunk: Buffer) => {
    if (stopReason !== null) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > MAX_DOCTOR_STDOUT_BYTES) {
      stop("doctor output exceeded size limit");
      return;
    }
    chunks.push(chunk);
  });
  child.on("exit", finishIfGone);
  child.on("error", (error) => {
    if (stopReason !== null) return;
    finish({ ok: false, reason: `could not run the doctor: ${error.message}` });
  });
  child.on("close", (code) => {
    if (stopReason !== null) {
      finishIfGone();
      return;
    }
    finish(parseDoctor(Buffer.concat(chunks).toString("utf8"), code));
  });
  timer = setTimeout(() => {
    stop(`doctor timed out after ${Math.round(timeoutMs / 1000)} s`);
  }, timeoutMs);

  return {
    done,
    cancel() {
      stop("doctor run cancelled");
    },
  };
}

// ---- receipts -----------------------------------------------------------------

const REAP_FILE = /^build-output-reap-.+-(plan|execute)\.json$/;
const CYCLE_FILE = /^disk-clean-cycle-.+-(plan|execute)\.json$/;
const LOG_COMPRESS_FILE = /^log-compress-.+\.jsonl$/;
const WORKTREE_DIR = /^worktree-execute-[A-Za-z0-9._-]+$/;
const COMPACT_UTC = /(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:(\d{1,6}))?Z/;

function isoMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

function stampMs(id: string): number | null {
  const m = COMPACT_UTC.exec(id);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, frac = ""] = m;
  const ms = frac.slice(0, 3).padEnd(3, "0");
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z`;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString() === iso ? parsed : null;
}

function parseRefusal(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  if (Array.isArray(value) && value.length > 0) {
    const parts = value
      .map((entry) => {
        if (typeof entry === "string") return entry.trim();
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const e = entry as Record<string, unknown>;
          const kind = str(e.kind).trim();
          const detail = (str(e.detail) || str(e.reason) || str(e.status)).trim();
          return [kind, detail].filter(Boolean).join(": ");
        }
        return "";
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join("; ") : "refused";
  }
  if (value && typeof value === "object") {
    const e = value as Record<string, unknown>;
    return (str(e.detail) || str(e.reason) || str(e.status)).trim() || "refused";
  }
  return null;
}

function bump(counts: Record<string, number>, key: string, by = 1) {
  counts[key] = (counts[key] ?? 0) + by;
}

/** One build-output-reap receipt (JSON). */
export function parseReapReceipt(id: string, text: string): Receipt {
  const fileMode = REAP_FILE.exec(id)?.[1] === "execute" ? "execute" : "plan";
  let r: Record<string, unknown>;
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
    r = raw as Record<string, unknown>;
  } catch {
    return { id, tool: "build-output-reap", mode: fileMode, at: null, state: "unreadable", refusal: null, freedBytes: null, counts: {} };
  }
  const mode = r.mode === "execute" || r.mode === "plan" ? r.mode : fileMode;
  const counts: Record<string, number> = {};
  if (Array.isArray(r.items)) {
    for (const item of r.items) {
      const decision = item && typeof item === "object" ? (item as Record<string, unknown>).decision : undefined;
      bump(counts, typeof decision === "string" && decision ? decision : "unrecorded");
    }
  }
  if (r.kept_counts && typeof r.kept_counts === "object") {
    for (const v of Object.values(r.kept_counts as Record<string, unknown>)) if (num(v) && v > 0) bump(counts, "kept", v);
  }
  if (Array.isArray(r.stranded) && r.stranded.length > 0) bump(counts, "stranded", r.stranded.length);

  // Freed space is what df saw between the start and the end of an execute run. A plan frees nothing.
  // Only a run that finished and was not refused may claim it: df also moves for other writers.
  const state = str(r.state, "unknown") || "unknown";
  const refusal = parseRefusal(r.refusal);
  let freedBytes: number | null = null;
  if (mode === "execute" && state === "complete" && refusal === null) {
    if (num(r.free_start_bytes) && num(r.free_end_bytes)) freedBytes = r.free_end_bytes - r.free_start_bytes;
    else if (num(r.freed_total_bytes)) freedBytes = r.freed_total_bytes;
  }
  return {
    id,
    tool: str(r.tool, "build-output-reap") || "build-output-reap",
    mode,
    at: isoMs(r.finished_at) ?? isoMs(r.started_at),
    state,
    refusal,
    freedBytes,
    counts,
  };
}

/** One disk-clean-cycle receipt (JSON, plan or execute). */
export function parseCycleReceipt(id: string, text: string): Receipt {
  const fileMode = CYCLE_FILE.exec(id)?.[1] === "execute" ? "execute" : "plan";
  let r: Record<string, unknown>;
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
    r = raw as Record<string, unknown>;
  } catch {
    return { id, tool: "disk-clean-cycle", mode: fileMode, at: null, state: "unreadable", refusal: null, freedBytes: null, counts: {} };
  }
  const mode = r.mode === "execute" || r.mode === "plan" ? r.mode : fileMode;
  const counts: Record<string, number> = {};
  if (mode === "execute" && Array.isArray(r.results)) {
    for (const entry of r.results) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        bump(counts, "unrecorded");
        continue;
      }
      const res = entry as Record<string, unknown>;
      const status = typeof res.status === "string" && res.status ? res.status : "unrecorded";
      bump(counts, status);
      if (num(res.removed) && res.removed > 0) bump(counts, "removed", res.removed);
      if (num(res.compressed) && res.compressed > 0) bump(counts, "compressed", res.compressed);
    }
  } else if (Array.isArray(r.actions)) {
    for (const entry of r.actions) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        bump(counts, "unrecorded");
        continue;
      }
      const action = entry as Record<string, unknown>;
      const status = typeof action.status === "string" && action.status ? action.status : "unrecorded";
      bump(counts, status);
    }
  }

  const state = str(r.state, "unknown") || "unknown";
  const refusal = parseRefusal(r.refusal);
  let freedBytes: number | null = null;
  if (mode === "execute" && state === "complete" && refusal === null && !(counts.refused > 0)) {
    if (num(r.free_start_bytes) && num(r.free_end_bytes)) freedBytes = r.free_end_bytes - r.free_start_bytes;
    else if (num(r.freed_total_bytes)) freedBytes = r.freed_total_bytes;
  }
  return {
    id,
    tool: str(r.tool, "disk-clean-cycle") || "disk-clean-cycle",
    mode,
    at: isoMs(r.finished_at) ?? isoMs(r.started_at) ?? stampMs(id),
    state,
    refusal,
    freedBytes,
    counts,
  };
}

/**
 * One log-compress execute receipt (JSONL: start event, per-file records, end event).
 * Only a clean exit 0 end event without refusals or failures may claim a df change.
 */
export function parseLogCompressReceipt(id: string, text: string): Receipt {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    return { id, tool: "log-compress", mode: "execute", at: null, state: "unreadable", refusal: null, freedBytes: null, counts: {} };
  }
  let start: Record<string, unknown> | null = null;
  let end: Record<string, unknown> | null = null;
  const counts: Record<string, number> = {};
  let refusal: string | null = null;
  let failure: string | null = null;
  let hadProblem = false;

  for (const line of lines) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return { id, tool: "log-compress", mode: "execute", at: null, state: "unreadable", refusal: null, freedBytes: null, counts: {} };
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { id, tool: "log-compress", mode: "execute", at: null, state: "unreadable", refusal: null, freedBytes: null, counts: {} };
    }
    const rec = raw as Record<string, unknown>;
    if (rec.event === "start") {
      start = rec;
    } else if (rec.event === "end") {
      end = rec;
    } else if (rec.ok === true) {
      bump(counts, "compressed");
    } else if (rec.ok === false) {
      hadProblem = true;
      if (typeof rec.refused === "string" && rec.refused) {
        bump(counts, "refused");
        refusal ??= rec.refused;
      } else if (typeof rec.left_at === "string" && rec.left_at) {
        bump(counts, "left-behind");
        failure ??= "original left behind";
      } else if (typeof rec.failed === "string" && rec.failed) {
        bump(counts, "failed");
        failure ??= rec.failed;
      } else {
        bump(counts, "failed");
      }
    } else {
      bump(counts, "unrecorded");
    }
  }

  const mode: "plan" | "execute" = end?.mode === "plan" || start?.mode === "plan" ? "plan" : "execute";
  const at = isoMs(end?.finished_at) ?? isoMs(start?.started_at) ?? stampMs(id);

  let state: string;
  if (!end) {
    state = "incomplete";
  } else if (end.exit === 0) {
    state = "complete";
  } else if (end.exit === 130) {
    state = "interrupted";
  } else if (end.exit === 4) {
    state = "hash-mismatch";
  } else if (end.exit === 3) {
    state = refusal ? "refused" : "failed";
  } else {
    state = num(end.exit) ? `exit-${end.exit}` : "unknown";
  }

  const effectiveRefusal = refusal ?? (state !== "complete" ? failure : null);
  let freedBytes: number | null = null;
  if (mode === "execute" && state === "complete" && effectiveRefusal === null && !hadProblem && end) {
    if (num(end.df_delta_bytes)) freedBytes = end.df_delta_bytes;
    else if (start && num(start.df_free_bytes) && num(end.df_free_bytes)) {
      freedBytes = end.df_free_bytes - start.df_free_bytes;
    }
  }

  return {
    id,
    tool: "log-compress",
    mode,
    at,
    state,
    refusal: effectiveRefusal,
    freedBytes,
    counts,
  };
}

/**
 * One worktree execute receipt (TSV: time, path, result, detail, df_delta_bytes).
 * A path is counted once, by its last result. The TOTAL row carries the run's
 * df delta; without it the run did not finish and nothing is claimed.
 */
export function parseWorktreeReceipt(id: string, text: string): Receipt {
  const rows = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (rows.length === 0) {
    return { id, tool: "worktree", mode: "execute", at: null, state: "unreadable", refusal: null, freedBytes: null, counts: {} };
  }
  const hasHeader = rows[0].split("\t")[0] === "time";
  const last = new Map<string, string>();
  let total: string[] | null = null;
  let lastTime: number | null = null;
  let parsedRows = 0;
  for (const [index, line] of rows.entries()) {
    const cols = line.split("\t");
    if (index === 0 && hasHeader) continue;
    if (cols.length < 3) continue;
    const timeRaw = cols[0].trim();
    const time = timeRaw === "" ? NaN : Number(timeRaw);
    if (Number.isFinite(time)) lastTime = time * 1000;
    if (cols[1] === "TOTAL") {
      total = cols;
      parsedRows++;
      continue;
    }
    if (cols[1]) {
      last.set(cols[1], (cols[2] || "unrecorded").toLowerCase());
      parsedRows++;
    }
  }
  if (!hasHeader && parsedRows === 0) {
    return { id, tool: "worktree", mode: "execute", at: null, state: "unreadable", refusal: null, freedBytes: null, counts: {} };
  }
  const counts: Record<string, number> = {};
  for (const result of last.values()) bump(counts, result);

  const deltaRaw = total?.[4]?.trim() ?? "";
  const delta = deltaRaw === "" ? NaN : Number(deltaRaw);
  const totalTimeRaw = total?.[0]?.trim() ?? "";
  const totalTime = totalTimeRaw === "" ? NaN : Number(totalTimeRaw) * 1000;
  const state = total ? (total[2] || "unrecorded").toLowerCase() : "incomplete";
  return {
    id,
    tool: "worktree",
    mode: "execute",
    at: Number.isFinite(totalTime) ? totalTime : lastTime,
    state,
    refusal: null,
    // Only a TOTAL row marked DONE claims a df change.
    freedBytes: state === "done" && Number.isFinite(delta) ? delta : null,
    counts,
  };
}

/** Newest first; receipts without a time sort last. */
export function sortReceipts(receipts: Receipt[]): Receipt[] {
  return [...receipts].sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || b.id.localeCompare(a.id));
}

/** Bytes df saw freed across execute runs. Plans never count. */
export function freedTotal(receipts: Receipt[]): number {
  return receipts.reduce((sum, r) => (r.mode === "execute" && r.freedBytes !== null ? sum + r.freedBytes : sum), 0);
}

async function readRegularReceipt(filePath: string): Promise<string> {
  const stat = await fsp.lstat(filePath);
  if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) return "";
  return fsp.readFile(filePath, "utf8");
}

export async function readReceipts(dir: string, limit = 20): Promise<Loaded<Receipt[]>> {
  const receiptsDir = join(dir, "receipts");
  let names: string[];
  try {
    names = await fsp.readdir(receiptsDir);
  } catch {
    return { ok: false, reason: "no disk-clean receipts yet" };
  }
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 20;
  const found: Receipt[] = [];
  for (const name of names) {
    if (REAP_FILE.test(name)) {
      try {
        found.push(parseReapReceipt(name, await readRegularReceipt(join(receiptsDir, name))));
      } catch {
        found.push(parseReapReceipt(name, ""));
      }
    } else if (CYCLE_FILE.test(name)) {
      try {
        found.push(parseCycleReceipt(name, await readRegularReceipt(join(receiptsDir, name))));
      } catch {
        found.push(parseCycleReceipt(name, ""));
      }
    } else if (LOG_COMPRESS_FILE.test(name)) {
      try {
        found.push(parseLogCompressReceipt(name, await readRegularReceipt(join(receiptsDir, name))));
      } catch {
        found.push(parseLogCompressReceipt(name, ""));
      }
    } else if (WORKTREE_DIR.test(name)) {
      try {
        const entryDir = join(receiptsDir, name);
        const dirStat = await fsp.lstat(entryDir);
        if (!dirStat.isDirectory()) {
          found.push(parseWorktreeReceipt(name, ""));
          continue;
        }
        found.push(parseWorktreeReceipt(name, await readRegularReceipt(join(entryDir, "receipt.tsv"))));
      } catch {
        found.push(parseWorktreeReceipt(name, ""));
      }
    }
  }
  return { ok: true, value: sortReceipts(found).slice(0, safeLimit) };
}

async function diskCapacity(): Promise<Loaded<number>> {
  for (const path of ["/System/Volumes/Data", "/"]) {
    try {
      const s = await fsp.statfs(path);
      return { ok: true, value: s.blocks * s.bsize };
    } catch {
      // try the next one
    }
  }
  return { ok: false, reason: "could not read the disk's capacity" };
}

export interface SourceOptions {
  demo?: boolean;
  timeoutMs?: number;
}

export function diskCleanSource(env: NodeJS.ProcessEnv = process.env, options: SourceOptions = {}): DiskCleanSource {
  if (options.demo) return demoSource();
  const skill = skillDir(env);
  const state = stateDir(env);
  let running: ReturnType<typeof runDoctor> | null = null;
  return {
    label: "disk-clean",
    async doctor() {
      try {
        await fsp.access(join(skill, "scripts", "producer-doctor.sh"));
      } catch {
        return { ok: false, reason: "disk-clean doctor not found; set DISK_CLEAN_SKILL_DIR" };
      }
      running?.cancel();
      const run = runDoctor(skill, options.timeoutMs);
      running = run;
      const result = await run.done;
      if (running === run) running = null;
      return result;
    },
    receipts: (limit) => readReceipts(state, limit),
    capacity: diskCapacity,
    cancel() {
      running?.cancel();
      running = null;
    },
  };
}

// ---- demo -----------------------------------------------------------------------

const DEMO_NOW = Date.UTC(2026, 0, 15, 9, 30);
const HOUR = 3600 * 1000;

/** An invented machine: made-up producers, owners and tickets. */
export function demoDoctor(): Doctor {
  const producers: Producer[] = [
    { id: "free-floor", name: "Free space floor", kind: "floor", value: 38.4, limit: 50, state: "fail", owner: "Team A", ticket: "T-101", route: "self", fix: "run the build-output reaper" },
    { id: "free-target", name: "Free space target", kind: "target", value: 38.4, limit: 100, state: "gap", owner: "Team A", ticket: "T-102", route: "self", fix: "retire idle worktrees" },
    { id: "snapshots", name: "Local snapshots setting", kind: "setting", value: "thinned", limit: null, state: "ok", owner: "Team A", ticket: "T-103", route: "self", fix: "none needed" },
    { id: "build-output", name: "Idle build output folders", kind: "count", value: 14, limit: 4, state: "fail", owner: "Team B", ticket: "T-201", route: "reap", fix: "reap idle build output under the build lock" },
    { id: "worktrees", name: "Idle worktrees", kind: "count", value: 9, limit: 12, state: "ok", owner: "Team B", ticket: "T-202", route: "owner", fix: "owner retires merged worktrees" },
    { id: "simulators", name: "Unused simulator runtimes", kind: "count", value: 3, limit: 2, state: "fail", owner: "Team C", ticket: "T-301", route: "owner", fix: "owner removes old runtimes" },
    { id: "media-cache", name: "Media render cache", kind: "count", value: 0, limit: 5, state: "ok", owner: "Team C", ticket: "T-302", route: "owner", fix: "none needed" },
    { id: "model-store", name: "Local model store", kind: "count", value: 0, limit: 3, state: "unknown", owner: "Team D", ticket: "T-401", route: "owner", fix: "owner checks the model list" },
  ];
  return {
    measured_at: new Date(DEMO_NOW).toISOString(),
    free: { gib: 38.4, floor_gib: 50, target_gib: 100, gap_gib: 61.6, state: "below_floor" },
    producers,
    failing: producers.filter((p) => p.state === "fail").length,
    unknown: producers.filter((p) => p.state === "unknown").length,
    healthy: false,
  };
}

export function demoReceipts(): Receipt[] {
  const r = (hoursAgo: number, rest: Omit<Receipt, "at">): Receipt => ({ ...rest, at: DEMO_NOW - hoursAgo * HOUR });
  return sortReceipts([
    r(1, { id: "demo-reap-4-plan", tool: "build-output-reap", mode: "plan", state: "complete", refusal: null, freedBytes: null, counts: { "would-remove": 5 } }),
    r(3, { id: "demo-reap-3-execute", tool: "build-output-reap", mode: "execute", state: "lock-timeout", refusal: "demo lock was busy", freedBytes: null, counts: {} }),
    r(5, { id: "demo-worktree-2", tool: "worktree", mode: "execute", state: "done", refusal: null, freedBytes: 12.6 * GIB, counts: { removed: 18, skip: 7 } }),
    r(26, { id: "demo-reap-2-execute", tool: "build-output-reap", mode: "execute", state: "complete", refusal: null, freedBytes: 8.2 * GIB, counts: { removed: 6 } }),
    r(26.1, { id: "demo-reap-1-plan", tool: "build-output-reap", mode: "plan", state: "complete", refusal: null, freedBytes: null, counts: { "would-remove": 6 } }),
    r(50, { id: "demo-worktree-1", tool: "worktree", mode: "execute", state: "incomplete", refusal: null, freedBytes: null, counts: { removed: 2, removing: 1 } }),
  ]);
}

function demoSource(): DiskCleanSource {
  return {
    label: "demo",
    doctor: async () => ({ ok: true, value: demoDoctor() }),
    receipts: async (limit = 20) => ({ ok: true, value: demoReceipts().slice(0, limit) }),
    capacity: async () => ({ ok: true, value: 494 * GIB }),
    cancel() {},
  };
}
