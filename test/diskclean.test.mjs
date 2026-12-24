import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// Runs against the build output (`pretest` runs `npm run build` automatically).
const root = fileURLToPath(new URL("../", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const dc = await import(new URL("../dist/core/diskclean.js", import.meta.url));
const fmt = await import(new URL("../dist/core/format.js", import.meta.url));
const view = await import(new URL("../dist/core/producers.js", import.meta.url));

const source = (skill, options = {}) =>
  dc.diskCleanSource(
    { DISK_CLEAN_SKILL_DIR: fixtures + skill, DISK_CLEAN_STATE_DIR: fixtures + "state" },
    { timeoutMs: 5000, ...options },
  );

test("a doctor that exits 1 with valid JSON is a valid, unhealthy reading", async () => {
  const result = await source("skill-fail").doctor();
  assert.equal(result.ok, true, result.reason);
  const doctor = result.value;
  assert.equal(doctor.healthy, false);
  assert.equal(doctor.failing, 2);
  assert.equal(doctor.free.gib, 42.5);
  assert.equal(doctor.producers.length, 5);

  const groups = view.groupByOwner(doctor);
  assert.deepEqual(
    groups.map((g) => [g.owner, g.failing]),
    [["Team A", 1], ["Team B", 1]],
  );
  assert.equal(groups.reduce((sum, g) => sum + g.failing, 0), doctor.failing, "owner counts sum to the doctor's");
  assert.deepEqual(
    groups[0].producers.map((p) => p.state),
    ["fail", "gap", "ok"],
    "failing first, then gaps",
  );
});

test("exit 2, garbage and a timeout are unknown, never healthy", async () => {
  const exit2 = await source("skill-exit2").doctor();
  assert.equal(exit2.ok, false);
  assert.match(exit2.reason, /exited 2/);

  const garbage = await source("skill-garbage").doctor();
  assert.equal(garbage.ok, false);
  assert.match(garbage.reason, /not JSON/);

  const started = Date.now();
  const hang = await source("skill-hang", { timeoutMs: 300 }).doctor();
  assert.equal(hang.ok, false);
  assert.match(hang.reason, /timed out/);
  assert.ok(Date.now() - started < 3000, "resolves on its own timer, not when the child exits");

  const missing = await source("no-such-skill").doctor();
  assert.equal(missing.ok, false);
});

test("parseDoctor rejects a signal, a wrong schema and a missing free reading", () => {
  const good = readFileSync(fixtures + "doctor-fail.json", "utf8");
  assert.equal(dc.parseDoctor(good, 0).ok, true);
  assert.equal(dc.parseDoctor(good, 1).ok, true);
  assert.equal(dc.parseDoctor(good, null).ok, false);
  assert.equal(dc.parseDoctor(good, 3).ok, false);
  assert.equal(dc.parseDoctor(JSON.stringify({ ...JSON.parse(good), schema: "other/1" }), 0).ok, false);
  assert.equal(dc.parseDoctor(JSON.stringify({ ...JSON.parse(good), free: {} }), 0).ok, false);
  // "healthy: true" with a failing producer is not healthy.
  const lying = dc.parseDoctor(JSON.stringify({ ...JSON.parse(good), healthy: true }), 0);
  assert.equal(lying.ok && lying.value.healthy, false);
});

test("a plan receipt never contributes freed bytes", async () => {
  const result = await source("skill-fail").receipts();
  assert.equal(result.ok, true);
  const plans = result.value.filter((r) => r.mode === "plan");
  assert.equal(plans.length, 1);
  assert.equal(plans[0].freedBytes, null, "the plan fixture carries +5 GB of df delta, which must be ignored");
  assert.equal(view.freedText(plans[0]), "plan only, not proof");
  assert.deepEqual(plans[0].counts, { "would-remove": 2 });

  const reap = result.value.find((r) => r.tool === "build-output-reap" && r.mode === "execute" && r.state === "complete");
  assert.equal(reap.freedBytes, 2_000_000_000);
  assert.deepEqual(reap.counts, { removed: 2, "kept-busy": 1 });

  const refused = result.value.find((r) => r.refusal);
  assert.equal(refused.state, "lock-timeout");
  assert.equal(refused.freedBytes, null, "a refused run claims no df change, in either direction");

  // One finished reap and one finished worktree run; the plan and the refused run add nothing.
  assert.equal(dc.freedTotal(result.value), 2_000_000_000 + 1_500_000_000);

  const json = JSON.parse(view.summaryJson({ doctor: { ok: false, reason: "x" }, receipts: result }));
  for (const r of json.receipts) if (r.mode === "plan") assert.equal(r.freed_df_bytes, null);
});

test("worktree receipt TSV: last result per path, TOTAL row gives the df total", () => {
  const done = dc.parseWorktreeReceipt("worktree-execute-0001", readFileSync(fixtures + "state/receipts/worktree-execute-0001/receipt.tsv", "utf8"));
  assert.equal(done.mode, "execute");
  assert.equal(done.state, "done");
  assert.equal(done.freedBytes, 1_500_000_000);
  assert.deepEqual(done.counts, { removed: 2, skip: 1 });
  assert.equal(done.at, 1767268805000);

  const unfinished = dc.parseWorktreeReceipt("worktree-execute-0002", readFileSync(fixtures + "state/receipts/worktree-execute-0002/receipt.tsv", "utf8"));
  assert.equal(unfinished.state, "incomplete");
  assert.equal(unfinished.freedBytes, null, "no TOTAL row, no freed claim");
  assert.deepEqual(unfinished.counts, { removing: 1 });
});

test("receipts come newest first", async () => {
  const result = await source("skill-fail").receipts();
  const times = result.value.map((r) => r.at);
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
});

test("--demo --json prints valid JSON with producers and receipts", () => {
  const out = execFileSync(process.execPath, [root + "bin/fix-storage.cjs", "--demo", "--json"], { encoding: "utf8" });
  const json = JSON.parse(out);
  assert.ok(Array.isArray(json.producers) && json.producers.length > 0);
  assert.ok(json.producers.every((p) => typeof p.owner === "string" && typeof p.state === "string"));
  assert.ok(Array.isArray(json.receipts) && json.receipts.length > 0);
  assert.equal(json.doctor.state, "unhealthy");
});

test("--demo --plain runs no du and shows the totals line", () => {
  const out = execFileSync(process.execPath, [root + "bin/fix-storage.cjs", "--demo", "--plain"], { encoding: "utf8" });
  assert.match(out, /GiB free · floor \d+ · target \d+ · gap /);
  assert.match(out, /plan only, not proof/);
  assert.doesNotMatch(out, /Calculating/);
});

test("a refused or unfinished execute receipt never claims freed bytes", () => {
  const refused = dc.parseReapReceipt(
    "build-output-reap-x-execute.json",
    JSON.stringify({ mode: "execute", state: "lock-timeout", refusal: "busy", free_start_bytes: 1, free_end_bytes: 1001, items: [] }),
  );
  assert.equal(refused.freedBytes, null);
  const unfinished = dc.parseReapReceipt(
    "build-output-reap-y-execute.json",
    JSON.stringify({ mode: "execute", state: "incomplete", free_start_bytes: 1, free_end_bytes: 1001, items: [] }),
  );
  assert.equal(unfinished.freedBytes, null);
  const tsv = dc.parseWorktreeReceipt("worktree-execute-z", "time\tpath\tresult\tdetail\tdf_delta_bytes\n1\tTOTAL\tINCOMPLETE\tx\t100\n");
  assert.equal(tsv.freedBytes, null);
});

test("a doctor whose totals contradict its rows, or with a bad row, is never healthy", () => {
  const base = { schema: "disk-clean.doctor/1", measured_at: "2026-01-01T00:00:00Z", free: { gib: 10, floor_gib: 5, target_gib: 20 } };
  const lying = dc.parseDoctor(JSON.stringify({ ...base, producers: [{ id: "a", state: "fail" }], failing: 0, unknown: 0, healthy: true }), 0);
  assert.equal(lying.ok, true);
  assert.equal(lying.value.healthy, false);
  assert.equal(lying.value.failing, 1);
  assert.equal(dc.parseDoctor(JSON.stringify({ ...base, producers: [null], healthy: true }), 0).ok, false);
  assert.equal(dc.parseDoctor(JSON.stringify({ ...base, free: { gib: -1, floor_gib: 5, target_gib: 20 }, producers: [], healthy: true }), 0).ok, false);
});

test("parseDoctor and producers preserve and expose registered_count", () => {
  const payload = {
    schema: "disk-clean.doctor/1",
    measured_at: "2026-01-02T03:04:05Z",
    free: { gib: 120, floor_gib: 50, target_gib: 100, gap_gib: 0, state: "met" },
    producers: [
      { id: "sim_devices", name: "Simulator devices", kind: "registered_count", value: 26, limit: 40, state: "ok", owner: "Team A", ticket: "T-101", route: "owner", fix: "prune unused" },
      { id: "xctest_clones", name: "Xcode test clones", kind: "registered_count", value: null, limit: 20, state: "unknown", owner: "Team A", ticket: "T-102", route: "owner", fix: "check permissions" },
      { id: "unbounded_reg", name: "Registered without limit", kind: "registered_count", value: 5, limit: null, state: "ok", owner: "Team B", ticket: "T-103", route: "owner", fix: "none" },
      { id: "plain_count", name: "Plain count", kind: "count", value: 7, limit: 2, state: "fail", owner: "Team B", ticket: "T-104", route: "reap", fix: "reap" },
    ],
    failing: 1,
    unknown: 1,
    healthy: false,
  };
  const parsed = dc.parseDoctor(JSON.stringify(payload), 1);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.healthy, false);
  assert.equal(parsed.value.failing, 1);
  assert.equal(parsed.value.unknown, 1);

  const byId = new Map(parsed.value.producers.map((p) => [p.id, p]));
  assert.equal(byId.get("sim_devices").kind, "registered_count");
  assert.equal(byId.get("xctest_clones").kind, "registered_count");
  assert.equal(byId.get("plain_count").kind, "count");

  assert.equal(view.valueText(byId.get("sim_devices")), "26 / 40 registered");
  assert.equal(view.valueText(byId.get("xctest_clones")), "? / 20 registered");
  assert.equal(view.valueText(byId.get("unbounded_reg")), "5 registered");
  assert.equal(view.valueText(byId.get("plain_count")), "7 / 2");

  const json = JSON.parse(view.summaryJson({ doctor: parsed, receipts: { ok: true, value: [] } }));
  const jsonSim = json.producers.find((p) => p.id === "sim_devices");
  assert.equal(jsonSim.kind, "registered_count");

  const text = view.summaryText({ doctor: parsed, receipts: { ok: true, value: [] } });
  assert.match(text, /26 \/ 40 registered/);
  assert.match(text, /\? \/ 20 registered/);
});

test("parseLogCompressReceipt parses complete, negative delta, refused, failed, incomplete and unreadable JSONL", () => {
  const complete = dc.parseLogCompressReceipt(
    "log-compress-20260103T040506123456Z.jsonl",
    [
      JSON.stringify({ event: "start", paths: 2, df_free_bytes: 10_000_000 }),
      JSON.stringify({ path: "/fixture/a.log", ok: true, bytes: 2_000_000, gz_bytes: 200_000, sha256: "aaa" }),
      JSON.stringify({ path: "/fixture/b.log", ok: true, bytes: 3_000_000, gz_bytes: 300_000, sha256: "bbb" }),
      JSON.stringify({ event: "end", exit: 0, df_free_bytes: 14_500_000, df_delta_bytes: 4_500_000 }),
    ].join("\n"),
  );
  assert.equal(complete.tool, "log-compress");
  assert.equal(complete.mode, "execute");
  assert.equal(complete.state, "complete");
  assert.equal(complete.refusal, null);
  assert.equal(complete.at, Date.parse("2026-01-03T04:05:06.123Z"));
  assert.equal(complete.freedBytes, 4_500_000);
  assert.deepEqual(complete.counts, { compressed: 2 });

  const fallbackDelta = dc.parseLogCompressReceipt(
    "log-compress-20260103T050000Z.jsonl",
    [
      JSON.stringify({ event: "start", paths: 1, df_free_bytes: 20_000_000 }),
      JSON.stringify({ path: "/fixture/c.log", ok: true, bytes: 1_000_000, gz_bytes: 100_000 }),
      JSON.stringify({ event: "end", exit: 0, df_free_bytes: 19_000_000 }),
    ].join("\n"),
  );
  assert.equal(fallbackDelta.state, "complete");
  assert.equal(fallbackDelta.freedBytes, -1_000_000, "negative df delta from concurrent writers is preserved");

  const refused = dc.parseLogCompressReceipt(
    "log-compress-20260103T060000Z.jsonl",
    [
      JSON.stringify({ event: "start", paths: 2, df_free_bytes: 10_000_000 }),
      JSON.stringify({ path: "/fixture/a.log", ok: true }),
      JSON.stringify({ path: "/fixture/b.log", ok: false, refused: "lsof says open" }),
      JSON.stringify({ event: "end", exit: 3, df_free_bytes: 12_000_000, df_delta_bytes: 2_000_000 }),
    ].join("\n"),
  );
  assert.equal(refused.state, "refused");
  assert.equal(refused.refusal, "lsof says open");
  assert.equal(refused.freedBytes, null, "refused run claims no df delta");
  assert.deepEqual(refused.counts, { compressed: 1, refused: 1 });

  const mismatch = dc.parseLogCompressReceipt(
    "log-compress-20260103T070000Z.jsonl",
    [
      JSON.stringify({ event: "start", paths: 1, df_free_bytes: 10_000_000 }),
      JSON.stringify({ path: "/fixture/a.log", ok: false, failed: "hash mismatch" }),
      JSON.stringify({ event: "end", exit: 4, df_free_bytes: 11_000_000, df_delta_bytes: 1_000_000 }),
    ].join("\n"),
  );
  assert.equal(mismatch.state, "hash-mismatch");
  assert.equal(mismatch.refusal, "hash mismatch");
  assert.equal(mismatch.freedBytes, null);
  assert.deepEqual(mismatch.counts, { failed: 1 });

  const interrupted = dc.parseLogCompressReceipt(
    "log-compress-20260103T080000Z.jsonl",
    [
      JSON.stringify({ event: "start", paths: 1, df_free_bytes: 10_000_000 }),
      JSON.stringify({ event: "end", exit: 130, df_free_bytes: 10_500_000, df_delta_bytes: 500_000 }),
    ].join("\n"),
  );
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.freedBytes, null);

  const incomplete = dc.parseLogCompressReceipt(
    "log-compress-20260103T090000Z.jsonl",
    [
      JSON.stringify({ event: "start", paths: 1, df_free_bytes: 10_000_000 }),
      JSON.stringify({ path: "/fixture/a.log", ok: true }),
    ].join("\n"),
  );
  assert.equal(incomplete.state, "incomplete");
  assert.equal(incomplete.freedBytes, null);
  assert.deepEqual(incomplete.counts, { compressed: 1 });

  assert.equal(dc.parseLogCompressReceipt("log-compress-bad.jsonl", "").state, "unreadable");
  assert.equal(dc.parseLogCompressReceipt("log-compress-bad.jsonl", "{not-json\n").state, "unreadable");
  assert.equal(dc.parseLogCompressReceipt("log-compress-bad.jsonl", "[1,2]\n").state, "unreadable");
});

test("parseCycleReceipt parses plan, execute, refused, running and unreadable disk-clean-cycle JSON", () => {
  const plan = dc.parseCycleReceipt(
    "disk-clean-cycle-20260104T100000Z-10-abc-plan.json",
    JSON.stringify({
      schema: "disk-clean.cycle/1",
      tool: "disk-clean-cycle",
      mode: "plan",
      state: "complete",
      refusal: null,
      started_at: "2026-01-04T10:00:00Z",
      finished_at: "2026-01-04T10:00:10Z",
      free_start_bytes: 100_000_000,
      free_end_bytes: 150_000_000,
      actions: [
        { kind: "build_output_reap", status: "planned" },
        { kind: "worktree_retire", status: "planned" },
        { kind: "owner_action_required", status: "owner_action_required" },
      ],
      results: [],
    }),
  );
  assert.equal(plan.tool, "disk-clean-cycle");
  assert.equal(plan.mode, "plan");
  assert.equal(plan.state, "complete");
  assert.equal(plan.freedBytes, null, "plan receipts never claim freed space");
  assert.equal(plan.at, Date.parse("2026-01-04T10:00:10Z"));
  assert.deepEqual(plan.counts, { planned: 2, owner_action_required: 1 });

  const refusedPlan = dc.parseCycleReceipt(
    "disk-clean-cycle-20260104T100500Z-10-def-plan.json",
    JSON.stringify({
      schema: "disk-clean.cycle/1",
      tool: "disk-clean-cycle",
      mode: "plan",
      state: "refused",
      refusal: [{ kind: "worktree_retire", status: "refused", detail: "lock busy" }],
      started_at: "2026-01-04T10:05:00Z",
      finished_at: "2026-01-04T10:05:02Z",
      actions: [],
      results: [],
    }),
  );
  assert.equal(refusedPlan.state, "refused");
  assert.equal(refusedPlan.refusal, "worktree_retire: lock busy");
  assert.equal(refusedPlan.freedBytes, null);

  const executed = dc.parseCycleReceipt(
    "disk-clean-cycle-20260104T101000Z-10-ghi-execute.json",
    JSON.stringify({
      schema: "disk-clean.cycle/1",
      tool: "disk-clean-cycle",
      mode: "execute",
      state: "complete",
      refusal: null,
      started_at: "2026-01-04T10:10:00Z",
      finished_at: "2026-01-04T10:10:30Z",
      free_start_bytes: 100_000_000,
      free_end_bytes: 108_000_000,
      freed_total_bytes: 8_000_000,
      actions: [{ kind: "derived_data_orphans_reap", status: "planned" }],
      results: [
        { kind: "build_output_reap", status: "no-op", removed: 0 },
        { kind: "derived_data_orphans_reap", status: "executed", removed: 3, skipped: 0 },
        { kind: "log_compress", status: "executed", compressed: 2 },
        { kind: "owner_action_required", status: "skipped", reason: "owner_boundary" },
      ],
    }),
  );
  assert.equal(executed.mode, "execute");
  assert.equal(executed.state, "complete");
  assert.equal(executed.freedBytes, 8_000_000);
  assert.deepEqual(executed.counts, { "no-op": 1, executed: 2, removed: 3, compressed: 2, skipped: 1 });

  const refusedExec = dc.parseCycleReceipt(
    "disk-clean-cycle-20260104T101500Z-10-jkl-execute.json",
    JSON.stringify({
      mode: "execute",
      state: "refused",
      refusal: "guarded child returned nonzero",
      free_start_bytes: 100_000_000,
      free_end_bytes: 105_000_000,
      results: [{ kind: "build_output_reap", status: "refused" }],
    }),
  );
  assert.equal(refusedExec.state, "refused");
  assert.equal(refusedExec.refusal, "guarded child returned nonzero");
  assert.equal(refusedExec.freedBytes, null);

  const running = dc.parseCycleReceipt(
    "disk-clean-cycle-20260104T102000Z-10-mno-execute.json",
    JSON.stringify({
      mode: "execute",
      state: "running",
      refusal: null,
      started_at: "2026-01-04T10:20:00Z",
      finished_at: null,
      free_start_bytes: 100_000_000,
      free_end_bytes: 102_000_000,
      results: [],
    }),
  );
  assert.equal(running.state, "running");
  assert.equal(running.at, Date.parse("2026-01-04T10:20:00Z"));
  assert.equal(running.freedBytes, null);

  const corrupt = dc.parseCycleReceipt("disk-clean-cycle-20260104T102500Z-10-pqr-execute.json", "not json");
  assert.equal(corrupt.state, "unreadable");
  assert.equal(corrupt.mode, "execute");
  assert.equal(corrupt.freedBytes, null);
});

test("readReceipts discovers log-compress and disk-clean-cycle receipts and surfaces unreadable worktrees", async (t) => {
  const state = await mkdtemp(join(tmpdir(), "fix-storage-receipts-"));
  const receiptsDir = join(state, "receipts");
  await mkdir(receiptsDir, { recursive: true });
  const lockedFile = join(receiptsDir, "worktree-execute-noperm", "receipt.tsv");
  t.after(async () => {
    await chmod(lockedFile, 0o600).catch(() => {});
    await rm(state, { recursive: true, force: true });
  });

  await writeFile(
    join(receiptsDir, "log-compress-20260105T120000000000Z.jsonl"),
    [
      JSON.stringify({ event: "start", paths: 1, df_free_bytes: 1000 }),
      JSON.stringify({ path: "/fixture/old.log", ok: true, bytes: 500, gz_bytes: 50 }),
      JSON.stringify({ event: "end", exit: 0, df_free_bytes: 1450, df_delta_bytes: 450 }),
    ].join("\n") + "\n",
  );
  await writeFile(
    join(receiptsDir, "disk-clean-cycle-20260105T130000Z-1-a-plan.json"),
    JSON.stringify({
      tool: "disk-clean-cycle",
      mode: "plan",
      state: "complete",
      refusal: null,
      started_at: "2026-01-05T13:00:00Z",
      finished_at: "2026-01-05T13:00:05Z",
      free_start_bytes: 1000,
      free_end_bytes: 9999,
      actions: [{ kind: "worktree_retire", status: "planned" }],
      results: [],
    }),
  );
  await writeFile(
    join(receiptsDir, "disk-clean-cycle-20260105T140000Z-1-b-execute.json"),
    JSON.stringify({
      tool: "disk-clean-cycle",
      mode: "execute",
      state: "complete",
      refusal: null,
      started_at: "2026-01-05T14:00:00Z",
      finished_at: "2026-01-05T14:00:10Z",
      free_start_bytes: 2000,
      free_end_bytes: 3200,
      results: [{ kind: "derived_data_orphans_reap", status: "executed", removed: 2 }],
    }),
  );

  // Unreadable worktree cases: missing receipt.tsv, empty/corrupt receipt.tsv, and unreadable permissions.
  await mkdir(join(receiptsDir, "worktree-execute-missing"), { recursive: true });
  await mkdir(join(receiptsDir, "worktree-execute-empty"), { recursive: true });
  await writeFile(join(receiptsDir, "worktree-execute-empty", "receipt.tsv"), "");
  await mkdir(join(receiptsDir, "worktree-execute-corrupt"), { recursive: true });
  await writeFile(join(receiptsDir, "worktree-execute-corrupt", "receipt.tsv"), "not a valid tsv\n");
  await mkdir(join(receiptsDir, "worktree-execute-noperm"), { recursive: true });
  await writeFile(lockedFile, "time\tpath\tresult\tdetail\tdf_delta_bytes\n1\tTOTAL\tDONE\tok\t100\n");
  const testPerms = typeof process.getuid === "function" && process.getuid() !== 0;
  if (testPerms) await chmod(lockedFile, 0o000);

  const loaded = await dc.readReceipts(state, 50);
  assert.equal(loaded.ok, true);
  const byId = new Map(loaded.value.map((r) => [r.id, r]));

  assert.equal(byId.get("log-compress-20260105T120000000000Z.jsonl")?.freedBytes, 450);
  assert.equal(byId.get("disk-clean-cycle-20260105T130000Z-1-a-plan.json")?.freedBytes, null);
  assert.equal(byId.get("disk-clean-cycle-20260105T140000Z-1-b-execute.json")?.freedBytes, 1200);

  for (const id of ["worktree-execute-missing", "worktree-execute-empty", "worktree-execute-corrupt"]) {
    const r = byId.get(id);
    assert.ok(r, `${id} must be surfaced, not silently swallowed`);
    assert.equal(r.tool, "worktree");
    assert.equal(r.mode, "execute");
    assert.equal(r.state, "unreadable");
    assert.equal(r.freedBytes, null);
    assert.deepEqual(r.counts, {});
  }
  if (testPerms) {
    const noperm = byId.get("worktree-execute-noperm");
    assert.ok(noperm, "unreadable-permission worktree receipt must be surfaced");
    assert.equal(noperm.state, "unreadable");
    assert.equal(noperm.freedBytes, null);
  }

  // Only the complete log-compress and complete disk-clean-cycle execute runs contribute to freedTotal.
  const expectedFreed = testPerms ? 450 + 1200 : 450 + 1200 + 100;
  assert.equal(dc.freedTotal(loaded.value), expectedFreed);

  const text = view.summaryText({ doctor: { ok: false, reason: "x" }, receipts: loaded });
  assert.match(text, /log-compress execute\s+complete/);
  assert.match(text, /disk-clean-cycle execute\s+complete/);
  assert.match(text, /worktree execute\s+unreadable/);
});

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

async function waitForPidFile(path, maxMs = 3000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      const n = Number((await readFile(path, "utf8")).trim());
      if (Number.isInteger(n) && n > 0) return n;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for pid file ${path}`);
}

test("runDoctor timeout cleans up detached process group including grandchildren (SIGTERM and SIGKILL escalation)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "fix-storage-pg-"));
  const scriptsDir = join(dir, "scripts");
  await mkdir(scriptsDir, { recursive: true });
  const leakedPids = [];
  t.after(async () => {
    for (const pid of leakedPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Normal grandchild spawned without exec (would leak if only child.pid were killed).
  const normalPidFile = join(dir, "normal.pid");
  const scriptPath = join(scriptsDir, "producer-doctor.sh");
  await writeFile(
    scriptPath,
    [
      "#!/usr/bin/env bash",
      `bash -c 'echo $$ > "${normalPidFile}.tmp" && mv "${normalPidFile}.tmp" "${normalPidFile}"; exec sleep 30' &`,
      "wait",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  const run1 = dc.runDoctor(dir, 500, 150);
  const normalPid = await waitForPidFile(normalPidFile);
  leakedPids.push(normalPid);
  assert.equal(pidAlive(normalPid), true, "grandchild should be running before timeout");
  const res1 = await run1.done;
  assert.equal(res1.ok, false);
  assert.match(res1.reason, /timed out/);
  assert.equal(pidAlive(normalPid), false, "grandchild must be terminated on timeout");

  // 2. Grandchild that ignores SIGTERM (must be escalated to SIGKILL via process group -pid).
  const stubbornPidFile = join(dir, "stubborn.pid");
  await writeFile(
    scriptPath,
    [
      "#!/usr/bin/env bash",
      `bash -c 'trap "" TERM; echo $$ > "${stubbornPidFile}.tmp" && mv "${stubbornPidFile}.tmp" "${stubbornPidFile}"; while true; do sleep 1; done' &`,
      "wait",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  const run2 = dc.runDoctor(dir, 500, 150);
  const stubbornPid = await waitForPidFile(stubbornPidFile);
  leakedPids.push(stubbornPid);
  assert.equal(pidAlive(stubbornPid), true, "stubborn grandchild should be running before timeout");
  const res2 = await run2.done;
  assert.equal(res2.ok, false);
  assert.match(res2.reason, /timed out/);
  assert.equal(pidAlive(stubbornPid), false, "SIGTERM-ignoring grandchild must be killed via SIGKILL");

  // 3. Explicit cancel() also terminates the detached process group.
  const cancelPidFile = join(dir, "cancel.pid");
  await writeFile(
    scriptPath,
    [
      "#!/usr/bin/env bash",
      `bash -c 'trap "" TERM; echo $$ > "${cancelPidFile}.tmp" && mv "${cancelPidFile}.tmp" "${cancelPidFile}"; while true; do sleep 1; done' &`,
      "wait",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  const run3 = dc.runDoctor(dir, 10_000, 150);
  const cancelPid = await waitForPidFile(cancelPidFile);
  leakedPids.push(cancelPid);
  assert.equal(pidAlive(cancelPid), true);
  run3.cancel();
  const res3 = await run3.done;
  assert.equal(res3.ok, false);
  assert.match(res3.reason, /cancelled/);
  assert.equal(pidAlive(cancelPid), false, "cancelled doctor grandchild must be terminated");
});

test("parseReapReceipt handles structured refusals and parseWorktreeReceipt ignores blank TOTAL timestamps", () => {
  const objRefused = dc.parseReapReceipt(
    "build-output-reap-obj-execute.json",
    JSON.stringify({
      mode: "execute",
      state: "complete",
      refusal: { detail: "build lock active" },
      free_start_bytes: 100,
      free_end_bytes: 500,
      items: [],
    }),
  );
  assert.equal(objRefused.refusal, "build lock active");
  assert.equal(objRefused.freedBytes, null, "structured refusal must block freedBytes claim");

  const blankRefusal = dc.parseReapReceipt(
    "build-output-reap-blank-execute.json",
    JSON.stringify({
      mode: "execute",
      state: "complete",
      refusal: "   ",
      free_start_bytes: 100,
      free_end_bytes: 500,
      items: [],
    }),
  );
  assert.equal(blankRefusal.refusal, null);
  assert.equal(blankRefusal.freedBytes, 400);

  const blankTotalTs = dc.parseWorktreeReceipt(
    "worktree-execute-blank-ts",
    [
      "time\tpath\tresult\tdetail\tdf_delta_bytes",
      "1767268800\t/tmp/wt1\tREMOVED\tok\t",
      "   \tTOTAL\tDONE\tok\t2048",
    ].join("\n"),
  );
  assert.equal(blankTotalTs.at, 1767268800 * 1000, "blank TOTAL timestamp must fall back to lastTime, not 1970");
  assert.equal(blankTotalTs.freedBytes, 2048);

  const negGap = dc.parseDoctor(
    JSON.stringify({
      schema: "disk-clean.doctor/1",
      measured_at: "2026-01-01T00:00:00Z",
      free: { gib: 60, floor_gib: 50, target_gib: 100, gap_gib: -10, state: "below_target" },
      producers: [],
      healthy: true,
    }),
    0,
  );
  assert.equal(negGap.ok, true);
  assert.equal(negGap.value.free.gap_gib, 40);
});

test("readReceipts rejects symlinks and non-positive limits, and format guards non-finite bytes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "fix-storage-symlink-"));
  const receiptsDir = join(dir, "receipts");
  await mkdir(receiptsDir, { recursive: true });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const outside = join(dir, "secret.json");
  await writeFile(
    outside,
    JSON.stringify({ mode: "execute", state: "complete", free_start_bytes: 1, free_end_bytes: 9999, items: [] }),
  );
  await symlink(outside, join(receiptsDir, "build-output-reap-sym-execute.json"));

  const outsideDir = join(dir, "outside-wt");
  await mkdir(outsideDir, { recursive: true });
  await writeFile(
    join(outsideDir, "receipt.tsv"),
    "time\tpath\tresult\tdetail\tdf_delta_bytes\n1767268800\tTOTAL\tDONE\tok\t9999\n",
  );
  await symlink(outsideDir, join(receiptsDir, "worktree-execute-sym"));

  const loaded = await dc.readReceipts(dir, 20);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.value.length, 2);
  for (const r of loaded.value) {
    assert.equal(r.state, "unreadable");
    assert.equal(r.freedBytes, null);
  }

  const zero = await dc.readReceipts(dir, 0);
  assert.equal(zero.ok, true);
  assert.deepEqual(zero.value, []);

  const neg = await dc.readReceipts(dir, -1);
  assert.equal(neg.ok, true);
  assert.deepEqual(neg.value, []);

  assert.equal(fmt.gb(Number.NaN), "0.0 GB");
  assert.equal(fmt.gb(Number.POSITIVE_INFINITY), "0.0 GB");
  assert.equal(fmt.capacity(-1000), "0 GB");
  assert.equal(fmt.capacity(Number.NaN), "0 GB");
  assert.equal(fmt.size(Number.NaN), "0 KB");
  assert.equal(fmt.size(Number.POSITIVE_INFINITY), "0 KB");
});

test("runDoctor stops cleanly when stdout exceeds MAX_DOCTOR_STDOUT_BYTES", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "fix-storage-bigout-"));
  const scriptsDir = join(dir, "scripts");
  await mkdir(scriptsDir, { recursive: true });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(
    join(scriptsDir, "producer-doctor.sh"),
    "#!/usr/bin/env bash\nhead -c 5242880 /dev/zero | tr '\\0' 'x'\n",
    { mode: 0o755 },
  );
  const res = await dc.runDoctor(dir, 10_000, 150).done;
  assert.equal(res.ok, false);
  assert.match(res.reason, /size limit/);
});
