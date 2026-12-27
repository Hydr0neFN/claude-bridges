**English** · [繁體中文](README.zh-TW.md)

# claude-bridges

One command puts the same question to a panel of other models and hands every answer back to Claude Code, labelled with who said it. The panel is Copilot CLI, Codex CLI, agy, OpenCode and a handful of hosted APIs. I use it as the second opinion before a change lands, because models from different vendors miss different things.

```mermaid
flowchart TD
    P["your prompt, sent with consult-cli.js<br/>or the consult MCP tool"] --> A["CLI agents<br/>copilot, codex, agy, opencode"]
    P --> H["hosted APIs, prompt text only<br/>deepseek, nim, openrouter,<br/>azure, gemini"]
    A --> R["one labelled section per engine,<br/>failures listed with the reason"]
    H --> R
    R -. "answers conflict" .-> S["--round2: each engine<br/>reads the others, anonymised"]
```

## Run it

```bash
npm install
node consult-cli.js "Review lib/locks.js for race conditions"   # every default engine, in parallel
node consult-cli.js --mode first --order codex,copilot "prompt"  # fallback chain, first answer wins
npm test
```

One `npm install` at the root serves all the servers. Each CLI engine needs its own install and login, each API engine its own key file. A missing one fails only itself, and the other answers still arrive.

The CLI costs nothing until you call it. The same panel also runs as an MCP server (`consult-bridge`), but an MCP tool schema sits in the context of every request. To register it anyway, see [docs/setup.md](docs/setup.md).

## Who gets to see your files

| Engine | Runs as | What it can touch |
|---|---|---|
| `copilot` | GitHub Copilot CLI | Your directory. File writes are denied; `git` and `gh` commands are auto-approved, and those can change things. |
| `codex` | OpenAI Codex CLI | Your directory, in a read-only sandbox. |
| `agy` | Antigravity CLI (Gemini) | Your directory, with `--dangerously-skip-permissions`. Treat it as able to edit. |
| `opencode` | OpenCode Zen free models | An empty temp directory, read-only agent. Free models may be logged by the provider, so send nothing private. |
| `deepseek`, `nim`, `openrouter`, `azure`, `gemini` | HTTP calls | Only the prompt text. Make it self-contained. |

`dsapi`, `vertex` and `grok` are opt-in from the CLI (`--order`); `grok` has no tests behind it. `kaggle` (Kaggle Benchmarks) stores each prompt as a private task in your Kaggle account and skips itself when the free quota is used up. When `deepseek`'s local proxy is down it falls back to `dsapi`, and a failed `agy` falls back to `gemini`.

Two defaults differ, so check before you rely on them:

- CLI: `copilot,codex,deepseek,agy,gemapp,nim,openrouter,opencode,azure,gemini,kaggle`
- MCP server: the same list without `agy` and `kaggle`. Set `CONSULT_ORDER` to choose.

On default-order CLI runs (no `--order` or `CONSULT_ORDER`), `consult-cli` also appends up to `CONSULT_EXTRA_MODELS` (default `8`, `0` disables) extra free LLM members (`nim:<id>` / `opencode:<name>`), excluding exact same-model matches (normalised name) with the panel (defaults, chains, and CLI/env overrides), capping `opencode:` extras at 1 when CLI engines run serially, and keeping picks unique by normalised name. Picks are ranked by the Artificial Analysis Intelligence Index (scores from artificialanalysis.ai via OpenRouter; unscored models qualify if their refresh probe returns HTTP 200 with non-empty text; non-LLM ids are excluded before probing), with healthy models always ahead of demoted ones (healthy new family, healthy same family, demoted new family, demoted same family), a per-member timeout of `CONSULT_EXTRA_TIMEOUT` (default `180` s), per-run health tracking (a timeout or HTTP 429 demotes for 7 days, 3 in a row skip the model for 7 days, and a successful consult answer clears the count; 404/410/unavailable on a run or 4xx except 429 on a refresh probe are skipped until the next successful refresh; 5xx/network errors stay unchanged), and background refresh probes capped at 8 in flight every 14 days (failed listings keep old candidates without advancing `checkedAt`; `--check-extra-models`, `--refresh-extra-models`). After a run, any family with 2+ successful answers prints `[consult] same family, 1 vote shared: <label> (0.5), <label> (0.5)` (also recorded in `--out-dir`'s `_done` file and `--json`'s `data.same_family`).

In `--mode all` with three or more answers, the CLI also sends the prompt and answers to a Gemini-based scorer (an external `decide.py`, if present) and prints who disagrees. `--no-score` turns that off.

## The free tier is the hard part

Free models stall, vanish (HTTP 404, or 410 after end of life) or return only their reasoning. On 2026-12-12, four of the five models in the OpenRouter chain and three of the five in the OpenCode chain were gone. So each free engine walks a fallback chain, a test keeps the OpenRouter and NIM chains from sharing a model family (no voice counted twice), and the order comes from planting bugs in a file and seeing who finds them:

<img src="docs/img/free-models-review.png" width="760" alt="Free models on a review with 7 planted bugs: each that answered found 6 or 7, in 12 to 43 seconds">

One prompt, one run per model: enough to order a chain, not to rank models in general. Orange found all seven.

A slow engine is the other problem. On 2026-12-19, `opencode` held a nine-engine run for 4:30 (three models, 90 s timeout each) while everything else had finished by 2:00. The two low-end free engines are now capped at 120 s. I also added a cutoff that drops stragglers once two thirds have answered, then left it off: I would rather wait for the answer.

Quota limits that name their reset time become a lock, and later runs skip that engine until then (`--locks`, `--unlock`). And an unknown `--flag` is now a usage error, because `consult --help` once ran the whole panel on the prompt "--help".

## More

- [docs/engines.md](docs/engines.md): every engine, its key, chain and timeout.
- [docs/consult-cli.md](docs/consult-cli.md): flags, round 2, debate mode, quota locks, update checks.
- [docs/configuration.md](docs/configuration.md): environment variables.
- [docs/cli-json.md](docs/cli-json.md): the `--json` output contract.
- [docs/bridges.md](docs/bridges.md): the three MCP servers. `copilot-bridge` and `codex-bridge` are legacy.
- [docs/why.md](docs/why.md): how the panel fits into the way I work.

Still open: NIM's free trial is for evaluation only under NVIDIA's API Trial Terms, its model list includes models a key cannot call, and a model stuck in its queue fails at about 300 s.

## Credits and license

`agy-bridge-vendored/` is a patched copy of [agy-bridge](https://github.com/sshahzaiib/agy-bridge) by Shahzaib (MIT); the patches are listed in [PATCHES.md](agy-bridge-vendored/PATCHES.md). Everything else is Apache-2.0, see [LICENSE](LICENSE). Versions before this change stay available under MIT.
