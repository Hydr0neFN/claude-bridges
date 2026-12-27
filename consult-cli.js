#!/usr/bin/env node
// consult-cli: same panel as consult-bridge, invoked as a plain command instead
// of an MCP server. Rationale: as an MCP the tool schema sits in every request's
// context floor and can be left dangling by tool-search deferral; as a CLI it
// costs nothing until called. Shares lib/engines.js with the MCP version.
//
// Engines: copilot, codex, deepseek, agy, gemapp (macOS), nim, openrouter, opencode, dsapi, gemini, azure, vertex, kaggle
// Usage: consult "<prompt>" | --prompt-file <path|-> [--mode all|first] [--order copilot,codex] [--cwd <dir>] [--out-dir <dir>] [--no-score] [--score]
//        [--copilot-model M] [--copilot-effort E] [--codex-model M] [--codex-effort E] [--nim-model M] [--openrouter-model M] [--dsapi-model M] [--gemini-model M] [--azure-model M] [--opencode-model M] [--vertex-model M] [--kaggle-model M]
//        Panel scoring is default for --mode all (--no-score disables; --score is a no-op alias); with --out-dir, stdout prints a compact score summary and full answers are in --out-dir files.
//        --order entries are `engine` or `engine:model`, e.g. nim:moonshotai/kimi-k3,codex (model wins over the flags)
//        consult --debate <spec.json> --out-dir <dir>   (structured debate, up to 3 rounds; writes <dir>/digest.md, prints its path + a TALLY line)
//        --json (with a prompt, --mode all|first or --debate): stdout is exactly one {ok,code,message,data} object (docs/cli-json.md)
//        --ignore-locks: run engines even while quota-locked (and write no new locks); consult --locks | --unlock <engine|all>
//        (an engine that reports a usage/quota limit is locked until its reset time, state in ~/.claude/state/consult-locks.json)
//        consult --round2 <round-1 out-dir>   (round 2: answering engines see each other's round-1 answers, critique, may revise; writes <dir>/round2/, prints a dissent block)
//        consult --check-updates | --update | --check-nim-models | --refresh-nim-models | --check-extra-models | --refresh-extra-models
//        Live run status: ~/.claude/state/consult-runs/<startedAt>-<pid>.json (env CONSULT_RUNS_DIR, CONSULT_RUN_STATUS=0 to disable)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSpec, dsapiUsageNotice, withGeminiFallback, parseSpec, panelModels } from "./lib/engines.js";
import { validateSpec, loadContext, runDebate } from "./lib/debate.js";
import { parseArgs, parseOrderDetailed, resolvePrompt, retiredInOrder, defaultOrder } from "./lib/args.js";
import { runEnvelope, envelope, EXIT } from "./lib/cli-json.js";
import { runPanel, runChain, lastResortNote, formatSection, summaryLine, writeEngineResult, writeDone, CLI_ENGINES, cliSerialEnabled } from "./lib/panel.js";
import { scorePanel, formatScoreOutput } from "./lib/panel-score.js";
import { checkUpdates, spawnRefresh, settle, applyUpdates, formatFooter } from "./lib/updates.js";
import { readRound1, readRound1Extras, writeRound1Extras, buildRound2Prompt, dissentBlock } from "./lib/round2.js";
import { withLocks, activeLocks, unlock, localTime } from "./lib/locks.js";
import { peekNimModels, refreshNimModels, formatNimNotice, nimNoticeGate, orderUsesNim } from "./lib/nim-models.js";
import {
  buildPanelModelSet,
  peekExtraModels,
  refreshExtraModels,
  pickExtraModels,
  extraModelsLimit,
  extraTimeoutSec,
  extraCachePath,
  extraWarningLines,
  recordExtraHealth,
  flushExtraHealth,
  sameFamilyGroups,
  sameFamilyLines,
} from "./lib/extra-models.js";
import { createRunStatus, pruneRuns, runStatusDir, trackRun } from "./lib/run-status.js";

const TIMEOUT_SEC = Number(process.env.CONSULT_TIMEOUT) || 300;

const USAGE =
  'usage: consult "<prompt>" | --prompt-file <path|-> [--mode all|first] [--order copilot,codex] [--cwd <dir>] [--out-dir <dir>] [--topic "<short title>"] [--no-score] [--score] [--nim-model M] [--openrouter-model M] [--dsapi-model M] [--gemini-model M] [--azure-model M] [--vertex-model M] [--kaggle-model M] | --debate <spec.json> --out-dir <dir> | --check-updates | --update | --check-nim-models | --check-extra-models | --refresh-extra-models | --locks | --unlock <engine>\n' +
  '       scoring is default for --mode all (--no-score to disable; --score is a no-op alias); with --out-dir, stdout is compact and full answers are in --out-dir files\n' +
  '       kaggle: each prompt is stored as a private task in your Kaggle account; it stops when the daily or monthly quota is used up';

/** Parse CLI args, supporting --no-score as opt-out while keeping --score as a no-op alias. */
export function parseCliArgs(argv) {
  const args = parseArgs(argv);
  const hasNoScore = args.unknown.includes("--no-score");
  if (hasNoScore) {
    args.unknown = args.unknown.filter((u) => u !== "--no-score");
  }
  const noScore = hasNoScore && (!args.score || argv.lastIndexOf("--no-score") > argv.lastIndexOf("--score"));
  return { ...args, noScore };
}

/** Return per-call runSpec options, applying `extraTimeout` only to extra panel members. */
export function optsForSpec(spec, baseOpts, extraSet, extraTimeout = extraTimeoutSec()) {
  if (!extraSet?.has(spec)) return baseOpts;
  const { engine } = parseSpec(spec);
  return { ...baseOpts, [engine]: { ...baseOpts[engine], timeoutSec: extraTimeout } };
}

/** Scoring is default-on for --mode all unless --no-score is given; --mode first never scores. */
export function shouldScorePanel({ mode, noScore }) {
  return mode !== "first" && !noScore;
}

export function formatDisagreementsFallback(score) {
  const rows = (score?.rows || []).filter((r) => r.agrees === "n");
  if (!rows.length) return "";
  const lines = rows.map((r) => {
    const rawReason = r.reason ?? r.agrees_reason ?? r.note ?? "";
    const reason = String(rawReason).replace(/\s+/g, " ").trim();
    return reason ? `- ${r.engine}: ${reason}` : `- ${r.engine}`;
  });
  return `Disagreements:\n${lines.join("\n")}`;
}

export function formatCompactScoredOutput({ summary, score, answers, outDir, familyLines = [] }) {
  const parts = [familyLines.length ? `${summary}\n${familyLines.join("\n")}` : summary];
  const scoreOut = formatScoreOutput(score, answers);
  if (scoreOut) parts.push(scoreOut);
  if (!scoreOut.includes("Disagreeing points:")) {
    const extra = formatDisagreementsFallback(score);
    if (extra) parts.push(extra);
  }
  parts.push(`Full answers: ${path.resolve(outDir)}`);
  return parts.join("\n\n");
}

async function cliEntry() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    process.exit(0);
  } else if (args.unknown.length) {
    const msg = `consult: unknown option ${args.unknown.join(", ")} (a prompt cannot start with "--"; use --prompt-file)`;
    if (args.json) console.log(JSON.stringify(envelope(false, "USAGE", msg, {})));
    console.error(`${msg}\n${USAGE}`);
    process.exit(2);
  } else if (args.refreshNimModels) {
    // Detached-refresh entry point (also for external hooks): throttled, silent, writes only the cache.
    await refreshNimModels().catch(() => {});
    process.exit(0);
  } else if (args.checkNimModels) {
    const { skipped, cache } = await refreshNimModels({ force: true });
    if (skipped === "no key") console.log("[consult] NIM: no key configured (env NIM_API_KEY or ~/.secrets/nvidia-nim-key or ~/.nvidia-nim-key), check skipped");
    else if (cache?.error) console.log(`[consult] NIM: check failed: ${cache.error}`);
    else console.log(formatNimNotice(cache) || `[consult] NIM: no new models (${cache?.seen.length ?? 0} known)`);
    // Only a listing failure in THIS run is an error; a stale error in the cache must not fail a no-key run.
    process.exit(skipped === null && cache?.error ? 1 : 0);
  } else if (args.refreshExtraModels) {
    // Detached-refresh entry point: throttled, silent, writes only the cache.
    await refreshExtraModels().catch(() => {});
    process.exit(0);
  } else if (args.checkExtraModels) {
    const { skipped, cache } = await refreshExtraModels({ force: true });
    // Same exclusions and OpenCode cap as a default-order run, so the list matches what a consult asks.
    const picks = pickExtraModels(cache, extraModelsLimit(), Date.now(), buildPanelModelSet(args, process.env, []), undefined, {
      maxOpenCode: cliSerialEnabled() ? 1 : Infinity,
    });
    if (skipped === "disabled") console.log("[consult] extra models: disabled (CONSULT_EXTRA_MODELS=0)");
    else {
      // One source can fail while the other still gives picks: print both.
      if (cache?.error) console.log(`[consult] extra models: check failed: ${cache.error}`);
      if (!picks.length) console.log("[consult] extra models: none picked");
      else for (const p of picks) console.log(`${p.spec} ${p.score ?? "unscored"}`);
      const warnings = extraWarningLines({
        cache,
        picks,
        limit: extraModelsLimit(),
        excluded: buildPanelModelSet(args, process.env, []),
        file: extraCachePath(),
      });
      for (const line of warnings) console.log(line);
    }
    process.exit(skipped === null && cache?.error ? 1 : 0);
  } else if (args.locks || args.unlock) {
    if (args.unlock) {
      const done = unlock(args.unlock);
      console.log(done.length ? `[consult] unlocked: ${done.join(", ")}` : `[consult] no lock for ${args.unlock}`);
    } else {
      const rows = Object.entries(activeLocks()).map(([n, e]) => `${n}: locked until ${localTime(e.until)} (${e.reason})`);
      console.log(rows.length ? rows.join("\n") : "[consult] no active locks");
    }
    process.exit(0);
  } else if (args.checkUpdates || args.update) {
    const { items } = await settle(checkUpdates({ force: true }), 60000);
    if (args.update) {
      const { log, failed } = await applyUpdates({ items });
      for (const line of log) console.log(line);
      process.exit(failed ? 1 : 0);
    } else {
      console.log(formatFooter(items) || "[consult] everything up to date");
    }
  } else {
    await main(args);
  }
}

async function main(args) {
  // --json: the envelope is the whole stdout; the human message still goes to stderr.
  const jsonFail = (code, message) => {
    if (args.json) console.log(JSON.stringify(envelope(false, code, message, {})));
  };
  let prompt;
  try {
    prompt = args.debate || args.round2 ? "" : resolvePrompt(args);
  } catch (e) {
    console.error(`consult: ${e.message}`);
    const missing = args.json && args.promptFile && args.promptFile !== "-" && !fs.existsSync(args.promptFile);
    jsonFail(missing ? "NOT_FOUND" : "USAGE", e.message);
    process.exit(missing ? EXIT.notFound : 2);
  }
  if (!prompt && !args.debate && !args.round2) {
    jsonFail("USAGE", "no prompt given");
    console.error(USAGE);
    process.exit(2);
  }

  // 2026-11-29 (owner): Vertex removed from the default panel (GCP billed real money beyond the credit; a budget is no cap). agy back in.
  const isDefaultOrder = !args.order && !process.env.CONSULT_ORDER;
  const rawOrder = args.order || process.env.CONSULT_ORDER || defaultOrder();
  // A retired engine is a hard usage error, not a silent drop (parseOrderDetailed still drops unknown entries).
  const retiredEntry = retiredInOrder(rawOrder);
  if (retiredEntry) {
    const msg = `consult: engine ${retiredEntry} was removed (unknown engine); use copilot,codex,deepseek,agy,gemapp,nim,openrouter,opencode,gemini,azure,vertex,kaggle`;
    jsonFail("USAGE", msg);
    console.error(msg);
    process.exit(2);
  }
  const { order, dropped } = parseOrderDetailed(rawOrder, undefined, {
    nimModel: args.nimModel || process.env.NIM_MODEL,
    openrouterModel: args.openrouterModel || process.env.OPENROUTER_MODEL,
    dsapiModel: args.dsapiModel || process.env.DSAPI_MODEL,
    geminiModel: args.geminiModel || process.env.GEMINI_MODEL,
    azureModel: args.azureModel || process.env.AZURE_OPENAI_MODEL,
    opencodeModel: args.opencodeModel,
    vertexModel: args.vertexModel || process.env.VERTEX_MODEL,
    kaggleModel: args.kaggleModel || process.env.KAGGLE_PANEL_MODEL,
  });
  if (dropped.length) console.error(`consult: ignoring invalid order entries: ${dropped.join(", ")}`);
  if (!order.length) {
    console.error("consult: no valid engine in the order (use engine or engine:model; a model only on copilot, codex, nim, deepseek, openrouter, opencode, dsapi, gemini, azure, vertex, kaggle)");
    jsonFail("USAGE", "no valid engine in the order");
    process.exit(2);
  }
  // Only default-order runs append cached extra models (and trigger a detached refresh when stale).
  const extraSet = new Set();
  // Printed before the run, and again with the summary when the pool is short.
  const extraNotes = [];
  const excludedModels = buildPanelModelSet(args, process.env, order);
  const serialActive = cliSerialEnabled();
  if (isDefaultOrder && !args.debate && !args.round2) {
    const extras = peekExtraModels({
      excluded: excludedModels,
      maxOpenCode: serialActive ? 1 : Infinity,
      warn: (line) => {
        extraNotes.push(line);
        console.error(line);
      },
    });
    for (const { spec } of extras) {
      if (!order.includes(spec)) {
        order.push(spec);
        extraSet.add(spec);
      }
    }
  }
  const extraTimeout = extraTimeoutSec();

  // A stale cache is refreshed by a detached child; the footer only ever uses the cached result.
  const updates = checkUpdates({ detach: spawnRefresh });

  const cwd = args.cwd || process.cwd();
  const mode = args.mode || (process.env.CONSULT_MODE === "first" ? "first" : "all");
  // Only runs that use nim see the NIM notice (cached view; a stale cache triggers a detached refresh).
  // The throttle is decided in finish(), right before printing: a run can take minutes, and parallel runs
  // must see each other's shows.
  const nimCache = orderUsesNim(order) ? peekNimModels() : null;
  const opts = {
    copilot: { model: args.copilotModel, effort: args.copilotEffort },
    codex: { model: args.codexModel, effort: args.codexEffort },
    nim: { model: args.nimModel },
    openrouter: { model: args.openrouterModel },
    dsapi: { model: args.dsapiModel },
    gemini: { model: args.geminiModel },
    azure: { model: args.azureModel },
    vertex: { model: args.vertexModel },
    kaggle: { model: args.kaggleModel },
    opencode: { model: args.opencodeModel, panel: { order, get ran() { return nonExtraRan; }, extras: extraSet } },
  };
  if (args.outDir && !args.debate && !args.round2) {
    fs.mkdirSync(args.outDir, { recursive: true });
    fs.writeFileSync(path.join(args.outDir, "_prompt.md"), `${prompt}\n`); // lets --round2 <out-dir> re-ask without the prompt
    writeRound1Extras(args.outDir, extraSet);
  }
  const ran = []; // --json mode first: every engine tried, in order
  const nonExtraRan = []; // owner-engine tracking excludes extra members
  // withLocks inner so an agy quota failure still writes its lock before the Gemini fallback runs.
  const geminiMember = order.some((sp) => parseSpec(sp).engine === "gemini");
  const runLocked = withGeminiFallback(withLocks(runSpec, { ignore: args.ignoreLocks }), { skip: geminiMember });
  const serial = serialActive ? (spec) => CLI_ENGINES.has(parseSpec(spec).engine) : undefined;
  const noopStatus = { start() {}, settle() {}, newRound() {}, end() {} };
  const startStatus = ({ kind, question, order: runOrder, rounds = 1 }) => {
    if (process.env.CONSULT_RUN_STATUS === "0") return noopStatus;
    const dir = runStatusDir();
    pruneRuns(dir);
    // Every engine names its model from the start, so the ring can show it before the answer arrives.
    // A caller's --topic replaces the prompt's first line as the panel's question line.
    const topic = typeof args.topic === "string" && args.topic.trim() ? args.topic : null;
    return createRunStatus({ kind, question: topic ?? question, order: runOrder, rounds, dir, models: panelModels(args) });
  };

  // Resolves true once the stream has flushed `text` (a write to a closed pipe reports false).
  const write = (stream, text) => new Promise((resolve) => stream.write(text, (err) => resolve(!err)));
  const finish = async (code) => {
    await flushExtraHealth();
    const nimGate = nimCache ? nimNoticeGate(nimCache) : null; // at most 3 shows a day (shared throttle file)
    // dsapi soft alarm: only for runs that can call the official API (dsapi listed, or deepseek falling back to it).
    const dsapiNote = order.some((s) => /^(dsapi|deepseek)(:|$)/.test(s)) ? dsapiUsageNotice() : null;
    const footer = [formatFooter(updates.items), nimGate?.text, dsapiNote].filter(Boolean).join("\n");
    // Piped stdio can be asynchronous: drain stdout, then the footer, before exiting.
    await write(process.stdout, "");
    const written = footer ? await write(process.stderr, `${footer}\n`) : false;
    if (written && nimGate?.text) nimGate.commit(); // only count a notice that was really delivered
    process.exit(code);
  };

  if (args.round2) {
    let r1;
    try {
      r1 = readRound1(args.round2);
      if (r1.answers.length < 2) throw new Error(`round 2 needs at least 2 round-1 answers in ${args.round2} (found ${r1.answers.length})`);
      if (!r1.prompt) throw new Error(`no ${path.join(args.round2, "_prompt.md")}: re-run round 1 with --out-dir, or write the question there`);
    } catch (e) {
      console.error(`consult: ${e.message}`);
      jsonFail(e?.code === "ENOENT" ? "NOT_FOUND" : "USAGE", e.message);
      return finish(e?.code === "ENOENT" ? EXIT.notFound : 2);
    }
    if (args.score) console.error("[consult] --score ignored (only supported in --mode all)");
    const dir2 = path.join(args.round2, "round2");
    const r2Order = r1.answers.map((a) => a.label);
    const status = startStatus({ kind: "round2", question: r1.prompt, order: r2Order, rounds: 2 });
    const r2Extras = new Set(readRound1Extras(args.round2));
    const exitCode = await executeRound2({
      r1,
      dir2,
      cwd,
      timeoutSec: TIMEOUT_SEC,
      extraTimeout,
      opts,
      extraSet: r2Extras,
      serial,
      json: args.json,
      models: panelModels(args),
    }, {
      runLocked: (name, base, callOpts) => trackRun(status, name, () => runLocked(name, base, callOpts)),
      endStatus: (msg) => status.end(msg),
      onExtraSettle: (name, r) => (r2Extras.has(name) ? recordExtraHealth(name, r) : undefined),
    });
    return finish(exitCode);
  }

  if (args.debate) {
    // Debate: spec problems are usage errors (exit 2); engine failures are contained inside runDebate.
    let spec;
    try {
      if (!args.outDir) throw new Error("--debate needs --out-dir <dir>");
      spec = validateSpec(JSON.parse(fs.readFileSync(args.debate, "utf8")));
    } catch (e) {
      console.error(`consult: ${e.message}`);
      const missing = args.json && e?.code === "ENOENT";
      jsonFail(missing ? "NOT_FOUND" : "USAGE", e.message);
      return finish(missing ? EXIT.notFound : 2);
    }
    if (args.score) console.error("[consult] --score ignored (only supported in --mode all)");
    const status = startStatus({
      kind: "debate",
      question: spec.question,
      order: spec.stances.map((st) => st.engine),
      rounds: spec.rounds,
    });
    const { digestPath, tally } = await runDebate({
      spec,
      outDir: args.outDir,
      ctx: loadContext(spec),
      onRound: (roundNumber, engineNames) => {
        if (roundNumber > 1) status.newRound(roundNumber, engineNames);
      },
      run: (name, p) => trackRun(status, name, () => runLocked(name, { prompt: p, cwd, timeoutSec: TIMEOUT_SEC }, opts)),
    });
    status.end(tally);
    if (args.json) console.log(JSON.stringify(envelope(true, "OK", "debate finished", { digest_path: digestPath, tally, out_dir: args.outDir })));
    else console.log(`${digestPath}
${tally}`);
    return finish(0);
  }

  const status = startStatus({ kind: mode === "first" ? "first" : "all", question: prompt, order, rounds: 1 });
  const run = (name) =>
    trackRun(status, name, () =>
      runLocked(name, { prompt, cwd, timeoutSec: TIMEOUT_SEC }, optsForSpec(name, opts, extraSet, extraTimeout)),
    ).then((r) => {
      ran.push(r);
      if (!extraSet.has(name)) nonExtraRan.push(r);
      if (mode === "first" && extraSet.has(name)) recordExtraHealth(name, r);
      return r;
    });

  if (mode === "first") {
    if (args.score) console.error("[consult] --score ignored (only supported in --mode all)");
    const { result: r, trail } = await runChain(order, run);
    const note = r ? [r.note, lastResortNote(r)].filter(Boolean).join("; ") : "";
    const summary = r
      ? `[consult] mode: first | engine: ${r.engine}${trail.length ? ` | failover: ${trail.join("; ")}` : ""}${note ? ` | note: ${note}` : ""}`
      : `consult: all engines failed.\n${trail.map((t) => `- ${t}`).join("\n")}`;
    status.end(summary);
    const shortPool = extraNotes.some((line) => line.startsWith("[consult] WARNING"));
    if (args.json) {
      const env = runEnvelope({ mode: "first", results: ran, trail });
      if (extraNotes.length) env.data.warnings = extraNotes;
      if (!env.ok) console.error(summary);
      console.log(JSON.stringify(env));
      return finish(env.ok ? 0 : 1);
    }
    if (r) {
      console.log(r.body);
      console.log(`\n---\n${[summary, ...(shortPool ? extraNotes : [])].join("\n")}`);
      return finish(0);
    }
    console.error(summary);
    return finish(1);
  }

  const exitCode = await executeModeAll({
    prompt,
    order,
    run,
    serial,
    outDir: args.outDir,
    json: args.json,
    scoreWanted: shouldScorePanel({ mode, noScore: args.noScore }),
    models: panelModels(args),
    notes: extraNotes,
  }, {
    endStatus: (msg) => status.end(msg),
    onExtraSettle: (name, r) => (extraSet.has(name) ? recordExtraHealth(name, r) : undefined),
  });
  return finish(exitCode);
}

export async function executeRound2(
  {
    r1,
    dir2,
    cwd,
    timeoutSec = TIMEOUT_SEC,
    extraTimeout = extraTimeoutSec(),
    opts = {},
    extraSet = new Set(),
    serial,
    json = false,
    models = {},
  },
  deps = {},
) {
  const panelRunner = deps.runPanel || runPanel;
  const runLocked = deps.runLocked;
  const writeResult = deps.writeEngineResult || writeEngineResult;
  const writeDoneFn = deps.writeDone || writeDone;
  const endStatus = deps.endStatus || (() => {});
  const onExtraSettle = deps.onExtraSettle;
  const outLog = deps.log || ((s) => console.log(s));

  const r2Order = r1.answers.map((a) => a.label);
  const results2 = await panelRunner({
    order: r2Order,
    run: (name) =>
      runLocked(
        name,
        {
          prompt: buildRound2Prompt(r1.prompt, r1.answers, r1.answers.findIndex((a) => a.label === name)),
          cwd,
          timeoutSec,
        },
        optsForSpec(name, opts, extraSet, extraTimeout),
      ),
    serial,
    onSettle: async (name, r) => {
      if (onExtraSettle) await onExtraSettle(name, r);
      if (!json) outLog(formatSection(r));
      writeResult(dir2, name, r);
    },
  });
  const block = dissentBlock(results2);
  const sameFamily = sameFamilyGroups(results2, models);
  const familyLines = sameFamilyLines(results2, models);
  const doneText = familyLines.length ? `${block}\n${familyLines.join("\n")}` : block;
  writeDoneFn(dir2, doneText);
  endStatus(doneText);
  const ok = results2.some((r) => r.ok);
  if (json) {
    const data = { out_dir: dir2, dissent: block, ...(sameFamily.length ? { same_family: sameFamily } : {}) };
    outLog(JSON.stringify(envelope(ok, ok ? "OK" : "ALL_ENGINES_FAILED", "round 2 finished", data)));
  } else {
    outLog(`---\n${doneText}`);
  }
  return ok ? 0 : 1;
}

export async function executeModeAll(
  {
    prompt,
    order,
    run,
    serial,
    outDir = null,
    json = false,
    scoreWanted = true,
    models = {},
    notes = [],
  },
  deps = {},
) {
  const panelRunner = deps.runPanel || runPanel;
  const scorer = deps.scorePanel || scorePanel;
  const writeResult = deps.writeEngineResult || writeEngineResult;
  const writeDoneFn = deps.writeDone || writeDone;
  const endStatus = deps.endStatus || (() => {});
  const onExtraSettle = deps.onExtraSettle;
  const outLog = deps.log || ((s) => console.log(s));
  const errLog = deps.error || ((s) => console.error(s));

  const compact = Boolean(scoreWanted && !json && outDir);
  const settledSections = [];

  // Each engine's whole section is printed the moment it settles (completion order);
  // console.log of one string is a single write, so sections never interleave.
  // In compact mode (scoring on, text stdout, --out-dir given), buffer sections in case scoring fails.
  const results = await panelRunner({
    order,
    run,
    serial,
    onSettle: async (name, r) => {
      if (onExtraSettle) await onExtraSettle(name, r);
      const section = formatSection(r);
      if (compact) settledSections.push(section);
      else if (!json) outLog(section);
      if (outDir) writeResult(outDir, name, r);
    },
  });
  const summary = summaryLine(results);
  const failMsg = summary ? null : `consult: all engines failed.\n${results.map((r) => `- ${r.engine}: ${r.reason}`).join("\n")}`;
  const shortPool = notes.some((line) => line.startsWith("[consult] WARNING"));
  const familyLines = summary ? [...sameFamilyLines(results, models), ...(shortPool ? notes : [])] : [];
  const doneText = familyLines.length ? `${summary}\n${familyLines.join("\n")}` : (summary || failMsg);
  endStatus(summary || failMsg);
  const answers = summary && scoreWanted ? results.filter((r) => r.ok).map((r) => ({ engine: r.engine, text: r.body ?? "" })) : null;
  let score = null;
  if (answers) {
    try {
      score = await scorer({ prompt, answers });
    } catch (e) {
      score = { ok: false, reason: e?.message || String(e) };
    }
    if (!score || typeof score !== "object") {
      score = { ok: false, reason: "empty score result" };
    }
  }
  if (json) {
    const env = runEnvelope({ mode: "all", results, outDir: outDir || undefined, models });
    if (notes.length) env.data.warnings = notes;
    if (score) {
      const { table: _table, ...scoreData } = score;
      env.data.score = scoreData;
    }
    if (outDir) writeDoneFn(outDir, doneText);
    if (!summary) errLog(failMsg);
    outLog(JSON.stringify(env));
    return summary ? 0 : 1;
  }
  if (!summary) {
    if (compact) for (const section of settledSections) outLog(section);
    if (outDir) writeDoneFn(outDir, failMsg);
    errLog(failMsg);
    return 1;
  }
  if (outDir) writeDoneFn(outDir, doneText);
  if (compact && score?.ok) {
    let compactText = null;
    try {
      compactText = formatCompactScoredOutput({ summary, score, answers, outDir, familyLines });
    } catch {
      errLog("[consult] score skipped: format error");
    }
    if (compactText !== null) {
      outLog(compactText);
      return 0;
    }
  }
  if (compact) {
    for (const section of settledSections) outLog(section);
  }
  outLog(`---\n${doneText}`);
  if (score) {
    if (score.ok) outLog(`\n${formatScoreOutput(score, answers)}`);
    else errLog(`[consult] score skipped: ${score.reason}`);
  }
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return true;
  }
}

if (isMainModule()) {
  await cliEntry();
}
