import { describe, expect, it } from 'vitest'
import { advanceGraphState, createGraphState, restoreGraphState } from '../src/graph-state.ts'

const fingerprint = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const receipt = {
  ruleId: 'rule-1', ruleRevision: 2, scope: 'session-1', turn: 1, contextGeneration: 3,
  textFingerprint: fingerprint, evidence: { selected: true },
}

describe('isolated graph state', () => {
  it('normalizes explicit producer notice metadata without inventing missing rule identities', () => {
    const notice = {
      source: { kind: 'contract-gates', form: 'notice', summary: 'team-lessons', rules: [
        { ruleId: 'rule-1', revision: 2, textFingerprint: fingerprint },
        { ruleId: 'rule-2', revision: 'r3', textFingerprint: 'a'.repeat(64) },
      ] },
      scope: 'session-1', turn: 1, contextGeneration: 3, evidence: { offered: true },
    } as const
    const state = advanceGraphState(createGraphState(), { notice })
    expect(state.receipts).toHaveLength(2)
    expect(state.receipts[0]).toMatchObject({ ruleId: 'rule-1', ruleRevision: 2, scope: 'session-1', turn: 1, contextGeneration: 3, textFingerprint: fingerprint })
    expect(state.receipts[0].evidence).toEqual({ selected: 'unknown', offered: true, hostIncluded: 'unknown', cited: 'unknown', effectVerified: 'unknown', fixtureMutations: 'unknown' })
    expect(state.receipts[1].ruleRevision).toBe('r3')
    const legacy = { source: { kind: 'contract-gates', form: 'notice', summary: 'team-lessons' } }
    expect(advanceGraphState(state, { notice: legacy }).receipts).toEqual(state.receipts)
    expect(() => advanceGraphState(state, { notice: { ...notice, source: { ...notice.source, rules: [{ ruleId: 'missing', textFingerprint: fingerprint }] } } as never })).toThrow(/revision/i)
    expect(() => advanceGraphState(state, { notice, receipt })).toThrow(/notice.*receipt/i)
  })

  it('validates graph nodes, route targets, reachability and caps before creating state', () => {
    const definition = {
      idle: { 'start-turn': 'turn' },
      turn: { 'prepare-step': 'pre-step', 'end-empty-turn': 'done' },
      'pre-step': { 'enter-step': 'model', 'reject-step': 'done', 'fail-step': 'done' },
      model: { 'retry-model': 'model', 'dispatch-tools': 'tools', 'finish-model': 'turn-stopping', 'fail-model': 'done', 'continue-model': 'pre-step' },
      tools: { 'continue-step': 'pre-step', 'finish-tools': 'turn-stopping', 'fail-tools': 'done' },
      'turn-stopping': { 'continue-turn': 'pre-step', 'finish-turn': 'done' },
      done: { 'next-turn': 'turn', idle: 'idle' },
    } as const
    expect(createGraphState(undefined, definition).node).toBe('idle')
    expect(() => createGraphState({ model: 0 })).toThrow(/visit cap.*model/i)
    expect(() => createGraphState(undefined, { ...definition, model: { ...definition.model, 'dispatch-tools': 'missing' } } as never)).toThrow(/target.*dispatch-tools.*missing/i)
    expect(() => createGraphState(undefined, { ...definition, model: { ...definition.model, 'dispatch-tools': 'model' } })).toThrow(/unreachable.*tools/i)
    expect(() => createGraphState(undefined, { ...definition, turn: { ...definition.turn, 'dispatch-tools': 'tools' } })).toThrow(/duplicate.*dispatch-tools/i)
    expect(() => createGraphState(undefined, { ...definition, idle: { ...definition.idle, invented: 'model' } } as never)).toThrow(/route.*invented/i)
    expect(() => createGraphState(undefined, { ...definition, done: undefined } as never)).toThrow(/done|routes/i)
  })

  it('enforces independent node visit caps per turn without mutating the previous checkpoint', () => {
    const caps = { turn: 1, model: 2 }
    const idle = createGraphState()
    expect(idle).not.toHaveProperty('visits')
    const turn = advanceGraphState(idle, { turn: 1, route: 'start-turn' }, caps)
    const preStep = advanceGraphState(turn, { step: 1, route: 'prepare-step' }, caps)
    const model = advanceGraphState(preStep, { route: 'enter-step' }, caps)
    const retry = advanceGraphState(model, { route: 'retry-model' }, caps)
    expect(retry.visits).toEqual({ turn: 1, 'pre-step': 1, model: 2 })
    expect(model.visits).toEqual({ turn: 1, 'pre-step': 1, model: 1 })
    expect(Object.isFrozen(retry.visits)).toBe(true)
    expect(() => advanceGraphState(retry, { route: 'retry-model' }, caps)).toThrow(/visit cap.*model.*2/i)
    const done = advanceGraphState(retry, { route: 'fail-model' }, caps)
    const nextTurn = advanceGraphState(done, { turn: 2, route: 'next-turn' }, caps)
    expect(nextTurn.visits).toEqual({ turn: 1 })
    expect(advanceGraphState(nextTurn, { step: 1, route: 'prepare-step' }, caps).visits).toEqual({ turn: 1, 'pre-step': 1 })
    expect(() => advanceGraphState(idle, { turn: 1, route: 'start-turn' }, { model: 0 })).toThrow(/cap.*model/i)
  })

  it('routes only explicitly declared targets from the current graph node', () => {
    const idle = advanceGraphState(createGraphState(), { receipts: [receipt] })
    const turn = advanceGraphState(idle, { turn: 1, route: 'start-turn' })
    const preStep = advanceGraphState(turn, { step: 1, route: 'prepare-step' })
    const model = advanceGraphState(preStep, { route: 'enter-step' })
    const tools = advanceGraphState(model, { route: 'dispatch-tools' })
    const stopping = advanceGraphState(tools, { route: 'finish-tools' })
    const done = advanceGraphState(stopping, { route: 'finish-turn' })
    expect([turn.node, preStep.node, model.node, tools.node, stopping.node, done.node])
      .toEqual(['turn', 'pre-step', 'model', 'tools', 'turn-stopping', 'done'])
    expect(advanceGraphState(model, { route: 'retry-model' }).node).toBe('model')
    expect(advanceGraphState(model, { route: 'finish-model' }).node).toBe('turn-stopping')
    expect(advanceGraphState(model, { route: 'fail-model' }).node).toBe('done')
    expect(advanceGraphState(model, { route: 'continue-model' }).node).toBe('pre-step')
    expect(advanceGraphState(preStep, { route: 'reject-step' }).node).toBe('done')
    expect(advanceGraphState(preStep, { route: 'fail-step' }).node).toBe('done')
    expect(advanceGraphState(tools, { route: 'continue-step' }).node).toBe('pre-step')
    expect(advanceGraphState(tools, { route: 'fail-tools' }).node).toBe('done')
    expect(advanceGraphState(stopping, { route: 'continue-turn' }).node).toBe('pre-step')
    expect(advanceGraphState(turn, { route: 'end-empty-turn' }).node).toBe('done')
    expect(advanceGraphState(done, { route: 'next-turn' }).node).toBe('turn')
    expect(advanceGraphState(done, { route: 'idle' }).node).toBe('idle')
    expect(model.receipts).toEqual(idle.receipts)
    expect(idle.node).toBe('idle')
    expect(() => advanceGraphState(idle, { route: 'dispatch-tools' })).toThrow(/route.*dispatch-tools.*idle/i)
    expect(() => advanceGraphState(model, { route: 'invalid' as never })).toThrow(/route.*invalid.*model/i)
    expect(() => advanceGraphState(idle, { route: 'start-turn', node: 'model' })).toThrow(/route.*node/i)
  })

  it('keeps independent reminder evidence across transitions and restores immutable copies', () => {
    const observed = {
      ...receipt,
      evidence: { selected: true, offered: false, hostIncluded: 'unknown', cited: true, effectVerified: false, fixtureMutations: 1 },
    } as const
    const initial = createGraphState()
    const selected = advanceGraphState(initial, { turn: 1, receipts: [observed] })
    const next = advanceGraphState(selected, { node: 'model' })
    const restored = restoreGraphState(JSON.parse(JSON.stringify(next)))
    expect(initial.receipts).toEqual([])
    expect(next.receipts).toEqual([observed])
    expect(restored.receipts).toEqual([observed])
    expect(Object.isFrozen(next.receipts)).toBe(true)
    expect(Object.isFrozen(next.receipts[0])).toBe(true)
    expect(Object.isFrozen(next.receipts[0].evidence)).toBe(true)
    expect(restored.receipts).not.toBe(next.receipts)
    expect(restored.receipts[0].evidence).not.toBe(next.receipts[0].evidence)
    expect(advanceGraphState(next, { turn: 2 }).receipts).toEqual([observed])
  })

  it('normalizes unobserved evidence and defensively copies caller-owned nested values', () => {
    const input = { ...receipt, evidence: { selected: false } }
    const source = [input]
    const selected = advanceGraphState(createGraphState(), { receipts: source })
    const restored = restoreGraphState(selected)
    input.evidence.selected = true
    source.pop()
    expect(selected.receipts[0].evidence).toEqual({
      selected: false, offered: 'unknown', hostIncluded: 'unknown', cited: 'unknown', effectVerified: 'unknown', fixtureMutations: 'unknown',
    })
    expect(restored.receipts[0].evidence).toEqual(selected.receipts[0].evidence)
    expect(Object.isFrozen(restored.receipts)).toBe(true)
    expect(Object.isFrozen(restored.receipts[0])).toBe(true)
    expect(Object.isFrozen(restored.receipts[0].evidence)).toBe(true)
  })

  it('records one delivery in order and merges only compatible evidence without mutating snapshots', () => {
    const other = { ...receipt, ruleId: 'rule-other', evidence: { offered: true } }
    const tail = { ...receipt, scope: 'other-scope', evidence: { selected: false } }
    const initial = advanceGraphState(createGraphState(), { turn: 1, step: 2, receipts: [other, receipt, tail] })
    const addedInput = { ...receipt, ruleRevision: 'revision-two', evidence: { cited: true } }
    const added = advanceGraphState(initial, { receipt: addedInput })
    const unknownEvidence = { selected: 'unknown', offered: 'unknown', hostIncluded: 'unknown', cited: 'unknown', effectVerified: 'unknown', fixtureMutations: 'unknown' } as const
    expect(added.receipts).toEqual([
      { ...other, evidence: { ...unknownEvidence, offered: true } },
      { ...receipt, evidence: { ...unknownEvidence, selected: true } },
      { ...tail, evidence: { ...unknownEvidence, selected: false } },
      { ...addedInput, evidence: { ...unknownEvidence, cited: true } },
    ])
    addedInput.evidence.cited = false
    expect(added.receipts[3].evidence.cited).toBe(true)

    const update = { ...receipt, evidence: { selected: 'unknown', offered: false, cited: true, effectVerified: false, fixtureMutations: 1 } } as const
    const merged = advanceGraphState(added, { node: 'model', receipt: update })
    const expected = { ...unknownEvidence, selected: true, offered: false, cited: true, effectVerified: false, fixtureMutations: 1 }
    expect(merged.receipts[1]).toEqual({ ...receipt, evidence: expected })
    expect(merged.receipts.map(entry => entry.ruleId === 'rule-other' ? entry.ruleId : entry.scope)).toEqual(['rule-other', 'session-1', 'other-scope', 'session-1'])
    expect(merged.receipts[0]).toEqual(added.receipts[0])
    expect(merged.receipts[2]).toEqual(added.receipts[2])
    expect(merged.receipts[3]).toEqual(added.receipts[3])
    expect(merged).toMatchObject({ version: 1, revision: 3, turn: 1, step: 2, node: 'model' })
    expect(initial.receipts[1].evidence).toEqual({ ...unknownEvidence, selected: true })
    expect(added.receipts[1].evidence).toEqual({ ...unknownEvidence, selected: true })
    expect(Object.isFrozen(merged.receipts)).toBe(true)
    expect(Object.isFrozen(merged.receipts[1])).toBe(true)
    expect(Object.isFrozen(merged.receipts[1].evidence)).toBe(true)
    expect(merged.receipts[0].evidence).not.toBe(added.receipts[0].evidence)

    const repeat = advanceGraphState(merged, { receipt: { ...receipt, evidence: { selected: true, hostIncluded: 'unknown', fixtureMutations: 'unknown' } } })
    expect(repeat.receipts).toEqual(merged.receipts)
    const hostObserved = advanceGraphState(repeat, { receipt: { ...receipt, evidence: { hostIncluded: false } } })
    expect(hostObserved.receipts[1].evidence).toEqual({ ...expected, hostIncluded: false })
    expect(() => advanceGraphState(hostObserved, { receipt: { ...receipt, evidence: { hostIncluded: true } } })).toThrow(/hostIncluded/i)
    expect(() => advanceGraphState(merged, { receipt: { ...receipt, evidence: { selected: false } } })).toThrow(/selected/i)
    expect(() => advanceGraphState(merged, { receipt: { ...receipt, evidence: { offered: true } } })).toThrow(/offered/i)
    expect(() => advanceGraphState(merged, { receipt: { ...receipt, evidence: { cited: false } } })).toThrow(/cited/i)
    expect(() => advanceGraphState(merged, { receipt: { ...receipt, evidence: { effectVerified: true } } })).toThrow(/effectVerified/i)
    expect(() => advanceGraphState(merged, { receipt: { ...receipt, evidence: { fixtureMutations: 2 } } })).toThrow(/fixtureMutations/i)
    expect(() => advanceGraphState(merged, { receipt: { ...receipt, evidence: { fixtureMutations: 0 } } })).toThrow(/fixtureMutations/i)
    expect(() => advanceGraphState(merged, { receipt: { ...receipt, evidence: { hostIncluded: null! } } })).toThrow(/hostIncluded/i)
    expect(() => advanceGraphState(merged, { receipt, receipts: [] })).toThrow(/receipt/i)
    expect(() => advanceGraphState(merged, { receipt: undefined, receipts: [] })).not.toThrow()
    expect(advanceGraphState(merged, { receipts: [{ ...receipt, evidence: { selected: false } }] }).receipts).toEqual([
      { ...receipt, evidence: { ...unknownEvidence, selected: false } },
    ])
    const identity = { ruleId: receipt.ruleId, ruleRevision: receipt.ruleRevision, scope: receipt.scope, turn: receipt.turn, contextGeneration: receipt.contextGeneration, textFingerprint: receipt.textFingerprint }
    expect(advanceGraphState(merged, { receipt: identity }).receipts).toEqual(merged.receipts)
    expect(advanceGraphState(merged, { receipt: { ...identity, ruleId: 'rule-empty' } }).receipts.at(-1)).toEqual({ ...identity, ruleId: 'rule-empty', evidence: unknownEvidence })
    expect(() => advanceGraphState(merged, { receipts: [{ ...identity, evidence: undefined! }] })).toThrow(/evidence/i)
  })

  it('rejects malformed and raw-prompt receipts at the restore boundary', () => {
    const base = { ...createGraphState(), receipts: [receipt] }
    const restoreReceipt = (entry: unknown) => restoreGraphState({ ...base, receipts: [entry] })
    expect(() => restoreGraphState({ ...base, receipts: null })).toThrow(/receipts/i)
    expect(() => restoreReceipt({ ...receipt, ruleId: '' })).toThrow(/ruleId/i)
    expect(() => restoreReceipt({ ...receipt, ruleRevision: -1 })).toThrow(/ruleRevision/i)
    expect(() => restoreReceipt({ ...receipt, scope: '' })).toThrow(/scope/i)
    expect(() => restoreReceipt({ ...receipt, turn: -1 })).toThrow(/turn/i)
    expect(() => restoreReceipt({ ...receipt, contextGeneration: 1.5 })).toThrow(/contextGeneration/i)
    expect(() => restoreReceipt({ ...receipt, textFingerprint: 'private prompt' })).toThrow(/textFingerprint/i)
    expect(() => restoreReceipt({ ...receipt, text: 'private prompt' })).toThrow(/receipt/i)
    expect(() => restoreReceipt({ ...receipt, evidence: { hostIncluded: null } })).toThrow(/hostIncluded/i)
    expect(() => restoreReceipt({ ...receipt, evidence: { fixtureMutations: -1 } })).toThrow(/fixtureMutations/i)
    expect(() => restoreGraphState({ ...base, receipts: [receipt, receipt] })).toThrow(/duplicate/i)
    expect(() => restoreGraphState({ ...base, receipts: Array(1) })).toThrow(/receipt/i)
  })

  it('distinguishes rule revisions and delivery context identities', () => {
    const state = advanceGraphState(createGraphState(), { receipts: [
      receipt,
      { ...receipt, ruleRevision: 'revision-two' },
      { ...receipt, scope: 'other-session' },
      { ...receipt, turn: 2 },
      { ...receipt, contextGeneration: 4 },
      { ...receipt, textFingerprint: 'a'.repeat(64) },
    ] })
    expect(state.receipts).toHaveLength(6)
    expect(restoreGraphState(state).receipts).toEqual(state.receipts)
  })

  it('creates a frozen, versioned initial checkpoint', () => {
    const state = createGraphState()
    expect(state).toEqual({ version: 1, revision: 0, turn: 0, step: 0, node: 'idle', receipts: [] })
    expect(Object.isFrozen(state)).toBe(true)
  })

  it('advances immutably and resets step only when the turn advances', () => {
    const initial = createGraphState()
    const turn = advanceGraphState(initial, { turn: 1, node: 'turn' })
    const step = advanceGraphState(turn, { step: 2, node: 'model' })
    const nextTurn = advanceGraphState(step, { turn: 2, node: 'turn' })
    expect(initial).toEqual({ version: 1, revision: 0, turn: 0, step: 0, node: 'idle', receipts: [] })
    expect(step).toEqual({ version: 1, revision: 2, turn: 1, step: 2, node: 'model', receipts: [] })
    expect(nextTurn).toEqual({ version: 1, revision: 3, turn: 2, step: 0, node: 'turn', receipts: [] })
    expect(Object.isFrozen(nextTurn)).toBe(true)
  })

  it('rejects incompatible versions and backwards positions', () => {
    const state = createGraphState()
    expect(() => restoreGraphState({ ...state, version: 2 })).toThrow(/version/i)
    expect(() => advanceGraphState(state, { turn: -1 })).toThrow(/turn/i)
    const step = advanceGraphState(state, { turn: 1, step: 2 })
    expect(() => advanceGraphState(step, { step: 1 })).toThrow(/step/i)
  })

  it('restores a copy rather than retaining caller-owned state', () => {
    const source = { version: 1, revision: 3, turn: 2, step: 1, node: 'model' }
    const restored = restoreGraphState(source)
    source.step = 9
    expect(restored.step).toBe(1)
    expect(restored.receipts).toEqual([])
    expect(Object.isFrozen(restored)).toBe(true)
  })
})
