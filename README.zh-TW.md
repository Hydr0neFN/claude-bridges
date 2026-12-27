[English](README.md) · **繁體中文**

# claude-bridges

一行指令就把同一個問題丟給另外一批模型，每個回答都標上是誰答的，全部送回 Claude Code。小組成員有 Copilot CLI、Codex CLI、agy、OpenCode 和幾個託管 API。改動上線前，我都靠它找第二意見：不同廠商的模型，漏看的地方不一樣。

```mermaid
flowchart TD
    P["你的 prompt：用 consult-cli.js<br/>或 MCP 的 consult 工具送出"] --> A["CLI agent<br/>copilot、codex、agy、opencode"]
    P --> H["託管 API，只收到 prompt 文字<br/>deepseek、nim、openrouter、<br/>azure、gemini"]
    A --> R["每個引擎一段，標上名稱；<br/>失敗的附上原因"]
    H --> R
    R -. "答案互相衝突" .-> S["--round2：匿名互看，<br/>再表態一次"]
```

## 怎麼跑

```bash
npm install
node consult-cli.js "Review lib/locks.js for race conditions"   # 預設引擎全部平行跑
node consult-cli.js --mode first --order codex,copilot "prompt"  # 備援鏈，第一個答到就停
npm test
```

在根目錄跑一次 `npm install`，所有伺服器就都能用。CLI 引擎要各自安裝、登入，API 引擎要各自放金鑰檔。缺哪一個就只有它失敗，其他回答照樣回來。

直接用 CLI 的話，沒呼叫就完全沒有成本。同一組小組也能當 MCP 伺服器跑（`consult-bridge`），但 MCP 工具的 schema 會佔掉每一次請求的 context。要註冊的話看 [docs/setup.zh-TW.md](docs/setup.zh-TW.md)。

## 誰看得到你的檔案

| 引擎 | 執行方式 | 碰得到什麼 |
|---|---|---|
| `copilot` | GitHub Copilot CLI | 你的目錄。禁止寫檔；`git` 與 `gh` 指令會自動放行，但這兩個其實改得了東西。 |
| `codex` | OpenAI Codex CLI | 你的目錄，唯讀沙盒。 |
| `agy` | Antigravity CLI（Gemini） | 你的目錄，而且帶 `--dangerously-skip-permissions`。請直接當成它會改檔。 |
| `opencode` | OpenCode Zen 免費模型 | 空的暫存目錄，唯讀 agent。供應商可能記錄免費模型的內容，不要送機密。 |
| `deepseek`、`nim`、`openrouter`、`azure`、`gemini` | HTTP 呼叫 | 只有 prompt 文字，所以脈絡要寫齊。 |

`dsapi`、`vertex`、`grok` 在 CLI 要用 `--order` 指定才會跑；`grok` 沒有測試涵蓋。`kaggle`（Kaggle Benchmarks）會把每個 prompt 存成你 Kaggle 帳號裡的私人 task，免費額度用完就自動略過。`deepseek` 的本機 proxy 掛掉時改走 `dsapi`，`agy` 失敗時改走 `gemini`。

兩邊的預設名單不一樣，用之前看一下：

- CLI：`copilot,codex,deepseek,agy,gemapp,nim,openrouter,opencode,azure,gemini,kaggle`
- MCP 伺服器：同一份清單，但沒有 `agy` 和 `kaggle`。要改就設 `CONSULT_ORDER`。

CLI 用預設順序執行時（沒給 `--order`，也沒設 `CONSULT_ORDER`），`consult-cli` 會再加上免費 LLM 成員（`nim:<id>` / `opencode:<name>`），最多 `CONSULT_EXTRA_MODELS` 個（預設 `8`，設 `0` 關閉）。名稱正規化後，只要跟小組裡原有的模型（預設值、備援鏈、環境變數與命令列覆寫）一樣就排除；額外成員之間重複的，只留一個。CLI 依序執行時，`opencode:` 額外成員最多挑 1 個。成員依 Artificial Analysis Intelligence Index 排序（分數是透過 OpenRouter 抓 artificialanalysis.ai 的資料；沒有分數的模型，只要更新時探測回 HTTP 200、也有回文字，一樣能入選；名稱看得出不是 LLM 的，探測前就排除）。排序時，小組裡還沒有的家族優先。每個額外成員的逾時時間由 `CONSULT_EXTRA_TIMEOUT` 控制（預設 `180` 秒）。每次執行會即時記錄健康狀態：模型連續 3 次逾時（含 HTTP 429）就停用 7 天；不到 3 次照常使用，實際 consult 只要成功一次，次數就歸零；執行時遇到 404、410 或模型不可用，或是更新探測回傳 429 以外的 4xx，該模型就先跳過，等下次更新成功再說；遇到 5xx 或網路錯誤則維持原狀。候選名單每 14 天在背景更新一次（同時最多 8 個探測；模型清單抓不到時沿用舊的候選名單，`checkedAt` 也不更新；`--check-extra-models`、`--refresh-extra-models`）。執行結束後，同一家族如果有 2 個以上成員成功回覆，整個家族只算一票，由這幾個成員平分，並印出 `[consult] same family, 1 vote shared: <label> (0.5), <label> (0.5)`（也會寫入 `--out-dir` 的 `_done` 檔與 `--json` 的 `data.same_family`）。

`--mode all` 收到三個以上回答時，CLI 還會把 prompt 和回答送給以 Gemini 為後端的評分程式（外部的 `decide.py`，有裝才會跑），並列出誰持不同意見。不要的話加 `--no-score`。

## 免費方案最麻煩

免費模型會卡住、消失（HTTP 404，終止支援後回 410），或只回推理過程。2026-12-12 那次檢查，OpenRouter 鏈上五個模型有四個不見了，OpenCode 鏈上五個少了三個。所以每個免費引擎都有一條備援鏈，而且有測試保證 OpenRouter 鏈和 NIM 鏈不共用模型家族（同一個聲音不會算兩票）。鏈裡的順序是這樣排的：在程式裡埋 bug，看誰抓得到：

<img src="docs/img/free-models-review.png" width="760" alt="免費模型審查埋了 7 個 bug 的程式：有回答的都找到 6 或 7 個，耗時 12 到 43 秒">

同一份 prompt、每個模型只跑一次：拿來排備援順序夠用，不能當模型排名。橘色是七個全找到。

另一個麻煩是慢。2026-12-19，`opencode` 讓一次九引擎的執行拖到 4:30（三個模型各等滿 90 秒），其他引擎 2:00 就全部結束了。現在兩個低階免費引擎的上限是 120 秒。我也做了「三分之二的引擎回答後，就砍掉還沒回的」這個機制，做完還是預設關掉：我寧可等到答案。

配額錯誤訊息有寫重置時間的話，就記一把鎖，時間到之前的執行都跳過該引擎（`--locks`、`--unlock`）。另外，不認得的 `--flag` 現在直接報錯，因為有一次 `consult --help` 把 "--help" 當 prompt 送給了整個小組。

## 其他文件

- [docs/engines.zh-TW.md](docs/engines.zh-TW.md)：每個引擎的金鑰、備援鏈與逾時。
- [docs/consult-cli.zh-TW.md](docs/consult-cli.zh-TW.md)：旗標、第二輪、辯論模式、配額鎖、更新檢查。
- [docs/configuration.zh-TW.md](docs/configuration.zh-TW.md)：環境變數。
- [docs/cli-json.md](docs/cli-json.md)：`--json` 的輸出格式。
- [docs/bridges.zh-TW.md](docs/bridges.zh-TW.md)：三個 MCP 伺服器，其中 `copilot-bridge` 與 `codex-bridge` 是舊版。
- [docs/why.zh-TW.md](docs/why.zh-TW.md)：這個小組在我工作流程裡的位置。

還沒解決的：NIM 免費試用依 NVIDIA API Trial Terms 只能拿來評估，它的模型清單含有金鑰呼叫不到的模型，卡在免費佇列的模型大約 300 秒就失敗。

## 來源與授權

`agy-bridge-vendored/` 是 Shahzaib 的 [agy-bridge](https://github.com/sshahzaiib/agy-bridge)（MIT）加上本地修補，改了哪些列在 [PATCHES.md](agy-bridge-vendored/PATCHES.md)。其餘部分採 Apache-2.0 授權，見 [LICENSE](LICENSE)。此次變更之前的版本仍可依 MIT 授權使用。
