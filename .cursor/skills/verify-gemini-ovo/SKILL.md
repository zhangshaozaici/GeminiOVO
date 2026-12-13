---
name: verify-gemini-ovo
description: Verify GeminiOVO through its real stdio MCP Bridge and local Daemon after CLI, tool, playbook, queue or memory changes. Runs offline without joining Minecraft.
---

# GeminiOVO 离线验证

## Launch

使用 [package.json](../../../package.json) 的 `engines.node` 所列版本。首次检出先运行 `npm ci`。执行 `npm run verify:mcp`，它会构建当前代码、启动服务、执行[验证清单](features/README.md)并清理。完整的 `npm run ci` 在静态检查和单测之后复用构建产物执行同一流程。

验证器经 `node bin/gemini-ovo.mjs daemon` 启动独立进程，使用空的临时主目录和 `127.0.0.1:0`。从启动日志核对 PID 和系统分配的端口，再用 `node bin/gemini-ovo.mjs bridge` 接入。不复用默认端口或用户档案，禁用 Bridge 自动拉起和 Runner 预热。无需配置主人或启动游戏。

## Doctor

排障先运行 `npm run verify:mcp -- doctor`。实例内只读探测依次执行 `doctor --client generic --no-lan --json`、`GET /health`、MCP 握手和 `status`。只接受临时档案没有绑定主人、通用客户端需手动注册这两项警告。看到 `PASS doctor` 表示 CLI 版本匹配、服务已就绪、鉴权后的实例 ID 与健康检查一致，游戏状态为 `offline`。

## Drive

按[功能索引](features/README.md)选用 `catalog`、`offline` 或 `memory`。请求从标准输入发送，每行一条 JSON-RPC，逐条按 ID 配对。测试不调用 `connect`，不模拟 MC 协议。评估真实寻路、方块变化或拾取时，另做 Java 1.20.1 局域网实测并核对服务端回执。

## Evidence

读取控制台 `Evidence:` 后的目录 `runtime-data/verify-mcp/<运行 UUID>/`。核对 `events.ndjson` 中的请求、响应、磁盘记录与进程退出，再看 `summary.json` 的 `mode`、`passed`、`ok` 和 `cleaned`。只有退出码 0 且后两项均为 true 才通过。失败时报告最后一条请求和具体错误，未跑的路径单独标明。

## Cleanup

正常和失败路径都在 `finally` 中等待本次启动的子进程退出，删除临时主目录。证据留在仓库的忽略目录。遇到强制中断先核对日志中的 PID、端口和启动信息，禁止按进程名批量终止。

## Helpers

只需执行一个用例时，运行 `npm run verify:mcp -- memory`。已有当前构建时可直接执行 `node .cursor/skills/verify-gemini-ovo/verify.mjs memory`。多个直接调用可并行，构建会重建共享的 `dist/`，只运行一次。
