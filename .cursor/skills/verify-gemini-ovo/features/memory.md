# 重启后找回角色记忆

伙伴能在退出后记住一条带中文的提醒。

## Sub-features

- `memory-save` 保存角色经验并核对落盘内容。
- `memory-recall` 从另一个实例读回同一条经验。

## How to get to it (user POV)

在 MCP 客户端中使用 `memory` 的 `remember` 和 `recall`，选择 `character` 范围。

## Driving it with verify-gemini-ovo

Preconditions: 在仓库根目录运行 `npm run verify:mcp -- memory`，确认初始档案没有本次 UUID。

- **记住提醒。** `remember` 写入带 UUID 的回家提醒，要求 `saved: true`，且临时档案 `memory/character/local.json` 有相同 ID 和全文。
- **重新进入。** 关闭本次 Bridge 和 Daemon，保留临时档案重新启动。第二次 `PASS doctor` 必须来自新的实例。
- **回忆。** `recall` 按 UUID 查询，恰好返回一条，ID 和文本均一致。

## Gotchas

写入回执可能早于落盘。验证器最多等待 5 秒，超时保留失败记录。只重开 Bridge 会继续使用原 Daemon，不能证明重启后仍能读回。
