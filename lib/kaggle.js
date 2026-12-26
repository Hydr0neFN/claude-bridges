// Kaggle Benchmarks consult engine (two models are in the default order of consult-cli).
// Each question is one private benchmark task (`panel-<12 hex sha256>`).
// Each prompt is stored as a private task in the user's Kaggle account.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { runCli, NotInstalledError } from "./common.js";

export const DEFAULT_KAGGLE_MODEL = "grok-4.7";
export const DEFAULT_KAGGLE_TIMEOUT_SEC = 420;
export const DEFAULT_KAGGLE_CLI = [
  "uvx",
  "--python",
  "3.13",
  "--from",
  "kaggle>=1.8",
  "--with",
  "six",
  "kaggle",
  "benchmarks",
];
export const KAGGLE_MAX_PROMPT_BYTES = 200 * 1024;
export const KAGGLE_MIN_QUOTA_USD = 0.05;

const DISALLOWED_MODEL_RE = /opus|neon/i;
const AUTH_REQUIRED_RE = /Authentication required to call the Kaggle API/i;
const UV_PROGRESS_RE = /^\s*(?:(?:Installed|Resolved|Prepared|Audited|Uninstalled) \d+ packages? in .*|(?:Downloading|Downloaded|Building|Built) .*)$/gm;
export const KAGGLE_LOGIN_HINT = 'uvx --python 3.13 --from "kaggle>=1.8" --with six kaggle auth login';

// Models that ask the same prompt at the same time share ONE push. The entry goes when the last of them ends,
// so a later repeat of the prompt pushes again and cannot read an old answer.
const pushCache = new Map();
const activeAsks = new Map();
// Temp dirs in use; removed on process exit too (the panel may exit while a slow engine still runs).
const liveDirs = new Set();
let exitHook = false;
// Tasks observed with `Public: True` — never run further models on them.
const publicTasks = new Set();

/** Test hook: clear in-memory push promise cache and public-task guards. */
export function resetKaggleCache() {
  pushCache.clear();
  activeAsks.clear();
  publicTasks.clear();
}

/** Resolved Kaggle model: explicit/flag model, else KAGGLE_PANEL_MODEL, else DEFAULT_KAGGLE_MODEL. */
export const kaggleModel = (model, env = process.env) =>
  (model ? String(model).trim() : "") || env.KAGGLE_PANEL_MODEL?.trim() || DEFAULT_KAGGLE_MODEL;

/** Whole-engine timeout in seconds: KAGGLE_TIMEOUT_SEC (positive number) else 420. */
export function kaggleTimeoutSec(env = process.env) {
  const raw = Number(env?.KAGGLE_TIMEOUT_SEC);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_KAGGLE_TIMEOUT_SEC;
}

/** Owner rule: reject any model name containing `opus` or `neon`. */
export const isDisallowedKaggleModel = (model) => DISALLOWED_MODEL_RE.test(String(model ?? ""));

/** Resolve CLI argv prefix from KAGGLE_CLI_JSON (JSON array) or DEFAULT_KAGGLE_CLI. */
export function resolveKaggleCli(env = process.env) {
  const raw = env?.KAGGLE_CLI_JSON;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ok: true, cli: [...DEFAULT_KAGGLE_CLI] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, reason: `invalid KAGGLE_CLI_JSON: ${e.message}` };
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((x) => typeof x !== "string" || !x)) {
    return { ok: false, reason: "invalid KAGGLE_CLI_JSON: expected a non-empty JSON array of strings" };
  }
  return { ok: true, cli: parsed };
}

/** Deterministic private task name for a prompt. */
export function kaggleTaskName(prompt) {
  return `panel-${createHash("sha256").update(String(prompt), "utf8").digest("hex").slice(0, 12)}`;
}

/** Build task.py with the prompt embedded as a JSON string literal decoded via json.loads(). */
export function buildTaskPy(prompt, taskName) {
  const jsonText = JSON.stringify(prompt);
  const pyStringLiteral = JSON.stringify(jsonText);
  return [
    "import json, kaggle_benchmarks as kbench",
    `PROMPT = json.loads(${pyStringLiteral})`,
    `@kbench.task(name=${JSON.stringify(taskName)})`,
    "def panel_question(llm):",
    '    """Panel question: model answers are compared and scored."""',
    "    answer = llm.prompt(PROMPT)",
    '    kbench.assertions.assert_true(bool(answer.strip()), expectation="Gives an answer.")',
    "panel_question.run(llm=kbench.llm)",
    "",
  ].join("\n");
}

/** Parse Daily and Monthly remaining USD values from `kaggle benchmarks quota` output. */
export function parseKaggleQuota(stdout) {
  const text = String(stdout ?? "");
  const out = { daily: null, monthly: null };
  const re = /^\s*(Daily|Monthly)\s+\$?([\d,]+(?:\.\d+)?)\s+\$?([\d,]+(?:\.\d+)?)\s+\$?([\d,]+(?:\.\d+)?)/gim;
  let m;
  while ((m = re.exec(text)) !== null) {
    const period = m[1].toLowerCase();
    const remaining = Number(m[3].replaceAll(",", ""));
    if (Number.isFinite(remaining)) out[period] = remaining;
  }
  return out;
}

/** Verify task status output reports `Public:   False`; record task if `Public: True`. */
export function checkKaggleStatus(stdout, taskName) {
  const text = String(stdout ?? "");
  if (/Public:\s*True/i.test(text)) {
    publicTasks.add(taskName);
    return {
      ok: false,
      reason: `kaggle task ${taskName} is Public: True; stopping and not running further models`,
    };
  }
  if (!/Public:\s+False/.test(text)) {
    return {
      ok: false,
      reason: `kaggle task ${taskName} status did not confirm Public: False`,
    };
  }
  return { ok: true };
}

function extractTextParts(contents) {
  if (typeof contents === "string") return [contents];
  if (!Array.isArray(contents)) return [];
  const texts = [];
  for (const item of contents) {
    if (/user$/i.test(String(item?.role ?? ""))) continue; // the prompt is never the answer
    if (typeof item === "string") {
      texts.push(item);
    } else if (typeof item?.text === "string") {
      texts.push(item.text);
    } else if (Array.isArray(item?.parts)) {
      for (const p of item.parts) {
        if (typeof p === "string") texts.push(p);
        else if (typeof p?.text === "string") texts.push(p.text);
      }
    }
  }
  return texts;
}

/** Extract answer or structured error from a downloaded `.run.json` object. */
export function parseKaggleRunJson(data, label) {
  const errorMessage = typeof data?.errorMessage === "string" ? data.errorMessage : "";
  if (errorMessage.includes("was not found")) {
    return { engine: label, ok: false, reason: "model not available on Kaggle" };
  }
  const state = typeof data?.state === "string" ? data.state : "";
  if (state.endsWith("_ERRORED")) {
    const tail = errorMessage.trim().slice(-300);
    return { engine: label, ok: false, reason: tail ? `${state}: ${tail}` : state };
  }
  const contents = data?.conversations?.[0]?.requests?.[0]?.contents;
  const parts = extractTextParts(contents);
  const answer = parts.length ? parts[parts.length - 1] : "";
  if (!String(answer).trim()) {
    return { engine: label, ok: false, reason: "empty answer in .run.json" };
  }
  return { engine: label, ok: true, body: answer };
}

function listFilesRecursive(dir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** Find downloaded `.run.json` file for `model` under `rootDir`. */
export function findRunJson(rootDir, model) {
  const files = listFilesRecursive(rootDir).filter((f) => f.endsWith(".run.json"));
  if (!files.length) return null;
  // The kaggle CLI stores `xai/grok-4.7@default` as `grok-4.7-default`.
  const cliSlug = model.split("/").pop().replaceAll("@", "-");
  const candidates = [...new Set([model, cliSlug, model.replaceAll("/", "-"), model.replaceAll("/", "_")])];
  const byRunId = (a, b) => a.localeCompare(b, "en", { numeric: true });
  const matches = (file, caseInsensitive) => {
    const rel = path.relative(rootDir, file);
    const dirParts = rel.split(path.sep).slice(0, -1);
    const posixDir = dirParts.join("/");
    const norm = (s) => (caseInsensitive ? s.toLowerCase() : s);
    const pDir = norm(posixDir);
    return candidates.some((c) => {
      const nc = norm(c);
      return dirParts.some((seg) => norm(seg) === nc) || pDir === nc || pDir.startsWith(`${nc}/`) || pDir.endsWith(`/${nc}`) || pDir.includes(`/${nc}/`);
    });
  };
  const exact = files.filter((f) => matches(f, false)).sort(byRunId);
  if (exact.length) return exact[exact.length - 1];
  const loose = files.filter((f) => matches(f, true)).sort(byRunId);
  return loose.length ? loose[loose.length - 1] : null;
}

function makeLiveDir(prefix) {
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => {
      for (const d of [...liveDirs]) safeRm(d);
    });
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  liveDirs.add(dir);
  return dir;
}

function safeRm(dir) {
  liveDirs.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort cleanup */
  }
}

function formatLaunchError(e) {
  if (e instanceof NotInstalledError) return e.message.replace(/^[^:]+: /, "");
  if (e?.code === "ENOENT") return `not installed (${e.message})`;
  return `launch failed: ${e.message}`;
}

async function execKaggle(cli, args, { cwd, timeoutSec, env, label }) {
  const [cmd, ...pre] = cli;
  let res;
  try {
    res = await runCli({
      cmd,
      args: [...pre, ...args],
      cwd,
      timeoutSec,
      env: { ...env, PYTHONUTF8: "1" },
    });
  } catch (e) {
    return { engine: label, ok: false, reason: formatLaunchError(e) };
  }
  if (res.timedOut) {
    return { engine: label, ok: false, timedOut: true, reason: `timed out after ${timeoutSec}s` };
  }
  if (res.aborted) {
    return { engine: label, ok: false, aborted: true, reason: "aborted" };
  }
  if (res.code !== 0) {
    // The CLI reports a missing login on stdout.
    if (AUTH_REQUIRED_RE.test(`${res.stdout}\n${res.stderr}`)) {
      return { engine: label, ok: false, reason: `not logged in to Kaggle; run: ${KAGGLE_LOGIN_HINT}` };
    }
    // stderr holds the error; stdout is mostly progress lines. uvx install notes on stderr are not errors.
    const errText = (res.stderr || "").replace(UV_PROGRESS_RE, "").trim();
    const tail = (errText || (res.stdout || "").trim()).slice(-400);
    return { engine: label, ok: false, reason: `exit ${res.code}${tail ? `: ${tail}` : ""}`, stderr: res.stderr || "", stdout: res.stdout || "" };
  }
  return { ok: true, stdout: res.stdout || "", stderr: res.stderr || "" };
}

async function ensurePushed({ taskName, prompt, cli, env, remainingSec, totalTimeoutSec, label }) {
  if (publicTasks.has(taskName)) {
    return {
      engine: label,
      ok: false,
      reason: `kaggle task ${taskName} is Public: True; stopping and not running further models`,
    };
  }
  const existing = pushCache.get(taskName);
  if (existing) return existing;

  const p = (async () => {
    let pushDir;
    try {
      pushDir = makeLiveDir("consult-kaggle-push-");
      fs.writeFileSync(path.join(pushDir, "task.py"), buildTaskPy(prompt, taskName), "utf8");
      const rem = remainingSec();
      if (rem <= 0) {
        return { engine: label, ok: false, timedOut: true, reason: `timed out after ${totalTimeoutSec}s` };
      }
      const waitSec = Math.max(1, Math.floor(rem));
      const res = await execKaggle(cli, ["tasks", "push", taskName, "-f", "task.py", "--wait", String(waitSec)], {
        cwd: pushDir,
        timeoutSec: rem,
        env,
        label,
      });
      if (!res.ok) return res;
      return { ok: true };
    } catch (e) {
      return { engine: label, ok: false, reason: e.message };
    } finally {
      if (pushDir) safeRm(pushDir);
    }
  })();

  pushCache.set(taskName, p);
  const settled = await p;
  if (!settled.ok && pushCache.get(taskName) === p) {
    pushCache.delete(taskName);
  }
  return settled;
}

/** Run one prompt against one Kaggle Benchmarks model. */
export async function kaggleAsk(opts = {}) {
  const taskName = kaggleTaskName(String(opts.prompt ?? ""));
  activeAsks.set(taskName, (activeAsks.get(taskName) ?? 0) + 1);
  try {
    return await askOnce(opts, taskName);
  } finally {
    const left = (activeAsks.get(taskName) ?? 1) - 1;
    if (left > 0) activeAsks.set(taskName, left);
    else {
      activeAsks.delete(taskName);
      pushCache.delete(taskName);
    }
  }
}

async function askOnce({ prompt, timeoutSec, model, env = process.env }, taskName) {
  const chosenModel = kaggleModel(model, env);
  const label = `kaggle:${chosenModel}`;

  if (isDisallowedKaggleModel(chosenModel)) {
    return { engine: label, ok: false, reason: `refused model "${chosenModel}" (owner rule: opus and neon are disallowed)` };
  }

  const promptStr = String(prompt ?? "");
  const bytes = Buffer.byteLength(promptStr, "utf8");
  if (bytes > KAGGLE_MAX_PROMPT_BYTES) {
    return { engine: label, ok: false, reason: `prompt too large (${bytes} bytes; max ${KAGGLE_MAX_PROMPT_BYTES})` };
  }

  const cliInfo = resolveKaggleCli(env);
  if (!cliInfo.ok) {
    return { engine: label, ok: false, reason: cliInfo.reason };
  }
  const { cli } = cliInfo;

  const budgetSec = Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0
    ? Number(timeoutSec)
    : kaggleTimeoutSec(env);
  const deadlineMs = Date.now() + budgetSec * 1000;
  const remainingSec = () => (deadlineMs - Date.now()) / 1000;
  const timeoutResult = () => ({ engine: label, ok: false, timedOut: true, reason: `timed out after ${budgetSec}s` });

  // Stop early if an earlier call already discovered this task is public.
  if (publicTasks.has(taskName)) {
    return { engine: label, ok: false, reason: `kaggle task ${taskName} is Public: True; stopping and not running further models` };
  }

  // Step a: quota check.
  const qRem = remainingSec();
  if (qRem <= 0) return timeoutResult();
  const quotaRes = await execKaggle(cli, ["quota"], { timeoutSec: qRem, env, label });
  if (!quotaRes.ok) {
    return quotaRes.timedOut ? timeoutResult() : { engine: label, ok: false, reason: `quota check failed: ${quotaRes.reason}` };
  }
  const quota = parseKaggleQuota(quotaRes.stdout);
  if (quota.daily === null || quota.monthly === null) {
    return { engine: label, ok: false, reason: "could not parse Kaggle quota output (missing Daily or Monthly row)" };
  }
  if (quota.daily < KAGGLE_MIN_QUOTA_USD || quota.monthly < KAGGLE_MIN_QUOTA_USD) {
    return {
      engine: label,
      ok: false,
      status: "quota",
      skipped: true,
      reason: `skipped: quota remaining below $${KAGGLE_MIN_QUOTA_USD.toFixed(2)} (daily $${quota.daily.toFixed(2)}, monthly $${quota.monthly.toFixed(2)})`,
    };
  }

  // Step b & c: write task.py in temp dir and share one push promise per taskName.
  const pushRes = await ensurePushed({ taskName, prompt: promptStr, cli, env, remainingSec, totalTimeoutSec: budgetSec, label });
  if (!pushRes.ok) {
    return pushRes.timedOut ? timeoutResult() : { engine: label, ok: false, reason: `tasks push failed: ${pushRes.reason}` };
  }

  // Re-check public guard in case another concurrent model detected Public: True while we waited on push.
  if (publicTasks.has(taskName)) {
    return { engine: label, ok: false, reason: `kaggle task ${taskName} is Public: True; stopping and not running further models` };
  }

  // Step d1: tasks run <name> -m <model> --wait <s>
  const runRem = remainingSec();
  if (runRem <= 0) return timeoutResult();
  const runWaitSec = Math.max(1, Math.floor(runRem));
  const runRes = await execKaggle(cli, ["tasks", "run", taskName, "-m", chosenModel, "--wait", String(runWaitSec)], {
    timeoutSec: runRem,
    env,
    label,
  });
  if (!runRes.ok) {
    if (runRes.timedOut) return timeoutResult();
    if (`${runRes.stderr || ""}\n${runRes.stdout || ""}`.includes("was not found")) {
      return { engine: label, ok: false, reason: "model not available on Kaggle" };
    }
    return { engine: label, ok: false, reason: `tasks run failed: ${runRes.reason}` };
  }

  // Step d2 & e: tasks status <name> — verify Public:   False before downloading.
  const statusRem = remainingSec();
  if (statusRem <= 0) return timeoutResult();
  const statusRes = await execKaggle(cli, ["tasks", "status", taskName], { timeoutSec: statusRem, env, label });
  if (!statusRes.ok) {
    return statusRes.timedOut ? timeoutResult() : { engine: label, ok: false, reason: `tasks status failed: ${statusRes.reason}` };
  }
  const privacy = checkKaggleStatus(statusRes.stdout, taskName);
  if (!privacy.ok) {
    return { engine: label, ok: false, reason: privacy.reason };
  }

  // Step d3, f, g: download into temp dir, parse .run.json, always remove temp dir.
  let dlDir;
  try {
    dlDir = makeLiveDir("consult-kaggle-dl-");
    const dlRem = remainingSec();
    if (dlRem <= 0) return timeoutResult();
    const dlRes = await execKaggle(cli, ["tasks", "download", taskName, "-m", chosenModel, "-o", dlDir], {
      timeoutSec: dlRem,
      env,
      label,
    });
    if (!dlRes.ok) {
      if (dlRes.timedOut) return timeoutResult();
      if (`${dlRes.stderr || ""}\n${dlRes.stdout || ""}`.includes("was not found")) {
        return { engine: label, ok: false, reason: "model not available on Kaggle" };
      }
      return { engine: label, ok: false, reason: `tasks download failed: ${dlRes.reason}` };
    }
    const runFile = findRunJson(dlDir, chosenModel);
    if (!runFile) {
      return { engine: label, ok: false, reason: `no .run.json found for model "${chosenModel}" in download output` };
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(runFile, "utf8"));
    } catch (e) {
      return { engine: label, ok: false, reason: `invalid .run.json: ${e.message}` };
    }
    return parseKaggleRunJson(parsed, label);
  } catch (e) {
    return { engine: label, ok: false, reason: e.message };
  } finally {
    if (dlDir) safeRm(dlDir);
  }
}
