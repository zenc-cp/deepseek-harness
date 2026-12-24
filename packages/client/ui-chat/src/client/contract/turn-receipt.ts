import { assistantStreamFirstTokenTime, runFirstVisibleTime } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { AssistantStreamRecord } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-llm-retry/types'

type Status = 'completed' | 'aborted' | 'error' | 'blocked' | 'max-tokens' | 'interrupted' | 'forked' | 'other'
type Outcome = 'returned' | 'denied' | 'notStarted' | 'error' | 'unknown'
type Outcomes = Record<Outcome, number> & { requested: number; discovery: number }
type Span = readonly [start: number, end: number]

/** Numeric, text-free facts for one closed turn. Null means unavailable, never zero. */
export interface TurnReceipt {
  readonly status: Status
  readonly partial: boolean
  readonly wholeMs: number | null
  readonly steps: number | null
  readonly retries: number | null
  readonly firstTokenMs: number | null
  readonly answerTextMs: number | null
  readonly modelMs: number | null
  readonly toolMs: number | null
  readonly otherMs: number | null
  readonly calls: Readonly<Outcomes> | null
}

function statusOf(kind: string): Status {
  switch (kind) {
    case 'completed': case 'aborted': case 'blocked': case 'error':
    case 'max-tokens': case 'interrupted': case 'forked': return kind
    default: return 'other' // Extensible reasons may contain private or plugin-specific text.
  }
}

/** Wall time covered by at least one interval. Interleaved calls can overlap. */
function covered(intervals: Span[]): number {
  let total = 0
  let edge = -Infinity
  for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, end - Math.max(start, edge))
    edge = Math.max(edge, end)
  }
  return total
}

function firstText(stream: readonly AssistantStreamRecord[]): number | undefined {
  for (const record of stream) {
    if (record.type === 'text-chunks') {
      const at = runFirstVisibleTime(record)
      if (at !== undefined) return at
    } else if (record.type === 'chunk' && record.chunk.type === 'text-delta' && record.chunk.text.trim()) {
      return record.time
    }
  }
  return undefined // A final text block alone cannot date its first delta.
}

function classify(result: SessionEvent<'tool/result'>['data']): Outcome {
  if (!result.message.isError) return 'returned' // Returned, not proof of external delivery.
  switch (result.error?.code) {
    case 'APPROVAL_REJECTED': return 'denied'
    case 'ABORTED_BEFORE_DISPATCH': case 'TOOL_NOT_STARTED':
    case 'APPROVAL_CANCELLED': case 'APPROVAL_UNAVAILABLE': return 'notStarted'
    case 'TOOL_OUTCOME_UNKNOWN': return 'unknown'
    default: return 'error' // Do not guess a cause from result content or raw reasons.
  }
}

interface Call { start?: number; result?: Outcome; name: string }
interface Step { number: number; start: number; settled: boolean; calls: Map<string, Call> }

/**
 * Read the durable matches of one turn; transient stream frames must not be counted again.
 * @param events - Ordered durable matches in the loaded conversation window.
 * @param end - The recorded closing boundary, including recovery reasons.
 * @returns Allow-listed display facts only; no prompt, call arguments, output, or error reason.
 */
export function deriveTurnReceipt(events: readonly SessionEvent[], end: SessionEvent<'turn/end'>): TurnReceipt {
  const status = statusOf(end.data.reason.kind)
  const empty: TurnReceipt = {
    status,
    partial: true,
    wholeMs: null,
    steps: null,
    retries: null,
    firstTokenMs: null,
    answerTextMs: null,
    modelMs: null,
    toolMs: null,
    otherMs: null,
    calls: null,
  }
  const first = events[0]
  if (first?.type !== 'turn/start' || first.data.turn !== end.data.turn || events.at(-1)?.seq !== end.seq) return empty
  const recovered = status === 'interrupted' || status === 'forked'
  const wholeMs = !recovered && end.time >= first.time ? end.time - first.time : null
  const partial = { ...empty, wholeMs }
  const model: Span[] = [], tools: Span[] = []
  const counts: Outcomes = { requested: 0, discovery: 0, returned: 0, denied: 0, notStarted: 0, error: 0, unknown: 0 }
  let steps = 0, retries = 0, previous: number | undefined, active: Step | undefined
  let firstTokenMs: number | null = null, answerTextMs: number | null = null
  let modelComplete = true, toolsComplete = true
  let lastTime = first.time, lastSeq = first.seq
  for (let i = 1; i < events.length; i++) {
    const event = events[i]
    if (event === undefined) return partial
    if (event.seq <= lastSeq || event.time < lastTime || event.time > end.time) return partial
    lastSeq = event.seq
    lastTime = event.time
    if (event.type === 'turn/end') {
      if (event.seq !== end.seq) return partial
      break
    }
    if (event.type === 'turn/start') return partial
    if (event.type === 'step/start') {
      if (active || event.data.turn !== end.data.turn || (previous !== undefined && event.data.step !== previous + 1)) return partial
      previous = event.data.step
      active = { number: previous, start: event.time, settled: false, calls: new Map() }
      steps++
      answerTextMs = null // Earlier assistant text can have been progress, not the final answer.
      continue
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt' && event.type !== 'tool/call' && event.type !== 'tool/result' && event.type !== 'step/end' && event.type !== 'llm/retry-started') continue
    if (!active || event.data.turn !== end.data.turn || event.data.step !== active.number) return partial
    if (event.type === 'llm/retry-started') { retries++; continue }
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      if (active.settled) return partial
      if (steps === 1 && firstTokenMs === null) {
        const at = assistantStreamFirstTokenTime(event.data.stream)
        if (at !== undefined && at >= active.start && at <= event.time) firstTokenMs = at - active.start
      }
      if (event.type === 'assistant/attempt') continue // Final settlement owns the entire step window, retries included.
      if (event.surfaceOp !== 'append') return partial
      active.settled = true
      model.push([active.start, event.time])
      for (const b of event.data.message.content) {
        if (b.type !== 'tool-call') continue
        if (active.calls.has(b.id)) return partial
        active.calls.set(b.id, { name: b.name })
      }
      if (status === 'completed' && !event.data.interrupted && !active.calls.size && event.data.message.content.some(b => b.type === 'text' && b.text.trim())) {
        const at = firstText(event.data.stream)
        if (at !== undefined && at >= active.start && at <= event.time) answerTextMs = at - first.time
      }
      continue
    }
    if (event.type === 'tool/call') {
      const call = active.calls.get(event.data.callId)
      if (!call || call.start !== undefined || call.result !== undefined || call.name !== event.data.name) return partial
      call.start = event.time // This includes approval and ordered result settlement, not just the tool body.
      continue
    }
    if (event.type === 'tool/result') {
      if (event.surfaceOp !== 'append') continue // A history replacement is not another tool outcome.
      const call = active.calls.get(event.data.message.toolCallId)
      if (!call || call.result !== undefined) return partial
      call.result = classify(event.data)
      if (call.result === 'unknown') toolsComplete = false
      if (call.start !== undefined) tools.push([call.start, event.time])
      else if (call.result !== 'notStarted') toolsComplete = false
      continue
    }
    modelComplete &&= active.settled
    for (const call of active.calls.values()) {
      counts.requested++
      if (discovery.has(call.name)) counts.discovery++
      counts[call.result ?? 'unknown']++
      if (call.result === undefined) toolsComplete = false
    }
    active = undefined
  }
  if (active !== undefined) return partial
  const modelMs = modelComplete && !recovered ? covered(model) : null
  const toolMs = toolsComplete && !recovered ? covered(tools) : null
  const otherMs = wholeMs === null || modelMs === null || toolMs === null ? null : wholeMs - covered([...model, ...tools])
  const partialOut = recovered || wholeMs === null || modelMs === null || toolMs === null
  return { status, partial: partialOut, wholeMs, steps, retries, firstTokenMs, answerTextMs, modelMs, toolMs, otherMs, calls: counts }
}

const discovery = new Set(['tool_search', 'tool_load', 'tool_list', 'tool_unload'])
