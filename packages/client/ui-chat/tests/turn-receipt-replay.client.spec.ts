// Scratch-only, opt-in replay. Never copy the frozen journals into the repository.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { zstdDecompressSync } from 'node:zlib'
import { beforeAll, describe, it } from 'vitest'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { chatViewDefinition } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { turnTailDefinition } from '../src/client/conversation-nodes/turn-tail.ts'
import type { TurnReceipt } from '../src/client/contract/turn-receipt.ts'

type Row = {
  role: string
  session: string
  arm: string
  task: string
  messageDigest: string
  sourceSha256: string
  unexpectedCalls: number
  report: {
    success: boolean
    discoveryCalls: number
    retryOrAttemptEvents: number
  }
}
type Timing = {
  session: string
  arm: string
  task: string
  id: string
  rawSha256: string
  success: boolean
  requests: number
  turnMs: number
  modelStepSpanMs: number
  toolSpanMs: number
  residualMs: number
  stepFirstTokenMs: number
  turnFinalAnswerTextMs: number | null
}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message) // Never render a journal event or object diff in test output.
}
function pinned(path: string, sha256: string) {
  const bytes = readFileSync(path)
  check(createHash('sha256').update(bytes).digest('hex').toUpperCase() === sha256.toUpperCase(), 'Frozen input hash differs')
  return bytes
}

const journals = process.env.DSH_R2_FROZEN_JOURNALS
// Unrelated suites must not read private recordings. A replay pass means 13 *passed*, never 13 skipped.
describe.skipIf(!journals)('R2 footer receipt against independently timed frozen turns', () => {
  let scored: Row[]
  let timings: Map<string, Timing>
  beforeAll(() => {
    check(process.env.LOCALAPPDATA && journals, 'Missing private evidence locator')
    const lab = join(process.env.LOCALAPPDATA, 'DSH/labs/waku-r0-r1-20261219-0011')
    const ledger: { rows: Row[] } = JSON.parse(pinned(join(lab, 'r15-qualification-20261220T013819Z/frozen-input.json'), '890A82A708533E27189DCC8E71D63C126ACA10612CCA6771576E5E0C135227D8').toString('utf8'))
    const oracle: { sessions: Timing[] } = JSON.parse(pinned(join(lab, 'lookup-latency-20261220T112004Z/timing-results.json'), '586087FC4A79FB98B146A080DEE2B9B4CEC2770E9918B8E0322CF37ADD96A63C').toString('utf8'))
    scored = ledger.rows.filter(r => r.role === 'scored')
    timings = new Map(oracle.sessions.map(t => [t.session, t]))
    check(ledger.rows.length === 14 && ledger.rows.filter(r => r.role === 'warmup').length === 1 && scored.length === 13, 'Wrong frozen cohort')
    check(new Set(ledger.rows.map(r => r.session)).size === 14 && new Set(scored.map(r => r.messageDigest)).size === 13, 'Duplicate frozen identity')
    check(oracle.sessions.length === 13 && timings.size === 13, 'Wrong oracle cardinality')
    const reference = oracle.sessions.filter(t => t.arm === 'B' && t.task === 'lookup')
    check(reference.length === 1 && reference[0]!.turnMs === 15981 && reference[0]!.modelStepSpanMs === 15903 && reference[0]!.toolSpanMs === 20 && reference[0]!.residualMs === 58 && reference[0]!.turnFinalAnswerTextMs === 15759, 'Reference lookup does not reconcile')
  })
  it.each(Array.from({ length: 13 }, (_, i) => i + 1))('matches scored turn %i', (ordinal) => {
    const row = scored[ordinal - 1]!
    const t = timings.get(row.session)
    check(t && t.id === row.messageDigest && t.rawSha256 === row.sourceSha256 && t.arm === row.arm && t.task === row.task, 'Frozen timing identity mismatch')
    check(t.success && row.report.success && row.unexpectedCalls === 0 && row.report.retryOrAttemptEvents === 0, 'Unexpected historical outcome or attempt')
    check(/^session-[A-Za-z0-9-]+$/.test(row.session) && journals, 'Invalid journal locator')
    const compressed = pinned(join(journals, row.session, 'session.v4.jsonl.zstd'), row.sourceSha256)
    const text = zstdDecompressSync(compressed, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8').trimEnd()
    const records: SessionEvent[] = text.split(/\r?\n/).map(line => JSON.parse(line))
    const opens = records.filter(e => e.type === 'turn/start'), ends = records.filter(e => e.type === 'turn/end')
    check(opens.length === 1 && ends.length === 1 && opens[0]!.data.turn === ends[0]!.data.turn, 'Not a single complete recorded turn')
    const window = records.slice(records.indexOf(opens[0]!), records.indexOf(ends[0]!) + 1)
    check(window.length > 1 && window.every((e, i) => i === 0 || e.seq === window[i - 1]!.seq + 1), 'Noncontiguous recorded window')
    const assembler = new ConversationNodeAssembler(
      { entries: () => [turnTailDefinition], fallbackEntry: () => undefined },
      { entries: () => [chatViewDefinition] },
    )
    assembler.replaceWindow(window.map(event => ({ type: 'event' as const, event })), false)
    assembler.activateTarget('chat')
    assembler.flush()
    const receipt = (assembler.snapshot('chat') as ChatSnapshot).timeline.turns.get(opens[0]!.data.turn)?.data.get('turn-tail')?.receipt
    const n = row.report.discoveryCalls
    const want: TurnReceipt = { status: 'completed', partial: false, wholeMs: t.turnMs, steps: t.requests, retries: 0, firstTokenMs: t.stepFirstTokenMs, answerTextMs: t.turnFinalAnswerTextMs, modelMs: t.modelStepSpanMs, toolMs: t.toolSpanMs, otherMs: t.residualMs, calls: { requested: n, discovery: n, returned: n, denied: 0, notStarted: 0, error: 0, unknown: 0 } }
    check(receipt, 'No R2 receipt published by the turn tail')
    for (const key of Object.keys(want) as (keyof TurnReceipt)[]) check(isDeepStrictEqual(receipt[key], want[key]), `Receipt mismatch: ${key}`)
    check(Object.keys(receipt).length === Object.keys(want).length, 'Receipt includes unexpected fields')
  })
})
