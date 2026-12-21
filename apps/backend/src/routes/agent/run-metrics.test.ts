import '@/routes/agent'

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import * as lifecycleModule from '@/lib/lifecycle'
import * as metricsModule from '@/otel/metrics'

import {
  appendAgentRunDone,
  appendAgentRunPhase,
  appendAgentRunTurnComplete,
  finishAgentRun,
} from './run-frames'
import { agentRuns, createAgentRun, registerAgentRun } from './run-registry'
import { RUN_FRAME_STALL_MS, sweepStalledAgentRuns } from './run-stall'

type RecordedOp = {
  value: number
  attrs?: Record<string, unknown>
}

const FORBIDDEN_ATTRS = ['user_id', 'team_id', 'session_id', 'stream_id', 'request_id']

function createFakeRegistry() {
  const active: RecordedOp[] = []
  const duration: RecordedOp[] = []
  const phaseDuration: RecordedOp[] = []
  const outcomes: RecordedOp[] = []

  const registry = {
    ...metricsModule.metricsRegistry(),
    agentRunActive: {
      add(value: number, attrs?: Record<string, unknown>) {
        active.push({ value, attrs })
      },
    },
    agentRunDuration: {
      record(value: number, attrs?: Record<string, unknown>) {
        duration.push({ value, attrs })
      },
    },
    agentRunPhaseDuration: {
      record(value: number, attrs?: Record<string, unknown>) {
        phaseDuration.push({ value, attrs })
      },
    },
    agentRunOutcomes: {
      add(value: number, attrs?: Record<string, unknown>) {
        outcomes.push({ value, attrs })
      },
    },
  }

  return { registry, active, duration, phaseDuration, outcomes }
}

function assertLowCardinality(ops: RecordedOp[]) {
  for (const op of ops) {
    for (const key of FORBIDDEN_ATTRS) {
      expect(op.attrs).not.toHaveProperty(key)
    }
  }
}

describe('agent run OpenTelemetry metrics', () => {
  let fake: ReturnType<typeof createFakeRegistry>
  let spy: ReturnType<typeof spyOn>

  beforeEach(() => {
    agentRuns.clear()
    fake = createFakeRegistry()
    spy = spyOn(metricsModule, 'metricsRegistry').mockReturnValue(
      fake.registry as unknown as ReturnType<typeof metricsModule.metricsRegistry>,
    )
  })

  afterEach(() => {
    spy.mockRestore()
    for (const run of agentRuns.values()) run.releaseOwnership()
    agentRuns.clear()
  })

  test('tracks balanced active count, phase duration, total duration, and outcome', () => {
    const run = createAgentRun('user-1', 'session-1', 'stream-1', {
      requestId: 'req-1',
      userId: 'user-1',
      sessionId: 'session-1',
      teamId: 'team-1',
      streamId: 'stream-1',
      route: '/agent/chat',
      method: 'POST',
    })

    registerAgentRun(run)
    appendAgentRunPhase(run, 'request-accepted')
    run.phaseStartedAt = Date.now() - 250
    appendAgentRunPhase(run, 'connecting-model')
    appendAgentRunTurnComplete(run)
    appendAgentRunDone(run)
    finishAgentRun(run)

    expect(fake.active).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'user' } },
      { value: -1, attrs: { runtime_owned: false, wake_source: 'user' } },
    ])
    expect(fake.phaseDuration).toHaveLength(1)
    expect(fake.phaseDuration[0]?.attrs).toEqual({ phase: 'request-accepted' })
    expect(fake.phaseDuration[0]?.value).toBeGreaterThanOrEqual(0.2)
    expect(fake.duration).toHaveLength(1)
    expect(fake.duration[0]?.value).toBeGreaterThanOrEqual(0)
    expect(fake.duration[0]?.attrs).toEqual({
      runtime_owned: false,
      wake_source: 'user',
      outcome: 'completed',
    })
    expect(fake.outcomes).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'user', outcome: 'completed' } },
    ])
    assertLowCardinality([
      ...fake.active,
      ...fake.duration,
      ...fake.phaseDuration,
      ...fake.outcomes,
    ])
  })

  test('records rejected_draining without incrementing active count', () => {
    const run = createAgentRun('user-2', 'session-2', 'stream-2')
    const drainingSpy = spyOn(lifecycleModule, 'isShuttingDown').mockReturnValue(true)

    try {
      expect(() => registerAgentRun(run)).toThrow()
    } finally {
      drainingSpy.mockRestore()
    }
    expect(fake.active).toHaveLength(0)
    expect(fake.outcomes).toEqual([{ value: 1, attrs: { outcome: 'rejected_draining' } }])
  })

  test('decrements active once on duplicate finish and classifies synthesized terminals', () => {
    const run = createAgentRun('user-3', 'session-3', 'stream-3', undefined, {
      channelWoken: true,
    })

    registerAgentRun(run)
    finishAgentRun(run, 'stopped-by-user')
    finishAgentRun(run, 'stopped-by-user')

    expect(fake.active).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'channel' } },
      { value: -1, attrs: { runtime_owned: false, wake_source: 'channel' } },
    ])
    expect(fake.outcomes).toEqual([
      {
        value: 1,
        attrs: {
          runtime_owned: false,
          wake_source: 'channel',
          outcome: 'terminal_synthesized',
        },
      },
      { value: 1, attrs: { outcome: 'finish_duplicate' } },
    ])
    assertLowCardinality([...fake.active, ...fake.duration, ...fake.outcomes])
  })

  test('records stalled outcome when sweepStalledAgentRuns ends a silent run', () => {
    const run = createAgentRun('user-4', 'session-4', 'stream-4', undefined, {
      triggerWoken: true,
    })

    registerAgentRun(run)
    run.lastFrameAt = Date.now() - RUN_FRAME_STALL_MS - 1

    expect(sweepStalledAgentRuns()).toBe(1)
    expect(fake.active).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'trigger' } },
      { value: -1, attrs: { runtime_owned: false, wake_source: 'trigger' } },
    ])
    expect(fake.outcomes).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'trigger', outcome: 'stalled' } },
    ])
  })
})
