# Agent Note: Turn timing and outcome receipt

Status: implemented

English | [中文](2026-12-21-turn-timing-receipt.zh.md)

## Problem

A finished turn shows a compact elapsed time and, in detailed mode, a token-usage pill. Neither answers the questions a user actually asks about a slow turn: which model steps consumed the wall clock, whether a tool call or a model round-trip was responsible, and what became of the calls. The durable Session events carry enough evidence to answer all of that, but nothing projected them into a display shape.

The naive projection is wrong in ways that are easy to ship. A turn's model windows and tool windows overlap in recorded time, so summing them double-counts wall clock. An interrupted or forked turn is closed by the runtime without the work having happened, so its durations must not read as complete. A missing `turn/end`, a dropped step, a half-observed call or a replayed duplicate means a field cannot be proved, and printing `0` for it is a false statement, not a conservative default. A tool result's prose is not an outcome: inferring a denial from message text invents a fact the events never recorded. And a retry is not an extra model step, so counting attempts as steps overstates the work.

The UI had no surface for any of this, and adding one had to leave compact mode untouched and stay independent of token usage: a closed turn that produced no text can still have meaningful timing, and a turn can have timing without a usage figure.

## Decision

Three decisions, each elaborated below.

1. **One allow-listed derivation, separate from every other projection.** `deriveTurnReceipt(events, end)` in `packages/client/ui-chat/src/client/contract/turn-receipt.ts` is a pure function from the durable turn events to a `TurnReceipt`. It returns numbers and one closed `status` enum only: no prompt, no call arguments, no tool output, no error reason. Its shape is the privacy boundary, not a convention on top of one.
2. **`null` means unprovable, and unprovable is never zero.** Every numeric field is `number | null`, and `partial` states whether the evidence was complete. The derivation refuses to answer rather than guess: a half-observed call, a duplicate settlement, a truncated step or a synthetic close yield `null` and set `partial`.
3. **The receipt is a view value, not persisted state.** It is computed per projection in `conversation-nodes/turn-tail.ts` and attached to `TurnTailChatData.receipt`. No Session event, schema or persisted field was added, so the receipt can be recomputed or removed without a migration.

### Wall clock is a union, not a sum

`covered()` merges the recorded spans of a kind before measuring them, so overlapping model or tool windows count once. The turn's `modelMs` and `toolMs` are each their own union, and `otherMs` is `wholeMs - covered(model ∪ tools)`: the remainder, never a sum of parts. The reference turn reconciles to `15903 + 20 + 58 = 15981` because the union, not the addition, produced each term.

### Outcomes come from structured evidence only

`classify()` reads `result.message.isError` and the structured `error.code`, mapping a small closed set to `returned`, `denied`, `notStarted`, `error` and `unknown`. It never parses result content or a raw reason string; an unrecognised code becomes `error` rather than an invented cause, and a call with no recorded result counts as `unknown`. `statusOf()` likewise maps the merge-extensible `TurnEndReasonMap.kind` to the display enum with an explicit `other` default, because an extensible reason may carry private text.

### Text timing requires deltas

`firstText()` reads the first non-blank text delta, from either a `chunk` or a `text-chunks` record. A final text block with no recorded delta cannot date its own first token, so it yields `undefined` rather than the block's arrival time.

### Rendering

`TurnTimingPanel` is presentational: a trigger pill and a portaled dialog built on the existing `useStatDialog` seat and the shared `formatDuration`, borrowing the usage panel's styles rather than adding new ones. It renders only when the view is already `detailed` and a receipt exists, so compact mode is unchanged. It is anchored through the same `MessageIconActions` cluster as the usage pill, which gained a `timingAction` slot rendered before `usageAction`.

Outcome labels resolve through literal-union locale keys (`OUTCOME_KINDS`) rather than a template string: a `message.turnTiming.outcome.${kind}` key with `kind: string` survives a plain `tsc --noEmit -p` pass but is rejected by the project-references `tsc -b` the typecheck gate runs, so the key set stays closed at the type level.

## Consequences

A turn now reports whether its timing is complete (`partial`), so a consumer can distinguish a measured turn from an unterminated one instead of trusting a number that may be missing an interval.

Because the derivation is a pure function over durable events, it can be tested with no DOM, no render, and no model, which is why the reference, retry, cancellation, overlap, denial, duplicate and privacy cases are all ordinary unit tests.

The display is deliberately coarser than the evidence: `formatDuration` reports tenths under a minute and rounds, so a 20 ms tool window renders as `0s (0%)`. That is a true statement about a span that small, not a loss of precision the receipt failed to carry.

## Testing

`tests/turn-receipt.client.spec.ts` covers the reference lookup, overlapping concurrent calls, structured outcome classification, synthetic `interrupted` and `forked` closes, a retry inside one step, a step that never produced a message, a half-observed call, a proven-empty blocked turn against a missing start, duplicate evidence, a text block with no deltas, refusal at every structural guard (an early `turn/end`, a nested `turn/start`, an active or skipped `step/start`, a foreign step, a second or non-append settlement, a duplicate call id, a renamed call, an ignored non-evidence event), and the derivation's own window guards: a supplied window that drops a middle step is caught by the step-number guard, while a supplied window that keeps `turn/start` and drops earlier steps leaves no trace and is trusted. The session journal does not publish that gapped page. Each case asserts the `partial` flag alongside the numbers, and every case stringifies the receipt and asserts a private sentinel never appears in it.

`tests/turn-timing-panel.client.spec.tsx` covers the rendered details, Escape and outside-pointer dismissal without stacking dialogs, withholding unknown elapsed time, the retries row, and the withheld percentage shares of a zero-length turn. `tests/turn-process-tail.client.spec.ts` proves the receipt survives settlement, replay and prepend, and that it exists independently of token usage.

Per-file coverage gating in `vitest.config.ts` holds `turn-receipt.ts`, `chat-nodes.ts`, `locale.ts` and — since this work carved it out of the chat GUI-debt exemption, in the pattern of `ApprovalCommand` — `TurnTimingPanel.tsx` at 100% on every metric. `MessageIconActions.tsx`, `TurnTailNodeView.tsx` and `conversation-nodes/turn-tail.ts` remain under the package's pre-existing GUI-debt exemption: behavior-tested by the specs above, but not branch-gated.

## Alternatives considered

**Persist the receipt on the turn.** Rejected: it would add a persisted field and a schema generation for a value that is derivable, and it would freeze an approximation whose definition may tighten.

**Measure timing in the panel or the transport.** Rejected: client paint time is not server-side turn evidence, and the events already record the real boundaries.

**Sum model and tool durations.** Rejected: the windows overlap, so the sum exceeds the turn. Only a union is truthful.

**Show zero for missing fields.** Rejected: it converts "cannot prove" into a false measurement, which is exactly the failure the spec forbids.

**Infer denials from result text.** Rejected: it manufactures outcomes the record does not contain and breaks for any provider that words its errors differently.

## Risks

**A gapped array that still starts at `turn/start` can look complete.** The derivation marks `partial` from the events it is given; it cannot detect an interval that was never supplied. The session journal refuses a replace page whose sequences are not adjacent, and history pages cut a prefix at `turn/start`. A window that omits `turn/start` returns the empty partial receipt. The residual is a caller that passes a gapped array directly: dropped middle steps trip the step-number guard, while dropped early steps after a present `turn/start` leave no trace and are trusted. That case is pinned by a unit test. The journal stream does not publish it.

**The reference turn is a fixture, not a production sample.** The reconciliation is proved against the recorded lookup, and mock timing is not a visualization of production latency.

**Rounding hides small spans.** Any span under roughly 50 ms displays as `0`, which is accurate at the displayed precision but can read as "no time spent".
