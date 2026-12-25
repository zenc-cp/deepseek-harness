/** In-process graph checkpoint seam; not a durable node runtime. @module dsh-agent-loop/graph-state */
/** A boolean records a positive/negative observation; unknown means it was not observed. */
export type GraphReceiptObservation = boolean | 'unknown'

/** Independent delivery observations; false effect verification means the effect failed. */
export interface GraphReceiptEvidence {
  readonly selected: GraphReceiptObservation
  readonly offered: GraphReceiptObservation
  readonly hostIncluded: GraphReceiptObservation
  readonly cited: GraphReceiptObservation
  readonly effectVerified: GraphReceiptObservation
  /** Number of observed fixture mutations, or unknown when not observed. */
  readonly fixtureMutations: number | 'unknown'
}

/** Input observations not supplied are unknown, never negative evidence. */
export type GraphReceiptEvidenceInput = Partial<GraphReceiptEvidence>

/** A delivery identity and its independently observed evidence; it contains no prompt text. */
export interface GraphReceipt {
  readonly ruleId: string
  readonly ruleRevision: number | string
  readonly scope: string
  readonly turn: number
  readonly contextGeneration: number
  /** Lowercase SHA-256 hex digest of the exact post-redaction UTF-8 text. */
  readonly textFingerprint: string
  readonly evidence: GraphReceiptEvidence
}

/** Input for setting receipts through the public checkpoint transition. */
export type GraphReceiptInput = Omit<GraphReceipt, 'evidence'> & { readonly evidence: GraphReceiptEvidenceInput }

/** Singular patches may omit evidence entirely; existing observations are retained. */
type GraphReceiptPatch = Omit<GraphReceiptInput, 'evidence'> & { readonly evidence?: GraphReceiptEvidenceInput }

/** Explicit producer metadata for a notice; legacy notices may omit rules. */
export interface GraphReceiptNotice {
  readonly source: {
    readonly kind: string
    readonly form?: string
    readonly summary?: string
    readonly rules?: readonly { readonly ruleId: string; readonly revision: number | string; readonly textFingerprint: string }[]
  }
  readonly scope?: string
  readonly turn?: number
  readonly contextGeneration?: number
  readonly evidence?: GraphReceiptEvidenceInput
}

/** Versioned graph checkpoint, including its per-delivery receipt observations. */
export interface GraphState {
  readonly version: 1
  readonly revision: number
  readonly turn: number
  readonly step: number
  readonly node: 'idle' | 'turn' | 'pre-step' | 'model' | 'tools' | 'turn-stopping' | 'done'
  readonly receipts: readonly GraphReceipt[]
  readonly visits?: Readonly<GraphVisitCounts>
}

/** Per-node budgets and observed visit counts; omitted nodes are uncapped. */
export type GraphVisitCaps = Partial<Record<GraphState['node'], number>>
export type GraphVisitCounts = Partial<Record<GraphState['node'], number>>

/** A declared node budget was exhausted before dispatching another visit. */
export class GraphVisitCapError extends Error {
  constructor(readonly node: GraphState['node'], readonly limit: number, readonly attempted: number) {
    super(`graph state visit cap reached for ${node}: ${limit} (attempted ${attempted})`)
    this.name = 'GraphVisitCapError'
  }
}

/** Declared graph decisions; each is valid only at its explicitly listed source node. */
const ROUTE_NAMES = [
  'start-turn', 'prepare-step', 'enter-step', 'reject-step', 'retry-model', 'dispatch-tools', 'finish-model', 'fail-model',
  'continue-model', 'continue-step', 'finish-tools', 'fail-tools', 'continue-turn', 'finish-turn', 'end-empty-turn', 'fail-step', 'next-turn', 'idle',
] as const
export type GraphRoute = typeof ROUTE_NAMES[number]
/** Declared route targets by source node. */
export type GraphDefinition = Readonly<Record<GraphState['node'], Readonly<Partial<Record<GraphRoute, GraphState['node']>>>>>

const VERSION = 1
const NODES = new Set<GraphState['node']>(['idle', 'turn', 'pre-step', 'model', 'tools', 'turn-stopping', 'done'])
const RECEIPT_KEYS = new Set(['ruleId', 'ruleRevision', 'scope', 'turn', 'contextGeneration', 'textFingerprint', 'evidence'])
const EVIDENCE_KEYS = new Set(['selected', 'offered', 'hostIncluded', 'cited', 'effectVerified', 'fixtureMutations'])
const NOTICE_KEYS = new Set(['source', 'scope', 'turn', 'contextGeneration', 'evidence'])
const NOTICE_RULE_KEYS = new Set(['ruleId', 'revision', 'textFingerprint'])
const ROUTE_SET = new Set<string>(ROUTE_NAMES)
const ROUTES: GraphDefinition = Object.freeze({
  idle: Object.freeze({ 'start-turn': 'turn' }),
  turn: Object.freeze({ 'prepare-step': 'pre-step', 'end-empty-turn': 'done' }),
  'pre-step': Object.freeze({ 'enter-step': 'model', 'reject-step': 'done', 'fail-step': 'done' }),
  model: Object.freeze({ 'retry-model': 'model', 'dispatch-tools': 'tools', 'finish-model': 'turn-stopping', 'fail-model': 'done', 'continue-model': 'pre-step' }),
  tools: Object.freeze({ 'continue-step': 'pre-step', 'finish-tools': 'turn-stopping', 'fail-tools': 'done' }),
  'turn-stopping': Object.freeze({ 'continue-turn': 'pre-step', 'finish-turn': 'done' }),
  done: Object.freeze({ 'next-turn': 'turn', idle: 'idle' }),
})

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`graph state ${field} must be an object`)
  return value as Record<string, unknown>
}

function keys(value: Record<string, unknown>, allowed: Set<string>, field: string): void {
  if (Object.keys(value).some(key => !allowed.has(key))) throw new Error(`invalid graph state ${field} field`)
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`graph state ${field} must be a nonempty string`)
  return value
}

function integer(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`graph state ${field} must be a nonnegative safe integer`)
  }
  return value
}

function node(value: unknown): GraphState['node'] {
  if (typeof value !== 'string' || !NODES.has(value as GraphState['node'])) throw new Error(`invalid graph state node: ${String(value)}`)
  return value as GraphState['node']
}

function visitValues(value: unknown, field: string): GraphVisitCounts {
  const source = record(value, field)
  const result: GraphVisitCounts = {}
  for (const key of Object.keys(source)) {
    const name = node(key)
    const count = integer(source[key], `${field} ${key}`)
    if (count < 1) throw new Error(`graph state ${field} ${key} must be positive`)
    result[name] = count
  }
  return Object.freeze(result)
}

function validateGraphDefinition(definition: unknown, caps?: GraphVisitCaps): void {
  const source = record(definition, 'graph definition')
  for (const key of Object.keys(source)) if (!NODES.has(key as GraphState['node'])) throw new Error(`invalid graph definition node ${key}`)
  for (const name of NODES) if (!Object.hasOwn(source, name)) throw new Error(`graph definition missing node ${name}`)
  const edges = new Map<GraphState['node'], GraphState['node'][]>()
  const seenRoutes = new Set<string>()
  for (const name of NODES) {
    const routes = record(source[name], `graph routes for ${name}`)
    const targets: GraphState['node'][] = []
    for (const [route, target] of Object.entries(routes)) {
      if (!ROUTE_SET.has(route)) throw new Error(`invalid graph definition route ${route} from ${name}`)
      if (seenRoutes.has(route)) throw new Error(`duplicate graph definition route ${route}`)
      seenRoutes.add(route)
      if (typeof target !== 'string' || !NODES.has(target as GraphState['node'])) throw new Error(`invalid graph definition target for route ${route} from ${name}: ${String(target)}`)
      targets.push(target as GraphState['node'])
    }
    edges.set(name, targets)
  }
  const reached = new Set<GraphState['node']>(['idle'])
  const queue: GraphState['node'][] = ['idle']
  for (const name of queue) {
    for (const target of edges.get(name) ?? []) {
      if (reached.has(target)) continue
      reached.add(target)
      queue.push(target)
    }
  }
  for (const name of NODES) if (!reached.has(name)) throw new Error(`unreachable graph node ${name} from idle`)
  for (const route of ROUTE_NAMES) if (!seenRoutes.has(route)) throw new Error(`graph definition missing route ${route}`)
  if (caps !== undefined) visitValues(caps, 'visit cap')
}

function nextVisits(current: GraphState, target: GraphState['node'], turnChanged: boolean, visited: boolean, caps?: GraphVisitCaps): Readonly<GraphVisitCounts> | undefined {
  const limits = caps === undefined ? undefined : visitValues(caps, 'visit cap')
  const tracking = limits !== undefined && Object.keys(limits).length > 0
  if (!tracking && current.visits === undefined) return undefined
  const counts: GraphVisitCounts = turnChanged ? {} : { ...current.visits }
  if (visited) {
    const previous = counts[target] ?? 0
    if (previous === Number.MAX_SAFE_INTEGER) throw new Error(`graph state visit count exhausted for ${target}`)
    const attempted = previous + 1
    const limit = limits?.[target]
    if (limit !== undefined && attempted > limit) throw new GraphVisitCapError(target, limit, attempted)
    counts[target] = attempted
  }
  return Object.freeze(counts)
}

function routeTarget(from: GraphState['node'], route: GraphRoute): GraphState['node'] {
  const targets = ROUTES[from]
  if (typeof route !== 'string' || !Object.hasOwn(targets, route)) throw new Error(`invalid graph state route ${String(route)} from ${from}`)
  const target = targets[route]
  if (target === undefined) throw new Error(`invalid graph state route ${String(route)} from ${from}`)
  return target
}

function observation(value: unknown, field: string): GraphReceiptObservation {
  if (value === undefined) return 'unknown'
  if (typeof value === 'boolean' || value === 'unknown') return value
  throw new Error(`graph state ${field} must be a boolean or unknown`)
}

function evidence(value: unknown): GraphReceiptEvidence {
  const source = record(value, 'receipt evidence')
  keys(source, EVIDENCE_KEYS, 'receipt evidence')
  const fixtureMutations = source.fixtureMutations
  let mutations: number | 'unknown' = 'unknown'
  if (fixtureMutations !== undefined && fixtureMutations !== 'unknown') mutations = integer(fixtureMutations, 'fixtureMutations')
  return Object.freeze({
    selected: observation(source.selected, 'selected'),
    offered: observation(source.offered, 'offered'),
    hostIncluded: observation(source.hostIncluded, 'hostIncluded'),
    cited: observation(source.cited, 'cited'),
    effectVerified: observation(source.effectVerified, 'effectVerified'),
    fixtureMutations: mutations,
  })
}

function receipt(value: unknown, allowMissingEvidence = false): GraphReceipt {
  const source = record(value, 'receipt')
  keys(source, RECEIPT_KEYS, 'receipt')
  const ruleId = text(source.ruleId, 'ruleId')
  const rawRevision = source.ruleRevision
  const ruleRevision = typeof rawRevision === 'number' ? integer(rawRevision, 'ruleRevision') : text(rawRevision, 'ruleRevision')
  const scope = text(source.scope, 'scope')
  const turn = integer(source.turn, 'receipt turn')
  const contextGeneration = integer(source.contextGeneration, 'contextGeneration')
  const textFingerprint = text(source.textFingerprint, 'textFingerprint')
  if (!/^[a-f0-9]{64}$/.test(textFingerprint)) throw new Error('graph state textFingerprint must be a lowercase SHA-256 hex digest')
  const observed = allowMissingEvidence && source.evidence === undefined ? {} : source.evidence
  return Object.freeze({ ruleId, ruleRevision, scope, turn, contextGeneration, textFingerprint, evidence: evidence(observed) })
}

function receiptIdentity(value: GraphReceipt): string {
  return JSON.stringify([value.ruleId, value.ruleRevision, value.scope, value.turn, value.contextGeneration, value.textFingerprint])
}

function receipts(value: unknown): readonly GraphReceipt[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value)) throw new Error('graph state receipts must be an array')
  const identities = new Set<string>()
  const copied = value.map(entry => {
    const item = receipt(entry)
    const identity = receiptIdentity(item)
    if (identities.has(identity)) throw new Error('duplicate graph state receipt identity')
    identities.add(identity)
    return item
  })
  for (let index = 0; index < value.length; index++) if (!Object.hasOwn(value, index)) throw new Error('invalid graph state receipt')
  return Object.freeze(copied)
}

function mergeObservation<T extends boolean | number | 'unknown'>(previous: T, next: T, field: string): T {
  if (previous !== 'unknown' && next !== 'unknown' && previous !== next) throw new Error(`conflicting graph state receipt ${field}`)
  return next === 'unknown' ? previous : next
}

function updateReceipt(current: readonly GraphReceipt[], value: GraphReceiptPatch): readonly GraphReceipt[] {
  const next = receipt(value, true)
  const identity = receiptIdentity(next)
  const index = current.findIndex(entry => receiptIdentity(entry) === identity)
  const previous = current[index]?.evidence
  if (!previous) return Object.freeze([...current, next])
  const observed = next.evidence
  const merged = Object.freeze({ ...next, evidence: Object.freeze({
    selected: mergeObservation(previous.selected, observed.selected, 'selected'),
    offered: mergeObservation(previous.offered, observed.offered, 'offered'),
    hostIncluded: mergeObservation(previous.hostIncluded, observed.hostIncluded, 'hostIncluded'),
    cited: mergeObservation(previous.cited, observed.cited, 'cited'),
    effectVerified: mergeObservation(previous.effectVerified, observed.effectVerified, 'effectVerified'),
    fixtureMutations: mergeObservation(previous.fixtureMutations, observed.fixtureMutations, 'fixtureMutations'),
  }) })
  return Object.freeze(current.map((entry, position) => position === index ? merged : entry))
}

function noticeReceipts(current: readonly GraphReceipt[], value: GraphReceiptNotice, fallbackTurn: number): readonly GraphReceipt[] {
  const notice = record(value, 'receipt notice')
  keys(notice, NOTICE_KEYS, 'receipt notice')
  const source = record(notice.source, 'receipt notice source')
  text(source.kind, 'receipt notice source kind')
  if (source.form !== undefined) text(source.form, 'receipt notice source form')
  if (source.summary !== undefined) text(source.summary, 'receipt notice source summary')
  if (source.rules === undefined) return current
  if (!Array.isArray(source.rules)) throw new Error('graph state receipt notice rules must be an array')
  if (source.rules.length === 0) return current
  const scope = text(notice.scope, 'scope')
  const turn = notice.turn === undefined ? fallbackTurn : integer(notice.turn, 'receipt notice turn')
  const contextGeneration = integer(notice.contextGeneration, 'contextGeneration')
  const identities = new Set<string>()
  let updated = current
  for (const value of source.rules) {
    const rule = record(value, 'receipt notice rule')
    keys(rule, NOTICE_RULE_KEYS, 'receipt notice rule')
    const item = receipt({
      ruleId: rule.ruleId,
      ruleRevision: rule.revision,
      scope, turn, contextGeneration,
      textFingerprint: rule.textFingerprint,
      evidence: notice.evidence,
    }, true)
    const identity = receiptIdentity(item)
    if (identities.has(identity)) throw new Error('duplicate graph state receipt notice rule identity')
    identities.add(identity)
    updated = updateReceipt(updated, item)
  }
  return updated
}

function freeze(value: GraphState): GraphState { return Object.freeze(value) }

/** Validate the graph and caps before creating the initial checkpoint; a supplied definition is validation-only. */
export function createGraphState(caps?: GraphVisitCaps, definition: GraphDefinition = ROUTES): GraphState {
  validateGraphDefinition(definition, caps)
  return freeze({ version: VERSION, revision: 0, turn: 0, step: 0, node: 'idle', receipts: receipts(undefined) })
}

/** Restore and copy a durable checkpoint; old version-1 checkpoints without receipts are empty. */
export function restoreGraphState(value: unknown): GraphState {
  if (typeof value !== 'object' || value === null) throw new Error('graph state must be an object')
  const state = value as Record<string, unknown>
  if (state.version !== VERSION) throw new Error(`graph state version mismatch: expected ${VERSION}, received ${String(state.version)}`)
  const visits = state.visits === undefined ? undefined : visitValues(state.visits, 'visits')
  return freeze({
    version: VERSION,
    revision: integer(state.revision, 'revision'),
    turn: integer(state.turn, 'turn'),
    step: integer(state.step, 'step'),
    node: node(state.node),
    receipts: receipts(state.receipts),
    ...visits === undefined ? {} : { visits },
  })
}

/** Advance one checkpoint immutably; a route selects a declared target, and receipt patches merge or replace evidence. */
export function advanceGraphState(state: GraphState, patch: Partial<Pick<GraphState, 'turn' | 'step' | 'node'>> & { readonly receipts?: readonly GraphReceiptInput[]; readonly receipt?: GraphReceiptPatch; readonly notice?: GraphReceiptNotice; readonly route?: GraphRoute }, caps?: GraphVisitCaps): GraphState {
  if (patch.receipt !== undefined && patch.receipts !== undefined) throw new Error('graph state receipt and receipts patches cannot be combined')
  if (patch.notice !== undefined && (patch.receipt !== undefined || patch.receipts !== undefined)) throw new Error('graph state notice and receipt patches cannot be combined')
  if (patch.route !== undefined && patch.node !== undefined) throw new Error('graph state route and node patches cannot be combined')
  const current = restoreGraphState(state)
  const turn = patch.turn === undefined ? current.turn : integer(patch.turn, 'turn')
  if (turn < current.turn) throw new Error('graph state turn cannot move backwards')
  let step = current.step
  if (turn > current.turn) step = 0
  if (patch.step !== undefined) step = integer(patch.step, 'step')
  if (turn === current.turn && step < current.step) throw new Error('graph state step cannot move backwards within a turn')
  if (current.revision === Number.MAX_SAFE_INTEGER) throw new Error('graph state revision is exhausted')
  let updated = current.receipts
  if (patch.receipts !== undefined) updated = receipts(patch.receipts)
  if (patch.receipt !== undefined) updated = updateReceipt(current.receipts, patch.receipt)
  if (patch.notice !== undefined) updated = noticeReceipts(current.receipts, patch.notice, turn)
  const nextNode = patch.route !== undefined ? routeTarget(current.node, patch.route) : patch.node === undefined ? current.node : node(patch.node)
  const visits = nextVisits(current, nextNode, turn !== current.turn, patch.route !== undefined || patch.node !== undefined, caps)
  return freeze({
    version: VERSION, revision: current.revision + 1, turn, step,
    node: nextNode,
    receipts: updated,
    ...visits === undefined ? {} : { visits },
  })
}
