import { requestWithUi, type RequestUiOptions } from './requestWithUi'

export interface HeartbeatAgent {
  name: string
  enabled: boolean
  running: boolean
  lastStatus: string
  lastError?: string | null
  lastRunAt?: string | null
  nextDueAt?: string | null
  consecutiveFailures: number
  config: {
    enabled: boolean
    intervalMinutes: number
    activeHours: { start: string; end: string; timezone: string }
    allowedTools: string[]
    maxNotificationsPerRun?: number
  }
  runs: HeartbeatRun[]
}

export interface HeartbeatRun {
  runId: string
  startedAt: string
  status: string
  reason: string
  durationMs: number
  summary: string
  notificationSent: boolean
  error?: string | null
}

export interface HeartbeatStatus {
  enabled: boolean
  agents: HeartbeatAgent[]
}

export interface AvailableAgent {
  name: string
  baseName?: string
  modelId?: string
  description?: string
  configured: boolean
  enabled: boolean
}

export interface AvailableAgentsResponse {
  agents: AvailableAgent[]
  configured: string[]
}

export interface ScenarioConfig {
  proactiveEnabled: boolean
  tickMinutes: number
  idleEnabled: boolean
  idleThreshold: number
  idleCooldown: number
  timeNodeEnabled: boolean
  timeNodes: string
  moodShiftEnabled: boolean
  moodShiftCooldown: number
  spontaneousEnabled: boolean
  spontaneousInterval: number
  maxProactivePerDay: number
  minProactiveGap: number
}

const quiet: RequestUiOptions = { showLoader: false }

export const heartbeatApi = {
  status: (ui = quiet) => requestWithUi<HeartbeatStatus>({ url: '/admin_api/heartbeat/status' }, ui),
  available: (ui = quiet) => requestWithUi<AvailableAgentsResponse>({ url: '/admin_api/heartbeat/available' }, ui),
  ensure: (name: string, body: Record<string, unknown> = {}) =>
    requestWithUi<{ created: boolean; agent: HeartbeatAgent | null; available: AvailableAgentsResponse }>({
      url: `/admin_api/heartbeat/agents/${encodeURIComponent(name)}/ensure`,
      method: 'POST',
      body
    }),
  trigger: (name: string) =>
    requestWithUi<{ runId: string }>({
      url: `/admin_api/heartbeat/agents/${encodeURIComponent(name)}/trigger`,
      method: 'POST',
      body: { reason: 'manual', force: true }
    }),
  toggle: (name: string, enabled: boolean) =>
    requestWithUi<HeartbeatAgent>({
      url: `/admin_api/heartbeat/agents/${encodeURIComponent(name)}/${enabled ? 'enable' : 'disable'}`,
      method: 'POST'
    }),
  saveConfig: (name: string, config: unknown) =>
    requestWithUi<HeartbeatStatus>({
      url: `/admin_api/heartbeat/agents/${encodeURIComponent(name)}/config`,
      method: 'PUT',
      body: config
    }),
  getFile: (name: string) =>
    requestWithUi<{ content: string }>({ url: `/admin_api/heartbeat/agents/${encodeURIComponent(name)}/file` }, quiet),
  saveFile: (name: string, content: string) =>
    requestWithUi<{ success: boolean }>({
      url: `/admin_api/heartbeat/agents/${encodeURIComponent(name)}/file`,
      method: 'PUT',
      body: { content }
    }),
  reload: () => requestWithUi<HeartbeatStatus>({ url: '/admin_api/heartbeat/reload', method: 'POST' }),
  scenarioConfig: (ui = quiet) =>
    requestWithUi<ScenarioConfig>({ url: '/admin_api/heartbeat/scenario-config' }, ui),
  saveScenarioConfig: (patch: Partial<ScenarioConfig>) =>
    requestWithUi<ScenarioConfig>({
      url: '/admin_api/heartbeat/scenario-config',
      method: 'PUT',
      body: patch
    })
}
