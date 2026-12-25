---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-25-agent-graph-checkpoint

English | [中文](2026-12-25-agent-graph-checkpoint.zh.md)

## Summary

Adds an opt-in log-only agent graph checkpoint event; default behavior remains unchanged.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The new event is emitted only when checkpointGraph is explicitly enabled. It is non-surface and never enters model history. Existing sessions remain valid; readers that do not know the event use the normal required-event compatibility policy.

<a id="verification"></a>
## Verification

Agent-loop opt-in checkpoint test passed; focused TypeScript passed. The full agent-loop suite was green before this additive event. The checkout also has unrelated unacknowledged skill-catalog and credentialRecovery changes; this record covers only event:agent/graph-checkpoint.

<a id="dev-note"></a>
## Dev Note

None.
