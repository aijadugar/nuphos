import '@/routes/agent'

import http from 'node:http'
import { gunzipSync } from 'node:zlib'

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import * as lifecycleModule from '@/lib/lifecycle'
import * as metricsModule from '@/otel/metrics'

import { signalAgentRunCancellation } from './run-cancel'
import {
  appendAgentRunDone,
  appendAgentRunPhase,
  appendAgentRunTurnComplete,
  appendAgentRunTurnPaused,
  finishAgentRun,
} from './run-frames'
import { agentRuns, createAgentRun, registerAgentRun } from './run-registry'
import { RUN_FRAME_STALL_MS, sweepStalledAgentRuns } from './run-stall'

import type { AddressInfo } from 'node:net'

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
  const base = metricsModule.metricsRegistry()

  const registry: ReturnType<typeof metricsModule.metricsRegistry> = {
    ...base,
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
    spy = spyOn(metricsModule, 'metricsRegistry').mockReturnValue(fake.registry)
  })

  afterEach(() => {
    spy.mockRestore()
    for (const run of agentRuns.values()) run.releaseOwnership()
    agentRuns.clear()
  })

  test('tracks balanced active count, phase durations including final phase, total duration, and outcome', () => {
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
    run.phaseStartedAt = Date.now() - 150
    appendAgentRunTurnComplete(run)
    appendAgentRunDone(run)
    finishAgentRun(run)

    expect(fake.active).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'user' } },
      { value: -1, attrs: { runtime_owned: false, wake_source: 'user' } },
    ])
    expect(fake.phaseDuration).toHaveLength(2)
    expect(fake.phaseDuration[0]?.attrs).toEqual({ phase: 'request-accepted' })
    expect(fake.phaseDuration[0]?.value).toBeGreaterThanOrEqual(0.2)
    expect(fake.phaseDuration[1]?.attrs).toEqual({ phase: 'connecting-model' })
    expect(fake.phaseDuration[1]?.value).toBeGreaterThanOrEqual(0.1)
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

  test('records rejected_draining with consistent low-cardinality attrs without incrementing active count', () => {
    const run = createAgentRun('user-2', 'session-2', 'stream-2', undefined, {
      internalWoken: true,
    })
    const drainingSpy = spyOn(lifecycleModule, 'isShuttingDown').mockReturnValue(true)

    try {
      expect(() => registerAgentRun(run)).toThrow()
    } finally {
      drainingSpy.mockRestore()
    }
    expect(fake.active).toHaveLength(0)
    expect(fake.outcomes).toEqual([
      {
        value: 1,
        attrs: { runtime_owned: false, wake_source: 'internal', outcome: 'rejected_draining' },
      },
    ])
    assertLowCardinality(fake.outcomes)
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
    ])
    assertLowCardinality([...fake.active, ...fake.duration, ...fake.outcomes])
  })

  test('records stalled outcome and stuck phase duration when sweepStalledAgentRuns ends a silent run', () => {
    const run = createAgentRun('user-4', 'session-4', 'stream-4', undefined, {
      triggerWoken: true,
    })

    registerAgentRun(run)
    appendAgentRunPhase(run, 'saving-turn')
    run.phaseStartedAt = Date.now() - 300
    run.lastFrameAt = Date.now() - RUN_FRAME_STALL_MS - 1

    expect(sweepStalledAgentRuns()).toBe(1)
    expect(fake.active).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'trigger' } },
      { value: -1, attrs: { runtime_owned: false, wake_source: 'trigger' } },
    ])
    expect(fake.phaseDuration).toHaveLength(1)
    expect(fake.phaseDuration[0]?.attrs).toEqual({ phase: 'saving-turn' })
    expect(fake.phaseDuration[0]?.value).toBeGreaterThanOrEqual(0.25)
    expect(fake.outcomes).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'trigger', outcome: 'stalled' } },
    ])
  })

  test('records paused outcome on RunHandoff/aborted paused turn and records final phase', () => {
    const run = createAgentRun('user-5', 'session-5', 'stream-5')

    registerAgentRun(run)
    appendAgentRunPhase(run, 'saving-turn')
    run.phaseStartedAt = Date.now() - 120
    run.abortController.abort(new lifecycleModule.RunHandoff('backend shutdown'))
    appendAgentRunTurnPaused(run, 'shutdown')
    appendAgentRunDone(run)
    finishAgentRun(run)

    expect(fake.phaseDuration).toHaveLength(1)
    expect(fake.phaseDuration[0]?.attrs).toEqual({ phase: 'saving-turn' })
    expect(fake.phaseDuration[0]?.value).toBeGreaterThanOrEqual(0.1)
    expect(fake.outcomes).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'user', outcome: 'paused' } },
    ])
  })

  test('records aborted outcome when a user Stop closes the preview turn with a turn-complete frame', () => {
    const run = createAgentRun('user-7', 'session-7', 'stream-7')

    registerAgentRun(run)
    appendAgentRunPhase(run, 'connecting-model')
    // The Stop entry: a plain abort. The preview producer then closes the run
    // with a turn-complete frame (createPreviewRunState.finish), so the frame
    // alone looks like a clean finish — the abort is what marks it stopped.
    signalAgentRunCancellation(run)
    run.lastFinishReason = 'stop'
    appendAgentRunTurnComplete(run)
    appendAgentRunDone(run)
    finishAgentRun(run)

    expect(fake.active).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'user' } },
      { value: -1, attrs: { runtime_owned: false, wake_source: 'user' } },
    ])
    expect(fake.outcomes).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'user', outcome: 'aborted' } },
    ])
    expect(fake.duration[0]?.attrs).toEqual({
      runtime_owned: false,
      wake_source: 'user',
      outcome: 'aborted',
    })
    assertLowCardinality([...fake.active, ...fake.duration, ...fake.outcomes])
  })

  test('records aborted outcome and stuck phase when aborted without a terminal turn frame', () => {
    const run = createAgentRun('user-6', 'session-6', 'stream-6')

    registerAgentRun(run)
    appendAgentRunPhase(run, 'connecting-model')
    run.phaseStartedAt = Date.now() - 120
    run.abortController.abort()
    appendAgentRunDone(run)
    finishAgentRun(run)

    expect(fake.phaseDuration).toHaveLength(1)
    expect(fake.phaseDuration[0]?.attrs).toEqual({ phase: 'connecting-model' })
    expect(fake.phaseDuration[0]?.value).toBeGreaterThanOrEqual(0.1)
    expect(fake.outcomes).toEqual([
      { value: 1, attrs: { runtime_owned: false, wake_source: 'user', outcome: 'aborted' } },
    ])
  })
})

type OtlpMetricPoint = {
  attributes?: { key: string; value: { stringValue?: string; boolValue?: boolean } }[]
  startTimeUnixNano?: string
  timeUnixNano?: string
  asDouble?: number
  count?: number
  sum?: number
}

type OtlpExportMetric = {
  name: string
  sum?: { dataPoints?: OtlpMetricPoint[] }
  histogram?: { dataPoints?: OtlpMetricPoint[] }
}

function metricPoints(metric: OtlpExportMetric | undefined): OtlpMetricPoint[] {
  return metric?.sum?.dataPoints ?? metric?.histogram?.dataPoints ?? []
}

function pointAttrs(point: OtlpMetricPoint): Record<string, string | boolean> {
  const attrs: Record<string, string | boolean> = {}

  for (const attr of point.attributes ?? [])
    attrs[attr.key] = attr.value.stringValue ?? attr.value.boolValue ?? ''

  return attrs
}

// The fake-registry tests above stop at the instrument calls. This one runs a
// completed turn and a stopped turn through the real lifecycle in a child
// process (setupTelemetry installs global providers other suites must not
// inherit, as in otel/otlp-export.test.ts) and asserts what a collector
// actually receives over OTLP/HTTP.
function e2eTrace(streamId: string, requestId: string): string {
  return `{ requestId: '${requestId}', userId: 'user-e2e', sessionId: 'session-e2e', teamId: 'team-e2e', streamId: '${streamId}', route: '/agent/chat', method: 'POST' }`
}

// The preview producer's close (chat-preview-run.ts): lastFinishReason
// 'stop', a turn-complete frame, done, finish. The stopped turn first goes
// through signalAgentRunCancellation, the real Stop entry.
function e2eCloseRun(run: string): string {
  return `${run}.lastFinishReason = 'stop'
       frames.appendAgentRunTurnComplete(${run})
       frames.appendAgentRunDone(${run})
       frames.finishAgentRun(${run})`
}

describe('agent run metrics OTLP export', () => {
  const servers: http.Server[] = []

  afterAll(() => {
    for (const server of servers) server.close()
  })

  test('exports completed and stopped turns with real timestamps and low-cardinality attrs', async () => {
    const received: {
      resourceMetrics?: { scopeMetrics?: { metrics?: OtlpExportMetric[] }[] }[]
    }[] = []
    const collector = http.createServer((req, res) => {
      const chunks: Buffer[] = []

      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const raw = Buffer.concat(chunks)
        const text = (req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString()

        if (req.url === '/v1/metrics') received.push(JSON.parse(text))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{}')
      })
    })

    servers.push(collector)
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
    const port = (collector.address() as AddressInfo).port

    const script = `
      const { setupTelemetry } = await import(${JSON.stringify(new URL('../../otel/index.ts', import.meta.url).href)})
      const { shutdown } = await setupTelemetry()
      const frames = await import(${JSON.stringify(new URL('./run-frames.ts', import.meta.url).href)})
      const registry = await import(${JSON.stringify(new URL('./run-registry.ts', import.meta.url).href)})
      const { signalAgentRunCancellation } = await import(${JSON.stringify(new URL('./run-cancel.ts', import.meta.url).href)})
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

      const completed = registry.createAgentRun('user-e2e', 'session-e2e', 'stream-e2e-1', ${e2eTrace('stream-e2e-1', 'req-e2e-1')})
      registry.registerAgentRun(completed)
      frames.appendAgentRunPhase(completed, 'request-accepted')
      await sleep(350)
      frames.appendAgentRunPhase(completed, 'connecting-model')
      await sleep(250)
      ${e2eCloseRun('completed')}

      const stopped = registry.createAgentRun('user-e2e', 'session-e2e', 'stream-e2e-2', ${e2eTrace('stream-e2e-2', 'req-e2e-2')})
      registry.registerAgentRun(stopped)
      frames.appendAgentRunPhase(stopped, 'request-accepted')
      await sleep(300)
      frames.appendAgentRunPhase(stopped, 'connecting-model')
      await sleep(200)
      signalAgentRunCancellation(stopped)
      ${e2eCloseRun('stopped')}

      await shutdown()
      process.exit(0)`
    const child = Bun.spawn([process.execPath, '-e', script], {
      cwd: new URL('../../..', import.meta.url).pathname,
      env: {
        ...process.env,
        OTEL_ENABLED: 'true',
        OTEL_TRACES_ENABLED: 'false',
        OTEL_LOGS_ENABLED: 'false',
        OTEL_METRIC_EXPORT_INTERVAL: '5000',
        OTEL_METRIC_EXPORT_TIMEOUT: '4000',
        OTEL_SERVICE_NAME: 'agent-run-metrics-e2e',
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(port)}`,
      },
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const timer = setTimeout(() => child.kill(), 15_000)

    expect(await child.exited.finally(() => clearTimeout(timer))).toBe(0)
    expect(received.length).toBeGreaterThan(0)

    const metrics = (received.at(-1)?.resourceMetrics ?? [])
      .flatMap((rm) => rm.scopeMetrics ?? [])
      .flatMap((sm) => sm.metrics ?? [])
    const byName = new Map(metrics.map((m) => [m.name, m]))

    for (const name of [
      'agent.run.active',
      'agent.run.duration',
      'agent.run.phase.duration',
      'agent.run.outcomes',
    ])
      expect(byName.has(name)).toBe(true)

    // Balanced: both registrations were finished, so active is back to 0.
    expect(metricPoints(byName.get('agent.run.active')).map((p) => p.asDouble)).toEqual([0])

    // One completed turn and one stopped (aborted) turn — the Stop outcome.
    const outcomes = new Map(
      metricPoints(byName.get('agent.run.outcomes')).map((p) => [
        pointAttrs(p).outcome,
        p.asDouble,
      ]),
    )

    expect(outcomes).toEqual(
      new Map([
        ['completed', 1],
        ['aborted', 1],
      ]),
    )

    const durations = metricPoints(byName.get('agent.run.duration'))

    expect(new Set(durations.map((p) => pointAttrs(p).outcome))).toEqual(
      new Set(['completed', 'aborted']),
    )
    for (const point of durations) {
      expect(point.count).toBe(1)
      expect(point.sum).toBeGreaterThan(0.4)
      expect(point.sum).toBeLessThan(5)
    }

    const phases = new Set(
      metricPoints(byName.get('agent.run.phase.duration')).map((p) => pointAttrs(p).phase),
    )

    expect(phases).toEqual(new Set(['request-accepted', 'connecting-model']))

    // Real export timestamps, and no identifying attributes on any point.
    for (const metric of byName.values()) {
      if (!metric.name.startsWith('agent.run.')) continue
      for (const point of metricPoints(metric)) {
        expect(BigInt(point.startTimeUnixNano ?? '0')).toBeGreaterThan(0n)
        expect(BigInt(point.timeUnixNano ?? '0')).toBeGreaterThanOrEqual(
          BigInt(point.startTimeUnixNano ?? '0'),
        )
        for (const key of Object.keys(pointAttrs(point))) expect(FORBIDDEN_ATTRS).not.toContain(key)
      }
    }
  }, 20_000)
})
