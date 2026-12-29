import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  machineListScript, machineReadScript, MACHINE_READ_MAX, parseMachineList,
} from "../src/alma/electron/herdr/machine-files.ts";

test("machine/list and machine/read shell payloads handle literal paths, one directory and bounded raw bytes", {
  skip: process.platform === "win32" && "machine.exec uses a POSIX host",
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "herdr-machine-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "src '$(echo test)'");
  const name = "a b'中文.bin";
  const file = path.join(dir, name);
  const bytes = Buffer.from([0, 1, 127, 255]);
  await mkdir(dir);
  await writeFile(file, bytes);
  await writeFile(path.join(root, ".note"), "note");
  const run = (cmd: string) => spawnSync("sh", ["-c", cmd], { timeout: 3000 });
  assert.deepEqual(parseMachineList(run(machineListScript(root)).stdout), [
    { name: path.basename(dir), dir: true }, { name: ".note", dir: false },
  ]);
  assert.deepEqual(parseMachineList(run(machineListScript(dir)).stdout), [{ name, dir: false }]);
  assert.deepEqual(run(machineReadScript(file, MACHINE_READ_MAX)).stdout, bytes);
  assert.equal(run(machineListScript(file)).status, 3);
  assert.equal(run(machineReadScript(dir, MACHINE_READ_MAX)).status, 3);
  await truncate(file, MACHINE_READ_MAX + 1);
  const large = run(machineReadScript(file, MACHINE_READ_MAX));
  assert.equal(large.status, 4);
  assert.equal(large.stdout.length, 0);
});
