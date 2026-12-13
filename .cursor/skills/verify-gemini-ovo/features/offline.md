# 离线时提交动作

用户可以看出是请求缺少参数，还是伙伴尚未进入游戏。

## Sub-features

- `offline-invalid` 拒绝缺失请求 ID 的作业。
- `offline-disconnected` 拒绝格式正确的世界动作，队列保持为空。

## How to get to it (user POV)

在新会话中保持离线，调用 `run_script` 请求安全离开洞穴，再用 `status` 查看作业状态。

## Driving it with verify-gemini-ovo

Preconditions: 在仓库根目录运行 `npm run verify:mcp -- offline`，确认 `PASS doctor`。

- **省略 ID。** 发送 `{"playbook":"travel","params":{"intent":"surface","route":"safe"}}`，预期 `BAD_ARGUMENT`。
- **补齐 ID。** 同一请求加本次唯一的 `request_id`，预期 `NOT_CONNECTED`。
- **复查状态。** 同一实例的 `status` 仍是 `offline`，`active_job` 为 null，`queue_len` 为 0。

## Gotchas

两次都应收到带 `isError: true` 的工具结果。超时、断管或 JSON-RPC 协议报错都算失败。
