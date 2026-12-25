import { RunHandoff } from '@/lib/lifecycle'
import { metricsRegistry } from '@/otel/metrics'

import {
  AGENT_RUN_STALL_REASON,
  AGENT_TURN_COMPLETE_EVENT,
  AGENT_TURN_PAUSED_EVENT,
} from './constants'

import type { AgentRun } from './types'

export type AgentRunMetricOutcome =
  'completed' | 'paused' | 'aborted' | 'stalled' | 'terminal_synthesized'

function wakeSource(run: AgentRun): 'user' | 'channel' | 'trigger' | 'internal' {
  if (run.channelWoken) return 'channel'
  if (run.triggerWoken) return 'trigger'
  if (run.internalWoken) return 'internal'

  return 'user'
}

function runMetricAttrs(run: AgentRun) {
  return {
    runtime_owned: Boolean(run.runtimeOwned),
    wake_source: wakeSource(run),
  }
}

export function recordAgentRunRegistered(run: AgentRun): void {
  metricsRegistry().agentRunActive.add(1, runMetricAttrs(run))
}

export function recordAgentRunRejectedDraining(run: AgentRun): void {
  metricsRegistry().agentRunOutcomes.add(1, {
    ...runMetricAttrs(run),
    outcome: 'rejected_draining',
  })
}

export function recordAgentRunPhase(previousPhase: string | undefined, durationMs: number): void {
  if (previousPhase === undefined || durationMs < 0) return

  metricsRegistry().agentRunPhaseDuration.record(durationMs / 1000, { phase: previousPhase })
}

export function agentRunFrameType(frame: string): string | undefined {
  if (frame.startsWith(':')) return 'comment'
  if (!frame.startsWith('data: ')) return undefined
  try {
    const payload = JSON.parse(frame.slice('data: '.length).trimEnd()) as { type?: unknown }

    return typeof payload.type === 'string' ? payload.type : undefined
  } catch {
    return 'malformed'
  }
}

/**
 * Outcome precedence: `stalled` (stall sweeper), then `terminal_synthesized`
 * (finishAgentRun synthesized the terminal pair), then a terminal `paused`
 * frame (RunHandoff/shutdown and the watchdogs abort + append one), then a
 * plain abort — a user Stop, not a RunHandoff — then a terminal `completed`
 * frame, then any abort with no terminal frame, then `completed` as fallback.
 * The plain abort outranks the completed frame because the preview producer
 * closes a stopped turn with a turn-complete frame
 * (`createPreviewRunState.finish()`): the frame alone cannot tell a stopped
 * turn from a finished one, the abort signal can.
 */
export function classifyRunOutcome(
  run: AgentRun,
  terminalPauseReason: string,
  synthesized: boolean,
): AgentRunMetricOutcome {
  if (terminalPauseReason === AGENT_RUN_STALL_REASON) return 'stalled'
  if (synthesized) return 'terminal_synthesized'

  let terminal: 'paused' | 'completed' | undefined

  for (let i = run.frames.length - 1; i >= 0; i -= 1) {
    const frame = run.frames[i]

    if (frame === undefined) continue
    const frameType = agentRunFrameType(frame)

    if (frameType === AGENT_TURN_PAUSED_EVENT) {
      terminal = 'paused'
      break
    }
    if (frameType === AGENT_TURN_COMPLETE_EVENT) {
      terminal = 'completed'
      break
    }
  }
  if (terminal === 'paused') return 'paused'

  const { signal } = run.abortController

  if (signal.aborted && !(signal.reason instanceof RunHandoff)) return 'aborted'
  if (terminal === 'completed') return 'completed'
  if (signal.aborted) return 'aborted'

  return 'completed'
}

export function recordAgentRunFinished(
  run: AgentRun,
  outcome: AgentRunMetricOutcome,
  durationMs: number,
  now: number = Date.now(),
): void {
  const attrs = runMetricAttrs(run)

  recordAgentRunPhase(run.currentPhase, now - (run.phaseStartedAt ?? run.createdAt))
  metricsRegistry().agentRunActive.add(-1, attrs)
  metricsRegistry().agentRunDuration.record(Math.max(0, durationMs) / 1000, { ...attrs, outcome })
  metricsRegistry().agentRunOutcomes.add(1, { ...attrs, outcome })
}
