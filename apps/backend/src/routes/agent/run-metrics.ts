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
  metricsRegistry().agentRunOutcomes.add(1, { outcome: 'finish_duplicate' })
}
