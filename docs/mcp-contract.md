# MCP 中断后怎么继续

## 断线或丢回包

先区分连接断在哪一段。Bridge 丢了响应时，核对 `daemon_instance_id`。同一实例内用原 `request_id` 和原参数找回作业，改参数会触发 `REQUEST_CONFLICT`。实例已换时，先查世界和背包，不能重发结果未知的写入。

游戏重连、死亡、重生或切维度后，丢弃旧快照，等新连接进入 `ready` 再行动。认证失败、封禁或版本不符时先处理连接原因。查[连接生命周期](../src/daemon/core/session-coordinator.ts)和 [Bridge 恢复逻辑](../src/bridge/daemon-client.ts)。

## 等事件时有人说话

用 `get_events` 等待，`after` 只推进到已经处理的事件。注意力模式会把队列中间的正常完成事件留到下次唤醒一起返回。上下文压缩丢了状态基线时，传 `full_state: true`。需要完整作业回执时，用 `job_id` 查一次 `status`。

闲聊继续手头的活。主人纠偏触发 `owner_query_yield` 时先确认新目标。明确喊停用 `stop`，退服用 `disconnect`。死亡、切维度或重连都不会解除停止锁，等主人明确要求继续后再提交新作业。

## 队列暂停

收到 `queue_low_water` 可以补排。收到 `queue_paused` 要先查[暂停原因](../src/daemon/queue-events.ts)。例如上一步只确认放了 3 块石头，第 4 块回执丢了，先查第 4 格，后续动作成功也不能证明它已放好。

确认余下任务仍适用，再用 `queue: "resume"` 继续，否则用 `queue: "clear"` 清空。修改计划尾部时带上最新的 `expected_rev`，保留已开工步骤。参数和引用校验见[流水线契约](../src/contracts/tools.ts)。
