// Panel runner shared by consult-cli and consult-bridge: every engine runs
// concurrently with its own timeout (enforced inside the engine), and each
// result is handed to onSettle the moment that engine finishes.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runSignals } from "./common.js";

export const CLI_ENGINES = new Set(["copilot", "codex", "agy", "opencode"]);

const SERIAL_MEM_THRESHOLD_BYTES = 12 * 1024 ** 3; // 12 GiB

/** Whether CLI engines should run one at a time (`CONSULT_CLI_SERIAL=1|0`, or auto when total RAM <= 12 GiB). */
export function cliSerialEnabled(env = process.env, totalmem = os.totalmem()) {
  const raw = env?.CONSULT_CLI_SERIAL;
  if (raw === "1") return true;
  if (raw === "0") return false;
  return totalmem <= SERIAL_MEM_THRESHOLD_BYTES;
}

const envNum = (raw, fallback) => (raw != null && raw !== "" && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : fallback);

/**
 * Straggler cutoff for one parallel set of `total` engines. Once ceil(CONSULT_QUORUM x total) engines
 * answered (ok), every engine still running gets CONSULT_STRAGGLER_SEC more; then it is cut: its slot
 * resolves with a failed result and its child process tree is killed (via the run signal, see runCli).
 * CONSULT_QUORUM=0 or CONSULT_STRAGGLER_SEC=0 turns it off. `guard.run(name, call)` stands in for `call()`.
 */
export function stragglerCutoff(total, env = process.env) {
  const quorum = envNum(env?.CONSULT_QUORUM, 0.67);
  // Off by default: the panel waits for every engine (owner decision 2026-12-01). Set a value to turn it on.
  const sec = envNum(env?.CONSULT_STRAGGLER_SEC, 0);
  if (!(quorum > 0 && sec > 0)) return { run: (name, call) => call() };
  // toFixed(1): 0.67 stands for two thirds, so 9 engines need 6 answers (not 7 from 6.03).
  const need = Math.min(total, Math.max(1, Math.ceil(Number((quorum * total).toFixed(1)))));
  const reason = `cut: quorum reached, no answer within +${sec}s`;
  const pending = new Set();
  let answered = 0;
  let timer = null;
  const cutAll = () => [...pending].forEach((cut) => cut());
  return {
    run: (name, call) =>
      new Promise((resolve, reject) => {
        const ctl = new AbortController();
        const leave = () => {
          pending.delete(cut);
          if (!pending.size) clearTimeout(timer);
        };
        const cut = () => {
          leave();
          ctl.abort(reason);
          resolve({ engine: name, ok: false, cut: true, reason });
        };
        pending.add(cut);
        const settle = (fn, v) => {
          if (!pending.has(cut)) return; // already cut: the late result is dropped
          leave();
          fn(v);
        };
        let p;
        try {
          p = Promise.resolve(runSignals.run({ signal: ctl.signal }, call));
        } catch (e) {
          p = Promise.reject(e);
        }
        p.then(
          (r) => {
            settle(resolve, r);
            if (r?.ok && ++answered >= need && !timer && pending.size) timer = setTimeout(cutAll, sec * 1000);
          },
          (e) => settle(reject, e),
        );
      }),
  };
}

/** Run `order` engines concurrently (or serialize `serial(spec)` specs in a one-slot queue); `onSettle(name, result)` fires per engine as it finishes. */
export async function runPanel({ order, run, onSettle, serial }) {
  const guard = stragglerCutoff(order.length);
  const execOne = async (name, call) => {
    let r;
    try {
      r = await guard.run(name, call);
    } catch (e) {
      r = { engine: name, ok: false, reason: `crashed: ${e.message}` };
    }
    try {
      await onSettle?.(name, r);
    } catch {
      /* a failing sink must not lose the other engines */
    }
    return r;
  };

  let tail = null;
  const enqueue = (fn) => {
    const next = tail ? tail.then(fn, fn) : fn();
    tail = next.catch(() => {});
    return next;
  };

  // The cutoff wraps the queue wait too, so a serial engine that never got its turn is cut like a running one.
  return Promise.all(
    order.map((name) => execOne(name, () => (serial?.(name) ? enqueue(() => run(name)) : run(name)))),
  );
}

/** Mode first: a reasoning-only reply (`degraded`) is shown in panels but is not a final answer. */
export const isFinal = (r) => r.ok && !r.degraded;

/**
 * Sequential fallback chain. -> { result, trail: ["engine: why", ...] }.
 * `result` is the first final answer; failing that, the first reasoning-only reply (check
 * `result.degraded`) as a last resort; null only when every engine failed outright.
 */
export async function runChain(order, run) {
  const trail = [];
  let lastResort = null;
  for (const name of order) {
    const r = await run(name);
    if (isFinal(r)) return { result: r, trail };
    if (r.ok) lastResort ??= r;
    trail.push(`${r.engine}: ${r.ok ? "reasoning only, no final answer" : r.reason}`);
  }
  return { result: lastResort, trail };
}

/** Meta note for a mode-first result that is only reasoning, else null. */
export const lastResortNote = (r) =>
  r.degraded ? `no final answer from any engine; showing ${r.engine}'s reasoning` : null;

// Failure reasons that more auth/login work could fix (not 429, timeouts, empty or reasoning-only replies).
const AUTH_LIKE = /auth|log ?in|credential|not installed|launch failed|HTTP 40[13]\b|no [A-Z_]*API_KEY/i;

/** Auth hint for the all-engines-failed text, or "" when no failure looks auth/launch related. */
export function authHint(failures) {
  return failures.some((f) => AUTH_LIKE.test(f)) ? "\n\nCheck auth (copilot login / codex login), then retry." : "";
}

/** One whole stdout section for a settled engine. */
export function formatSection(r) {
  return `## ${r.engine}\n\n${r.ok ? r.body : `[failed] ${r.reason}`}\n`;
}

/** Final summary line for mode all; null when nothing answered (caller reports failure instead). */
export function summaryLine(results) {
  const good = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok && !r.skipped).map((r) => `${r.engine}: ${r.reason}`);
  const skipped = results.filter((r) => r.skipped).map((r) => `${r.engine}: ${r.reason.replace(/^skipped: /, "")}`);
  const notes = good.filter((r) => r.note).map((r) => `${r.engine}: ${r.note}`);
  if (!good.length) return null;
  return `[consult] mode: all | answered: ${good.map((r) => r.engine).join(", ")}${failed.length ? ` | failed: ${failed.join("; ")}` : ""}${skipped.length ? ` | skipped: ${skipped.join("; ")}` : ""}${notes.length ? ` | note: ${notes.join("; ")}` : ""}`;
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Spec names like `nim:z-ai/glm-5.3` must not become subdirs or hit reserved Windows chars/device names. */
export function safeFileName(name) {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_") || "_";
  return WIN_RESERVED.test(safe) ? `_${safe}` : safe;
}

/** Write <dir>/<safe name>.md atomically (tmp + rename) so a reader never sees a partial file. */
export function writeEngineResult(dir, name, r) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${safeFileName(name)}.md`);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, formatSection(r));
  fs.renameSync(tmp, file);
}

export function writeDone(dir, text) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "_done");
  fs.writeFileSync(`${file}.tmp`, `${text}\n`);
  fs.renameSync(`${file}.tmp`, file);
}
