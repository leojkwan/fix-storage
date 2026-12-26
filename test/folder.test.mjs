import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/fix-storage.cjs", import.meta.url));

function run(cwd, args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: "utf8", timeout: 10_000,
    env: { HOME: cwd, PATH: "/usr/bin:/bin", ...env },
  });
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "folder report "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("ranks one checkout, explains dependencies, and never follows a sibling link", async (t) => {
  const cwd = await fixture(t);
  const project = join(cwd, "my project");
  await mkdir(join(project, "node_modules"), { recursive: true });
  await writeFile(join(project, "node_modules", "library"), Buffer.alloc(256 * 1024, 1));
  await writeFile(join(project, "note.txt"), "mine");
  await mkdir(join(cwd, "other"));
  await writeFile(join(cwd, "other", "bigger"), Buffer.alloc(1024 * 1024, 2));
  await symlink("../other", join(project, "link"));
  const before = await readdir(project);
  const plain = run(cwd, ["--folder", "my project"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /node_modules.*npm install/);
  assert.doesNotMatch(plain.stdout, /bigger|other|receipt|doctor/);
  const json = run(cwd, ["--json", "--folder", "my project"]);
  assert.equal(json.status, 0, json.stderr);
  const { largest } = JSON.parse(json.stdout);
  assert.equal(largest[0].path, "node_modules");
  assert.ok(largest[0].bytes > largest[1].bytes);
  assert.equal(largest[1].path, "note.txt");
  assert.equal(largest.length, 2);
  assert.ok(!json.stdout.includes(cwd));
  assert.deepEqual(await readdir(project), before);
  assert.equal(await readFile(join(project, "note.txt"), "utf8"), "mine");
});

test("an empty directory is different from an unreadable measurement", async (t) => {
  const cwd = await fixture(t);
  const empty = run(cwd, ["--folder", ".", "--json"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout).largest, []);
  await mkdir(join(cwd, "folder"));
  await symlink("folder", join(cwd, "alias"));
  await writeFile(join(cwd, "file"), "mine");
  for (const path of ["missing", "alias", "file"]) {
    const result = run(cwd, ["--folder", path, "--json"]);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
  }
  const noDu = run(cwd, ["--folder", ".", "--json"], { PATH: cwd });
  assert.equal(noDu.status, 1, noDu.stderr);
  assert.equal(noDu.stdout, "");
  assert.match(noDu.stderr, /measure/);
});

test("caps the list at ten entries and escapes control characters for the terminal", async (t) => {
  const cwd = await fixture(t);
  for (let i = 0; i < 12; i++) await writeFile(join(cwd, "small-" + i), "");
  const special = "a\nname\x1b[31m";
  await writeFile(join(cwd, special), Buffer.alloc(64 * 1024, 1));
  const plain = run(cwd, ["--folder", "."]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /\x1b/);
  assert.equal(plain.stdout.trimEnd().split("\n").length, 11);
  const json = run(cwd, ["--folder", ".", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const { largest } = JSON.parse(json.stdout);
  assert.equal(largest.length, 10);
  assert.equal(largest[0].path, special);
});

test("ambiguous options never start another scan", async (t) => {
  const cwd = await fixture(t);
  for (const args of [["--folder"], ["--folder", ""], ["--folder", "--json"], ["--folder", ".", "--scan"],
                      ["--demo", "--folder", "."], ["--folder", ".", "--folder", "."]]) {
    const result = run(cwd, args);
    assert.equal(result.status, 2, args.join(" "));
    assert.equal(result.stdout, "");
  }
});
