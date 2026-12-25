---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-25-agent-graph-checkpoint

[English](2026-12-25-agent-graph-checkpoint.md) | 中文

## 概述

新增可选的仅日志 agent 图检查点事件；默认行为不变。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-25-agent-graph-checkpoint
baseline: false
changes:
  - root: "event:agent/graph-checkpoint"
    previous: null
    after: "9adf6090a02f25cf3d628dd6000654933767263175c605e53f8de40df46b5313"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

仅在显式启用 checkpointGraph 时写入该事件。它不进入模型历史，也不改变现有会话；不识别该事件的读取方遵循现有必需事件兼容策略。

<a id="verification"></a>
## 验证

Agent-loop 可选检查点测试通过；针对性 TypeScript 检查通过。新增事件前完整 agent-loop 测试已通过。当前检出还存在未确认的 skill-catalog 与 credentialRecovery 变更；本记录仅覆盖 event:agent/graph-checkpoint。

<a id="dev-note"></a>
## 开发备注

无。
