// Pure argument parsing for consult-cli.

import fs from "node:fs";
import { ENGINE_NAMES, MODEL_ENGINES, DEFAULT_NIM_MODEL, DEFAULT_OPENROUTER_MODEL, DEFAULT_DSAPI_MODEL, DEFAULT_GEMINI_MODEL, DEFAULT_AZURE_MODEL, DEFAULT_DATABRICKS_MODEL, DEFAULT_OPENCODE_MODEL, DEFAULT_VERTEX_MODEL, DEFAULT_KAGGLE_MODEL, parseSpec } from "./engines.js";

const VALUE_FLAGS = {
  "--mode": "mode",
  "--order": "order",
  "--cwd": "cwd",
  "--out-dir": "outDir",
  "--prompt-file": "promptFile",
  "--debate": "debate",
  "--copilot-model": "copilotModel",
  "--copilot-effort": "copilotEffort",
  "--codex-model": "codexModel",
  "--codex-effort": "codexEffort",
  "--nim-model": "nimModel",
  "--openrouter-model": "openrouterModel",
  "--dsapi-model": "dsapiModel",
  "--gemini-model": "geminiModel",
  "--azure-model": "azureModel",
  "--databricks-model": "databricksModel",
  "--opencode-model": "opencodeModel",
  "--vertex-model": "vertexModel",
  "--kaggle-model": "kaggleModel",
  "--round2": "round2", // out-dir of a finished round-1 run: each answering engine critiques the others' answers
  "--unlock": "unlock", // engine name or "all": drop that quota lock and exit
  "--topic": "topic", // short title for the panel's question line (run status file); the prompt is unchanged
};
const BOOL_FLAGS = {
  "--check-updates": "checkUpdates",
  "--update": "update",
  "--check-nim-models": "checkNimModels",
  "--refresh-nim-models": "refreshNimModels",
  "--check-extra-models": "checkExtraModels",
  "--refresh-extra-models": "refreshExtraModels",
  "--ignore-locks": "ignoreLocks", // run locked engines anyway and do not write new locks
  "--locks": "locks", // list active quota locks and exit
  "--json": "json", // one {ok,code,message,data} object on stdout (docs/cli-json.md); without it the output is unchanged
  "--score": "score", // score --mode all panel answers via decide_many (lib/panel-score.js)
  "--help": "help", // print usage and exit; never runs a panel
  "-h": "help",
};

export function parseArgs(argv) {
  const has = (o, k) => Object.hasOwn(o, k);
  const out = { prompt: [], unknown: [], help: false, checkUpdates: false, update: false, checkNimModels: false, refreshNimModels: false, checkExtraModels: false, refreshExtraModels: false, ignoreLocks: false, locks: false, json: false, score: false };
  for (const k of Object.values(VALUE_FLAGS)) out[k] = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (has(VALUE_FLAGS, a)) out[VALUE_FLAGS[a]] = argv[++i] ?? null;
    else if (has(BOOL_FLAGS, a)) out[BOOL_FLAGS[a]] = true;
    // An unknown --flag is a usage error, not prompt text: `consult --help` once ran a full panel on the prompt "--help".
    else if (/^--[a-z]/i.test(a)) out.unknown.push(a);
    else out.prompt.push(a);
  }
  return out;
}

/**
 * Prompt text from positional words or --prompt-file ("-" = stdin); never both.
 * A long prompt (e.g. a diff) can exceed the OS command-line limit, hence the file.
 * Throws an Error with a user-facing message on misuse.
 */
export function resolvePrompt({ prompt, promptFile }, { readFile = (p) => fs.readFileSync(p, "utf8"), readStdin = () => fs.readFileSync(0, "utf8") } = {}) {
  if (promptFile && prompt.length) throw new Error("give the prompt either as words or via --prompt-file, not both");
  if (!promptFile) return prompt.join(" ").trim();
  try {
    return (promptFile === "-" ? readStdin() : readFile(promptFile)).trim();
  } catch (e) {
    throw new Error(`cannot read prompt from ${promptFile === "-" ? "stdin" : promptFile}: ${e.message}`);
  }
}

// An entry is `engine` or `engine:model`; a model is only valid on engines that take one.
function validSpec(spec) {
  const { engine, model } = parseSpec(spec);
  if (!ENGINE_NAMES.includes(engine)) return false;
  return model === null || (model !== "" && MODEL_ENGINES.includes(engine));
}

/** Drop blank entries (e.g. [""]); an order with none left means "no order given". */
export const nonBlank = (list) => (list || []).map((s) => String(s).trim()).filter(Boolean);

/**
 * -> { order: valid, normalised, deduped specs; dropped: entries that were not valid }.
 * `nimModel` / `openrouterModel` / `dsapiModel` / `geminiModel` are the models a bare `nim` / `openrouter` / `dsapi` / `gemini`
 * resolve to (flag/env); `nim:<that model>` is normalised to bare `nim` (likewise openrouter, dsapi, gemini) so the two never
 * run twice under one label.
 */
export function parseOrderDetailed(raw, fallback = "copilot,codex,deepseek,nim,openrouter,opencode,azure,gemini", { nimModel, openrouterModel, dsapiModel, geminiModel, azureModel, databricksModel, opencodeModel, vertexModel, kaggleModel } = {}) {
  const entries = (raw || fallback).split(",").map((s) => s.trim()).filter(Boolean);
  const defaults = { nim: nimModel || DEFAULT_NIM_MODEL, openrouter: openrouterModel || DEFAULT_OPENROUTER_MODEL, dsapi: dsapiModel || DEFAULT_DSAPI_MODEL, gemini: geminiModel || DEFAULT_GEMINI_MODEL, azure: azureModel || DEFAULT_AZURE_MODEL, databricks: databricksModel || DEFAULT_DATABRICKS_MODEL, opencode: opencodeModel || DEFAULT_OPENCODE_MODEL, vertex: vertexModel || DEFAULT_VERTEX_MODEL, kaggle: kaggleModel || DEFAULT_KAGGLE_MODEL };
  const specs = entries.filter(validSpec).map((s) => {
    const { engine, model } = parseSpec(s);
    if (model === null || (Object.hasOwn(defaults, engine) && model === defaults[engine])) return engine;
    return `${engine}:${model}`;
  });
  return { order: [...new Set(specs)], dropped: entries.filter((s) => !validSpec(s)) };
}

export const parseOrder = (raw, fallback, opts) => parseOrderDetailed(raw, fallback, opts).order;

/** Default order of consult-cli. gemapp (Gemini macOS app) exists on macOS only. GEMAPP=0 turns it off.
 * The two Kaggle Benchmarks models skip themselves when the free quota is used up (owner, 2026-12-26). */
export function defaultOrder(platform = process.platform, env = process.env) {
  const app = platform === "darwin" && env.GEMAPP !== "0" ? "gemapp," : "";
  return `copilot,codex,deepseek,agy,${app}nim,openrouter,opencode,azure,gemini,databricks,kaggle`;
}

/** Engines removed from the panel; naming one in --order is a usage error, not a silent drop. */
export const RETIRED_ENGINES = ["qwen"];

/** First retired engine named in a raw order string (`engine` or `engine:model` entries), else undefined. */
export const retiredInOrder = (raw) =>
  String(raw || "").split(",").map((s) => s.trim().split(":")[0].trim().toLowerCase()).find((e) => RETIRED_ENGINES.includes(e));
