import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import type { MessageSource, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse } from './mock-adapter.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { GraphState, GraphVisitCaps } from '../src/graph-state.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'p': { kind: 'p' } & ContextFormed
    'test': { kind: 'test' } & ContextFormed
    'contract-gates': { kind: 'contract-gates'; form: 'notice'; summary: string; rules?: readonly { ruleId: string; revision: string; textFingerprint: string }[] }
  }
}

async function harness(adapter: MockAdapter, maxGraphVisits?: GraphVisitCaps, checkpointGraph?: boolean): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {
    ...maxGraphVisits === undefined ? {} : { maxGraphVisits },
    ...checkpointGraph === undefined ? {} : { checkpointGraph },
  })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

describe('Agent', () => {
  it('records offered and exact host-included evidence for producer notices without inferring model receipt', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('graph-notice-live'), { provider: 'mock', model: 'mock' })
      const text = '[contract-gate:fixture]\n- synthetic dry-run rule'
      const hash = createHash('sha256').update(text, 'utf8').digest('hex')
      const notice = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'contract-gates', form: 'notice', summary: 'fixture', rules: [
        { ruleId: 'fixture:dry-run', revision: 'r2', textFingerprint: hash },
        { ruleId: 'fixture:wrong', revision: 'r1', textFingerprint: 'b'.repeat(64) },
      ] } })
      const legacy = createUserMessage({ content: [{ type: 'text', text: 'legacy notice' }], source: { kind: 'contract-gates', form: 'notice', summary: 'legacy' } })
      ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        if (decision.kind !== 'enter') return decision
        return { ...decision, messages: [...decision.messages, notice, legacy] }
      })
      send(agent, 'run')
      await agent.whenIdle()
      const checkpoint = (agent as Agent & { graphCheckpoint?: GraphState }).graphCheckpoint
      expect(checkpoint?.receipts).toHaveLength(2)
      expect(checkpoint?.receipts[0]).toMatchObject({ ruleId: 'fixture:dry-run', evidence: { selected: 'unknown', offered: true, hostIncluded: true, cited: 'unknown', effectVerified: 'unknown' } })
      expect(checkpoint?.receipts[1]).toMatchObject({ ruleId: 'fixture:wrong', evidence: { offered: true, hostIncluded: 'unknown' } })
      expect(adapter.requests[0]?.messages.some(message => message.id === notice.id)).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps one receipt across model retries after exact host inclusion', async () => {
    const failed: StreamChunk[] = [{ type: 'finish', reason: { kind: 'error', failure: { message: 'retry', code: 'SERVER' } } }]
    const adapter = new MockAdapter([failed, textResponse('ok')])
    const ctx = await harness(adapter)
    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('graph-notice-retry'), { provider: 'mock', model: 'mock' })
      const text = 'synthetic retry rule'
      const hash = createHash('sha256').update(text, 'utf8').digest('hex')
      const notice = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'contract-gates', form: 'notice', summary: 'fixture', rules: [
        { ruleId: 'fixture:retry', revision: 'r1', textFingerprint: hash },
      ] } })
      ctx.on('agent/pre-step', async (_payload, next) => {
        const decision = await next()
        return decision.kind === 'enter' ? { ...decision, messages: [...decision.messages, notice] } : decision
      })
      let failures = 0
      ctx.on('agent/request-error', (_payload, next) => ++failures === 1 ? Promise.resolve({ kind: 'retry' as const }) : next())
      send(agent, 'run')
      await agent.whenIdle()
      const checkpoint = (agent as Agent & { graphCheckpoint?: GraphState }).graphCheckpoint
      expect(adapter.requests).toHaveLength(2)
      expect(checkpoint?.receipts).toHaveLength(1)
      expect(checkpoint?.receipts[0]).toMatchObject({ ruleId: 'fixture:retry', evidence: { offered: true, hostIncluded: true } })
    } finally { await ctx.fiber.dispose() }
  })

  it('records opt-in graph checkpoints after every node without adding model-visible history', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]), undefined, true)
    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('graph-durable'), { provider: 'mock', model: 'mock' })
      send(agent, 'run')
      await agent.whenIdle()
      const events = agent.session.snapshotEvents().filter(event => event.type === 'agent/graph-checkpoint')
      expect(events).toMatchObject([
        { data: { state: { node: 'turn' } } },
        { data: { state: { node: 'pre-step' } } },
        { data: { state: { node: 'model' } } },
        { data: { state: { node: 'turn-stopping' } } },
        { data: { state: { node: 'done' } } },
        { data: { state: { node: 'idle' } } },
      ])
      expect(events.every(event => !Object.hasOwn(event, 'surfaceOp'))).toBe(true)
      expect(events.at(-1)).toMatchObject({ data: { state: (agent as Agent & { graphCheckpoint?: GraphState }).graphCheckpoint } })
    } finally { await ctx.fiber.dispose() }
  })

  it('exposes frozen live graph checkpoints at turn-stopping and idle', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('graph-live'), { provider: 'mock', model: 'mock' })
      const checkpoint = () => (agent as Agent & { graphCheckpoint?: GraphState }).graphCheckpoint
      expect(checkpoint()).toMatchObject({ version: 1, turn: 0, step: 0, node: 'idle', receipts: [] })
      let stopping: GraphState | undefined
      ctx.on('agent/turn-stopping', ({ agent: subject }) => {
        if (subject === agent) stopping = checkpoint()
      })
      send(agent, 'run')
      await agent.whenIdle()
      expect(stopping).toMatchObject({ version: 1, turn: 1, step: 1, node: 'turn-stopping', receipts: [] })
      expect(checkpoint()).toMatchObject({ version: 1, turn: 1, step: 1, node: 'idle', receipts: [] })
      expect(Object.isFrozen(checkpoint())).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('records a declared model retry as a new live graph checkpoint', async () => {
    const failed: StreamChunk[] = [{ type: 'finish', reason: { kind: 'error', failure: { message: 'retry', code: 'SERVER' } } }]
    const ctx = await harness(new MockAdapter([failed, textResponse('ok')]))
    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('graph-live-retry'), { provider: 'mock', model: 'mock' })
      const starts: GraphState[] = []
      let failures = 0
      ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
        if (subject === agent && frame.type === 'start') {
          const checkpoint = (agent as Agent & { graphCheckpoint?: GraphState }).graphCheckpoint
          if (checkpoint) starts.push(checkpoint)
        }
      })
      ctx.on('agent/request-error', (_payload, next) => {
        if (++failures === 1) return Promise.resolve({ kind: 'retry' as const })
        return next()
      })
      send(agent, 'run')
      await agent.whenIdle()
      expect(starts.map(state => state.node)).toEqual(['model', 'model'])
      expect(starts[1].revision).toBe(starts[0].revision + 1)
      expect(starts[0].revision).toBe(3)
      expect(Object.isFrozen(starts[0])).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('stops before dispatching a model retry beyond its configured visit cap', async () => {
    const failed: StreamChunk[] = [{ type: 'finish', reason: { kind: 'error', failure: { message: 'retry', code: 'SERVER' } } }]
    const adapter = new MockAdapter([failed, textResponse('unused')])
    const ctx = await harness(adapter, { model: 1 })
    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('graph-live-cap'), { provider: 'mock', model: 'mock' })
      let recoveries = 0
      ctx.on('agent/request-error', async () => {
        recoveries++
        return { kind: 'retry' as const }
      })
      send(agent, 'run')
      await agent.whenIdle()
      expect(adapter.requests).toHaveLength(1)
      expect(recoveries).toBe(1)
      expect(agent.session.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'GRAPH_VISIT_CAP' } } } })
      const checkpoint = (agent as Agent & { graphCheckpoint?: GraphState }).graphCheckpoint
      expect(checkpoint?.visits?.model).toBe(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('idle inject() durably stages context without opening a turn', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

    agent.inject(createUserMessage({ content: [{ type: 'text', text: 'context' }], source: { kind: 'p' } }))

    expect(agent.session.snapshotEvents().map(event => event.type)).toEqual(['agent/inbox/spliced'])
    expect(agent.status).toBe('idle')
    expect(adapter.requests).toHaveLength(0)
    await agent.whenIdle()
  })

  it('inject() preserves an unknown producer source', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

    const source = { kind: 'unknown-producer' } as unknown as MessageSource
    agent.inject(createUserMessage({ content: [{ type: 'text', text: 'empty plugin source' }], source }))

    const injected = agent.session.snapshotEvents().at(-1)
    expect(injected?.type === 'agent/inbox/spliced' && injected.data.inserted[0]?.source)
      .toEqual({ kind: 'unknown-producer' })
  })

  it('emits exact inserted, claimed, and discarded inbox messages', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('inbox-events'), { provider: 'mock', model: 'mock' })
    const inserted: unknown[] = []
    const claimed: unknown[] = []
    const discarded: unknown[] = []
    const lifecycle: string[] = []
    ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/start') lifecycle.push('turn/start')
    })
    ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
      if (subject === agent) inserted.push({ message })
    })
    ctx.on('agent/inbox/claimed', ({ agent: subject, message, turn }) => {
      if (subject === agent) {
        lifecycle.push('agent/inbox/claimed')
        claimed.push({ message, turn })
      }
    })
    ctx.on('agent/inbox/discarded', ({ agent: subject, message }) => {
      if (subject === agent) discarded.push({ message })
    })
    const context = createUserMessage({
      content: [{ type: 'text', text: 'discard me' }],
      source: { kind: 'test' },
    })
    agent.inject(context)
    agent.inbox.remove(context.id)
    const prompt = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.followup(prompt)
    await agent.whenIdle()

    expect(inserted).toEqual([{ message: context }, { message: prompt }])
    expect(discarded).toEqual([{ message: context }])
    expect(claimed).toEqual([{ message: prompt, turn: 1 }])
    expect(lifecycle).toEqual(['turn/start', 'agent/inbox/claimed'])
  })

  it('idle inject() rejects invalid input before enqueue', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

    expect(() => {
      agent.inject(createUserMessage({ content: [{ type: 'text', text: 'x', bad: 1n } as never], source: { kind: 'p' } }))
    }).toThrow(/non-JSON-serializable/)
    expect(agent.session.snapshotEvents()).toHaveLength(0)
  })

  it('steer() while idle becomes a woken prompt turn', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

    agent.steer(createUserMessage({ content: [{ type: 'text', text: 'steer idle' }], source: { kind: 'test' } }))
    await agent.whenIdle()

    expect(agent.session.snapshotEvents().some(event => event.type === 'user/message')).toBe(true)
    expect(adapter.requests).toHaveLength(1)
  })

  it('emits one running and idle transition for one completed turn', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    const statuses: string[] = []
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent) statuses.push(status)
    })

    send(agent, 'hi')
    await agent.whenIdle()

    expect(statuses).toEqual(['running', 'idle'])
  })

  it('whenIdle() resolves immediately without active work', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

    await agent.whenIdle()

    expect(agent.status).toBe('idle')
  })

  it('whenIdle() waits for active work until explicit cancellation', async () => {
    const ctx = await harness(new MockAdapter(['hang']))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

    send(agent, 'queued')
    let settled = false
    const idle = agent.whenIdle().then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    agent.cancel({ kind: 'user' })
    await idle
    expect(agent.status).toBe('idle')
  })

  it('contains a throwing status listener on both transitions', async () => {
    const ctx = await harness(new MockAdapter([textResponse('ok')]))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/status', ({ status }) => {
      throw new Error(`bad ${status} listener`)
    })

    send(agent, 'go')
    await agent.whenIdle()

    expect(agent.status).toBe('idle')
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('agent event "agent/status" listener threw'),
    )
  })
})
