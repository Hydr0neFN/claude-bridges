// Engine runners used by consult-bridge and consult-cli. Binary resolution is
// shared with the legacy solo bridges through lib/common.js. Every engine
// resolves to { engine, ok, body } or { engine, ok: false, reason }.

import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import https from "node:https";
import { randomUUID, sign as cryptoSign } from "node:crypto";
import { runCli, getRunSignal, resolveCopilot, resolveCodex, resolveAgy, resolveGrok, resolveOpenCode, NotInstalledError } from "./common.js";
import { parseLimit, recordLock, activeLocks, lockFile, localTime, lockedReason, setLockPolicy } from "./locks.js";
import { DEFAULT_KAGGLE_MODEL, DEFAULT_KAGGLE_TIMEOUT_SEC, kaggleAsk, kaggleModel, kaggleTimeoutSec } from "./kaggle.js";
export { DEFAULT_KAGGLE_MODEL, DEFAULT_KAGGLE_TIMEOUT_SEC, kaggleModel, kaggleTimeoutSec };

// Same restrictive posture as copilot-bridge: no writes, read/search/git-gh only.
const COPILOT_PERM_ARGS = [
  "-s",
  "--no-color",
  "--no-ask-user",
  "--deny-tool=write",
  "--allow-tool=shell(ls)",
  "--allow-tool=shell(dir)",
  "--allow-tool=shell(cat)",
  "--allow-tool=shell(type)",
  "--allow-tool=shell(head)",
  "--allow-tool=shell(tail)",
  "--allow-tool=shell(grep)",
  "--allow-tool=shell(rg)",
  "--allow-tool=shell(find)",
  "--allow-tool=shell(pwd)",
  "--allow-tool=shell(wc)",
  "--allow-tool=shell(git:*)",
  "--allow-tool=shell(gh:*)",
];

// deeperseeker proxy (DeepSeek web account fronted as an OpenAI-compatible API).
// Unlike the CLI engines this one is a plain HTTP call: it has no cwd, no shell
// and no file access, so it only ever sees the prompt text.
function deepseekCreds() {
  const base = process.env.DEEPSEEKER_BASE || "http://127.0.0.1:4000";
  const model = process.env.DEEPSEEKER_MODEL || "v4.1flash";
  let key = process.env.DEEPSEEKER_API_KEY || "";
  if (!key) {
    // Secret lives in the proxy's own .env so it never lands in this repo.
    const envPath =
      process.env.DEEPSEEKER_ENV_PATH ||
      path.join(os.homedir(), "Claude", "deeperseeker", ".env");
    try {
      const m = fs.readFileSync(envPath, "utf8").match(/^DEEPSEEKER_API_KEY=(.*)$/m);
      if (m) key = m[1].trim();
    } catch {
      /* proxy not installed on this machine */
    }
  }
  return { base, model, key };
}

// Defence in depth: a key must never reach a failure reason, an out-dir file or a log.
const NIM_KEY_RE = /nvapi-[A-Za-z0-9_-]+/g;
const OPENROUTER_KEY_RE = /sk-or-[A-Za-z0-9_-]+/g;
// Classic keys are AIza + 35 chars; newer AI Studio keys are AQ. + a token (seen 2026-11-06).
const GEMINI_KEY_RE = /AIza[0-9A-Za-z_-]{35}|AQ\.[A-Za-z0-9_-]{20,}/g;

// DeepSeek keys are sk- plus 32 alphanumerics; sk-or- (OpenRouter) is masked first and never matches this.
const DEEPSEEK_KEY_RE = /sk-[A-Za-z0-9]{24,}/g;
// Databricks PATs start with dapi.
const DATABRICKS_KEY_RE = /dapi[A-Za-z0-9_-]{8,}/g;

/** Mask NIM-, OpenRouter-, Gemini-, DeepSeek- and Databricks-style keys (and `secret`, if given) in text bound for user-visible output. */
export function redact(text, secret) {
  let out = String(text).replace(NIM_KEY_RE, "nvapi-***").replace(OPENROUTER_KEY_RE, "sk-or-***").replace(GEMINI_KEY_RE, (k) => (k.startsWith("AQ.") ? "AQ.***" : "AIza***")).replace(DEEPSEEK_KEY_RE, "sk-***").replace(DATABRICKS_KEY_RE, "dapi***");
  if (secret) out = out.split(secret).join("***");
  return out;
}

const fail = (engine, reason) => ({ engine, ok: false, reason: redact(reason) });

/** Map a spawn/resolve error to a clear failure (never a raw ENOENT). */
export function launchFailure(engine, e) {
  if (e instanceof NotInstalledError) return fail(engine, e.message.replace(/^[^:]+: /, ""));
  if (e.code === "ENOENT") return fail(engine, `not installed (${e.message})`);
  return fail(engine, `launch failed: ${e.message}`);
}

function outcome(engine, res, body, timeoutSec) {
  const stderrTail = res.stderr.trim().slice(-400);
  if (res.timedOut) return fail(engine, `timed out after ${timeoutSec}s`);
  if (res.code !== 0) return fail(engine, `exit ${res.code}${stderrTail ? `: ${stderrTail}` : ""}`);
  if (!body) return fail(engine, `empty output${stderrTail ? `: ${stderrTail}` : ""}`);
  return { engine, ok: true, body };
}

/** Run a CLI engine; `resolve` yields { cmd, pre } or throws NotInstalledError. */
async function launch(engine, resolve, args, cwd, timeoutSec, bodyOf) {
  let res;
  try {
    const { cmd, pre } = resolve();
    res = await runCli({ cmd, args: [...pre, ...args], cwd, timeoutSec });
  } catch (e) {
    return launchFailure(engine, e);
  }
  return outcome(engine, res, bodyOf ? bodyOf(res) : res.stdout.trim(), timeoutSec);
}

const COPILOT_MODEL_REJECTED = /Model "[^"]*" from --model flag is not available/;

/** True when Copilot rejected the --model flag (e.g. auto-only Student plan). */
export function copilotRejectedModel(res) {
  return res.code !== 0 && COPILOT_MODEL_REJECTED.test(`${res.stderr}\n${res.stdout}`);
}

export function copilotArgs({ prompt, cwd, model, effort, promptFile }) {
  return [
    "-p", promptText(prompt, promptFile), "-C", cwd, ...COPILOT_PERM_ARGS,
    ...(promptFile ? ["--add-dir", path.dirname(promptFile)] : []),
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--reasoning-effort", effort] : []),
  ];
}

export function codexArgs({ prompt, cwd, outFile, model, effort, promptFile }) {
  return [
    "exec", promptText(prompt, promptFile), "-C", cwd, "--sandbox", "read-only", "--skip-git-repo-check", "--color", "never", "-o", outFile,
    ...(model ? ["-m", model] : []),
    ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []),
  ];
}

// CLI engines get the prompt as an argument, and a Windows command line caps near 32K chars
// (spawn ENAMETOOLONG; agy has no stdin text mode either). A longer prompt is written once to a
// temp file that every engine of the run shares, and each engine is told to read it.
/** Longest prompt passed to a CLI engine as an argument. */
export const ARGV_PROMPT_MAX = 24000;

const spilled = new Map(); // prompt -> { file, refs }

/** Path of the shared file for a long prompt (written on first use), or null for a short one. */
export function acquirePromptFile(prompt) {
  if (prompt.length <= ARGV_PROMPT_MAX) return null;
  let entry = spilled.get(prompt);
  if (!entry) {
    const file = path.join(os.tmpdir(), `consult-prompt-${process.pid}-${randomUUID()}.md`);
    fs.writeFileSync(file, prompt, "utf8");
    entry = { file, refs: 0 };
    spilled.set(prompt, entry);
  }
  entry.refs++;
  return entry.file;
}

/** Drop one use of a long prompt's file; the last user removes it. */
export function releasePromptFile(prompt) {
  const entry = spilled.get(prompt);
  if (!entry || --entry.refs > 0) return;
  spilled.delete(prompt);
  try {
    fs.rmSync(entry.file, { force: true });
  } catch {
    /* best effort */
  }
}

/** The argument an engine gets: the prompt itself, or a pointer to its file. */
export function promptText(prompt, promptFile) {
  return promptFile
    ? `Your full task is in the file ${promptFile}. Read the whole file first, then respond to it exactly as if its contents were this message. Do not create, modify or delete any files.`
    : prompt;
}

async function withPromptFile(engine, prompt, run) {
  let promptFile;
  try {
    promptFile = acquirePromptFile(prompt);
  } catch (e) {
    return fail(engine, `cannot write prompt file: ${e.message}`);
  }
  try {
    return await run(promptFile);
  } finally {
    if (promptFile) releasePromptFile(prompt);
  }
}

/** Same invocation shape agy-bridge uses (skip-permissions + print-timeout). */
// 2026-12-18 (owner): Neon removed; Helium xhigh replaces it as the panel model (same "Gemini Models" quota bucket).
export const DEFAULT_AGY_MODEL = "gemini-helium-xhigh";
// 2026-11-24 (owner): no default fallback. agy-native Argon is in the same "Gemini Models" quota bucket as Neon / Carbon / Helium,
// so a Helium quota hit means Argon is out too; the quota hit locks the whole agy engine instead. (Vertex Argon, free credit, is unaffected.)
export const DEFAULT_AGY_FALLBACK_MODEL = "";

/** Panel model for agy: AGY_CONSULT_MODEL, else Helium xhigh (2026-12-18; replaces Neon; shares the "Gemini Models" quota bucket with the farmer). "" = agy's own default. */
export const agyModel = (env = process.env) => (env.AGY_CONSULT_MODEL ?? DEFAULT_AGY_MODEL).trim();

/** Fallback model for agy when the primary hits a usage/quota limit: AGY_FALLBACK_MODEL, else none (default ""). Set it only to a model in another agy quota bucket. */
export const agyFallbackModel = (env = process.env) => (env.AGY_FALLBACK_MODEL ?? DEFAULT_AGY_FALLBACK_MODEL).trim();

export function agyArgs({ prompt, cwd, timeoutSec, promptFile, model = agyModel() }) {
  const text = promptText(prompt, promptFile);
  return [
    ...(model ? ["--model", model] : []),
    "--dangerously-skip-permissions",
    "--add-dir",
    cwd,
    ...(promptFile ? ["--add-dir", path.dirname(promptFile)] : []),
    "--print-timeout",
    `${timeoutSec}s`,
    "-p",
    text,
  ];
}

async function agyAttempt({ model, prompt, cwd, timeoutSec, promptFile, env = process.env }) {
  const label = model ? `agy:${model}` : "agy";
  let res;
  try {
    const { cmd, pre } = resolveAgy({ env });
    res = await runCli({
      cmd,
      args: [...pre, ...agyArgs({ prompt, cwd, timeoutSec, promptFile, model })],
      cwd,
      timeoutSec,
      ...(env !== process.env ? { env } : {}),
    });
  } catch (e) {
    return launchFailure(label, e);
  }
  if (res.timedOut) return fail(label, `timed out after ${timeoutSec}s`);
  const stderr = res.stderr.trim();
  const stdout = res.stdout.trim();
  if (res.code !== 0) {
    const detail = stderr && stdout && !parseLimit(stderr) && parseLimit(stdout)
      ? `${stderr.slice(-200)} | ${stdout.slice(-200)}`
      : (stderr || stdout).slice(-400);
    return fail(label, `exit ${res.code}${detail ? `: ${detail}` : ""}`);
  }
  if (!stdout) return fail(label, `empty output${stderr ? `: ${stderr.slice(-400)}` : ""}`);
  return { engine: label, ok: true, body: stdout };
}

/**
 * Run agy primary model (Helium xhigh by default); on a usage/quota limit only, lock the primary model and
 * fall back once to AGY_FALLBACK_MODEL (none by default: no fallback, the quota hit locks `agy`) within the remaining time budget.
 * Only when the fallback also hits a usage/quota limit does the engine-level `agy` lock apply.
 */
async function agyRun({ prompt, cwd = process.cwd(), timeoutSec = 300, model, env = process.env, promptFile, lockOpts, locksFile, now, ignoreLocks }) {
  const timeout = timeoutSec > 0 && Number.isFinite(timeoutSec) ? timeoutSec : 300;
  const primary = model !== undefined ? String(model).trim() : agyModel(env);
  const fbRaw = agyFallbackModel(env);
  const fallback = fbRaw && fbRaw !== primary ? fbRaw : "";
  const ignore = Boolean(lockOpts?.ignore ?? ignoreLocks);
  const file = lockOpts?.file ?? locksFile ?? lockFile(env);
  const nowFn = lockOpts?.now ?? (typeof now === "function" ? now : () => (now ?? Date.now()));
  const labelFor = (m) => (m ? `agy:${m}` : "agy");
  const lockKeyFor = (m) => (m ? `agy:${m}` : "agy:default");
  const shortName = (m) => (m === DEFAULT_AGY_MODEL ? "helium" : m || "default");

  const locks = ignore ? {} : activeLocks(file, nowFn());
  if (!ignore && locks.agy) return { engine: "agy", ok: false, skipped: true, reason: lockedReason(locks.agy) };

  const primaryKey = fallback ? lockKeyFor(primary) : "agy";
  let primaryLock = !ignore ? locks[lockKeyFor(primary)] : null;
  if (primaryLock && !fallback) return { engine: labelFor(primary), ok: false, skipped: true, reason: lockedReason(primaryLock) };

  const deadline = Date.now() + timeout * 1000;
  let primaryReason = null;

  if (!primaryLock) {
    const r1 = await agyAttempt({ model: primary, prompt, cwd, timeoutSec: timeout, promptFile, env });
    if (r1.ok) return r1;
    if (!parseLimit(r1.reason, nowFn())) return r1;
    if (!fallback) {
      if (!ignore) recordLock("agy", r1.reason, { file, now: nowFn() });
      return r1;
    }
    primaryLock = ignore ? null : recordLock(primaryKey, r1.reason, { file, now: nowFn() });
    primaryReason = r1.reason;
  }

  const remainingMs = primaryReason === null ? timeout * 1000 : deadline - Date.now();
  if (remainingMs <= 0) {
    return setLockPolicy(
      fail(labelFor(primary), `${primaryReason}; fallback ${fallback} skipped: no time left in ${timeout}s budget`),
      { skip: true },
    );
  }
  const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000));
  const r2 = await agyAttempt({ model: fallback, prompt, cwd, timeoutSec: remainingSec, promptFile, env });
  if (r2.ok) {
    const note = primaryLock
      ? `fallback: ${shortName(primary)} quota-locked until ${localTime(primaryLock.until)}`
      : `fallback: ${shortName(primary)} quota-limited`;
    return { ...r2, note };
  }

  const prefix = primaryReason ? `${primary || "default"}: ${primaryReason}; ` : `${shortName(primary)} quota-locked; `;
  if (parseLimit(r2.reason, nowFn())) {
    if (!ignore) {
      recordLock(lockKeyFor(fallback), r2.reason, { file, now: nowFn() });
      recordLock("agy", r2.reason, { file, now: nowFn() });
    }
    return setLockPolicy(fail(labelFor(fallback), `${prefix}${fallback}: ${r2.reason}`), { reason: r2.reason });
  }
  return setLockPolicy(fail(labelFor(fallback), `${prefix}${fallback}: ${r2.reason}`), { skip: true });
}

export const DEFAULT_NIM_MODEL ="nvidia/nemotron-3-ultra-550b-a55b";
const NIM_BASE = "https://integrate.api.nvidia.com";

/** NIM API base URL without a trailing slash. */
export const nimBase = (env = process.env) => (env.NIM_BASE || NIM_BASE).replace(/\/+$/, "");
const NIM_SECRETS_KEY_FILE = path.join(".secrets", "nvidia-nim-key");
const NIM_DEFAULT_KEY_FILE = ".nvidia-nim-key";
const RETRY_DEFAULT_MS = 5000;
const RETRY_CAP_MS = 15000;
const RETRY_MARGIN_MS = 5000;
export const NIM_TIMEOUT_MAX_SEC = 600;
// Fallback chain of the nim engine (best quality-per-latency first; the eval is in README § nim). Left out on
// purpose: models that never return a final answer within the cap or answer weakly (see README).
// Family rule: no model family (vendor prefix / name stem) may also appear in OPENROUTER_CHAIN, so one panel
// never carries the same model twice (test/chains.test.js holds the two lists apart).
export const NIM_CHAIN = [
  DEFAULT_NIM_MODEL,
  "minimaxai/minimax-m3.1-flash",
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "z-ai/glm-5.3-flash",
];
export const NIM_MAX_ATTEMPTS = 4;
// One chain step may use at most this long; 4 x 120 s = 480 s, under the 600 s NIM cap.
export const NIM_ATTEMPT_TIMEOUT_SEC = 120;
// A step with less than this left is not started (it could not even finish a 429 retry).
const NIM_MIN_ATTEMPT_SEC = 15;

/** The chain: NIM_CHAIN env (comma list of model ids) else the built-in NIM_CHAIN. */
export function nimChain(env = process.env) {
  const own = (env.NIM_CHAIN || "").split(",").map((m) => m.trim()).filter(Boolean);
  return own.length ? own : NIM_CHAIN;
}

/** Models one chained call tries, in order: the requested one first, then the rest of `chain`; at most `max`. */
const chainModels = (model, chain, max) => [model, ...chain.filter((m) => m !== model)].slice(0, max);

/** Models one chained nim call tries: the requested one first, then the rest of the chain; at most 4. */
export const nimModels = (model, env = process.env) => chainModels(model, nimChain(env), NIM_MAX_ATTEMPTS);

/**
 * NIM timeout in seconds: NIM_TIMEOUT (positive number) else 600, never above 600.
 * Independent of CONSULT_TIMEOUT: a slow model may wait, the panel runs engines in parallel anyway.
 */
export function nimTimeoutSec(env = process.env) {
  const n = Number(env.NIM_TIMEOUT);
  return n > 0 && Number.isFinite(n) ? Math.min(n, NIM_TIMEOUT_MAX_SEC) : NIM_TIMEOUT_MAX_SEC;
}

export const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defaultReadFile = (p) => fs.readFileSync(p, "utf8");

/** NIM key: NIM_API_KEY env, else only NIM_KEY_PATH if set, else ~/.secrets/nvidia-nim-key then ~/.nvidia-nim-key.
 * Uses the trimmed contents of the first existing file. Never logs it. */
export function resolveNimKey({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) {
  if (env.NIM_API_KEY) return env.NIM_API_KEY.trim();
  const files = env.NIM_KEY_PATH ? [env.NIM_KEY_PATH] :
    [path.join(home, NIM_SECRETS_KEY_FILE), path.join(home, NIM_DEFAULT_KEY_FILE)];
  for (const file of files) {
    try {
      return readFile(file).trim();
    } catch (e) {
      if (e?.code !== "ENOENT") return "";
    }
  }
  return "";
}

// Default is a different family from nim's default (nemotron-3-ultra), so the panel counts two distinct voices.
export const DEFAULT_OPENROUTER_MODEL = "meta/muse-ember-1.1:free";
// ORDER RULE: most capable first, weakest last. Probe 2026-12-12 (planted-bug review with 7 bugs, max_tokens 8192):
// muse-ember-1.1 found 7/7 in 43 s. flint-v1.1 found all 4 bugs of an easy set in 32 s, but on the 7-bug set it sent
// an empty answer after 579 s (the same model via opencode: 6/7 in 28 s), so it is second. lfm-3-1.7b found 6/7 in
// 22 s and stays last (1.7B). All of them think before they answer: with max_tokens 1500 every reply was "reasoning
// only", hence OPENROUTER_MAX_TOKENS. Gone on 2026-12-12 (404): ernie-5.5-flash-preview:free (paid only now),
// dots-3-note-preview, north-mini-code, flint-v1.0; earlier: poolside/laguna-s-2.1:free.
// Free-tier fallback chain, first = default. No family may also appear in NIM_CHAIN (so no nvidia/nemotron, minimax,
// z-ai, openai here). Left out on purpose: thinkingmachines/inkling-2-small:free (403, not available in this region),
// google/gemma-4-*:free (429 upstream on every call of the 2026-10-27, 2026-11-12 and 2026-12-12 probes),
// scaledown/toolcall:free (answers only with a tool call). Only these 3 free models were usable on 2026-12-12.
export const OPENROUTER_CHAIN = [
  DEFAULT_OPENROUTER_MODEL,
  "recursive/flint-v1.1:free",
  "liquid/lfm-3-1.7b:free",
];
// The free models reason first; 1500 tokens ended inside the reasoning (empty answer), so the budget is NIM's 8192.
export const OPENROUTER_MAX_TOKENS = 8192;
const OPENROUTER_BASE = "https://openrouter.ai/api";
const OPENROUTER_SECRETS_KEY_FILE = path.join(".secrets", "openrouter-key");
const OPENROUTER_DEFAULT_KEY_FILE = ".openrouter-key";
const OPENROUTER_CREDIT_FILE = path.join(os.homedir(), ".cache", "or-credit.json");
// Owner 2026-11-09 ("gate 0.5, cuz want no neg"): skip OpenRouter below this credit, same gate as ~/.claude/bin/or_free.py.
export const OPENROUTER_CREDIT_GATE_USD = 0.5;
const OPENROUTER_CREDIT_TTL_SEC = 300;
const OPENROUTER_CREDIT_STALE_SEC = 3600;
export const OPENROUTER_MAX_ATTEMPTS = 5;
// One chain step may use at most this long (the free models answered in 4-21 s on 2026-10-27); 5 x 60 s = the
// default whole-chain budget.
export const OPENROUTER_ATTEMPT_TIMEOUT_SEC = 60;
export const OPENROUTER_TIMEOUT_MAX_SEC = 600;
// Low-end free engine: 120 s for the whole chain, so it does not hold a panel run (owner 2026-12-19).
const OPENROUTER_DEFAULT_TIMEOUT_SEC = 120;
const OPENROUTER_TOKEN_RE = /sk-or-[A-Za-z0-9_-]+/;

/** OpenRouter key: OPENROUTER_API_KEY env, else only OPENROUTER_KEY_PATH if set, else ~/.secrets/openrouter-key then ~/.openrouter-key.
 * Uses the first sk-or-... token from the first readable file, or "" if none. Never logs it. */
export function resolveOpenRouterKey({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) {
  if (env.OPENROUTER_API_KEY?.trim()) return env.OPENROUTER_API_KEY.trim();
  const files = env.OPENROUTER_KEY_PATH ? [env.OPENROUTER_KEY_PATH] :
    [path.join(home, OPENROUTER_SECRETS_KEY_FILE), path.join(home, OPENROUTER_DEFAULT_KEY_FILE)];
  for (const file of files) {
    let text;
    try {
      text = readFile(file);
    } catch {
      continue;
    }
    return typeof text === "string" ? text.match(OPENROUTER_TOKEN_RE)?.[0] ?? "" : "";
  }
  return "";
}

/** The chain: OPENROUTER_CHAIN env (comma list of model ids) else the built-in OPENROUTER_CHAIN. */
export function openRouterChain(env = process.env) {
  const own = (env.OPENROUTER_CHAIN || "").split(",").map((m) => m.trim()).filter(Boolean);
  return own.length ? own : OPENROUTER_CHAIN;
}

/** Models one chained openrouter call tries: the requested one first, then the rest of the chain; at most 5. */
export const openRouterModels = (model, env = process.env) => chainModels(model, openRouterChain(env), OPENROUTER_MAX_ATTEMPTS);

/** Whole-chain openrouter budget in seconds: OPENROUTER_TIMEOUT (positive number) else 120, never above 600. */
export function openRouterTimeoutSec(env = process.env) {
  const n = Number(env.OPENROUTER_TIMEOUT);
  return n > 0 && Number.isFinite(n) ? Math.min(n, OPENROUTER_TIMEOUT_MAX_SEC) : OPENROUTER_DEFAULT_TIMEOUT_SEC;
}

const creditNow = (now) => {
  const v = typeof now === "function" ? now() : now;
  const ms = Number.isFinite(v) ? v : Date.now();
  return ms > 1e12 ? Math.floor(ms / 1000) : ms;
};

/** The credit cache { ts, credit } from `cacheFile`, or null when missing or broken. */
function readOrCredit(cacheFile) {
  try {
    const j = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    return Number.isFinite(j?.ts) && Number.isFinite(j?.credit) ? j : null;
  } catch {
    return null;
  }
}

/** Store the credit cache (best effort: a read-only home must never fail a consult). */
function writeOrCredit(cacheFile, ts, credit) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, `${JSON.stringify({ ts, credit })}\n`);
  } catch {
    /* best effort */
  }
}

/**
 * OpenRouter credit in USD (total_credits - total_usage), cached for 300 s in `cacheFile`.
 * A fresh cache is returned without a request; on a fetch error a cached value younger than
 * 1 h is used, else null. Never logs the key. `now` is a unix-seconds number or function.
 */
export async function openRouterCredit({ key, fetchImpl = fetch, now, cacheFile = OPENROUTER_CREDIT_FILE } = {}) {
  const ts = creditNow(now);
  const cached = readOrCredit(cacheFile);
  if (cached && ts - cached.ts < OPENROUTER_CREDIT_TTL_SEC) return cached.credit;
  try {
    const res = await fetchImpl("https://openrouter.ai/api/v1/credits", {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json())?.data ?? {};
    const credit = Number(data.total_credits) - Number(data.total_usage);
    if (!Number.isFinite(credit)) throw new Error("bad credits response");
    writeOrCredit(cacheFile, ts, credit);
    return credit;
  } catch {
    return cached && ts - cached.ts < OPENROUTER_CREDIT_STALE_SEC ? cached.credit : null;
  }
}

// OpenCode CLI (official `opencode`, logged in to OpenCode Zen) on its FREE models. A CLI agent, so every call runs in a
// fresh empty temp dir with the read-only `plan` agent (never --auto), the prompt on stdin, and `--format json` output.
// Family rule: no deepseek free model here (it collides with the deepseek engine), and nemotron only as a nim reserve;
// model ids are bare names, run as opencode/<name>.
export const DEFAULT_OPENCODE_MODEL = "big-pickle";
// Family rule (as for NIM_CHAIN / OPENROUTER_CHAIN): one panel never asks the same model twice. The first two models
// (the primary part) share no family with nim, openrouter or deepseek. The last one is a RESERVE model: it IS in the
// chain, but a reserve model is skipped while its owner engine is active in the same panel run (see reserveBlocked), and
// it runs when that provider is unavailable (owner not in the order, no key, or already finished without that family).
// Left out for good: deepseek-v4.1-flash-free (deepseek engine), muse-ember-1.1-free (the openrouter default).
// OPENCODE_FAMILY maps each name to its canonical vendor/model id (test/chains.test.js).
// ORDER RULE (owner, 2026-11-06): every multi-model chain lists the most capable model first, so the weakest runs last
// as the final fallback. Opencode evidence 2026-12-12 (planted-bug review with 7 bugs): hy4-flash 7/7 in 12 s;
// big-pickle and mimo-v2.6-flash 6/7 (21 s, 34 s); reserves nemotron-3.5-super-vl 7/7 (19 s), flint-v1.1 6/7 (28 s).
// Also 6/7 but not in the chain: iceman-free (vendor not published, 33 s), subq-savant-1.4-free (134 s). Gone on
// 2026-12-12: beam-free, glm-5.3-flash-free, flint-40b-free; tidepool-alpha-free is listed but says "Model is unavailable".
// Gone on 2026-12-26: hy4-flash-free, flint-v1.1-free.
export const OPENCODE_PRIMARY = [DEFAULT_OPENCODE_MODEL, "mimo-v2.6-flash-free"];
export const OPENCODE_RESERVE = {
  "nemotron-3.5-super-vl-free": { owner: "nim", stem: "nemotron" },
};
export const OPENCODE_CHAIN = [...OPENCODE_PRIMARY, ...Object.keys(OPENCODE_RESERVE)];
export const OPENCODE_FAMILY = {
  "mimo-v2.6-flash-free": "xiaomi/mimo-v2.6-flash",
  "big-pickle": "opencode/big-pickle",
  "nemotron-3.5-super-vl-free": "nvidia/nemotron-3.5-super-vl",
};
export const OPENCODE_MAX_ATTEMPTS = 5;
// A free-model answer took ~4 s on 2026-11-06; one chain step may use at most this long.
export const OPENCODE_ATTEMPT_TIMEOUT_SEC = 60;
export const OPENCODE_TIMEOUT_MAX_SEC = 600;
// Low-end free engine: 120 s for the whole chain, so it does not hold a panel run (owner 2026-12-19).
const OPENCODE_DEFAULT_TIMEOUT_SEC = 120;

/** The chain: OPENCODE_CHAIN env (comma list of model names) else the built-in OPENCODE_CHAIN. */
export function opencodeChain(env = process.env) {
  const own = (env.OPENCODE_CHAIN || "").split(",").map((m) => m.trim()).filter(Boolean);
  return own.length ? own : OPENCODE_CHAIN;
}

/** Models one chained opencode call tries: the requested one first, then the rest of the chain; at most 5. */
export const opencodeModels = (model, env = process.env) => chainModels(model, opencodeChain(env), OPENCODE_MAX_ATTEMPTS);

/**
 * True while a reserve model's owner engine is active in this panel run, so the same family would run twice at once.
 * `panel` = { order: ["nim", ...spec names], ran: [results so far] } from consult-cli; without it nothing is blocked.
 * The owner counts as unavailable (reserve allowed) when it is not in the order, has no key, or already finished
 * without that family in its label.
 */
export function reserveBlocked(model, panel, { env = process.env, home, readFile } = {}) {
  const r = OPENCODE_RESERVE[model];
  if (!r || !panel) return false;
  const extras = panel.extras instanceof Set ? panel.extras : new Set(panel.extras ?? []);
  const isExtra = (sp) => Boolean(sp && extras.has(sp));
  const inOrder = (panel.order ?? []).some((sp) => !isExtra(sp) && parseSpec(sp).engine === r.owner);
  if (!inOrder) return false;
  const key = r.owner === "nim" ? resolveNimKey({ env, home, readFile }) : resolveOpenRouterKey({ env, home, readFile });
  if (!key) return false;
  const done = (panel.ran ?? []).find(
    (x) => !isExtra(x.spec) && !isExtra(x.engine) && (String(x.engine ?? "").startsWith(`${r.owner}:`) || x.engine === r.owner),
  );
  if (!done) return true; // owner still running (or not started): avoid
  return Boolean(done.ok) && String(done.engine).toLowerCase().includes(r.stem);
}

/** Whole-chain opencode budget in seconds: OPENCODE_TIMEOUT (positive number) else 120, never above 600. */
export function opencodeTimeoutSec(env = process.env) {
  const n = Number(env.OPENCODE_TIMEOUT);
  return n > 0 && Number.isFinite(n) ? Math.min(n, OPENCODE_TIMEOUT_MAX_SEC) : OPENCODE_DEFAULT_TIMEOUT_SEC;
}

export function opencodeArgs(model) {
  return ["run", "-m", model.includes("/") ? model : `opencode/${model}`, "--agent", "plan", "--format", "json"];
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OPENCODE_HEADER_RE = /^> (?:build|plan) · .*$/gm;
const OPENCODE_QUOTA_RE = /free usage limit|FreeUsageLimitError/i;
const OPENCODE_AUTH_RE = /unauthori[sz]ed|forbidden|\b40[13]\b|invalid[^.\n]{0,20}(api )?key|not logged in|log ?in required|authenticat/i;

/** `opencode run --format json` stdout -> { text, errors }: the `part.text` of "text" lines; "error" lines' messages. */
export function parseOpenCodeJson(stdout) {
  let text = "";
  const errors = [];
  let lines = 0;
  for (const line of stdout.split(/\r?\n/)) {
    let j;
    try {
      j = JSON.parse(line.replace(ANSI_RE, ""));
    } catch {
      continue;
    }
    if (!j || typeof j !== "object") continue;
    lines++;
    if (j.type === "text" && typeof j.part?.text === "string") text += j.part.text;
    else if (j.type === "error") errors.push(JSON.stringify(j.error ?? j).slice(0, 300));
  }
  // No JSON at all (older CLI / default format): the plain text minus ANSI codes and the "> build · model" header.
  if (!lines) text = stdout.replace(ANSI_RE, "").replace(OPENCODE_HEADER_RE, "");
  return { text: text.trim(), errors };
}

/** One opencode run on one model -> { ok: true, body } | { ok: false, reason, next } (`next`: try the following model). */
async function opencodeAttempt({ model, prompt, timeoutSec, resolve }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "consult-opencode-"));
  try {
    const { cmd, pre } = resolve();
    const res = await runCli({ cmd, args: [...pre, ...opencodeArgs(model)], cwd: dir, timeoutSec, input: prompt });
    if (res.timedOut) return { ok: false, reason: `timed out after ${timeoutSec}s`, next: true };
    const { text, errors } = parseOpenCodeJson(res.stdout);
    if (res.code === 0 && text) return { ok: true, body: text };
    const detail = [...errors, res.stderr.replace(ANSI_RE, "").trim().slice(-400)].filter(Boolean).join(" | ");
    if (OPENCODE_QUOTA_RE.test(`${detail}\n${res.stdout}`)) return { ok: false, reason: "free usage limit reached (FreeUsageLimitError)", next: true };
    if (OPENCODE_AUTH_RE.test(detail)) return { ok: false, reason: `auth error: ${detail.slice(0, 300)}`, next: false };
    if (res.code !== 0) return { ok: false, reason: `exit ${res.code}${detail ? `: ${detail.slice(0, 300)}` : ""}`, next: true };
    return { ok: false, reason: `empty output${detail ? `: ${detail.slice(0, 300)}` : ""}`, next: true };
  } catch (e) {
    const f = launchFailure("opencode", e);
    return { ok: false, reason: f.reason, next: false }; // not installed / cannot launch: no model will fare better
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

// Google Gemini API through its OpenAI-compatible endpoint. Plain HTTP like nim: prompt text only.
// Gemini Helium (successor of Gemini 4 Hydrogen) is on the AI Studio free tier (5 RPM, 20 RPD, own bucket; checked 2026-12-18).
export const DEFAULT_GEMINI_MODEL = "gemini-helium";
// Hydrogen stays as step 2: its 20 RPD is a separate free-tier bucket (owner 2026-12-18).
export const GEMINI_CHAIN = [DEFAULT_GEMINI_MODEL, "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"];
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";
const GEMINI_SECRETS_KEY_FILE = path.join(".secrets", "gemini-api-key");
const GEMINI_SECRETS_KEY2_FILE = path.join(".secrets", "gemini-api-key-2");
const GEMINI_DEFAULT_KEY_FILE = ".gemini-api-key";
export const GEMINI_MAX_ATTEMPTS = GEMINI_CHAIN.length;
// One chain step may use at most this long.
export const GEMINI_ATTEMPT_TIMEOUT_SEC = 90;
export const GEMINI_TIMEOUT_MAX_SEC = 600;
// 150 s: Helium gets its full 90 s step, then one fallback step. The older flash models further down the
// chain are low-end and made a 2026-12-19 panel run wait 3:55 for gemini-3.5-flash-lite (owner: cap low-end engines).
const GEMINI_DEFAULT_TIMEOUT_SEC = 150;
const GEMINI_TOKEN_RE = /AIza[0-9A-Za-z_-]{35}|AQ\.[A-Za-z0-9_-]{20,}/;

/** Gemini API base URL without a trailing slash (GEMINI_BASE overrides). */
export const geminiBase = (env = process.env) => (env.GEMINI_BASE || GEMINI_BASE).replace(/\/+$/, "");

/** Gemini key: GEMINI_API_KEY env, else only GEMINI_KEY_PATH if set, else ~/.secrets/gemini-api-key then ~/.gemini-api-key.
 * Uses the first AIza... or AQ.... token from the first existing file. Never logs it. */
export function resolveGeminiKey({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) {
  if (env.GEMINI_API_KEY?.trim()) return env.GEMINI_API_KEY.trim();
  const files = env.GEMINI_KEY_PATH ? [env.GEMINI_KEY_PATH] :
    [path.join(home, GEMINI_SECRETS_KEY_FILE), path.join(home, GEMINI_DEFAULT_KEY_FILE)];
  for (const file of files) {
    try {
      return readFile(file).match(GEMINI_TOKEN_RE)?.[0] ?? "";
    } catch (e) {
      if (e?.code !== "ENOENT") return "";
    }
  }
  return "";
}

/** Second Gemini key: GEMINI_API_KEY_2 env, else only GEMINI_KEY2_PATH if set, else ~/.secrets/gemini-api-key-2.
 * Uses the first AIza... or AQ.... token from that file. Never logs it. */
export function resolveGeminiKey2({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) {
  if (env.GEMINI_API_KEY_2?.trim()) return env.GEMINI_API_KEY_2.trim();
  const file = env.GEMINI_KEY2_PATH || path.join(home, GEMINI_SECRETS_KEY2_FILE);
  try {
    return readFile(file).match(GEMINI_TOKEN_RE)?.[0] ?? "";
  } catch {
    return "";
  }
}

/** Keys the gemini engine tries, in order: [first, second], empty ones dropped, a duplicate of the first dropped. */
export function resolveGeminiKeys({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) {
  const first = resolveGeminiKey({ env, home, readFile });
  const second = resolveGeminiKey2({ env, home, readFile });
  return [first, second === first ? "" : second].filter(Boolean);
}

/** The chain: GEMINI_CHAIN env (comma list of model ids) else the built-in GEMINI_CHAIN. */
export function geminiChain(env = process.env) {
  const own = (env.GEMINI_CHAIN || "").split(",").map((m) => m.trim()).filter(Boolean);
  return own.length ? own : GEMINI_CHAIN;
}

/** Models one chained gemini call tries: the requested one first, then the rest of the chain; at most 4. */
export const geminiModels = (model, env = process.env) => chainModels(model, geminiChain(env), GEMINI_MAX_ATTEMPTS);

/** Whole-chain gemini budget in seconds: GEMINI_TIMEOUT (positive number) else 150, never above 600. */
export function geminiTimeoutSec(env = process.env) {
  const n = Number(env.GEMINI_TIMEOUT);
  return n > 0 && Number.isFinite(n) ? Math.min(n, GEMINI_TIMEOUT_MAX_SEC) : GEMINI_DEFAULT_TIMEOUT_SEC;
}

// Azure OpenAI (v1 chat completions API). Plain HTTP like nim: prompt text only. Opt-in (not in the default order);
// one model per call, no fallback chain. The gpt-5 family rejects temperature and max_tokens, so the body is minimal.
export const DEFAULT_AZURE_MODEL = "gpt-6.2-astra";
export const AZURE_TIMEOUT_MAX_SEC = 600;
const AZURE_DEFAULT_TIMEOUT_SEC = 300;
const AZURE_DEFAULT_MAX_TOKENS = 16000;
const AZURE_DEFAULT_REASONING_EFFORT = "high";
const AZURE_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const AZURE_SECRETS_KEY_FILE = path.join(".secrets", "azure-openai-key");
const AZURE_KEY_FILE = ".azure-openai-key";
const AZURE_ENDPOINT_FILE = ".azure-openai-endpoint";

/** Trimmed env var `name`, else the trimmed first line of the first existing file. Never throws. */
function azureValue(name, file, { env, home, readFile }, files = [file]) {
  if (env[name]?.trim()) return env[name].trim();
  for (const candidate of files) {
    try {
      return readFile(path.join(home, candidate)).split(/\r?\n/)[0].trim();
    } catch (e) {
      if (e?.code !== "ENOENT") return "";
    }
  }
  return "";
}

/** Azure endpoint without trailing slashes: AZURE_OPENAI_ENDPOINT env, else ~/.azure-openai-endpoint ("" when neither). */
export const azureBase = ({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) =>
  azureValue("AZURE_OPENAI_ENDPOINT", AZURE_ENDPOINT_FILE, { env, home, readFile }).replace(/\/+$/, "");

/** Azure key: AZURE_OPENAI_KEY env, else ~/.secrets/azure-openai-key then ~/.azure-openai-key. Never logs it. */
export const resolveAzureKey = ({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) =>
  azureValue("AZURE_OPENAI_KEY", AZURE_KEY_FILE, { env, home, readFile }, [AZURE_SECRETS_KEY_FILE, AZURE_KEY_FILE]);

/** The model: explicit/flag model, else AZURE_OPENAI_MODEL, else the default. */
export const azureModel = (model, env = process.env) => model || env.AZURE_OPENAI_MODEL || DEFAULT_AZURE_MODEL;

/** max_completion_tokens: AZURE_MAX_TOKENS (positive integer) else 16000. */
export function azureMaxTokens(env = process.env) {
  const n = Number(env.AZURE_MAX_TOKENS);
  return Number.isInteger(n) && n > 0 ? n : AZURE_DEFAULT_MAX_TOKENS;
}

/** Azure budget in seconds: AZURE_TIMEOUT (positive number) else 300, never above 600. */
export function azureTimeoutSec(env = process.env) {
  const n = Number(env.AZURE_TIMEOUT);
  return n > 0 && Number.isFinite(n) ? Math.min(n, AZURE_TIMEOUT_MAX_SEC) : AZURE_DEFAULT_TIMEOUT_SEC;
}

/** Reasoning effort: AZURE_REASONING_EFFORT when valid (none|minimal|low|medium|high|xhigh|max), else "high". */
export function azureReasoningEffort(env = process.env) {
  const v = String(env.AZURE_REASONING_EFFORT ?? "").trim().toLowerCase();
  return AZURE_REASONING_EFFORTS.has(v) ? v : AZURE_DEFAULT_REASONING_EFFORT;
}

/** One Azure chat completion -> { engine: "azure:<model>", ok: true, body } | a failure result. The key is stripped from every reason. */
// Minimal fetch-like POST over node:https with agent:false (connection closes after the reply).
// Azure keeps the global fetch's keep-alive socket open; process.exit() then trips a libuv
// assertion on Windows (UV_HANDLE_CLOSING, exit 127). Only what azureAsk uses is implemented.
export function closingFetch(url, { method = "GET", headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const hdrs = { ...headers };
    if (body != null) hdrs["Content-Length"] = Buffer.byteLength(body);
    const req = https.request(url, { method, headers: hdrs, agent: false, signal }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 300,
          headers: { get: (n) => res.headers[String(n).toLowerCase()] ?? null },
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
    });
    req.on("error", (e) => reject(signal?.aborted && signal.reason ? signal.reason : e));
    req.end(body);
  });
}

async function azureAsk({ base, model, key, prompt, timeoutSec, maxTokens, reasoningEffort = AZURE_DEFAULT_REASONING_EFFORT, fetchImpl = closingFetch, stderr = process.stderr }) {
  const engine = `azure:${model}`;
  const bad = (reason) => fail(engine, String(reason).split(key).join("***"));
  const deadline = Date.now() + timeoutSec * 1000;
  const post = (effort) =>
    fetchImpl(`${base}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-key": key },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_completion_tokens: maxTokens,
        ...(effort && effort !== "none" ? { reasoning_effort: effort } : {}),
      }),
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    });
  const send = async (effort) => {
    try {
      return { res: await post(effort), err: null };
    } catch (e) {
      const why = e.name === "TimeoutError" ? `timed out after ${timeoutSec}s` : undiciReason(e) || `unreachable: ${e.message}`;
      return { res: null, err: bad(`${why} (${base})`) };
    }
  };
  let { res, err } = await send(reasoningEffort);
  if (err) return err;
  let detail = "";
  if (!res.ok) {
    detail = await res.text().catch(() => "");
    if (res.status === 400 && reasoningEffort && reasoningEffort !== "none" && /reasoning_effort/i.test(detail)) {
      stderr?.write?.(`[consult] ${engine} (reasoning_effort dropped: unsupported)\n`);
      ({ res, err } = await send("none"));
      if (err) return err;
      detail = res.ok ? "" : await res.text().catch(() => "");
    }
  }
  if (!res.ok) {
    // A Retry-After on a 429 goes into the reason so the lock logic (parseLimit) can read it.
    const retry = res.status === 429 && res.headers?.get("retry-after") ? ` | Retry-After: ${res.headers.get("retry-after")}` : "";
    return bad(`HTTP ${res.status}${detail ? `: ${detail.trim().slice(0, 300)}` : ""}${retry}`);
  }
  let json;
  try {
    json = await res.json();
  } catch (e) {
    return bad(e.name === "TimeoutError" ? `timed out after ${timeoutSec}s` : `bad JSON: ${e.message}`);
  }
  if (json?.error) return bad(`error: ${json.error.message ?? JSON.stringify(json.error)}`);
  const content = json?.choices?.[0]?.message?.content;
  const body = typeof content === "string" ? content.trim() : "";
  if (!body) return bad("empty content (reasoning models can spend the whole max_completion_tokens budget on reasoning; raise AZURE_MAX_TOKENS)");
  return { engine, ok: true, body: body.split(key).join("***") };
}

// Databricks Unity AI Gateway (OpenAI-compatible /ai-gateway/mlflow/v1/chat/completions).
// Plain HTTP: prompt text only. Uses system.ai.* model service names and walks a fallback chain
// across the 5 live open-weight models unless an explicit model is requested.
export const DEFAULT_DATABRICKS_MODEL = "system.ai.gpt-oss-120b";
export const DATABRICKS_CHAIN = [
  "system.ai.gpt-oss-120b",
  "system.ai.qwen35-122b-a10b",
  "system.ai.qwen3-next-80b-a3b-instruct",
  "system.ai.gpt-oss-20b",
  "system.ai.gemma-3-12b",
];
export const DATABRICKS_TIMEOUT_MAX_SEC = 600;
const DATABRICKS_DEFAULT_TIMEOUT_SEC = 300;
const DATABRICKS_DEFAULT_MAX_TOKENS = 8000;
const DATABRICKS_SECRETS_TOKEN_FILE = path.join(".secrets", "databricks-token");
const DATABRICKS_TOKEN_FILE = ".databricks-token";
const DATABRICKS_ENDPOINT_FILE = ".databricks-endpoint";

/** Databricks host without path query/fragment or trailing slashes. */
export const databricksBase = ({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) =>
  azureValue("DATABRICKS_HOST", DATABRICKS_ENDPOINT_FILE, { env, home, readFile }).split(/[?#]/, 1)[0].replace(/\/+$/, "");

/** Databricks PAT: DATABRICKS_TOKEN env, else ~/.secrets/databricks-token then ~/.databricks-token. Never logs it. */
export const resolveDatabricksToken = ({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) =>
  azureValue("DATABRICKS_TOKEN", DATABRICKS_TOKEN_FILE, { env, home, readFile }, [DATABRICKS_SECRETS_TOKEN_FILE, DATABRICKS_TOKEN_FILE]);

/** Selected model: explicit/flag model, else DATABRICKS_MODEL, else the default. */
export const databricksModel = (model, env = process.env) => model || env.DATABRICKS_MODEL || DEFAULT_DATABRICKS_MODEL;

/** Fallback chain: explicit single model -> [model]; else DATABRICKS_CHAIN env or default chain starting with selected model. */
export function databricksChain({ model, explicit, env = process.env } = {}) {
  if (explicit && model) return [model];
  const primary = databricksModel(model, env);
  if (model && model !== DEFAULT_DATABRICKS_MODEL) return [model];
  if (env.DATABRICKS_MODEL?.trim() && env.DATABRICKS_MODEL.trim() !== DEFAULT_DATABRICKS_MODEL && !env.DATABRICKS_CHAIN?.trim()) {
    return [env.DATABRICKS_MODEL.trim()];
  }
  const raw = env.DATABRICKS_CHAIN?.trim();
  const base = raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : DATABRICKS_CHAIN;
  return [...new Set([primary, ...base])];
}

/** max_tokens: DATABRICKS_MAX_TOKENS (positive integer) else 8000 (room for reasoning models). */
export function databricksMaxTokens(env = process.env) {
  const n = Number(env.DATABRICKS_MAX_TOKENS);
  return Number.isInteger(n) && n > 0 ? n : DATABRICKS_DEFAULT_MAX_TOKENS;
}

/** Databricks budget in seconds: DATABRICKS_TIMEOUT (positive number) else 300, never above 600. */
export function databricksTimeoutSec(env = process.env) {
  const n = Number(env.DATABRICKS_TIMEOUT);
  return n > 0 && Number.isFinite(n) ? Math.min(n, DATABRICKS_TIMEOUT_MAX_SEC) : DATABRICKS_DEFAULT_TIMEOUT_SEC;
}

/** Extract assistant text from string content or Databricks reasoning/text block arrays (e.g. qwen35-122b-a10b). */
export function extractDatabricksText(content) {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("")
      .trim();
  }
  return "";
}

async function databricksAsk({ base, models, token, prompt, timeoutSec, maxTokens, fetchImpl = closingFetch }) {
  const deadline = Date.now() + timeoutSec * 1000;
  const scrub = (s) => redact(String(s), token);
  const errors = [];
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const label = `databricks:${model}`;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      errors.push(`${model}: timed out after ${timeoutSec}s`);
      break;
    }
    const perStepMs = models.length === 1 ? remainingMs : Math.max(1, Math.min(remainingMs, Math.ceil(remainingMs / (models.length - i))));
    let res;
    try {
      res = await fetchImpl(`${base}/ai-gateway/mlflow/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: prompt }],
          max_tokens: maxTokens,
        }),
        signal: AbortSignal.timeout(perStepMs),
      });
    } catch (e) {
      const why = e.name === "TimeoutError" ? `timed out after ${Math.round(perStepMs / 1000)}s` : undiciReason(e) || `unreachable: ${e.message}`;
      errors.push(`${model}: ${scrub(why)}`);
      continue;
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      const retry = res.status === 429 && res.headers?.get("retry-after") ? ` | Retry-After: ${res.headers.get("retry-after")}` : "";
      const msg = `HTTP ${res.status}${detail ? `: ${detail.trim().slice(0, 300)}` : ""}${retry}`;
      // Auth/permission failures apply to the whole workspace token: stop immediately.
      if (res.status === 401 || res.status === 403) return fail(label, scrub(msg));
      errors.push(`${model}: ${scrub(msg)}`);
      continue;
    }
    let json;
    try {
      json = await res.json();
    } catch (e) {
      errors.push(`${model}: ${e.name === "TimeoutError" ? "timed out" : `bad JSON: ${scrub(e.message)}`}`);
      continue;
    }
    if (json?.error) {
      errors.push(`${model}: error: ${scrub(json.error.message ?? JSON.stringify(json.error))}`);
      continue;
    }
    const body = extractDatabricksText(json?.choices?.[0]?.message?.content);
    if (!body) {
      errors.push(`${model}: empty content (reasoning models may spend max_tokens on reasoning; raise DATABRICKS_MAX_TOKENS)`);
      continue;
    }
    return { engine: label, ok: true, body: scrub(body) };
  }
  const label = models.length === 1 ? `databricks:${models[0]}` : "databricks";
  return fail(label, errors.join("; "));
}

// Google Cloud Vertex AI (OpenAI-compatible endpoint). Plain HTTP like azure: prompt text only; one model, no chain.
// Helium since 2026-12-18 (owner: no Neon anywhere). Vertex is disabled; the `google/gemini-helium` id is not checked live yet.
export const DEFAULT_VERTEX_MODEL = "google/gemini-helium";
export const VERTEX_TIMEOUT_MAX_SEC = 600;
const VERTEX_DEFAULT_TIMEOUT_SEC = 300;
const VERTEX_DEFAULT_MAX_TOKENS = 16000;
const VERTEX_SECRETS_KEY_FILE = path.join(".secrets", "gcp-vertex-key.json");
const VERTEX_KEY_FILE = ".gcp-vertex-key.json";
const VERTEX_TOKEN_URL = "https://oauth2.googleapis.com/token";
const VERTEX_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const VERTEX_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:" + "jwt-bearer";
const VERTEX_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const VERTEX_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/;
const VERTEX_BILLING_RE = /billing|spend\s*cap|BILLING_DISABLED/i;
const VERTEX_OAUTH_PREFIX_RE = new RegExp("ya" + "29\\.[A-Za-z0-9._-]{10,}", "g");
const VERTEX_JWT_RE = new RegExp("\\bey" + "J[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b", "g");

/** True when `model` matches `<vendor>/<model>` using lowercase/alphanumeric/dot/underscore/hyphen segments. */
export const isVertexModel = (model) => typeof model === "string" && VERTEX_MODEL_RE.test(model);

/** The Vertex model: explicit/flag model, else VERTEX_MODEL, else the default. */
export const vertexModel = (model, env = process.env) =>
  (model ? String(model).trim() : "") || env.VERTEX_MODEL?.trim() || DEFAULT_VERTEX_MODEL;

/** max_tokens: VERTEX_MAX_TOKENS (positive integer) else 16000. */
export function vertexMaxTokens(env = process.env) {
  const n = Number(env.VERTEX_MAX_TOKENS);
  return Number.isInteger(n) && n > 0 ? n : VERTEX_DEFAULT_MAX_TOKENS;
}

/** Vertex budget in seconds: VERTEX_TIMEOUT (positive number) else 300, never above 600. */
export function vertexTimeoutSec(env = process.env) {
  const n = Number(env.VERTEX_TIMEOUT);
  return n > 0 && Number.isFinite(n) ? Math.min(n, VERTEX_TIMEOUT_MAX_SEC) : VERTEX_DEFAULT_TIMEOUT_SEC;
}

/** Read and validate a GCP service account JSON key: VERTEX_KEY_FILE if set, else
 * the first existing file of ~/.secrets/gcp-vertex-key.json and ~/.gcp-vertex-key.json. */
export function readVertexKey({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) {
  const custom = env.VERTEX_KEY_FILE?.trim();
  const files = custom ? [custom] : [path.join(home, VERTEX_SECRETS_KEY_FILE), path.join(home, VERTEX_KEY_FILE)];
  let file;
  let raw;
  for (file of files) {
    try {
      raw = readFile(file);
      break;
    } catch (e) {
      if (e?.code === "ENOENT") {
        if (file !== files.at(-1)) continue;
        return { ok: false, reason: `no key file (${file}; set VERTEX_KEY_FILE)` };
      }
      return { ok: false, reason: `cannot read key file (${file}): ${e?.message || e}` };
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: `invalid key file JSON (${file})` };
  }
  const clientEmail = typeof parsed?.client_email === "string" ? parsed.client_email.trim() : "";
  const privateKey = typeof parsed?.private_key === "string" ? parsed.private_key.trim() : "";
  const projectId = typeof parsed?.project_id === "string" ? parsed.project_id.trim() : "";
  if (!clientEmail || !privateKey) {
    return { ok: false, reason: `key file missing client_email or private_key (${file})` };
  }
  return { ok: true, clientEmail, privateKey, projectId };
}

const vertexTokenCache = new Map();
const vertexTokenInFlight = new Map();

/** Test hook: clear the in-memory Vertex OAuth token cache. */
export const resetVertexTokenCache = () => {
  vertexTokenCache.clear();
  vertexTokenInFlight.clear();
};

function scrubVertexSecrets(text, secrets = []) {
  let out = String(text);
  for (const s of secrets) {
    if (!s) continue;
    out = out.split(s).join("***");
    if (s.includes("\n")) {
      for (const line of s.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length >= 16 && !trimmed.startsWith("-")) {
          out = out.split(trimmed).join("***");
        }
      }
    }
  }
  return out.replace(VERTEX_OAUTH_PREFIX_RE, "***").replace(VERTEX_JWT_RE, "***");
}

function buildVertexJwt({ clientEmail, privateKey, nowMs }) {
  const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const iat = Math.floor(nowMs / 1000);
  const header = b64url({ alg: "RS256", typ: "JWT" });
  const claims = b64url({
    iss: clientEmail,
    scope: VERTEX_SCOPE,
    aud: VERTEX_TOKEN_URL,
    iat,
    exp: iat + 3600,
  });
  const signingInput = `${header}.${claims}`;
  const sig = cryptoSign("sha256", Buffer.from(signingInput), privateKey).toString("base64url");
  return `${signingInput}.${sig}`;
}

async function getVertexAccessToken({ clientEmail, privateKey, fetchImpl, nowMs, deadline, timeoutSec }) {
  const cached = vertexTokenCache.get(clientEmail);
  if (cached && cached.expiresAt - nowMs > VERTEX_TOKEN_REFRESH_MARGIN_MS) {
    return { ok: true, token: cached.token, jwt: "" };
  }
  const existing = vertexTokenInFlight.get(clientEmail);
  if (existing) return existing;

  const task = (async () => {
    let jwt = "";
    try {
      jwt = buildVertexJwt({ clientEmail, privateKey, nowMs });
    } catch (e) {
      return { ok: false, reason: scrubVertexSecrets(`invalid private key: ${e?.message || e}`, [privateKey]), jwt };
    }
    let res;
    try {
      res = await fetchImpl(VERTEX_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `grant_type=${VERTEX_GRANT_TYPE}&assertion=${jwt}`,
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
    } catch (e) {
      const why = e.name === "TimeoutError" ? `timed out after ${timeoutSec}s` : undiciReason(e) || `unreachable: ${e.message}`;
      return { ok: false, reason: scrubVertexSecrets(why, [privateKey, jwt]), jwt };
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return {
        ok: false,
        reason: scrubVertexSecrets(`OAuth HTTP ${res.status}${detail ? `: ${detail.trim().slice(0, 300)}` : ""}`, [privateKey, jwt]),
        jwt,
      };
    }
    let json;
    try {
      json = await res.json();
    } catch (e) {
      return { ok: false, reason: scrubVertexSecrets(`OAuth bad JSON: ${e.message}`, [privateKey, jwt]), jwt };
    }
    const token = typeof json?.access_token === "string" ? json.access_token.trim() : "";
    if (!token) {
      return { ok: false, reason: scrubVertexSecrets("OAuth response missing access_token", [privateKey, jwt]), jwt };
    }
    const expiresInSec = Number(json.expires_in) > 0 && Number.isFinite(Number(json.expires_in)) ? Number(json.expires_in) : 3600;
    vertexTokenCache.set(clientEmail, { token, expiresAt: nowMs + expiresInSec * 1000 });
    return { ok: true, token, jwt };
  })();

  vertexTokenInFlight.set(clientEmail, task);
  try {
    return await task;
  } finally {
    if (vertexTokenInFlight.get(clientEmail) === task) {
      vertexTokenInFlight.delete(clientEmail);
    }
  }
}

/** One Vertex AI OpenAI-compatible chat completion -> { engine: "vertex:<model>", ok: true, body } | a failure result. */
export async function vertexAsk({
  project,
  model,
  clientEmail,
  privateKey,
  prompt,
  timeoutSec,
  maxTokens,
  fetchImpl = closingFetch,
  now = Date.now,
  stderr,
}) {
  void stderr;
  const engine = `vertex:${model}`;
  const nowMs = typeof now === "function" ? now() : (now ?? Date.now());
  const deadline = Date.now() + timeoutSec * 1000;
  let token = "";
  let jwt = "";
  const bad = (reason) => fail(engine, scrubVertexSecrets(reason, [privateKey, jwt, token]));

  const tok = await getVertexAccessToken({ clientEmail, privateKey, fetchImpl, nowMs, deadline, timeoutSec });
  jwt = tok.jwt || "";
  if (!tok.ok) return bad(tok.reason);
  token = tok.token;

  if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(String(project || ""))) return bad("vertex: bad project id");
  const url = `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/endpoints/openapi/chat/completions`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: maxTokens,
      }),
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    });
  } catch (e) {
    const why = e.name === "TimeoutError" ? `timed out after ${timeoutSec}s` : undiciReason(e) || `unreachable: ${e.message}`;
    return bad(why);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    if (res.status === 401) vertexTokenCache.delete(clientEmail);
    if (res.status === 403 && VERTEX_BILLING_RE.test(detail)) {
      return bad(`vertex: billing stopped${detail.trim() ? `: ${detail.trim().slice(0, 300)}` : ""}`);
    }
    const retry = res.status === 429 && res.headers?.get("retry-after") ? ` | Retry-After: ${res.headers.get("retry-after")}` : "";
    return bad(`HTTP ${res.status}${detail ? `: ${detail.trim().slice(0, 300)}` : ""}${retry}`);
  }
  let json;
  try {
    json = await res.json();
  } catch (e) {
    return bad(e.name === "TimeoutError" ? `timed out after ${timeoutSec}s` : `bad JSON: ${e.message}`);
  }
  if (json?.error) return bad(`error: ${json.error.message ?? JSON.stringify(json.error)}`);
  const content = json?.choices?.[0]?.message?.content;
  const body = typeof content === "string" ? content.trim() : "";
  if (!body) return bad("empty content");
  return { engine, ok: true, body: scrubVertexSecrets(body, [privateKey, jwt, token]) };
}

// Official DeepSeek API (api.deepseek.com), pay-per-token. Limited to Flash models. DeepSeek renames
// model ids over time, so the gate is a pattern, not a fixed list: an id must contain a `flash` token and must
// not contain `pro` or `reasoner` (so deepseek-flash, v4.1flash, deepseek-v6-flash pass; deepseek-v4-pro,
// deepseek-reasoner, deepseek-chat and deepseek-flash-pro do not). Checked right before any request is built.
// Default: `deepseek-flash`, the alias DeepSeek keeps pointed at its current Flash model (verified via GET /models).
export const DEFAULT_DSAPI_MODEL = "deepseek-flash";
const DSAPI_BASE = "https://api.deepseek.com";
const DSAPI_SECRETS_KEY_FILE = path.join(".secrets", "deepseek-api.txt");
const DSAPI_DEFAULT_KEY_FILE = ".deepseek-api-key";
const DSAPI_USAGE_FILE = ".dsapi-usage.json";
export const DSAPI_TIMEOUT_SEC = 90;
export const DSAPI_SOFT_ALARM_REQUESTS = 300; // requests/day; a warning footer only, never a stop
const DSAPI_TOKEN_RE = /sk-[A-Za-z0-9_-]+/;

// 2026-10-28 (owner): DS calls go to OpenRouter's paid credit first, the official API second. Same rule as
// ~/.claude/bin/ds-keyproxy.py: pinned flash model, data_collection deny, 401/402/403 from OpenRouter (bad key,
// credit gone) is sticky for this process, 429/5xx/network only fall through for that one request.
// DS_UPSTREAM=deepseek forces the official API. Without an OpenRouter key nothing changes.
export const DSAPI_OR_MODEL = "deepseek/deepseek-v4.1-flash";
const DSAPI_OR_TIMEOUT_SEC = 40;
const dsOrState = { off: false };
/** Test hook: forget a sticky OpenRouter failure. */
export const resetDsOpenRouterState = () => void (dsOrState.off = false);

// :free pool (1000 requests/day per account, shared by the panel and the agent flows): callers stop using :free models
// at remaining <= OR_FREE_RESERVE. Default 50 for agent flows, 200 for hosted test runs; the panel passes its own
// default (0: it is what the reserve protects, so no lookup at all, a 429 steps the chain on; set OR_FREE_RESERVE to apply one).
export const OR_FREE_RESERVE_DEFAULT = 50;
const orFreeCache = { at: 0, remaining: null };
/** Remaining :free requests today from GET /api/v1/key (cached 60 s); null when unknown (no key, error). Never throws. */
export async function openRouterFreeRemaining({ key, fetchImpl = fetch, now = Date.now() } = {}) {
  if (!key) return null;
  if (orFreeCache.remaining !== null && now - orFreeCache.at < 60000) return orFreeCache.remaining;
  try {
    const res = await fetchImpl(`${OPENROUTER_BASE}/v1/key`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const n = (await res.json())?.data?.free_model_daily_requests?.remaining;
    if (!Number.isFinite(n)) return null;
    Object.assign(orFreeCache, { at: now, remaining: n });
    return n;
  } catch {
    return null;
  }
}
/** The reserve: OR_FREE_RESERVE env (>= 0 integer) else the caller's default. */
export function orFreeReserve(env = process.env, dflt = OR_FREE_RESERVE_DEFAULT) {
  const v = env.OR_FREE_RESERVE;
  return v !== undefined && /^\d+$/.test(String(v).trim()) ? Number(v) : dflt;
}
/** Test hook: forget the cached remaining count. */
export const resetOrFreeCache = () => void Object.assign(orFreeCache, { at: 0, remaining: null });

const DSAPI_FLASH_RE = /(^|[-_.:/])[a-z0-9.]*flash/i;
const DSAPI_FORBIDDEN_RE = /pro|reasoner/i;

/** True for a plausible model id that names a Flash model and nothing bigger; everything else is refused. */
export const isDsapiModel = (model) =>
  typeof model === "string" && /^[A-Za-z0-9._:/-]+$/.test(model) && DSAPI_FLASH_RE.test(model) && !DSAPI_FORBIDDEN_RE.test(model);

/** DeepSeek key: DEEPSEEK_API_KEY env, else only DSAPI_KEY_PATH if set, else ~/.secrets/deepseek-api.txt then ~/.deepseek-api-key.
 * Uses the first sk-... token from the first readable file, or "" if none. Never logs it. */
export function resolveDsapiKey({ env = process.env, home = os.homedir(), readFile = defaultReadFile } = {}) {
  if (env.DEEPSEEK_API_KEY?.trim()) return env.DEEPSEEK_API_KEY.trim();
  const files = env.DSAPI_KEY_PATH ? [env.DSAPI_KEY_PATH] :
    [path.join(home, DSAPI_SECRETS_KEY_FILE), path.join(home, DSAPI_DEFAULT_KEY_FILE)];
  for (const file of files) {
    let text;
    try {
      text = readFile(file);
    } catch {
      continue;
    }
    return typeof text === "string" ? text.match(DSAPI_TOKEN_RE)?.[0] ?? "" : "";
  }
  return "";
}

const localDay = (now) => {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** Today's counter ({ day, requests, promptTokens, completionTokens }); zeros for a missing, stale or broken file. */
export function readDsapiUsage({ home = os.homedir(), readFile = defaultReadFile, now = Date.now() } = {}) {
  const day = localDay(now);
  try {
    const j = JSON.parse(readFile(path.join(home, DSAPI_USAGE_FILE)));
    if (j?.day === day) {
      const n = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
      return { day, requests: n(j.requests), promptTokens: n(j.promptTokens), completionTokens: n(j.completionTokens) };
    }
  } catch {
    /* no counter yet */
  }
  return { day, requests: 0, promptTokens: 0, completionTokens: 0 };
}

/** Add to today's counter (best effort: a failing disk must never fail a consult). -> the new totals. */
export function bumpDsapiUsage({ requests = 0, promptTokens = 0, completionTokens = 0 }, { home = os.homedir(), now = Date.now(), readFile, writeFile } = {}) {
  const u = readDsapiUsage({ home, now, ...(readFile && { readFile }) });
  u.requests += requests;
  u.promptTokens += promptTokens;
  u.completionTokens += completionTokens;
  try {
    (writeFile || ((p, t) => fs.writeFileSync(p, t)))(path.join(home, DSAPI_USAGE_FILE), `${JSON.stringify(u)}\n`);
  } catch {
    /* best effort */
  }
  return u;
}

/** One-line soft-alarm footer once today's requests pass the threshold, else null. */
export function dsapiUsageNotice(opts = {}) {
  const u = readDsapiUsage(opts);
  if (u.requests <= DSAPI_SOFT_ALARM_REQUESTS) return null;
  return `[consult] dsapi: ${u.requests} requests today (soft alarm at ${DSAPI_SOFT_ALARM_REQUESTS}), ${u.promptTokens + u.completionTokens} tokens (${u.promptTokens} prompt + ${u.completionTokens} completion); flash is cheap, but check the account`;
}

/** Retry-After (numeric seconds) -> ms, else 5 s; always capped at 15 s. */
export function retryDelayMs(retryAfter) {
  const sec = /^\d+(\.\d+)?$/.test(String(retryAfter ?? "").trim()) ? Number(retryAfter) : null;
  return Math.min(sec === null ? RETRY_DEFAULT_MS : sec * 1000, RETRY_CAP_MS);
}

const LEADING_THINK = /^\s*<think>([\s\S]*?)<\/think>/;

/**
 * Split a leading <think> block from the answer. Only a block at the very start
 * counts: answers may legitimately quote the tags later, and must not be cut there.
 */
function splitThink(text) {
  const m = LEADING_THINK.exec(text);
  if (m) return { answer: text.slice(m[0].length).trim(), thoughts: m[1].trim() };
  // An unterminated <think> at the start means the model never left its reasoning.
  const t = text.trimStart();
  if (t.startsWith("<think>")) return { answer: "", thoughts: t.slice(7).trim() };
  return { answer: text.trim(), thoughts: "" };
}

/**
 * Pull the user-facing text out of a chat-completions JSON -> { ok, body, degraded? } | { ok: false, reason }.
 * `degraded` marks a reasoning-only reply: shown in panels, but not a real answer for fallback chains.
 */
export function extractAnswer(json) {
  const choice = json?.choices?.[0];
  const msg = choice?.message ?? {};
  const finish = choice?.finish_reason;
  const { answer, thoughts } = splitThink(typeof msg.content === "string" ? msg.content : "");
  let body = answer;
  let degraded = false;
  if (!body) {
    const explicit = String(msg.reasoning_content || msg.reasoning || "").replace(/<\/?think>/g, "").trim();
    const reasoning = explicit || thoughts;
    if (reasoning) (degraded = true), (body = `[reasoning only: model returned no final answer]\n\n${reasoning}`);
  }
  if (!body) return { ok: false, reason: `empty output (finish_reason: ${finish ?? "unknown"})` };
  if (finish === "length") body += "\n\n[truncated: hit max_tokens]";
  return degraded ? { ok: true, body, degraded } : { ok: true, body };
}

/** Apply one dispatched SSE event payload to `st` ({ content, reasoning, finish, error, done }). */
function applyEventData(st, data) {
  if (data.trim() === "[DONE]") return (st.done = true);
  let json;
  try {
    json = JSON.parse(data);
  } catch {
    return false;
  }
  if (json?.error) st.error = json.error.message || JSON.stringify(json.error);
  const choice = json?.choices?.[0];
  if (!choice) return false;
  const delta = choice.delta ?? {};
  if (typeof delta.content === "string") st.content += delta.content;
  const reasoning = delta.reasoning_content || delta.reasoning;
  if (typeof reasoning === "string") st.reasoning += reasoning;
  if (choice.finish_reason) st.finish = choice.finish_reason;
  return false;
}

/**
 * Feed one SSE line (terminator already removed). `ev.data` collects the event's `data:` values
 * (one optional space after the colon is stripped); a blank line dispatches them joined by "\n".
 * Comments (`:`) and other fields (`event:`, `id:`, `retry:`) are ignored. -> true once [DONE] was seen.
 */
function feedSseLine(st, ev, line) {
  if (line === "") {
    if (!ev.data.length) return false;
    const data = ev.data.join("\n");
    ev.data = [];
    return applyEventData(st, data);
  }
  if (line.startsWith(":")) return false;
  const colon = line.indexOf(":");
  const field = colon < 0 ? line : line.slice(0, colon);
  if (field === "data") ev.data.push(colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, ""));
  return false;
}

const SSE_LINE_END = /\r\n|\n|\r/;

/** Split complete lines off `buf` (CRLF, LF or lone CR). A CR at the very end waits for a possible LF unless `final`. */
function takeSseLines(buf, final) {
  const lines = [];
  let m;
  while ((m = SSE_LINE_END.exec(buf))) {
    if (m[0] === "\r" && m.index + 1 === buf.length && !final) break;
    lines.push(buf.slice(0, m.index));
    buf = buf.slice(m.index + m[0].length);
  }
  if (final && buf) (lines.push(buf), (buf = ""));
  return { lines, rest: buf };
}

/** Read an SSE body into `st` (mutated as chunks arrive, so a mid-stream abort keeps the partial text). */
async function readSse(body, st) {
  const decoder = new TextDecoder();
  const ev = { data: [] };
  let buf = "";
  const feed = (final) => {
    const { lines, rest } = takeSseLines(buf, final);
    buf = rest;
    return lines.some((line) => feedSseLine(st, ev, line)); // stops at [DONE]
  };
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    if (feed(false)) return; // leaving the loop cancels the body
  }
  buf += decoder.decode();
  if (feed(true)) return;
  feedSseLine(st, ev, ""); // EOF dispatches an event the server never terminated with a blank line
}

/** Streamed state -> the chat-completions shape extractAnswer reads. */
const streamedJson = (st) => ({
  choices: [{ message: { content: st.content, reasoning_content: st.reasoning }, finish_reason: st.finish }],
});

/** Release a response body we will not read, so its socket is not held until the deadline. */
const drain = (res) => void res.body?.cancel?.()?.catch?.(() => {});

// Two independent ~300 s limits apply: NVIDIA's gateway answers a real HTTP 504 when no response has started,
// and Node's fetch (undici) aborts after 300 s without headers (UND_ERR_HEADERS_TIMEOUT) or without a body
// chunk (UND_ERR_BODY_TIMEOUT, idle time between chunks, not total). Streaming keeps both quiet once the
// model has started answering.
const UNDICI_REASONS = {
  UND_ERR_HEADERS_TIMEOUT: "no response headers within ~300 s (client limit; the model did not start answering)",
  UND_ERR_BODY_TIMEOUT: "stream stalled, no data for ~300 s (client limit)",
};
const undiciReason = (e) => UNDICI_REASONS[e?.cause?.code] || UNDICI_REASONS[e?.code] || null;

/**
 * POST an OpenAI-compatible chat completion. -> { ok: true, json, note? } | a failure result.
 * `retry429` retries once on HTTP 429 (honouring a numeric Retry-After, capped).
 * `stream` requests SSE and rebuilds the completion from the deltas; if the reply is not
 * text/event-stream it is parsed as an ordinary completion. A stream cut off after some text
 * returns that text plus a `note`. `gateway` explains 502/504 as NVIDIA's ~300 s first-byte limit.
 */
async function chatCompletion({
  engine, base, key, model, prompt, timeoutSec, maxTokens, retry429 = false, stream = false, gateway = false,
  urlPath = "/v1/chat/completions", headers = {}, extraBody = {}, fetchImpl = fetch, sleep = defaultSleep,
}) {
  const bad = (reason) => fail(engine, redact(reason, key));
  const deadline = Date.now() + timeoutSec * 1000;
  const post = () =>
    fetchImpl(`${base}${urlPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        ...(stream ? { Accept: "text/event-stream" } : {}),
        ...headers,
      },
      body: JSON.stringify({
        model,
        stream,
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
        messages: [{ role: "user", content: prompt }],
        ...extraBody,
      }),
      // One budget across the retry, so a 429 cannot double the wall time.
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    });
  let res;
  try {
    res = await post();
    if (res.status === 429 && retry429) {
      await res.text().catch(() => "");
      const delay = retryDelayMs(res.headers?.get("retry-after"));
      // Leave room for the second request; otherwise sleeping would only burn the timeout.
      if (delay >= deadline - Date.now() - RETRY_MARGIN_MS) {
        return bad("rate limited (HTTP 429, no time left to retry; key shares a ~40 RPM trial budget)");
      }
      await sleep(delay);
      res = await post();
      if (res.status === 429) {
        drain(res);
        return bad("rate limited (HTTP 429, after 1 retry; key shares a ~40 RPM trial budget)");
      }
    }
  } catch (e) {
    const why = e.name === "TimeoutError" ? `timed out after ${timeoutSec}s` : undiciReason(e) || `unreachable: ${e.message}`;
    return bad(`${why} (${base})`);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    // 504 = NVIDIA's gateway gave up waiting for the first byte (~300 s); 502 is a generic gateway error.
    if (gateway && res.status === 504) {
      return bad("NVIDIA gateway timeout (HTTP 504: the model did not start answering within ~300 s; free-tier queue stalled, try another model)");
    }
    if (gateway && res.status === 502) {
      return bad(`NVIDIA gateway error (HTTP 502)${detail ? `: ${redact(detail, key).trim().slice(0, 300)}` : ""}`);
    }
    return bad(`HTTP ${res.status}${detail ? `: ${redact(detail, key).trim().slice(0, 300)}` : ""}`);
  }
  if (stream && /text\/event-stream/i.test(res.headers?.get("content-type") || "")) {
    const st = { content: "", reasoning: "", finish: undefined, error: null, done: false };
    try {
      await readSse(res.body, st);
    } catch (e) {
      const why = e.name === "TimeoutError" ? `timed out after ${timeoutSec}s` : undiciReason(e) || `stream interrupted: ${e.message}`;
      if (!st.content && !st.reasoning) return bad(`${why} (${base})`);
      return { ok: true, json: streamedJson(st), note: `[truncated: ${redact(why, key)}]` };
    }
    const partial = st.content || st.reasoning;
    if (st.error) {
      if (!partial) return bad(`stream error: ${redact(st.error, key)}`);
      return { ok: true, json: streamedJson(st), note: `[truncated: stream error: ${redact(st.error, key)}]` };
    }
    // Neither [DONE] nor a finish_reason: the connection ended early, so the text may be incomplete.
    if (!st.done && !st.finish && partial) {
      return { ok: true, json: streamedJson(st), note: "[truncated: stream ended without [DONE]]" };
    }
    return { ok: true, json: streamedJson(st) };
  }
  try {
    return { ok: true, json: await res.json() };
  } catch (e) {
    const why = e.name === "TimeoutError" ? `timed out after ${timeoutSec}s` : undiciReason(e);
    return bad(why ? `${why} (${base})` : `bad JSON: ${e.message}`);
  }
}

/** Shared tail of the HTTP engines: request, then extract the answer. */
async function askChat(args) {
  const r = await chatCompletion(args);
  if (!r.ok) return r;
  const a = extractAnswer(r.json);
  if (!a.ok) return fail(args.engine, a.reason);
  // A cut-off stream keeps what arrived (answer or reasoning-only) and says how it was cut.
  const body = r.note ? `${a.body}\n\n${r.note}` : a.body;
  // A model may echo the key it was never given; mask it before it reaches stdout or --out-dir.
  return { engine: args.engine, ok: true, body: redact(body, args.key), ...(a.degraded && { degraded: true }) };
}

/** HTTP status of a failure from chatCompletion ("HTTP 429: ..."), else null. */
const httpStatus = (reason) => Number(/^HTTP (\d{3})\b/.exec(reason)?.[1]) || null;

/** True for the statuses a fallback chain steps past: 404 (no access / gone), 410 (end of life), 429 (rate limit), 5xx. */
const stepsPast = (status) => status === 404 || status === 410 || status === 429 || (status >= 500 && status <= 599);

/**
 * Whether the nim chain moves on after a failed attempt: any non-HTTP failure (timeout, network, gateway, rate limit
 * after its retry, stream error, empty output) and 404 (no access) / 410 (end of life) / 5xx do; auth and bad-request
 * style failures (400, 401, 402, 403, other 4xx) end the chain, since another model would fail the same way.
 */
const nimStepsOn = (reason) => {
  const status = httpStatus(reason);
  return status === null || stepsPast(status);
};

/**
 * The fallback walk shared by nim and openrouter. `attempt(model, sec)` -> { ok: true, engine, body, degraded? } or
 * { ok: false, reason, next } (`next` = whether the following model is worth trying). Each step gets at most
 * `stepSec` and what is left of the `timeoutSec` budget; a later step with under `minStepSec` left is skipped.
 * A reasoning-only reply (ok + degraded) steps on but is kept as the last resort. All failed -> one failure
 * labelled `label` that lists every attempt.
 */
async function walkChain({ models, label, timeoutSec, stepSec, minStepSec, attempt }) {
  const deadline = Date.now() + timeoutSec * 1000;
  const failures = [];
  let reasoningOnly;
  for (const m of models) {
    const left = Math.floor((deadline - Date.now()) / 1000);
    if (failures.length && left < minStepSec) {
      failures.push(`${m}: skipped, ${Math.max(left, 0)}s of the ${timeoutSec}s budget left`);
      break;
    }
    const r = await attempt(m, Math.max(1, Math.min(stepSec, left)));
    if (r.ok && !r.degraded) return r;
    if (r.ok) reasoningOnly ??= r;
    failures.push(`${m}: ${r.ok ? "empty output (reasoning only)" : r.reason}`);
    if (!r.ok && !r.next) break;
  }
  return reasoningOnly ?? fail(label, failures.join("; "));
}

/**
 * One OpenRouter request on one model -> { ok: true, body } | { ok: false, reason, next }.
 * `next` = whether the fallback chain should try the following model (404/410/429/5xx, timeout, network error,
 * empty or reasoning-only content); any other failure (bad key, bad request, no credit) ends the chain.
 */
async function openRouterAttempt({ model, key, prompt, timeoutSec, fetchImpl, sleep }) {
  const r = await chatCompletion({
    engine: "openrouter", base: OPENROUTER_BASE, urlPath: "/v1/chat/completions", key, model, prompt, timeoutSec,
    maxTokens: OPENROUTER_MAX_TOKENS,
    headers: { "HTTP-Referer": "claude-consult", "X-Title": "claude-consult" },
    fetchImpl, sleep,
  });
  if (!r.ok) {
    const status = httpStatus(r.reason);
    const reason = status === 429 ? `rate-limited (${r.reason})` : r.reason;
    // A 400 "not a valid model ID" is about this model (delisted), not the request: the next model may be fine.
    const badModel = status === 400 && /not a valid model/i.test(r.reason);
    return { ok: false, reason, next: status === null || stepsPast(status) || badModel };
  }
  // OpenRouter can answer 200 with an error object (e.g. an upstream 429/5xx).
  const err = r.json?.error;
  if (err) {
    const code = Number(err.code) || null;
    const msg = redact(String(err.message ?? JSON.stringify(err)), key).trim().slice(0, 300);
    return { ok: false, reason: `${code === 429 ? "rate-limited (HTTP 429)" : `error${code ? ` ${code}` : ""}`}: ${msg}`, next: code === null || stepsPast(code) };
  }
  const a = extractAnswer(r.json);
  // Reasoning-only is not an answer: treat it as empty and move on.
  if (!a.ok || a.degraded) return { ok: false, reason: a.ok ? "empty output (reasoning only)" : a.reason, next: true };
  return { ok: true, body: a.body };
}

/**
 * One Gemini request on one model -> { ok: true, body } | { ok: false, reason, next, keySwitch }.
 * `next` = whether the fallback chain should try the following model (404/410/429/5xx, timeout, network error,
 * empty or reasoning-only content); 400/401/403 and the other 4xx statuses end the chain.
 * `keySwitch` = whether to try a second key on this model (401/403/429).
 */
// Gemini 3.x / 4 models think, and on the OpenAI-compatible endpoint max_tokens also counts the thinking tokens.
// 1500 left Gemini 4 Hydrogen with finish=length and no text on a 3.5k-token review prompt (probe 2026-11-29), so the
// chain fell to an older model. GEMINI_MAX_TOKENS (positive integer) overrides.
export const GEMINI_MAX_TOKENS = 16000;
const geminiMaxTokens = (env = process.env) => {
  const n = Number.parseInt(env.GEMINI_MAX_TOKENS ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : GEMINI_MAX_TOKENS;
};

async function geminiAttempt({ base, model, key, prompt, timeoutSec, fetchImpl, sleep, env = process.env }) {
  const canSwitch = (status) => status === 401 || status === 403 || status === 429;
  const r = await chatCompletion({
    engine: "gemini", base, urlPath: "/chat/completions", key, model, prompt, timeoutSec, maxTokens: geminiMaxTokens(env), fetchImpl, sleep,
  });
  if (!r.ok) {
    const status = httpStatus(r.reason);
    const reason = status === 429 ? `rate-limited (${r.reason})` : r.reason;
    return { ok: false, reason, next: status === null || stepsPast(status), keySwitch: canSwitch(status) };
  }
  // A 200 carrying an error object is handled like its HTTP status.
  const err = r.json?.error;
  if (err) {
    const code = Number(err.code) || null;
    const msg = redact(String(err.message ?? JSON.stringify(err)), key).trim().slice(0, 300);
    return { ok: false, reason: `${code === 429 ? "rate-limited (HTTP 429)" : `error${code ? ` ${code}` : ""}`}: ${msg}`, next: code === null || stepsPast(code), keySwitch: canSwitch(code) };
  }
  const a = extractAnswer(r.json);
  // Reasoning-only is not an answer: treat it as empty and move on.
  if (!a.ok || a.degraded) return { ok: false, reason: a.ok ? "empty output (reasoning only)" : a.reason, next: true, keySwitch: false };
  return { ok: true, body: a.body };
}

/** Token counts from a chat completion's `usage` (0 when absent). */
const usageOf = (json) => {
  const n = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
  return { prompt: n(json?.usage?.prompt_tokens), completion: n(json?.usage?.completion_tokens) };
};

/**
 * One official-DeepSeek-API call -> an engine result. Flash only (see isDsapiModel): a model that fails the
 * check is refused before the key is even read, so nothing is ever sent for it. One retry on 429 / 5xx / network
 * error / timeout (inside the same 90 s budget); 400/401/402/403 and other 4xx are final. Counts every request
 * and the response's token usage in ~/.dsapi-usage.json.
 */
async function dsapiAsk({ prompt, timeoutSec, model, label, env = process.env, home, readFile, writeFile, fetchImpl = fetch, sleep = defaultSleep, now }) {
  timeoutSec = Math.min(timeoutSec ?? DSAPI_TIMEOUT_SEC, DSAPI_TIMEOUT_SEC);
  const given = model !== undefined && model !== null;
  model = given ? model : env.DSAPI_MODEL?.trim() || DEFAULT_DSAPI_MODEL;
  const engine = label || (model === DEFAULT_DSAPI_MODEL ? "dsapi" : `dsapi:${model}`);
  if (!isDsapiModel(model)) {
    return fail(engine, `dsapi is limited to flash: model ${JSON.stringify(redact(String(model)).slice(0, 80))} refused (the id must name a flash model, never pro or reasoner); nothing was sent`);
  }
  const key = resolveDsapiKey({ env, home, readFile });
  const orKey = !dsOrState.off && String(env.DS_UPSTREAM ?? "").trim().toLowerCase() !== "deepseek" ? resolveOpenRouterKey({ env, home, readFile }) : "";
  if (!key && !orKey) return fail(engine, "no key (env DEEPSEEK_API_KEY or ~/.secrets/deepseek-api.txt or ~/.deepseek-api-key)");

  const deadline = Date.now() + timeoutSec * 1000;
  let orReason = "";
  if (orKey) {
    // OpenRouter credit first. The model is pinned here: the id given above only has to pass the flash gate.
    const r = await chatCompletion({
      engine, base: OPENROUTER_BASE, urlPath: "/v1/chat/completions", key: orKey, model: DSAPI_OR_MODEL, prompt,
      // capped so a hanging OpenRouter leaves the DeepSeek fallback most of the budget
      timeoutSec: Math.max(1, Math.min(DSAPI_OR_TIMEOUT_SEC, Math.ceil((deadline - Date.now()) / 1000))), maxTokens: 1500,
      extraBody: { provider: { data_collection: "deny" }, reasoning: { enabled: false } },
      headers: { "HTTP-Referer": "claude-consult", "X-Title": "claude-consult" },
      fetchImpl, sleep,
    });
    const a = r.ok && !r.json?.error ? extractAnswer(r.json) : null;
    if (a?.ok && !a.degraded) {
      return { engine, ok: true, body: redact(a.body, orKey), upstream: "openrouter" };
    }
    const st = r.ok ? Number(r.json?.error?.code) || null : httpStatus(r.reason);
    if (st === 401 || st === 402 || st === 403 || st === 404) dsOrState.off = true;
    orReason = r.ok ? (a?.ok ? "empty output (reasoning only)" : a?.reason ?? `error ${st ?? ""}`) : r.reason;
    if (!key) return fail(engine, `openrouter: ${orReason}`);
  }
  if (!key) return fail(engine, "no key (env DEEPSEEK_API_KEY or ~/.secrets/deepseek-api.txt or ~/.deepseek-api-key)");
  let retryAfter;
  const seeing = async (url, init) => {
    const res = await fetchImpl(url, init);
    retryAfter = res.headers?.get?.("retry-after");
    return res;
  };
  let requests = 0;
  const tokens = { prompt: 0, completion: 0 };
  let result;
  for (let attempt = 1; !result; attempt++) {
    requests++;
    const r = await chatCompletion({
      engine, base: DSAPI_BASE, urlPath: "/chat/completions", key, model, prompt,
      timeoutSec: Math.max(1, Math.ceil((deadline - Date.now()) / 1000)), maxTokens: 1500,
      extraBody: { thinking: { type: "disabled" } }, // short consult answers; no hidden reasoning spend
      fetchImpl: seeing, sleep,
    });
    if (r.ok) {
      const u = usageOf(r.json);
      tokens.prompt += u.prompt;
      tokens.completion += u.completion;
      const a = extractAnswer(r.json);
      result = a.ok
        ? { engine, ok: true, body: redact(a.body, key), ...(a.degraded && { degraded: true }) }
        : fail(engine, a.reason);
      break;
    }
    const status = httpStatus(r.reason);
    const retryable = status === null || status === 429 || (status >= 500 && status <= 599);
    const delay = status === 429 ? retryDelayMs(retryAfter) : 2000;
    if (!retryable || attempt === 2 || delay + 3000 > deadline - Date.now()) {
      result = status === 429 ? fail(engine, `rate-limited (${r.reason})`) : r;
      break;
    }
    await sleep(delay);
  }
  bumpDsapiUsage({ requests, promptTokens: tokens.prompt, completionTokens: tokens.completion }, { home: home ?? os.homedir(), now, readFile, writeFile });
  return result;
}

/** True when a failed deepseek-proxy result means "the proxy is not usable here": no key, unreachable, or HTTP 5xx. */
const proxyDown = (r) => !r.ok && (/^no DEEPSEEKER_API_KEY/.test(r.reason) || /^unreachable\b/.test(r.reason) || /^HTTP 5\d\d\b/.test(r.reason));

/** "engine" or "engine:model" (first colon only; model ids contain "/") -> { engine, model|null }. */
export function parseSpec(spec) {
  const s = String(spec).trim();
  const i = s.indexOf(":");
  if (i < 0) return { engine: s, model: null };
  return { engine: s.slice(0, i).trim(), model: s.slice(i + 1).trim() };
}

/** Engines that accept a per-call model, i.e. may appear as engine:model. */
export const MODEL_ENGINES = ["copilot", "codex", "nim", "deepseek", "openrouter", "dsapi", "gemini", "azure", "databricks", "opencode", "vertex", "gemapp", "kaggle"];

/** Panel model of the Gemini app: GEMAPP_MODEL, else Helium high (the app has no xhigh; same task split as agy, 2026-12-25). */
export const DEFAULT_GEMAPP_MODEL = "helium-high";
export const gemappModel = (env = process.env) => (env.GEMAPP_MODEL || DEFAULT_GEMAPP_MODEL).trim();
/** "helium-high" -> ["helium", "high"]; no effort suffix means high. */
export function splitGemappModel(m) {
  const hit = /^(.*?)-(low|medium|high)$/i.exec(m);
  return hit ? [hit[1], hit[2].toLowerCase()] : [m, "high"];
}

async function copilotRun({ prompt, cwd, timeoutSec, model, effort, promptFile }) {
  model = model || process.env.COPILOT_MODEL || undefined;
  effort = effort || process.env.COPILOT_EFFORT || undefined;
  let res;
  try {
    const { cmd, pre } = resolveCopilot();
    const run = (m) => runCli({ cmd, args: [...pre, ...copilotArgs({ prompt, cwd, model: m, effort, promptFile })], cwd, timeoutSec });
    res = await run(model);
    if (model && copilotRejectedModel(res)) {
      // Auto-only plans (e.g. Copilot Student) reject --model: retry once on auto.
      res = await run(undefined);
      return outcome(`copilot (auto; ${model} unavailable on this plan)`, res, res.stdout.trim(), timeoutSec);
    }
  } catch (e) {
    return launchFailure("copilot", e);
  }
  return outcome("copilot", res, res.stdout.trim(), timeoutSec);
}

async function codexRun({ prompt, cwd, timeoutSec, model, effort, promptFile }) {
  model = model || process.env.CODEX_MODEL || undefined;
  effort = effort || process.env.CODEX_EFFORT || undefined;
  const outFile = path.join(os.tmpdir(), `consult-codex-${process.pid}-${randomUUID()}.txt`);
  const args = codexArgs({ prompt, cwd, outFile, model, effort, promptFile });
  const result = await launch("codex", resolveCodex, args, cwd, timeoutSec, (res) => {
    let finalMsg = "";
    try {
      finalMsg = fs.readFileSync(outFile, "utf8").trim();
    } catch {
      /* codex may have errored before writing */
    }
    return finalMsg || res.stdout.trim();
  });
  try {
    fs.rmSync(outFile, { force: true });
  } catch {
    /* best effort */
  }
  return result;
}

export const ENGINES = {
  copilot({ prompt, cwd, timeoutSec, model, effort }) {
    return withPromptFile("copilot", prompt, (promptFile) => copilotRun({ prompt, cwd, timeoutSec, model, effort, promptFile }));
  },

  codex({ prompt, cwd, timeoutSec, model, effort }) {
    return withPromptFile("codex", prompt, (promptFile) => codexRun({ prompt, cwd, timeoutSec, model, effort, promptFile }));
  },

  // Opt-in (AI Plus quota): Helium xhigh primary; AGY_FALLBACK_MODEL (default none) on usage/quota limits.
  agy(opts) {
    return withPromptFile("agy", opts.prompt, (promptFile) => agyRun({ ...opts, promptFile }));
  },

  // Gemini macOS app (its own quota pool, not agy's "Gemini Models" bucket), driven by ~/.claude/bin/gemini-app without
  // showing a window. Text only: no files, no tools. Parallel calls run at the same time, each in its own chat; the driver
  // ends 35 s before the kill, so that it can stop its reply and restore the model.
  async gemapp({ prompt, timeoutSec = 300, model, env = process.env }) {
    const m = (model || gemappModel(env)).trim();
    const label = `gemapp:${m}`;
    const [name, effort] = splitGemappModel(m);
    const sec = timeoutSec > 0 && Number.isFinite(timeoutSec) ? timeoutSec : 300;
    let res;
    try {
      res = await runCli({
        cmd: env.GEMAPP_PATH || path.join(os.homedir(), ".claude", "bin", "gemini-app"),
        args: ["ask", "--model", name, "--effort", effort, "--timeout", String(Math.max(20, sec - 35))],
        cwd: os.tmpdir(), timeoutSec: sec, input: prompt,
      });
    } catch (e) {
      return launchFailure(label, e);
    }
    return outcome(label, res, res.stdout.trim(), sec);
  },

  async deepseek({ prompt, timeoutSec, model, fetchImpl, sleep, ...rest }) {
    const creds = deepseekCreds();
    // A per-call model labels the result so several deepseek models stay distinguishable.
    const engine = model ? `deepseek:${model}` : "deepseek";
    const viaProxy = creds.key
      ? await askChat({ engine, base: creds.base, key: creds.key, model: model || creds.model, prompt, timeoutSec, fetchImpl, sleep })
      : fail(engine, "no DEEPSEEKER_API_KEY (env or deeperseeker .env)");
    // Proxy missing, down or broken: keep a DeepSeek voice via the official API (flash). A proxy that answers is
    // never second-guessed, and a per-call proxy model (deepseek:<m>) means a different model was asked for.
    if (model || !proxyDown(viaProxy)) return viaProxy;
    const alt = await dsapiAsk({ prompt, timeoutSec, label: "deepseek->dsapi", fetchImpl, sleep, ...rest, model: undefined });
    return alt.ok ? alt : fail(engine, `${viaProxy.reason}; fallback dsapi: ${alt.reason}`);
  },

  // Official DeepSeek API, flash models only. Plain HTTP: prompt text only. Opt-in; also the fallback of deepseek.
  dsapi(args) {
    return dsapiAsk(args);
  },

  // NVIDIA NIM hosted API (free trial key). Plain HTTP like deepseek: prompt text only.
  // Bare nim walks a fallback chain (NIM_CHAIN); an explicit nim:<model> other than the default runs only that model.
  async nim({ prompt, timeoutSec, model, explicit = false, env = process.env, home, readFile, fetchImpl, sleep }) {
    // Clamp here too, so no caller (perEngine options, direct use) can lift the 10-minute cap.
    timeoutSec = Math.min(timeoutSec ?? nimTimeoutSec(env), NIM_TIMEOUT_MAX_SEC);
    const dflt = env.NIM_MODEL || DEFAULT_NIM_MODEL;
    model = model || dflt;
    const key = resolveNimKey({ env, home, readFile });
    if (!key) return fail(`nim:${model}`, "no NIM_API_KEY (env or ~/.secrets/nvidia-nim-key or ~/.nvidia-nim-key)");
    const ask = (m, t) => askChat({
      engine: `nim:${m}`,
      base: nimBase(env),
      key,
      model: m,
      prompt,
      timeoutSec: t,
      maxTokens: Number(env.NIM_MAX_TOKENS) > 0 ? Math.floor(Number(env.NIM_MAX_TOKENS)) : 8192,
      retry429: true,
      stream: true,
      gateway: true,
      fetchImpl,
      sleep,
    });
    // Single-model evaluations stay honest: no chain, the whole budget for that one model.
    const models = explicit && model !== dflt ? [model] : nimModels(model, env);
    if (models.length === 1) return ask(model, timeoutSec);
    // The label names the model that actually answered (askChat set it to nim:<m>).
    return walkChain({
      models, label: `nim:${model}`, timeoutSec, stepSec: NIM_ATTEMPT_TIMEOUT_SEC, minStepSec: NIM_MIN_ATTEMPT_SEC,
      attempt: async (m, sec) => {
        const r = await ask(m, sec);
        return r.ok ? r : { ...r, next: nimStepsOn(r.reason) };
      },
    });
  },

  // OpenRouter free models. Plain HTTP like nim: prompt text only. Bare openrouter walks a fallback chain
  // (OPENROUTER_CHAIN); an explicit openrouter:<model> other than the default runs only that model.
  async openrouter({ prompt, timeoutSec, model, explicit = false, env = process.env, home, readFile, fetchImpl, sleep, now, cacheFile }) {
    // Clamp here too, so no caller can lift the cap.
    timeoutSec = Math.min(timeoutSec ?? openRouterTimeoutSec(env), OPENROUTER_TIMEOUT_MAX_SEC);
    const dflt = env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL;
    model = model || dflt;
    const key = resolveOpenRouterKey({ env, home, readFile });
    if (!key) return fail(`openrouter:${model}`, "no key (env OPENROUTER_API_KEY or ~/.secrets/openrouter-key or ~/.openrouter-key)");
    // A negative balance cannot serve any model: skip the whole chain before its first request.
    // A caller that injects its own fetch must name the cache file too, so a scripted chat fetch
    // is never consumed by the credit probe; production and the credit tests always check.
    const credit = cacheFile || fetchImpl === undefined || fetchImpl === fetch
      ? await openRouterCredit({ key, fetchImpl, now, cacheFile })
      : null;
    if (typeof credit === "number" && credit < OPENROUTER_CREDIT_GATE_USD) {
      return fail(`openrouter:${model}`, `openrouter skipped: credit USD ${credit} (below the USD 0.5 gate)`);
    }
    const reserve = orFreeReserve(env, 0);
    const ask = async (m, sec) => {
      if (reserve > 0 && /:free$/.test(m)) {
        const left = await openRouterFreeRemaining({ key, fetchImpl });
        if (left !== null && left <= reserve) {
          return { ok: false, reason: `free pool at ${left} requests left today (reserve ${reserve}); :free models skipped`, next: true };
        }
      }
      const r = await openRouterAttempt({ model: m, key, prompt, timeoutSec: sec, fetchImpl, sleep });
      // The label names the model that actually answered.
      return r.ok ? { engine: `openrouter:${m}`, ok: true, body: redact(r.body, key) } : r;
    };
    const models = explicit && model !== dflt ? [model] : openRouterModels(model, env);
    if (models.length === 1) {
      const r = await ask(model, timeoutSec);
      return r.ok ? r : fail(`openrouter:${model}`, r.reason);
    }
    return walkChain({
      models, label: `openrouter:${model}`, timeoutSec, stepSec: OPENROUTER_ATTEMPT_TIMEOUT_SEC, minStepSec: NIM_MIN_ATTEMPT_SEC,
      attempt: ask,
    });
  },

  // OpenCode CLI, free models (see the block above). Bare opencode walks a fallback chain (OPENCODE_CHAIN); an explicit
  // opencode:<model> other than the default runs only that model. Always runs in an empty temp dir, never in `cwd`.
  async opencode({ prompt, timeoutSec, model, explicit = false, env = process.env, home, readFile, exists, panel }) {
    // Clamp here too, so no caller can lift the cap.
    timeoutSec = Math.min(timeoutSec ?? opencodeTimeoutSec(env), OPENCODE_TIMEOUT_MAX_SEC);
    const dflt = opencodeChain(env)[0];
    model = model || dflt;
    const resolve = () => resolveOpenCode({ env, exists });
    try {
      resolve();
    } catch (e) {
      return launchFailure(`opencode:${model}`, e);
    }
    const ask = async (m, sec) => {
      const r = await opencodeAttempt({ model: m, prompt, timeoutSec: sec, resolve });
      // The label names the model that actually answered.
      return r.ok ? { engine: `opencode:${m}`, ok: true, body: redact(r.body) } : r;
    };
    const models = explicit && model !== dflt ? [model]
      : opencodeModels(model, env).filter((m) => m === model || !reserveBlocked(m, panel, { env, home, readFile }));
    if (models.length === 1) {
      const r = await ask(model, timeoutSec);
      return r.ok ? r : fail(`opencode:${model}`, r.reason);
    }
    return walkChain({
      models, label: `opencode:${model}`, timeoutSec, stepSec: OPENCODE_ATTEMPT_TIMEOUT_SEC, minStepSec: NIM_MIN_ATTEMPT_SEC,
      attempt: ask,
    });
  },

  // Google Gemini API (OpenAI-compatible endpoint). Plain HTTP like nim: prompt text only. Bare gemini walks a
  // fallback chain (GEMINI_CHAIN); an explicit gemini:<model> other than the default runs only that model.
  async gemini({ prompt, timeoutSec, model, explicit = false, env = process.env, home, readFile, fetchImpl, sleep }) {
    // Clamp here too, so no caller can lift the cap.
    timeoutSec = Math.min(timeoutSec ?? geminiTimeoutSec(env), GEMINI_TIMEOUT_MAX_SEC);
    const dflt = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
    model = model || dflt;
    const keys = resolveGeminiKeys({ env, home, readFile });
    if (!keys.length) return fail(`gemini:${model}`, "no key (env GEMINI_API_KEY or ~/.secrets/gemini-api-key or ~/.gemini-api-key; second key: GEMINI_API_KEY_2 or ~/.secrets/gemini-api-key-2)");
    const base = geminiBase(env);
    const ask = async (m, sec) => {
      const attempt = (key, timeoutSec) => geminiAttempt({ base, model: m, key, prompt, timeoutSec, fetchImpl, sleep, env });
      const start = Date.now();
      const r1 = await attempt(keys[0], sec);
      // The label names the model that actually answered.
      if (r1.ok) return { engine: `gemini:${m}`, ok: true, body: r1.body };
      if (!r1.keySwitch || !keys[1]) return r1;
      const elapsedSeconds = (Date.now() - start) / 1000;
      const r2 = await attempt(keys[1], Math.max(1, sec - elapsedSeconds));
      if (r2.ok) return { engine: `gemini:${m}`, ok: true, body: r2.body, key: 2 };
      return { ok: false, reason: `key1: ${r1.reason}; key2: ${r2.reason}`, next: r2.next };
    };
    const models = explicit && model !== dflt ? [model] : geminiModels(model, env);
    const r = models.length === 1 ? await ask(model, timeoutSec) : await walkChain({
      models, label: `gemini:${model}`, timeoutSec, stepSec: GEMINI_ATTEMPT_TIMEOUT_SEC, minStepSec: NIM_MIN_ATTEMPT_SEC,
      attempt: ask,
    });
    if (r.ok) return { ...r, body: keys.reduce(redact, r.body) };
    const reason = keys.reduce(redact, r.reason);
    return models.length === 1 ? fail(`gemini:${model}`, reason) : { ...r, reason };
  },

  // Azure OpenAI chat completions. Plain HTTP: prompt text only. Opt-in; one model, no chain.
  async azure({ prompt, timeoutSec, model, env = process.env, home, readFile, fetchImpl, stderr }) {
    // Clamp here too, so no caller can lift the cap.
    timeoutSec = Math.min(timeoutSec ?? azureTimeoutSec(env), AZURE_TIMEOUT_MAX_SEC);
    model = azureModel(model, env);
    const label = `azure:${model}`;
    const key = resolveAzureKey({ env, home, readFile });
    if (!key) return fail(label, "no key (env AZURE_OPENAI_KEY or ~/.secrets/azure-openai-key or ~/.azure-openai-key)");
    const base = azureBase({ env, home, readFile });
    if (!base) return fail(label, "no endpoint (env AZURE_OPENAI_ENDPOINT or ~/.azure-openai-endpoint)");
    return azureAsk({
      base,
      model,
      key,
      prompt,
      timeoutSec,
      maxTokens: azureMaxTokens(env),
      reasoningEffort: azureReasoningEffort(env),
      fetchImpl,
      stderr,
    });
  },

  // Databricks Unity AI Gateway (OpenAI-compatible). Plain HTTP: prompt text only; walks fallback chain unless explicit.
  async databricks({ prompt, timeoutSec, model, explicit, env = process.env, home, readFile, fetchImpl }) {
    timeoutSec = Math.min(timeoutSec ?? databricksTimeoutSec(env), DATABRICKS_TIMEOUT_MAX_SEC);
    const models = databricksChain({ model, explicit, env });
    const label = models.length === 1 ? `databricks:${models[0]}` : "databricks";
    const token = resolveDatabricksToken({ env, home, readFile });
    if (!token) return fail(label, "no token (env DATABRICKS_TOKEN or ~/.secrets/databricks-token or ~/.databricks-token)");
    const base = databricksBase({ env, home, readFile });
    if (!base) return fail(label, "no endpoint (env DATABRICKS_HOST or ~/.databricks-endpoint)");
    return databricksAsk({
      base,
      models,
      token,
      prompt,
      timeoutSec,
      maxTokens: databricksMaxTokens(env),
      fetchImpl,
    });
  },

  // Google Cloud Vertex AI (OpenAI-compatible endpoint). Plain HTTP like azure: prompt text only; one model, no chain.
  async vertex({ prompt, timeoutSec, model, env = process.env, home, readFile, fetchImpl, now }) {
    timeoutSec = Math.min(timeoutSec ?? vertexTimeoutSec(env), VERTEX_TIMEOUT_MAX_SEC);
    model = vertexModel(model, env);
    const label = `vertex:${model}`;
    if (!isVertexModel(model)) {
      return fail(label, `invalid vertex model ${JSON.stringify(redact(String(model)).slice(0, 80))} (expected <vendor>/<model>)`);
    }
    const keyInfo = readVertexKey({ env, home, readFile });
    if (!keyInfo.ok) return fail(label, keyInfo.reason);
    const project = env.VERTEX_PROJECT?.trim() || keyInfo.projectId;
    if (!project) return fail(label, "no project (env VERTEX_PROJECT or project_id in key file)");
    return vertexAsk({
      project,
      model,
      clientEmail: keyInfo.clientEmail,
      privateKey: keyInfo.privateKey,
      prompt,
      timeoutSec,
      maxTokens: vertexMaxTokens(env),
      fetchImpl,
      now,
    });
  },

  // Kaggle Benchmarks (official CLI task flow). Private tasks only: each prompt is stored in the user's Kaggle account.
  kaggle({ prompt, timeoutSec, model, env = process.env }) {
    return kaggleAsk({ prompt, timeoutSec: timeoutSec ?? kaggleTimeoutSec(env), model, env });
  },

  grok({ prompt, cwd, timeoutSec }) {
    const args = [
      "--cwd",
      cwd,
      "--output-format",
      "plain",
      "--no-alt-screen",
      "--no-plan",
      "-p",
      prompt,
    ];
    return launch("grok", resolveGrok, args, cwd, timeoutSec);
  },
};

export const ENGINE_NAMES = Object.keys(ENGINES);

/**
 * Run one order entry ("nim:a/b", "codex", ...). `base` = { prompt, cwd, timeoutSec };
 * `perEngine` = CLI-flag options keyed by engine. A model in the spec beats the flag.
 */
export async function runSpec(spec, base, perEngine = {}) {
  const { engine, model } = parseSpec(spec);
  if (!Object.hasOwn(ENGINES, engine)) return fail(spec, "unknown engine");
  // nim has its own (longer) budget; CONSULT_TIMEOUT does not apply to it.
  // openrouter likewise has its own whole-chain budget (OPENROUTER_TIMEOUT, 120 s; 60 s per step).
  const own = engine === "nim" ? { timeoutSec: nimTimeoutSec(base.env ?? process.env) }
    : engine === "openrouter" ? { timeoutSec: openRouterTimeoutSec(base.env ?? process.env) }
    : engine === "dsapi" ? { timeoutSec: DSAPI_TIMEOUT_SEC }
    : engine === "gemini" ? { timeoutSec: geminiTimeoutSec(base.env ?? process.env) }
    : engine === "opencode" ? { timeoutSec: opencodeTimeoutSec(base.env ?? process.env) }
    : engine === "azure" ? { timeoutSec: azureTimeoutSec(base.env ?? process.env) }
    : engine === "databricks" ? { timeoutSec: databricksTimeoutSec(base.env ?? process.env) }
    : engine === "vertex" ? { timeoutSec: vertexTimeoutSec(base.env ?? process.env) }
    : engine === "kaggle" ? { timeoutSec: kaggleTimeoutSec(base.env ?? process.env) } : {};
  // A model written in the spec is "explicit": for nim it disables the fallback chain (unless it is the default; same for openrouter).
  return ENGINES[engine]({ ...base, ...own, ...perEngine[engine], ...(model ? { model, explicit: true } : {}) });
}

/**
 * agy fallback, like `deepseek -> dsapi`: when an agy run fails (any failure, including a quota-lock skip) and a
 * Gemini key resolves, run `gemini` instead and label the result `agy->gemini:<model>`; if both fail, one failure
 * lists both reasons. Without a Gemini key agy's result is returned unchanged. Wrap a `withLocks(runSpec)`: the
 * agy lock is written inside by withLocks before this sees the failure, so it stays as today.
 */
// skip=true when gemini is already its own member of the order: a fallback would give a second,
// identical gemini voice in --mode all (and --mode first reaches gemini anyway).
export function withGeminiFallback(run, { skip = false } = {}) {
  return async (spec, base = {}, perEngine = {}) => {
    const r = await run(spec, base, perEngine);
    if (skip || parseSpec(spec).engine !== "agy" || r.ok) return r;
    const keys = resolveGeminiKeys({ env: base.env ?? process.env, home: base.home, readFile: base.readFile });
    if (!keys.length) return r;
    if (getRunSignal()?.aborted) return r; // cut by the straggler cutoff: no new engine call
    const g = await run("gemini", base, perEngine);
    const engine = `agy->${g.engine}`;
    return g.ok ? { ...g, engine } : { engine, ok: false, reason: `agy: ${r.reason}; gemini: ${g.reason}` };
  };
}

/**
 * The model each bare engine label runs when no answer names it, for the live run status file
 * (Flightdeck shows it under the engine). Engines with a fallback chain show their first model.
 */
export function panelModels(opts = {}, env = process.env) {
  return {
    copilot: opts.copilotModel || env.COPILOT_MODEL || "auto",
    codex: opts.codexModel || env.CODEX_MODEL || "default",
    deepseek: env.DEEPSEEKER_MODEL || "v4.1flash",
    dsapi: opts.dsapiModel || env.DSAPI_MODEL || DEFAULT_DSAPI_MODEL,
    azure: azureModel(opts.azureModel, env),
    databricks: databricksModel(opts.databricksModel, env),
    opencode: opts.opencodeModel || DEFAULT_OPENCODE_MODEL,
    agy: agyModel(env),
    gemapp: gemappModel(env),
    gemini: opts.geminiModel || env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    nim: opts.nimModel || env.NIM_MODEL || DEFAULT_NIM_MODEL,
    openrouter: opts.openrouterModel || env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL,
    vertex: vertexModel(opts.vertexModel, env),
    kaggle: kaggleModel(opts.kaggleModel, env),
  };
}
