# Bridge 與工具

三個 MCP 伺服器；現行的是 `consult-bridge`，另外兩個為**舊版（legacy）**（仍可運作，但預設不註冊）：

| Bridge | 工具 | 預設策略 |
|---|---|---|
| `copilot-bridge` | `copilot_exec` | 從嚴：禁止寫檔，只自動放行讀取、搜尋和 git/gh 的 shell 指令 |
| `codex-bridge` | `codex_exec` | 沙盒，`read-only` |
| `consult-bridge` | `consult` | 彙整器：所有引擎平行跑（`mode: all`），或依序試、失敗才換下一個（`mode: first`） |

三者都用 `lib/common.js` 解析 CLI 執行檔（PATH，加上 macOS/Linux 的 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`；AppData 備用路徑只有 Windows 會用）。`consult-bridge` 與 `consult-cli` 的引數則是在 `lib/engines.js` 裡自己組的。缺少某個 CLI 只會讓該引擎失敗，例如 `copilot: not installed (looked in ...)`。

## `consult`（核心工具）

諮詢外部模型小組。有兩種模式：

- **`all`**（預設）—— 平行執行每個引擎，回傳所有成功的回答並標上引擎名稱。需要不同觀點的跨模型第二意見時用這個。
- **`first`** —— 照順序一個個試，用第一個成功的回應。成本較低，例行問題或額度吃緊時用這個。

```
consult({
  prompt: "Review this auth middleware for timing attacks",
  mode: "all",           // "all" | "first"
  order: ["copilot", "codex", "deepseek"]  // engine set/chain order
})
```

引擎順序可透過 `order` 引數或 `CONSULT_ORDER` 環境變數設定（`consult-cli` 與 `consult-bridge` 的預設不同，見 [engines.zh-TW.md](engines.zh-TW.md)；`order` 與 `CONSULT_ORDER` 的項目都可寫成 `engine:model`；MCP 的 `order` 是字串陣列，無效的項目會被忽略並回報，若沒有任何有效項目則回傳錯誤）。引擎失敗時（配額耗盡、驗證失敗、逾時、輸出為空、非零結束代碼）會自動換下一個；過程紀錄會附在結果後面。

## `copilot_exec`

委派給 GitHub Copilot CLI，用 headless、非互動的模式跑。預設為唯讀 —— 可以讀取與搜尋 `cwd` 下的檔案，但無法修改檔案。

## `codex_exec`

用 `codex exec` 委派給 OpenAI Codex CLI。預設在沙盒裡跑，而且唯讀。只有當你確實打算讓 Codex 編輯檔案時，才傳入 `sandbox: "workspace-write"`。
