import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runPanel } from "../lib/panel.js";
import { executeModeAll } from "../consult-cli.js";
import { runCli, getRunSignal } from "../lib/common.js";
import { createRunStatus, trackRun } from "../lib/run-status.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (engine) => ({ engine, ok: true, body: engine });

/** Run `fn` with the cutoff env set (undefined = unset), then restore it. */
async function withEnv(env, fn) {
  const keys = ["CONSULT_QUORUM", "CONSULT_STRAGGLER_SEC"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// fast = answers at 10 ms, failing = fails at 10 ms, slow = answers after `slowMs` unless it is aborted first.
function fakeRun({ fast = [], failing = [], slow = [], slowMs = 600, aborted = [] }) {
  return async (name) => {
    if (fast.includes(name)) {
      await sleep(10);
      return ok(name);
    }
    if (failing.includes(name)) {
      await sleep(10);
      return { engine: name, ok: false, reason: "boom" };
    }
    const sig = getRunSignal();
    sig?.addEventListener("abort", () => aborted.push(name), { once: true });
    await sleep(slowMs);
    return ok(name);
  };
}

test("cutoff: slow engine is cut once the quorum answered, run ends early, result built from answers", async () => {
  const aborted = [];
  const settled = [];
  const t0 = Date.now();
  const results = await withEnv({ CONSULT_STRAGGLER_SEC: "0.15" }, () =>
    runPanel({
      order: ["a", "b", "c", "d", "slow"],
      run: fakeRun({ fast: ["a", "b", "c", "d"], slow: ["slow"], slowMs: 3000, aborted }),
      onSettle: (name, r) => settled.push([name, r]),
    }),
  );
  assert.ok(Date.now() - t0 < 1500, "run must not wait for the straggler");
  const cut = results.find((r) => r.engine === "slow");
  assert.equal(cut.ok, false);
  assert.equal(cut.reason, "cut: quorum reached, no answer within +0.15s");
  assert.deepEqual(aborted, ["slow"]);
  assert.equal(settled.filter(([n]) => n === "slow").length, 1);
  assert.equal(results.filter((r) => r.ok).length, 4);
});

test("cutoff: a straggler that answers inside the extra window is kept", async () => {
  const results = await withEnv({ CONSULT_STRAGGLER_SEC: "2" }, () =>
    runPanel({ order: ["a", "b", "c", "slow"], run: fakeRun({ fast: ["a", "b", "c"], slow: ["slow"], slowMs: 150 }) }),
  );
  assert.ok(results.every((r) => r.ok));
});

test("cutoff off: CONSULT_STRAGGLER_SEC=0 and CONSULT_QUORUM=0 keep the old wait-for-all behaviour", async () => {
  for (const env of [{ CONSULT_STRAGGLER_SEC: "0" }, { CONSULT_QUORUM: "0", CONSULT_STRAGGLER_SEC: "0.05" }]) {
    const aborted = [];
    const results = await withEnv(env, () =>
      runPanel({ order: ["a", "b", "c", "slow"], run: fakeRun({ fast: ["a", "b", "c"], slow: ["slow"], slowMs: 300, aborted }) }),
    );
    assert.ok(results.every((r) => r.ok), JSON.stringify(env));
    assert.deepEqual(aborted, []);
  }
});

test("quorum not reached: failures do not count, so nothing is cut", async () => {
  const aborted = [];
  const results = await withEnv({ CONSULT_STRAGGLER_SEC: "0.05" }, () =>
    runPanel({
      order: ["a", "b", "x", "y", "slow"],
      run: fakeRun({ fast: ["a", "b"], failing: ["x", "y"], slow: ["slow"], slowMs: 300, aborted }),
    }),
  );
  assert.deepEqual(aborted, []);
  assert.equal(results.find((r) => r.engine === "slow").ok, true);
});

test("quorum: 0.67 of 9 engines is 6 answers", async () => {
  const names = ["a", "b", "c", "d", "e", "f", "g", "h", "slow"];
  const aborted = [];
  // five answers only: no cut even with a tiny window
  const five = await withEnv({ CONSULT_STRAGGLER_SEC: "0.05" }, () =>
    runPanel({ order: names, run: fakeRun({ fast: ["a", "b", "c", "d", "e"], failing: ["f", "g", "h"], slow: ["slow"], slowMs: 250, aborted }) }),
  );
  assert.equal(five.find((r) => r.engine === "slow").ok, true);
  // six answers: cut
  const six = await withEnv({ CONSULT_STRAGGLER_SEC: "0.05" }, () =>
    runPanel({ order: names, run: fakeRun({ fast: ["a", "b", "c", "d", "e", "f"], failing: ["g", "h"], slow: ["slow"], slowMs: 3000, aborted }) }),
  );
  assert.match(six.find((r) => r.engine === "slow").reason, /^cut: quorum reached/);
});

test("status file: a cut engine is recorded failed with the cut reason, the late result is dropped", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "straggler-status-"));
  const status = createRunStatus({ kind: "all", question: "q", order: ["a", "b", "c", "slow"], dir });
  await withEnv({ CONSULT_STRAGGLER_SEC: "0.1" }, () =>
    runPanel({ order: ["a", "b", "c", "slow"], run: (name) => trackRun(status, name, () => fakeRun({ fast: ["a", "b", "c"], slow: ["slow"], slowMs: 400 })(name)) }),
  );
  await sleep(450); // the abandoned engine finishes now; it must not overwrite the cut
  const rec = JSON.parse(fs.readFileSync(status.file, "utf8"));
  const e = rec.engines.find((x) => x.name === "slow");
  assert.equal(e.state, "failed");
  assert.equal(e.reason, "cut: quorum reached, no answer within +0.1s");
  assert.equal(rec.engines.filter((x) => x.state === "ok").length, 3);
});

test("cutoff kills the child process of a straggler (runCli via the run signal)", async () => {
  let child;
  const results = await withEnv({ CONSULT_STRAGGLER_SEC: "0.1" }, () =>
    runPanel({
      order: ["a", "b", "c", "cli"],
      run: async (name) => {
        if (name !== "cli") return ok(name);
        child = runCli({ cmd: process.execPath, args: ["-e", "setTimeout(()=>{},60000)"], timeoutSec: 60 });
        const res = await child;
        return { engine: name, ok: false, reason: res.aborted ? "aborted" : "ended" };
      },
    }),
  );
  assert.match(results[3].reason, /^cut:/);
  const t0 = Date.now();
  const res = await child;
  assert.equal(res.aborted, true);
  assert.ok(Date.now() - t0 < 10000, "child must be killed, not run its 60 s");
});

test("executeModeAll: the summary names the cut engine and the result is built from the answers", async () => {
  const out = [];
  const code = await withEnv({ CONSULT_STRAGGLER_SEC: "0.1" }, () =>
    executeModeAll(
      { prompt: "q", order: ["a", "b", "c", "slow"], run: fakeRun({ fast: ["a", "b", "c"], slow: ["slow"], slowMs: 3000 }), scoreWanted: false },
      { log: (s) => out.push(s), error: (s) => out.push(s) },
    ),
  );
  assert.equal(code, 0);
  const text = out.join("\n");
  assert.match(text, /answered: a, b, c \|/);
  assert.match(text, /failed: slow: cut: quorum reached, no answer within \+0\.1s/);
});
