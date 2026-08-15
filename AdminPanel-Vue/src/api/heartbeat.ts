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
  // 主动消息账本（随 status 端点透传，含 notifyLevel）。条目结构见 ProactiveLogEntry。
  proactiveLog?: ProactiveLogEntry[]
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
  // 批7：回复闭环 / 正向情绪 / 长期记忆
  replyFollowUpEnabled: boolean
  replyFollowUpMinutes: number
  replyFollowUpCooldown: number
  moodBrightEnabled: boolean
  memoryFolder: string
  memoryBudgetMs: number
  // 批05-07 三需求：在场探针 / 混沌能动性 / 念想种子
  presenceEnabled: boolean
  chaosEnabled: boolean
  chaosNoveltyWindowMin: number
  // chaosWeights：场景/动作基础权重覆盖（后端 parseChaosWeights 过滤非法键，值域 0-1000）
  chaosWeights: Record<string, number>
  seedEnabled: boolean
  seedProbability: number
  seedCooldownMin: number
  seedCap: number
  // 批 08 通知设置面：场景/动作 → 通知级别映射。动作表值可为 null = 跟随场景级别。
  scenarioNotifyLevel: Record<string, string>
  actionNotifyLevel: Record<string, string | null>
}

/** 主动消息账本条目（离线补发用，随 status 端点透传）。 */
export interface ProactiveLogEntry {
  seq: number
  runId?: string | null
  agentName?: string | null
  scenario?: string | null
  message?: string | null
  // notifyLevel：silent=静默 / toast=气泡 / toast_sound=气泡+提示音
  notifyLevel?: string | null
  timestamp?: string | null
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
