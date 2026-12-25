import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENGINES, splitGemappModel, gemappModel } from "../lib/engines.js";
import { defaultOrder, parseOrder } from "../lib/args.js";
import { parseLimit, LOCKABLE } from "../lib/locks.js";

const posix = { skip: process.platform === "win32" };
function fake(body) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fake-gemapp-")), "gemini-app");
  fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { ...process.env, GEMAPP_PATH: f };
}

test("gemapp: default model is Helium high, never Neon", () => {
  assert.equal(gemappModel({}), "helium-high");
  assert.deepEqual(splitGemappModel("helium-medium"), ["helium", "medium"]);
  assert.deepEqual(splitGemappModel("helium"), ["helium", "high"]);
});

test("gemapp: in the default order on macOS only, GEMAPP=0 removes it", () => {
  assert.ok(defaultOrder("darwin", {}).split(",").includes("gemapp"));
  assert.ok(!defaultOrder("win32", {}).includes("gemapp"));
  assert.ok(!defaultOrder("darwin", { GEMAPP: "0" }).includes("gemapp"));
  assert.deepEqual(parseOrder("gemapp:helium-medium"), ["gemapp:helium-medium"]);
});

test("gemapp: prompt goes in on stdin, flags carry model and effort", posix, async () => {
  const env = fake('echo "$@"; cat');
  const r = await ENGINES.gemapp({ prompt: "hello app", timeoutSec: 60, env });
  assert.equal(r.ok, true);
  assert.equal(r.engine, "gemapp:helium-high");
  assert.match(r.body, /ask --model helium --effort high --timeout 25\nhello app/);
});

test("gemapp: busy is a plain failure, a model change by the app is a usage limit", posix, async () => {
  const busy = await ENGINES.gemapp({ prompt: "x", env: fake('echo "gemini-app: busy: a Gemini window is on screen" >&2; exit 75') });
  assert.equal(busy.ok, false);
  assert.equal(parseLimit(busy.reason), null);
  const lim = await ENGINES.gemapp({ prompt: "x", env: fake('echo "gemini-app: usage limit: the app changed the model" >&2; exit 76') });
  assert.ok(parseLimit(lim.reason));
  assert.ok(LOCKABLE.includes("gemapp"));
});
