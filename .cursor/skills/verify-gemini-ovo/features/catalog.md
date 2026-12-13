# 客户端发现工具和剧本

新会话可以查看可执行的剧本，也可以预览别墅建造提示词。

## Sub-features

- `catalog-tools` 查看工具的请求参数。
- `catalog-playbooks` 读取剧本资源。
- `catalog-villa` 按模板生成提示词。

## How to get to it (user POV)

在 MCP 客户端的工具、资源和提示词列表里，分别打开 `run_script`、`gemini-ovo://playbooks` 和 `build-base`。

## Driving it with verify-gemini-ovo

Preconditions: 在仓库根目录运行 `npm run verify:mcp -- catalog`，先等 `PASS doctor`。

- **查看工具。** `tools/list` 包含 `memory`，且 `run_script` 要求 `request_id`。
- **读取资源。** `resources/list` 能发现剧本资源，`resources/read` 返回的 ID 与工具枚举一致，包含 `travel` 和 `gather`。
- **预览建造。** `prompts/list` 包含 `build-base`，`prompts/get` 传入 `style: "villa"` 后返回的文本包含 `template: "villa"`。

## Gotchas

预览只生成文字，不会建造。客户端若缓存旧清单，请核对本次握手和原始响应。
