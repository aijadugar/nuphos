import { metricsRegistry } from '@/otel/metrics'

import type { AgentRun } from './types'

export type AgentRunMetricOutcome =
  'completed' | 'paused' | 'aborted' | 'stalled' | 'terminal_synthesized'

export const AGENT_RUN_STALL_REASON = 'producer-stalled'

function wakeSource(run: AgentRun): 'user' | 'channel' | 'trigger' | 'internal' {
  if (run.channelWoken) return 'channel'
  if (run.triggerWoken) return 'trigger'
  if (run.internalWoken) return 'internal'

  return 'user'
}

export function recordAgentRunRegistered(run: AgentRun): void {
  metricsRegistry().agentRunActive.add(1, {
    runtime_owned: Boolean(run.runtimeOwned),
    wake_source: wakeSource(run),
  })
}

export function recordAgentRunRejectedDraining(): void {
  metricsRegistry().agentRunOutcomes.add(1, { outcome: 'rejected_draining' })
}

export function recordAgentRunPhase(
  _phase: string,
  previousPhase: string | undefined,
  durationMs: number,
): void {
  if (previousPhase === undefined || durationMs < 0) return

  metricsRegistry().agentRunPhaseDuration.record(durationMs / 1000, { phase: previousPhase })
}

export function classifyRunOutcome(
  run: AgentRun,
  terminalPauseReason: string,
  synthesized: boolean,
): 'completed' | 'paused' | 'aborted' | 'stalled' | 'terminal_synthesized' {
  if (terminalPauseReason === AGENT_RUN_STALL_REASON) return 'stalled'
  if (synthesized) return 'terminal_synthesized'
  if (run.abortController.signal.aborted) return 'aborted'
  for (let i = run.frames.length - 1; i >= 0; i -= 1) {
    const frameType = agentRunFrameType(run.frames[i]!)

    if (frameType === AGENT_TURN_PAUSED_EVENT) return 'paused'
    if (frameType === AGENT_TURN_COMPLETE_EVENT) return 'completed'
  }

  return 'completed'
}

export function recordAgentRunFinished(
  run: AgentRun,
  outcome: AgentRunMetricOutcome,
  durationMs: number,
): void {
  const attrs = {
    runtime_owned: Boolean(run.runtimeOwned),
    wake_source: wakeSource(run),
  }

  metricsRegistry().agentRunActive.add(-1, attrs)
  metricsRegistry().agentRunDuration.record(Math.max(0, durationMs) / 1000, { ...attrs, outcome })
  metricsRegistry().agentRunOutcomes.add(1, { ...attrs, outcome })
}

export function recordAgentRunDuplicateFinish(): void {
  // The finish_duplicate_ignored trace event already covers this;
  // dropping the metrics counter avoids double-counting.
}
