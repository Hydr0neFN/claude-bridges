import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultOrder, parseArgs, parseOrder, parseOrderDetailed } from "../lib/args.js";
import {
  ENGINES,
  MODEL_ENGINES,
  DEFAULT_KAGGLE_MODEL,
  DEFAULT_KAGGLE_TIMEOUT_SEC,
  kaggleModel,
  kaggleTimeoutSec,
  panelModels,
  runSpec,
} from "../lib/engines.js";
import {
  DEFAULT_KAGGLE_CLI,
  KAGGLE_MAX_PROMPT_BYTES,
  buildTaskPy,
  findRunJson,
  kaggleTaskName,
  parseKaggleQuota,
  parseKaggleRunJson,
  resetKaggleCache,
} from "../lib/kaggle.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_SCRIPT = path.join(ROOT, "consult-cli.js");

const QUOTA_OK = [
  "period   used   remaining  total    refillAt",
  "-------  -----  ---------  -------  --------",
  "Daily    $0.03  $9.97      $10.00   2026-12-27T08:33:23.856000",
  "Monthly  $0.03  $99.97     $100.00  2027-01-25T08:33:23.855000",
].join("\n");

const STATUS_PRIVATE = "Task: panel-test\nPublic:   False\n";
const STATUS_PUBLIC = "Task: panel-test\nPublic:   True\n";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cb-kaggle-test-"));
}

/**
 * Write a fake Kaggle CLI node script driven by a JSON config file.
 * Logs every invocation as a JSON line to `logFile`.
 */
function makeFakeCli(dir, config = {}) {
  const scriptPath = path.join(dir, "fake-kaggle.mjs");
  const logFile = path.join(dir, "calls.jsonl");
  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify(config), "utf8");

  const code = `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgFile)}, "utf8"));
const logFile = ${JSON.stringify(logFile)};

const entry = {
  args,
  cwd: process.cwd(),
  pythonUtf8: process.env.PYTHONUTF8,
};

if (args[0] === "tasks" && args[1] === "push") {
  const fIdx = args.indexOf("-f");
  if (fIdx >= 0 && args[fIdx + 1]) {
    const taskFile = path.resolve(process.cwd(), args[fIdx + 1]);
    if (fs.existsSync(taskFile)) {
      entry.taskPy = fs.readFileSync(taskFile, "utf8");
    }
  }
}

fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n", "utf8");

if (cfg.sleepPidFile) {
  fs.writeFileSync(cfg.sleepPidFile, String(process.pid), "utf8");
  setTimeout(() => process.exit(0), cfg.sleepMs ?? 15000);
} else if (args[0] === "quota") {
  process.stdout.write(cfg.quota ?? ${JSON.stringify(QUOTA_OK)});
  process.exit(cfg.quotaCode ?? 0);
} else if (args[0] === "tasks" && args[1] === "push") {
  if (cfg.pushDelayMs) {
    await new Promise((r) => setTimeout(r, cfg.pushDelayMs));
  }
  if (cfg.pushStderr) process.stderr.write(cfg.pushStderr);
  process.stdout.write(cfg.pushStdout ?? "pushed\\n");
  process.exit(cfg.pushCode ?? 0);
} else if (args[0] === "tasks" && args[1] === "run") {
  if (cfg.runStderr) process.stderr.write(cfg.runStderr);
  process.stdout.write(cfg.runStdout ?? "ran\\n");
  process.exit(cfg.runCode ?? 0);
} else if (args[0] === "tasks" && args[1] === "status") {
  process.stdout.write(cfg.status ?? ${JSON.stringify(STATUS_PRIVATE)});
  process.exit(cfg.statusCode ?? 0);
} else if (args[0] === "tasks" && args[1] === "download") {
  const mIdx = args.indexOf("-m");
  const oIdx = args.indexOf("-o");
  const model = mIdx >= 0 ? args[mIdx + 1] : "unknown";
  const outDir = oIdx >= 0 ? args[oIdx + 1] : process.cwd();
  if (cfg.downloadCode && cfg.downloadCode !== 0) {
    if (cfg.downloadStderr) process.stderr.write(cfg.downloadStderr);
    process.exit(cfg.downloadCode);
  }
  const targetDir = path.join(outDir, "nested", model, "run1");
  fs.mkdirSync(targetDir, { recursive: true });
  const payload = cfg.runJsonByModel?.[model] ?? cfg.runJson ?? {
    state: "SUCCEEDED",
    conversations: [
      {
        requests: [
          {
            contents: [
              { role: "user", parts: [{ text: "question" }] },
              { role: "model", parts: [{ text: "first part" }, { text: "answer from " + model }] },
            ],
          },
        ],
      },
    ],
  };
  fs.writeFileSync(path.join(targetDir, "result.run.json"), JSON.stringify(payload), "utf8");
  process.exit(0);
} else {
  process.stderr.write("unexpected args: " + args.join(" "));
  process.exit(1);
}
`;
  fs.writeFileSync(scriptPath, code, "utf8");
  return {
    cliJson: JSON.stringify([process.execPath, scriptPath]),
    logFile,
    readCalls() {
      if (!fs.existsSync(logFile)) return [];
      return fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

test("kaggle: defaults, constants, order, flags, and panelModels", () => {
  assert.equal(DEFAULT_KAGGLE_MODEL, "grok-4.7");
  assert.equal(DEFAULT_KAGGLE_TIMEOUT_SEC, 420);
  assert.deepEqual(DEFAULT_KAGGLE_CLI, [
    "uvx", "--python", "3.13", "--from", "kaggle>=1.8", "--with", "six", "kaggle", "benchmarks",
  ]);
  assert.equal(MODEL_ENGINES.includes("kaggle"), true);
  assert.equal(parseOrder(undefined).includes("kaggle"), false);
  assert.equal(parseOrder("").includes("kaggle"), false);
  for (const os of ["win32", "darwin"]) assert.deepEqual(parseOrder(defaultOrder(os, {})).filter((e) => /kaggle|astra/.test(e)), ["kaggle"]);
  assert.deepEqual(parseOrderDetailed("kaggle,kaggle:grok-4.7").order, ["kaggle"]);
  assert.deepEqual(parseOrderDetailed("kaggle:grok-4.7,kaggle:gpt-6.3-astra").order, ["kaggle", "kaggle:gpt-6.3-astra"]);
  assert.equal(parseArgs(["--kaggle-model", "grok-4.7", "hi"]).kaggleModel, "grok-4.7");
  assert.equal(kaggleModel(undefined, { KAGGLE_PANEL_MODEL: "custom-m" }), "custom-m");
  assert.equal(kaggleModel("flag-m", { KAGGLE_PANEL_MODEL: "custom-m" }), "flag-m");
  assert.equal(kaggleTimeoutSec({}), 420);
  assert.equal(kaggleTimeoutSec({ KAGGLE_TIMEOUT_SEC: "90" }), 90);
  assert.equal(kaggleTimeoutSec({ KAGGLE_TIMEOUT_SEC: "bad" }), 420);
  assert.equal(panelModels({ kaggleModel: "grok-4.7" }).kaggle, "grok-4.7");
  assert.equal(panelModels({}, { KAGGLE_PANEL_MODEL: "env-m" }).kaggle, "env-m");
});

test("kaggle: CLI --help mentions --kaggle-model and the private-task notice", () => {
  const r = spawnSync(process.execPath, [CLI_SCRIPT, "--help"], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--kaggle-model/);
  assert.match(r.stdout, /kaggle: each prompt is stored as a private task/i);
});

test("kaggle: lib/kaggle.js never contains or calls publish", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "kaggle.js"), "utf8");
  assert.doesNotMatch(src, /publish/i);
});

test("kaggle: good run follows quota -> push -> run -> status -> download, sets PYTHONUTF8=1, cleans temp dirs", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = makeFakeCli(dir);
  const prompt = "good-run-unique-prompt-" + Date.now();
  const expectedTask = kaggleTaskName(prompt);

  const r = await ENGINES.kaggle({
    prompt,
    model: "gpt-6.3-astra",
    env: { KAGGLE_CLI_JSON: fake.cliJson },
  });

  assert.equal(r.ok, true);
  assert.equal(r.engine, "kaggle:gpt-6.3-astra");
  assert.equal(r.body, "answer from gpt-6.3-astra");

  const calls = fake.readCalls();
  assert.deepEqual(
    calls.map((c) => c.args.slice(0, c.args[0] === "quota" ? 1 : 2)),
    [
      ["quota"],
      ["tasks", "push"],
      ["tasks", "run"],
      ["tasks", "status"],
      ["tasks", "download"],
    ],
  );
  assert.equal(calls[1].args[2], expectedTask);
  assert.equal(calls[1].args[3], "-f");
  assert.equal(calls[1].args[4], "task.py");
  assert.equal(calls[1].args[5], "--wait");
  assert.equal(calls[2].args[2], expectedTask);
  assert.equal(calls[2].args[3], "-m");
  assert.equal(calls[2].args[4], "gpt-6.3-astra");
  assert.equal(calls[2].args[5], "--wait");
  assert.equal(calls[3].args[2], expectedTask);
  assert.equal(calls[4].args[2], expectedTask);
  assert.equal(calls[4].args[3], "-m");
  assert.equal(calls[4].args[4], "gpt-6.3-astra");
  assert.equal(calls[4].args[5], "-o");

  for (const c of calls) assert.equal(c.pythonUtf8, "1");

  // Both temp dirs (push cwd and download -o dir) must be cleaned up.
  assert.equal(fs.existsSync(calls[1].cwd), false, "push temp dir removed");
  assert.equal(fs.existsSync(calls[4].args[6]), false, "download temp dir removed");
});

test("kaggle: two models with the same prompt share one push", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = makeFakeCli(dir, { pushDelayMs: 60 });
  const prompt = "shared-push-prompt-" + Date.now();
  const env = { KAGGLE_CLI_JSON: fake.cliJson };

  const [r1, r2] = await Promise.all([
    ENGINES.kaggle({ prompt, model: "gpt-6.3-astra", env }),
    ENGINES.kaggle({ prompt, model: "grok-4.7", env }),
  ]);

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.body, "answer from gpt-6.3-astra");
  assert.equal(r2.body, "answer from grok-4.7");

  const calls = fake.readCalls();
  const pushes = calls.filter((c) => c.args[0] === "tasks" && c.args[1] === "push");
  const runs = calls.filter((c) => c.args[0] === "tasks" && c.args[1] === "run");
  assert.equal(pushes.length, 1);
  assert.equal(runs.length, 2);
});

test("kaggle: opus and neon models are refused with no spawn", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = makeFakeCli(dir);

  for (const bad of ["claude-opus-4", "OPUS-latest", "gemini-neon-high", "vendor/Neon"]) {
    const r = await ENGINES.kaggle({
      prompt: "hi",
      model: bad,
      env: { KAGGLE_CLI_JSON: fake.cliJson },
    });
    assert.equal(r.ok, false);
    assert.match(r.reason, /opus|neon/i);
  }
  assert.equal(fake.readCalls().length, 0);
});

test("kaggle: low daily or monthly quota skips with status 'quota' and no push", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const lowDaily = [
    "period   used   remaining  total    refillAt",
    "-------  -----  ---------  -------  --------",
    "Daily    $9.96  $0.04      $10.00   2026-12-27T08:33:23.856000",
    "Monthly  $9.50  $90.50     $100.00  2027-01-25T08:33:23.855000",
  ].join("\n");
  const lowMonthly = [
    "period   used    remaining  total    refillAt",
    "-------  ------  ---------  -------  --------",
    "Daily    $0.03   $9.97      $10.00   2026-12-27T08:33:23.856000",
    "Monthly  $99.97  $0.03      $100.00  2027-01-25T08:33:23.855000",
  ].join("\n");

  for (const [label, quota] of [["daily", lowDaily], ["monthly", lowMonthly]]) {
    resetKaggleCache();
    const sub = path.join(dir, label);
    fs.mkdirSync(sub, { recursive: true });
    const fake = makeFakeCli(sub, { quota });
    const r = await ENGINES.kaggle({
      prompt: `quota-${label}-${Date.now()}`,
      model: "gpt-6.3-astra",
      env: { KAGGLE_CLI_JSON: fake.cliJson },
    });
    assert.equal(r.ok, false);
    assert.equal(r.status, "quota");
    assert.equal(r.skipped, true);
    assert.match(r.reason, /^skipped: quota remaining below \$0\.05/);
    const calls = fake.readCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[0], "quota");
  }
});

test("kaggle: a later repeat of the same prompt pushes again", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = makeFakeCli(dir);
  const ask = () => ENGINES.kaggle({ prompt: "repeat-prompt", model: "grok-4.7", env: { KAGGLE_CLI_JSON: fake.cliJson } });
  assert.equal((await ask()).ok, true);
  assert.equal((await ask()).ok, true);
  assert.equal(fake.readCalls().filter((c) => c.args[1] === "push").length, 2);
});

test("kaggle: a run file without an assistant message is an empty answer, never the prompt", () => {
  const run = (contents) => ({ state: "BENCHMARK_TASK_RUN_STATE_COMPLETED", conversations: [{ requests: [{ contents }] }] });
  const user = { role: "CONTENT_ROLE_USER", parts: [{ text: "my prompt" }] };
  const only = parseKaggleRunJson(run([user]), "kaggle:x");
  assert.equal(only.ok, false);
  assert.match(only.reason, /empty answer/);
  const both = parseKaggleRunJson(run([user, { role: "CONTENT_ROLE_ASSISTANT", parts: [{ text: "hello" }] }]), "kaggle:x");
  assert.equal(both.body, "hello");
});

test("kaggle: findRunJson knows the CLI directory names and takes the newest run id", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [d, id] of [["grok-4.7-default", "9999999"], ["grok-4.7-default", "10000000"], ["other", "20000000"]]) {
    const sub = path.join(dir, "task", d, id);
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "a.run.json"), "{}");
  }
  assert.match(findRunJson(dir, "xai/grok-4.7@default"), /10000000/);
});

test("kaggle: a failed step reports stderr, not the progress lines of stdout", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, "noisy.mjs");
  fs.writeFileSync(cli, 'process.stdout.write("progress ".repeat(100)); process.stderr.write("REAL ERROR"); process.exitCode = 1;');
  const r = await ENGINES.kaggle({ prompt: "noisy", env: { KAGGLE_CLI_JSON: JSON.stringify([process.execPath, cli]) } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /REAL ERROR/);
  assert.doesNotMatch(r.reason, /progress/);
});

test("kaggle: uvx install notes on stderr do not hide the error on stdout", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, "uv.mjs");
  fs.writeFileSync(cli, 'process.stderr.write("Installed 33 packages in 30ms\\n"); process.stdout.write("REAL ERROR"); process.exitCode = 1;');
  const r = await ENGINES.kaggle({ prompt: "uv noise", env: { KAGGLE_CLI_JSON: JSON.stringify([process.execPath, cli]) } });
  assert.match(r.reason, /REAL ERROR/);
  assert.doesNotMatch(r.reason, /Installed/);
});

test("kaggle: a missing login says how to log in", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, "noauth.mjs");
  fs.writeFileSync(cli, 'process.stderr.write("Installed 33 packages in 30ms\\n"); process.stdout.write("Authentication required to call the Kaggle API.\\n\\nOption B"); process.exitCode = 1;');
  const r = await ENGINES.kaggle({ prompt: "no auth", env: { KAGGLE_CLI_JSON: JSON.stringify([process.execPath, cli]) } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /not logged in to Kaggle; run: uvx .*kaggle auth login/);
});

test("kaggle: parseKaggleQuota parses sample output", () => {
  assert.deepEqual(parseKaggleQuota(QUOTA_OK), { daily: 9.97, monthly: 99.97 });
});

test("kaggle: Public True stops download and prevents further models", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = makeFakeCli(dir, { status: STATUS_PUBLIC });
  const prompt = "public-true-prompt-" + Date.now();
  const env = { KAGGLE_CLI_JSON: fake.cliJson };

  const r1 = await ENGINES.kaggle({ prompt, model: "gpt-6.3-astra", env });
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /Public:\s*True/i);

  const r2 = await ENGINES.kaggle({ prompt, model: "grok-4.7", env });
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /Public:\s*True/i);

  const calls = fake.readCalls();
  const downloads = calls.filter((c) => c.args[0] === "tasks" && c.args[1] === "download");
  const runs = calls.filter((c) => c.args[0] === "tasks" && c.args[1] === "run");
  assert.equal(downloads.length, 0);
  assert.equal(runs.length, 1);
});

test("kaggle: _ERRORED returns last 300 chars of errorMessage; 'was not found' returns model not available", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const longMsg = "PREFIX_" + "x".repeat(350) + "_TAIL_END";
  const fake = makeFakeCli(dir, {
    runJsonByModel: {
      "gpt-6.3-astra": { state: "TASK_ERRORED", errorMessage: longMsg },
      "grok-4.7": { state: "TASK_ERRORED", errorMessage: "Model grok-4.7 was not found in catalog" },
    },
  });
  const prompt = "errored-prompt-" + Date.now();
  const env = { KAGGLE_CLI_JSON: fake.cliJson };

  const r1 = await ENGINES.kaggle({ prompt, model: "gpt-6.3-astra", env });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason.includes(longMsg.slice(-300)), true);
  assert.equal(r1.reason.includes("PREFIX_"), false);

  const r2 = await ENGINES.kaggle({ prompt, model: "grok-4.7", env });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, "model not available on Kaggle");
});

test("kaggle: quotes, newlines, backslashes, and zh-TW survive in task.py", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tricky = 'Line1 "double" \'single\'\nLine2 \\backslash\\ \\\\n\t中文繁體測試\r\n"""triple"""';
  const fake = makeFakeCli(dir);

  const r = await ENGINES.kaggle({
    prompt: tricky,
    model: "gpt-6.3-astra",
    env: { KAGGLE_CLI_JSON: fake.cliJson },
  });
  assert.equal(r.ok, true);

  const pushCall = fake.readCalls().find((c) => c.args[0] === "tasks" && c.args[1] === "push");
  assert.ok(pushCall?.taskPy);
  assert.match(pushCall.taskPy, /^import json, kaggle_benchmarks as kbench\nPROMPT = json\.loads\(/);
  assert.match(pushCall.taskPy, /panel_question\.run\(llm=kbench\.llm\)/);

  const m = pushCall.taskPy.match(/^PROMPT = json\.loads\((.+)\)$/m);
  assert.ok(m, "PROMPT = json.loads(...) line present");
  const jsonStr = JSON.parse(m[1]);
  const roundTripped = JSON.parse(jsonStr);
  assert.equal(roundTripped, tricky);

  // Also sanity-check buildTaskPy directly.
  assert.equal(buildTaskPy(tricky, kaggleTaskName(tricky)), pushCall.taskPy);
});

test("kaggle: prompt over 200 KB is rejected with no spawn", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = makeFakeCli(dir);

  const r = await ENGINES.kaggle({
    prompt: "a".repeat(KAGGLE_MAX_PROMPT_BYTES + 1),
    model: "gpt-6.3-astra",
    env: { KAGGLE_CLI_JSON: fake.cliJson },
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /too large/i);
  assert.equal(fake.readCalls().length, 0);
});

test("kaggle: timeout kills the child process", async (t) => {
  resetKaggleCache();
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sleepPidFile = path.join(dir, "child.pid");
  const fake = makeFakeCli(dir, { sleepPidFile, sleepMs: 15000 });

  const start = Date.now();
  const r = await runSpec("kaggle:gpt-6.3-astra", {
    prompt: "timeout-test-" + Date.now(),
    env: { KAGGLE_CLI_JSON: fake.cliJson, KAGGLE_TIMEOUT_SEC: "0.4" },
  });
  const elapsed = Date.now() - start;

  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.match(r.reason, /timed out/i);
  assert.ok(elapsed < 5000, `expected quick timeout, got ${elapsed}ms`);

  if (fs.existsSync(sleepPidFile)) {
    const pid = Number(fs.readFileSync(sleepPidFile, "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    // Give OS a brief moment to finish reaping.
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(isPidAlive(pid), false, `child pid ${pid} should be killed`);
  }
});
