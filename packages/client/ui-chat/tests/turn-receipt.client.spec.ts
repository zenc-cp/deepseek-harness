import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage, type ContentBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { AssistantStreamRecord } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { RetryId } from '@deepseek-ai/dsh-llm-retry/types'
import { SessionSeq, type SessionEvent, type TurnEndReason } from '@deepseek-ai/dsh-session/types'
import { deriveTurnReceipt } from '../src/client/contract/turn-receipt.ts'

const secret = 'PRIVATE_FIXTURE_NEVER_DISPLAY'
const turn = 4
const id = (k: string) => brandString<ToolCallId>(k)
const block = (k: string, name: string): ContentBlock => ({ type: 'tool-call', id: id(k), name, arguments: secret })
const word = (time: number): AssistantStreamRecord => ({ type: 'chunk', time, chunk: { type: 'text-delta', index: 0, text: secret } })
const answer: ContentBlock[] = [{ type: 'text', text: secret }]

class Tape {
  readonly events: SessionEvent[] = [{ type: 'turn/start', time: 0, seq: SessionSeq(0), data: { turn } }]
  step = 8 // Step numbers are session-wide, not necessarily 1-based within this turn.
  seq() { return SessionSeq(this.events.length) }
  start(time: number) { this.events.push({ type: 'step/start', time, seq: this.seq(), data: { turn, step: ++this.step } }) }
  settle(time: number, content: ContentBlock[], stream: AssistantStreamRecord[] = []) {
    this.events.push({ type: 'assistant/message', time, seq: this.seq(), surfaceOp: 'append', data: {
      turn, step: this.step, stream, message: createAssistantMessage({ source: { provider: secret, model: secret }, content }),
    } })
  }
  call(time: number, k: string, name: string) { this.events.push({ type: 'tool/call', time, seq: this.seq(), data: { turn, step: this.step, callId: id(k), name, arguments: secret } }) }
  result(time: number, k: string, code?: string) { this.events.push({ type: 'tool/result', time, seq: this.seq(), surfaceOp: 'append', data: {
    turn, step: this.step, message: createToolResultMessage({ callId: id(k), content: [{ type: 'text', text: secret }], isError: code !== undefined }),
    ...(code === undefined ? {} : { error: { name: 'fixture', code, reason: secret } }), meta: { private: secret },
  } }) }
  stop(time: number) { this.events.push({ type: 'step/end', time, seq: this.seq(), data: { turn, step: this.step } }) }
  end(time: number, reason: TurnEndReason = { kind: 'completed' }) {
    const end: SessionEvent<'turn/end'> = { type: 'turn/end', time, seq: this.seq(), data: { turn, reason } }
    return deriveTurnReceipt([...this.events, end], end)
  }
}

describe('turn timing and outcome receipt', () => {
  it('reconciles the recorded lookup without exporting its text or guessing provider latency', () => {
    const t = new Tape()
    t.start(27)
    t.settle(6864, [...answer, block('a', 'tool_search')], [word(6275)]) // commentary before a tool
    t.call(6865, 'a', 'tool_search'); t.result(6874, 'a'); t.stop(6875)
    t.start(6884); t.settle(11568, [block('b', 'tool_load')])
    t.call(11569, 'b', 'tool_load'); t.result(11580, 'b'); t.stop(11581)
    t.start(11598); t.settle(15980, answer, [{ type: 'text-chunks', index: 0, time0: 15752, texts: [' ', secret], dt: [7] }]); t.stop(15981)
    const r = t.end(15981)
    expect(r).toEqual({ status: 'completed', partial: false, wholeMs: 15981, steps: 3, retries: 0, firstTokenMs: 6248, answerTextMs: 15759, modelMs: 15903, toolMs: 20, otherMs: 58,
      calls: { requested: 2, discovery: 2, returned: 2, denied: 0, notStarted: 0, error: 0, unknown: 0 } })
    expect(JSON.stringify(r)).not.toContain(secret)
  })
  it('unions concurrent call windows and classifies structured outcomes, never result prose', () => {
    const t = new Tape(); t.start(0); t.settle(10, [block('a', secret), block('b', secret), block('c', secret), block('d', secret)])
    t.call(12, 'a', secret); t.call(14, 'b', secret); t.call(15, 'c', secret)
    t.result(22, 'a', 'APPROVAL_REJECTED'); t.result(25, 'b'); t.result(28, 'c', 'UNCLASSIFIED'); t.result(29, 'd', 'ABORTED_BEFORE_DISPATCH')
    t.stop(30); const r = t.end(32, { kind: 'aborted', reason: { kind: 'user' } })
    expect(r).toMatchObject({ status: 'aborted', wholeMs: 32, modelMs: 10, toolMs: 16, otherMs: 6, answerTextMs: null, calls: { requested: 4, returned: 1, denied: 1, error: 1, notStarted: 1, unknown: 0 } })
    expect(JSON.stringify(r)).not.toContain(secret)
  })
  it.each(['interrupted', 'forked'] as const)('does not time a synthetic %s close or imply missing work ran', (kind) => {
    const t = new Tape(); t.start(1); t.settle(10, [block('a', secret), block('b', secret)])
    t.call(12, 'a', secret); t.result(12, 'a', 'TOOL_OUTCOME_UNKNOWN'); t.result(12, 'b', 'TOOL_NOT_STARTED'); t.stop(12)
    expect(t.end(12, { kind })).toMatchObject({
      status: kind, partial: true, wholeMs: null, modelMs: null, toolMs: null, otherMs: null, answerTextMs: null,
      calls: { requested: 2, unknown: 1, notStarted: 1, returned: 0 },
    })
  })
  it('includes a retry within a single step without double-counting the earlier attempt', () => {
    const t = new Tape(); t.start(30)
    t.events.push({ type: 'assistant/attempt', time: 60, seq: t.seq(), data: { turn, step: t.step, stream: [word(50)] } })
    t.events.push({ type: 'llm/retry-started', time: 80, seq: t.seq(), data: { turn, step: t.step, retry: 1, retryId: brandString<RetryId>('retry') } })
    t.settle(110, answer, [word(95)]); t.stop(115)
    expect(t.end(120)).toMatchObject({
      wholeMs: 120, steps: 1, retries: 1, modelMs: 80, toolMs: 0, otherMs: 40, firstTokenMs: 20, answerTextMs: 95,
    })
  })
  it('retains a known error end but not the duration of a step that never produced a message', () => {
    const t = new Tape(); t.start(4); t.stop(10)
    expect(t.end(11, { kind: 'aborted', reason: { kind: 'disposed' } })).toMatchObject({ partial: true, wholeMs: 11, modelMs: null, otherMs: null, answerTextMs: null })
  })
  it('does not count a half-observed call as a known zero', () => {
    const t = new Tape(); t.start(1); t.settle(5, [block('a', secret)]); t.call(6, 'a', secret); t.stop(9)
    expect(t.end(10)).toMatchObject({ partial: true, toolMs: null, otherMs: null, calls: { unknown: 1 } })
  })
  it('keeps a proven empty blocked turn distinct from missing start', () => {
    const t = new Tape(); expect(t.end(0, { kind: 'blocked' })).toMatchObject({ wholeMs: 0, steps: 0, modelMs: 0, toolMs: 0, otherMs: 0, answerTextMs: null })
    t.events.length = 0; expect(t.end(20)).toMatchObject({ partial: true, wholeMs: null, steps: null, calls: null })
  })
  it('refuses duplicate evidence and does not infer text time from a block without deltas', () => {
    const t = new Tape(); t.start(1); t.settle(5, answer); t.stop(9)
    expect(t.end(10)).toMatchObject({ firstTokenMs: null, answerTextMs: null, modelMs: 4 })
    t.events.push(t.events.at(-1)!); expect(t.end(10)).toMatchObject({ partial: true, modelMs: null, calls: null })
  })
  it('maps an unrecognised extensible end reason to other without exporting its text', () => {
    const t = new Tape(); t.start(1); t.settle(5, answer); t.stop(9)
    const r = t.end(10, { kind: 'plugin-defined-reason' } as unknown as TurnEndReason)
    expect(r.status).toBe('other')
    expect(JSON.stringify(r)).not.toContain(secret)
    expect(JSON.stringify(r)).not.toContain('plugin-defined-reason')
  })
  it('refuses a history replacement, a stray result, a duplicate result and an unsettled step', () => {
    // A non-append result is a history replacement, not another outcome.
    const replaced = new Tape(); replaced.start(1); replaced.settle(5, [block('a', 'tool_search')])
    replaced.call(6, 'a', 'tool_search')
    replaced.events.push({ type: 'tool/result', time: 7, seq: replaced.seq(), surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(2) }, data: {
      turn, step: replaced.step, message: createToolResultMessage({ callId: id('a'), content: [], isError: false }),
    } })
    replaced.stop(9)
    expect(replaced.end(10)).toMatchObject({ partial: true, toolMs: null, calls: { requested: 1, unknown: 1, returned: 0 } })

    // A result for a call that was never recorded cannot be trusted.
    const stray = new Tape(); stray.start(1); stray.settle(5, [block('a', 'tool_search')])
    stray.events.push({ type: 'tool/result', time: 7, seq: stray.seq(), surfaceOp: 'append', data: {
      turn, step: stray.step, message: createToolResultMessage({ callId: id('a'), content: [], isError: false }),
    } })
    stray.stop(9)
    expect(stray.end(10)).toMatchObject({ partial: true, toolMs: null })

    // A second append for the same call is duplicate evidence.
    const twice = new Tape(); twice.start(1); twice.settle(5, [block('a', 'tool_search')])
    twice.call(6, 'a', 'tool_search'); twice.result(7, 'a'); twice.result(8, 'a')
    twice.stop(9)
    expect(twice.end(10)).toMatchObject({ partial: true, toolMs: null })

    // A settable call with no recorded start cannot claim a startless outcome.
    const noStart = new Tape(); noStart.start(1); noStart.settle(5, [block('a', 'tool_search')])
    noStart.result(7, 'a'); noStart.stop(9)
    expect(noStart.end(10)).toMatchObject({ partial: true, toolMs: null })

    // A turn/end while a step is still active leaves the evidence incomplete.
    const open = new Tape(); open.start(1); open.settle(5, [block('a', 'tool_search')])
    expect(open.end(10)).toMatchObject({ partial: true, modelMs: null, calls: null })
  })
  it('refuses a malformed event sequence at every structural guard', () => {
    const withEvents = (build: (t: Tape) => void): ReturnType<Tape['end']> => {
      const t = new Tape(); t.start(1); t.settle(5, answer); t.stop(9); build(t); return t.end(10)
    }
    // A turn/end encountered before the closing boundary whose seq does not match it.
    const early = new Tape(); early.start(1); early.settle(5, answer); early.stop(9)
    const closing: SessionEvent<'turn/end'> = { type: 'turn/end', time: 10, seq: SessionSeq(early.seq() + 2), data: { turn, reason: { kind: 'completed' } } }
    early.events.push({ type: 'turn/end', time: 10, seq: SessionSeq(early.seq() + 1), data: { turn, reason: { kind: 'completed' } } })
    expect(deriveTurnReceipt([...early.events, closing], closing)).toMatchObject({ partial: true })
    // A nested turn/start inside an open turn.
    expect(withEvents((t) => { t.events.push({ type: 'turn/start', time: 9, seq: t.seq(), data: { turn } }) }).partial).toBe(true)
    // A step/start while the previous step is still active.
    expect(withEvents((t) => { t.events.push({ type: 'step/start', time: 9, seq: t.seq(), data: { turn, step: t.step + 1 } }) }).partial).toBe(true)
    // A step number that skips ahead rather than continuing.
    expect(withEvents((t) => { t.start(9); t.events.push({ type: 'step/start', time: 9, seq: t.seq(), data: { turn, step: 99 } }) }).partial).toBe(true)
    // An event whose step does not belong to the active step.
    expect(withEvents((t) => { t.events.push({ type: 'step/end', time: 9, seq: t.seq(), data: { turn, step: 999 } }) }).partial).toBe(true)
    // Two settlements for one step.
    expect(withEvents((t) => { t.settle(6, answer) }).partial).toBe(true)
    // A settlement that is not an append.
    expect(withEvents((t) => {
      const surfaceOp = { op: 'replace' as const, startSeq: SessionSeq(0), endSeq: SessionSeq(1) }
      const message = createAssistantMessage({ source: { provider: secret, model: secret }, content: answer })
      t.events.push({ type: 'assistant/message', time: 6, seq: t.seq(), surfaceOp, data: { turn, step: t.step, stream: [], message } })
    }).partial).toBe(true)
    // The same tool call id declared twice in one settlement.
    expect(withEvents((t) => { t.settle(6, [block('a', 'x'), block('a', 'x')]) }).partial).toBe(true)
    // A tool call re-declared with a different name for an existing id.
    const renamed = new Tape(); renamed.start(1); renamed.settle(5, [block('a', 'tool_search')])
    renamed.call(6, 'a', 'tool_load'); renamed.stop(9)
    expect(renamed.end(10)).toMatchObject({ partial: true })
    // An event that is not part of a turn's timing evidence is ignored, not fatal.
    const ignored = new Tape(); ignored.start(1); ignored.settle(5, answer)
    ignored.events.push({ type: 'session/title', time: 6, seq: ignored.seq(), data: { title: secret } } as unknown as SessionEvent)
    ignored.stop(9)
    expect(ignored.end(10).partial).toBe(false)
  })
  it('refuses a second settlement, a non-append settlement and a duplicate call id in one step', () => {
    // Two settlements for the same active step, with no intervening step/end.
    const settled = new Tape(); settled.start(1); settled.settle(5, answer); settled.settle(6, answer); settled.stop(9)
    expect(settled.end(10)).toMatchObject({ partial: true, modelMs: null })
    // A settlement that replaces history instead of appending to it.
    const replace = new Tape(); replace.start(1)
    const surfaceOp = { op: 'replace' as const, startSeq: SessionSeq(0), endSeq: SessionSeq(1) }
    const message = createAssistantMessage({ source: { provider: secret, model: secret }, content: answer })
    replace.events.push({
      type: 'assistant/message', time: 5, seq: replace.seq(), surfaceOp,
      data: { turn, step: replace.step, stream: [], message },
    })
    replace.stop(9)
    expect(replace.end(10)).toMatchObject({ partial: true, modelMs: null })
    // The same tool-call id declared twice inside one settlement.
    const twice = new Tape(); twice.start(1); twice.settle(5, [block('a', 'x'), block('a', 'x')]); twice.stop(9)
    expect(twice.end(10)).toMatchObject({ partial: true, modelMs: null })
  })
  it('dates the first answer text from a text delta as well as from text chunks', () => {
    const t = new Tape(); t.start(1)
    t.settle(9, answer, [{ type: 'chunk', time: 6, chunk: { type: 'text-delta', index: 0, text: secret } }]); t.stop(10)
    // Answer text is dated from the turn start (time 0), like the 15759 reference, not the step.
    expect(t.end(11)).toMatchObject({ answerTextMs: 6, partial: false })
  })
  it('skips invisible runs and non-text deltas until the first visible text', () => {
    const t = new Tape(); t.start(1)
    t.settle(10, answer, [
      { type: 'text-chunks', time0: 2, index: 0, dt: [] as const, texts: [' '] }, // no visible member
      { type: 'reasoning-chunks', time0: 3, index: 0, dt: [] as const, texts: ['r'] }, // not a raw chunk
      { type: 'chunk', time: 7, chunk: { type: 'reasoning-delta', index: 0, text: 'r' } }, // not a text delta
      { type: 'chunk', time: 8, chunk: { type: 'text-delta', index: 0, text: ' ' } }, // blank text
      { type: 'chunk', time: 9, chunk: { type: 'text-delta', index: 0, text: secret } }, // first visible text
    ]); t.stop(11)
    expect(t.end(12)).toMatchObject({ answerTextMs: 9, partial: false })
  })
  it('pins the assembler window contract for truncated windows', () => {
    const opened = (time: number, step: number, seq: number): SessionEvent<'step/start'> =>
      ({ type: 'step/start', time, seq: SessionSeq(seq), data: { turn, step } })
    const settled = (time: number, step: number, seq: number): SessionEvent<'assistant/message'> => ({
      type: 'assistant/message', time, seq: SessionSeq(seq), surfaceOp: 'append',
      data: { turn, step, stream: [], message: createAssistantMessage({ source: { provider: secret, model: secret }, content: answer }) },
    })
    const closed = (time: number, step: number, seq: number): SessionEvent<'step/end'> =>
      ({ type: 'step/end', time, seq: SessionSeq(seq), data: { turn, step } })
    const closing = (seq: number): SessionEvent<'turn/end'> =>
      ({ type: 'turn/end', time: 13, seq: SessionSeq(seq), data: { turn, reason: { kind: 'completed' } } })
    // A window that drops a middle step breaks step contiguity and is refused.
    const gapped: SessionEvent[] = [
      { type: 'turn/start', time: 0, seq: SessionSeq(0), data: { turn } },
      opened(1, 9, 1), settled(3, 9, 2), closed(4, 9, 3),
      // step 10 (seq 4-6) dropped by the window
      opened(9, 11, 7), settled(11, 11, 8), closed(12, 11, 9),
    ]
    expect(deriveTurnReceipt([...gapped, closing(10)], closing(10))).toMatchObject({ partial: true, modelMs: null })
    // A window that drops a turn's earlier steps leaves no trace in the events:
    // the first visible step is trusted, pinning the reliance on the assembler's
    // completeness contract that the note's risk section discloses.
    const headless: SessionEvent[] = [
      { type: 'turn/start', time: 0, seq: SessionSeq(0), data: { turn } },
      // steps 9-10 (seq 1-6) dropped by the window
      opened(9, 11, 7), settled(11, 11, 8), closed(12, 11, 9),
    ]
    expect(deriveTurnReceipt([...headless, closing(10)], closing(10))).toMatchObject({ partial: false, steps: 1, modelMs: 2 })
  })
})
