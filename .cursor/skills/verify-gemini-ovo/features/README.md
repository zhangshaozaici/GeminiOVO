# GeminiOVO 验证清单

在根目录运行 `npm run verify:mcp` 覆盖下列三条路径。每次从空档案启动并先检查实例身份。单项验证只证明所选路径。没有开启局域网的离线实例不能证明游戏动作生效。

| 功能 | 独立运行 | 通过条件 |
| --- | --- | --- |
| [工具、剧本和提示词](catalog.md) | `npm run verify:mcp -- catalog` | 剧本清单与工具枚举一致，别墅提示词正确 |
| [离线动作](offline.md) | `npm run verify:mcp -- offline` | 两类拒绝原因可区分，队列保持为空 |
| [角色记忆](memory.md) | `npm run verify:mcp -- memory` | 写入磁盘，新实例读回同一条记录 |
