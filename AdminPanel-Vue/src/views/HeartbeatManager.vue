<template>
  <section class="heartbeat-page">
    <Teleport to="#page-header-actions">
      <UiPageActions>
        <UiButton variant="outline" @click="reload">
          <span class="material-symbols-outlined">refresh</span>重载配置
        </UiButton>
      </UiPageActions>
    </Teleport>

    <section class="status-band">
      <div>
        <h2>主动巡检</h2>
        <p>周期唤醒、无事静默、有事推送 · 名称须等于 AgentAssistant 的 chineseName</p>
      </div>
      <UiBadge :variant="status?.enabled ? 'success' : 'default'">
        {{ status?.enabled ? '全局已启用' : '全局已关闭' }}
      </UiBadge>
    </section>

    <div class="layout">
      <aside class="agents">
        <div class="aside-head">
          <strong>已配置</strong>
          <small>{{ status?.agents?.length || 0 }}</small>
        </div>
        <button
          v-for="agent in status?.agents || []"
          :key="agent.name"
          :class="{ active: selected?.name === agent.name }"
          @click="select(agent)"
        >
          <span>
            <strong>{{ agent.name }}</strong>
            <small>{{ agent.lastStatus || 'never' }}</small>
          </span>
          <UiBadge :variant="agent.config.enabled ? 'success' : 'default'">
            {{ agent.config.enabled ? '运行' : '暂停' }}
          </UiBadge>
        </button>
        <UiEmptyState v-if="!status?.agents?.length" title="尚未配置 Agent" description="从下方「可添加」一键启用" />

        <div class="aside-head discover">
          <strong>可添加</strong>
          <small>{{ unconfigured.length }}</small>
        </div>
        <button
          v-for="agent in unconfigured"
          :key="`avail-${agent.name}`"
          class="discover-item"
          :disabled="ensuring === agent.name"
          @click="ensure(agent.name)"
        >
          <span>
            <strong>{{ agent.name }}</strong>
            <small>{{ agent.modelId || agent.baseName || 'AgentAssistant' }}</small>
          </span>
          <UiBadge variant="default">{{ ensuring === agent.name ? '添加中…' : '一键启用' }}</UiBadge>
        </button>
        <p v-if="!unconfigured.length" class="hint">
          {{ available?.agents?.length ? '所有已加载 Agent 均已配置心跳' : '暂无来自 AgentAssistant 的可发现 Agent' }}
        </p>
      </aside>

      <main v-if="selected" class="workspace">
        <div class="toolbar">
          <div>
            <h3>{{ selected.name }}</h3>
            <p>下次：{{ formatTime(selected.nextDueAt) }}</p>
          </div>
          <div>
            <UiButton variant="outline" :disabled="selected.running" @click="trigger">
              <span class="material-symbols-outlined">play_arrow</span>立即巡检
            </UiButton>
            <UiButton :variant="selected.config.enabled ? 'danger' : 'primary'" @click="toggle">
              {{ selected.config.enabled ? '暂停' : '启用' }}
            </UiButton>
          </div>
        </div>

        <section class="settings">
          <label>间隔（分钟）
            <UiInput v-model.number="form.intervalMinutes" type="number" min="5" max="1440" />
          </label>
          <label>开始
            <UiInput v-model="form.start" type="time" />
          </label>
          <label>结束
            <UiInput v-model="form.end" type="time" />
          </label>
          <label class="tools">工具白名单（逗号分隔）
            <UiInput v-model="form.tools" placeholder="DailyNoteQuery, VCPChrome" />
          </label>
          <UiButton @click="saveConfig">
            <span class="material-symbols-outlined">save</span>保存调度
          </UiButton>
        </section>

        <section class="scenarios">
          <div class="scenarios-head">
            <h3>主动场景（事件驱动）</h3>
            <div class="scenarios-actions">
              <UiBadge :variant="scenario.proactiveEnabled ? 'success' : 'default'">
                {{ scenario.proactiveEnabled ? '主动已开启' : '主动已关闭' }}
              </UiBadge>
              <UiButton variant="outline" @click="saveScenario">
                <span class="material-symbols-outlined">save</span>保存场景配置
              </UiButton>
            </div>
          </div>
          <p class="hint">
            tick 每若干分钟评估一次事件源；命中场景 → I.R.I.S. 主动发一条可回复的消息。<br>
            即时巡检（手动触发）会强制走一次场景评估，方便调参验证。
          </p>
          <div class="scenario-grid">
            <label class="toggle">
              <input type="checkbox" v-model="scenario.proactiveEnabled" />
              <span>全局主动</span>
            </label>
            <label class="num">tick（分钟）
              <UiInput v-model.number="scenario.tickMinutes" type="number" min="1" max="30" />
            </label>
            <label class="num">日上限
              <UiInput v-model.number="scenario.maxProactivePerDay" type="number" min="1" max="100" />
            </label>
            <label class="num">最小间隔（分）
              <UiInput v-model.number="scenario.minProactiveGap" type="number" min="5" max="1440" />
            </label>
          </div>

          <div class="scenario-block">
            <h4><span class="material-symbols-outlined">schedule</span>闲置骚扰
              <input type="checkbox" v-model="scenario.idleEnabled" /></h4>
            <div class="scenario-sub">
              <label class="num">闲置阈值（分）
                <UiInput v-model.number="scenario.idleThreshold" type="number" min="5" max="1440" />
              </label>
              <label class="num">冷却（分）
                <UiInput v-model.number="scenario.idleCooldown" type="number" min="5" max="1440" />
              </label>
            </div>
          </div>

          <div class="scenario-block">
            <h4><span class="material-symbols-outlined">wb_twilight</span>时间节点
              <input type="checkbox" v-model="scenario.timeNodeEnabled" /></h4>
            <div class="scenario-sub">
              <label class="num wide">节点（HH:mm=标签, 空格分隔）
                <UiInput v-model="scenario.timeNodes" />
              </label>
            </div>
          </div>

          <div class="scenario-block">
            <h4><span class="material-symbols-outlined">favorite</span>情绪关怀
              <input type="checkbox" v-model="scenario.moodShiftEnabled" /></h4>
            <div class="scenario-sub">
              <label class="num">冷却（分）
                <UiInput v-model.number="scenario.moodShiftCooldown" type="number" min="5" max="1440" />
              </label>
            </div>
          </div>

          <div class="scenario-block">
            <h4><span class="material-symbols-outlined">emoji_events</span>正向分享
              <input type="checkbox" v-model="scenario.moodBrightEnabled" /></h4>
            <div class="scenario-sub">
              <p class="hint">心境转明亮高涨时主动凑趣/分享（与情绪关怀共享冷却）</p>
            </div>
          </div>

          <div class="scenario-block">
            <h4><span class="material-symbols-outlined">reply</span>回复跟进
              <input type="checkbox" v-model="scenario.replyFollowUpEnabled" /></h4>
            <div class="scenario-sub">
              <label class="num">安静窗口（分）
                <UiInput v-model.number="scenario.replyFollowUpMinutes" type="number" min="1" max="720" />
              </label>
              <label class="num">冷却（分）
                <UiInput v-model.number="scenario.replyFollowUpCooldown" type="number" min="5" max="1440" />
              </label>
              <p class="hint">用户回应主动话题后又安静下来 → 接住话头轻跟进一次</p>
            </div>
          </div>

          <div class="scenario-block">
            <h4><span class="material-symbols-outlined">auto_awesome</span>自发小剧场
              <input type="checkbox" v-model="scenario.spontaneousEnabled" /></h4>
            <div class="scenario-sub">
              <label class="num">间隔（分）
                <UiInput v-model.number="scenario.spontaneousInterval" type="number" min="30" max="1440" />
              </label>
            </div>
          </div>

          <div class="scenario-block">
            <h4><span class="material-symbols-outlined">psychology</span>长期记忆</h4>
            <div class="scenario-sub">
              <label class="num wide">记忆目录（dailynote 子目录，空=关闭）
                <UiInput v-model="scenario.memoryFolder" placeholder="如：I.R.I.S.的记忆" />
              </label>
              <label class="num">检索预算（ms）
                <UiInput v-model.number="scenario.memoryBudgetMs" type="number" min="500" max="5000" />
              </label>
              <p class="hint">主动消息前以最近对话做本地 BM25 记忆检索，让她"记得你"；纯本地不触第三方 API</p>
            </div>
          </div>
        </section>

        <UiAlert v-if="selected.lastError" variant="danger">{{ selected.lastError }}</UiAlert>

        <section class="runs">
          <h3>最近运行</h3>
          <div v-for="run in selected.runs || []" :key="run.runId" class="run">
            <span>
              <strong>{{ run.status }}</strong>
              <small>{{ formatTime(run.startedAt) }} · {{ run.durationMs }} ms · {{ run.reason }}</small>
            </span>
            <p>{{ run.summary || run.error || '无摘要' }}</p>
          </div>
          <UiEmptyState v-if="!selected.runs?.length" title="暂无运行记录" />
        </section>
      </main>

      <main v-else class="workspace empty">
        <UiEmptyState
          title="选择或添加 Agent"
          description="左侧「可添加」来自 AgentAssistant.listAgents()，名称即 chineseName"
        />
      </main>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { heartbeatApi, type AvailableAgent, type AvailableAgentsResponse, type HeartbeatAgent, type HeartbeatStatus, type ScenarioConfig } from '@/api'
import UiAlert from '@/components/ui/UiAlert.vue'
import UiBadge from '@/components/ui/UiBadge.vue'
import UiButton from '@/components/ui/UiButton.vue'
import UiEmptyState from '@/components/ui/UiEmptyState.vue'
import UiInput from '@/components/ui/UiInput.vue'
import UiPageActions from '@/components/ui/UiPageActions.vue'
import { showMessage } from '@/utils'

const status = ref<HeartbeatStatus | null>(null)
const available = ref<AvailableAgentsResponse | null>(null)
const selectedName = ref('')
const ensuring = ref('')
// dirty 脏标记：编辑中未保存时，5s 轮询不覆盖本地副本（form/scenario 两区独立）
const dirtyForm = ref(false)
const dirtyScenario = ref(false)
// 哨兵：服务端同步回写 form/scenario 时不触发 watch 标脏
let syncing = false
const form = reactive({ intervalMinutes: 30, start: '08:00', end: '23:00', tools: '' })
const scenario = reactive<ScenarioConfig>({
  proactiveEnabled: true,
  tickMinutes: 5,
  idleEnabled: true,
  idleThreshold: 90,
  idleCooldown: 180,
  timeNodeEnabled: true,
  timeNodes: '08:30=早安,12:30=午间,18:30=傍晚,23:00=深夜',
  moodShiftEnabled: true,
  moodShiftCooldown: 180,
  spontaneousEnabled: true,
  spontaneousInterval: 240,
  maxProactivePerDay: 8,
  minProactiveGap: 45,
  replyFollowUpEnabled: false,
  replyFollowUpMinutes: 20,
  replyFollowUpCooldown: 180,
  moodBrightEnabled: false,
  memoryFolder: '',
  memoryBudgetMs: 2000
})
let timer: number | undefined

// 编辑动作标脏（syncing 哨兵下不标，避免服务端回写误触）
watch(form, () => { if (!syncing) dirtyForm.value = true }, { deep: true })
watch(scenario, () => { if (!syncing) dirtyScenario.value = true }, { deep: true })

const selected = computed(() => status.value?.agents.find(a => a.name === selectedName.value) || null)
const unconfigured = computed(() => (available.value?.agents || []).filter((a: AvailableAgent) => !a.configured))

function sync(a: HeartbeatAgent) {
  syncing = true
  try {
    form.intervalMinutes = a.config.intervalMinutes
    form.start = a.config.activeHours.start
    form.end = a.config.activeHours.end
    form.tools = a.config.allowedTools.join(', ')
  } finally { syncing = false }
}

async function load() {
  const [s, a, sc] = await Promise.all([
    heartbeatApi.status(),
    heartbeatApi.available(),
    heartbeatApi.scenarioConfig().catch(() => null)
  ])
  status.value = s
  available.value = a
  // 编辑中（脏）不覆盖本地副本；status/agents/runs 列表照常刷新
  if (sc && !dirtyScenario.value) syncScenario(sc)
  if (!selectedName.value && status.value.agents[0]) await select(status.value.agents[0])
  else if (selected.value && !dirtyForm.value) sync(selected.value)
}

function syncScenario(sc: ScenarioConfig) {
  syncing = true
  try { Object.assign(scenario, sc) } finally { syncing = false }
}

async function saveScenario() {
  await heartbeatApi.saveScenarioConfig({
    proactiveEnabled: scenario.proactiveEnabled,
    tickMinutes: scenario.tickMinutes,
    idleEnabled: scenario.idleEnabled,
    idleThreshold: scenario.idleThreshold,
    idleCooldown: scenario.idleCooldown,
    timeNodeEnabled: scenario.timeNodeEnabled,
    timeNodes: scenario.timeNodes,
    moodShiftEnabled: scenario.moodShiftEnabled,
    moodShiftCooldown: scenario.moodShiftCooldown,
    spontaneousEnabled: scenario.spontaneousEnabled,
    spontaneousInterval: scenario.spontaneousInterval,
    maxProactivePerDay: scenario.maxProactivePerDay,
    minProactiveGap: scenario.minProactiveGap,
    replyFollowUpEnabled: scenario.replyFollowUpEnabled,
    replyFollowUpMinutes: scenario.replyFollowUpMinutes,
    replyFollowUpCooldown: scenario.replyFollowUpCooldown,
    moodBrightEnabled: scenario.moodBrightEnabled,
    memoryFolder: scenario.memoryFolder,
    memoryBudgetMs: scenario.memoryBudgetMs
  })
  dirtyScenario.value = false
  showMessage('场景配置已保存并重载', 'success')
}

async function select(a: HeartbeatAgent) {
  selectedName.value = a.name
  syncing = true
  try {
    sync(a)
    dirtyForm.value = false
  } finally { syncing = false }
}

async function ensure(name: string) {
  ensuring.value = name
  try {
    const result = await heartbeatApi.ensure(name, { enabled: true })
    available.value = result.available
    status.value = await heartbeatApi.status()
    const agent = status.value.agents.find(x => x.name === name)
    if (agent) await select(agent)
    showMessage(result.created ? `已为 ${name} 创建心跳配置` : `${name} 已存在，已刷新`, 'success')
  } finally {
    ensuring.value = ''
  }
}

async function reload() {
  status.value = await heartbeatApi.reload()
  available.value = await heartbeatApi.available()
  showMessage('心跳配置已重载', 'success')
}

async function trigger() {
  if (!selected.value) return
  const x = await heartbeatApi.trigger(selected.value.name)
  showMessage(`已提交运行 ${x.runId}`, 'success')
  setTimeout(load, 1000)
}

async function toggle() {
  if (!selected.value) return
  await heartbeatApi.toggle(selected.value.name, !selected.value.config.enabled)
  await load()
}

async function saveConfig() {
  if (!selected.value) return
  await heartbeatApi.saveConfig(selected.value.name, {
    intervalMinutes: form.intervalMinutes,
    activeHours: {
      start: form.start,
      end: form.end,
      timezone: selected.value.config.activeHours.timezone
    },
    allowedTools: form.tools.split(',').map(x => x.trim()).filter(Boolean)
  })
  dirtyForm.value = false
  await load()
  showMessage('调度配置已保存', 'success')
}

function formatTime(v?: string | null) {
  return v ? new Date(v).toLocaleString() : '未安排'
}

onMounted(async () => {
  await load()
  timer = window.setInterval(load, 5000)
})
onBeforeUnmount(() => timer && clearInterval(timer))
</script>

<style scoped>
.heartbeat-page { display: grid; gap: 16px; }
.status-band { display: flex; align-items: center; justify-content: space-between; padding: 18px 0; border-bottom: 1px solid var(--border-color); }
h2, h3, p { margin: 0; }
.status-band p, .toolbar p, small, .hint { color: var(--text-secondary); }
.layout { display: grid; grid-template-columns: minmax(220px, 280px) 1fr; gap: 16px; }
.agents { border-right: 1px solid var(--border-color); padding-right: 12px; display: grid; gap: 0; align-content: start; }
.aside-head { display: flex; justify-content: space-between; align-items: center; padding: 10px 4px 6px; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--text-secondary); }
.aside-head.discover { margin-top: 14px; border-top: 1px solid var(--border-color); padding-top: 12px; }
.agents button { width: 100%; display: flex; justify-content: space-between; align-items: center; padding: 12px; border: 0; border-bottom: 1px solid var(--border-color); background: transparent; text-align: left; cursor: pointer; }
.agents button.active { background: var(--surface-hover); }
.agents button.discover-item:disabled { opacity: .6; cursor: wait; }
.agents span, .run span { display: grid; gap: 4px; }
.hint { padding: 10px 4px; font-size: 12px; margin: 0; }
.workspace { min-width: 0; display: grid; gap: 18px; }
.workspace.empty { place-items: center; min-height: 280px; }
.toolbar, .toolbar > div { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.settings { display: grid; grid-template-columns: repeat(3, minmax(120px, 1fr)); gap: 12px; align-items: end; }
.settings label { display: grid; gap: 6px; }
.settings .tools { grid-column: 1 / -1; }
.runs { display: grid; gap: 8px; }
.run { display: grid; grid-template-columns: minmax(170px, 240px) 1fr; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--border-color); }
.run p { white-space: pre-wrap; overflow-wrap: anywhere; }
.scenarios { display: grid; gap: 12px; padding: 16px; border: 1px solid var(--border-color); border-radius: 10px; }
.scenarios h3 { margin: 0; }
.scenarios-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.scenarios-actions { display: flex; align-items: center; gap: 8px; }
.scenario-grid { display: grid; grid-template-columns: repeat(4, minmax(130px, 1fr)); gap: 12px; }
.scenario-block { display: grid; gap: 8px; padding: 12px 0; border-top: 1px solid var(--border-color); }
.scenario-block h4 { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 14px; }
.scenario-block h4 input[type='checkbox'] { accent-color: var(--accent-bg); }
.scenario-sub { display: grid; grid-template-columns: repeat(2, minmax(130px, 1fr)); gap: 12px; }
.scenario-sub .wide { grid-column: 1 / -1; }
.scenarios label { display: grid; gap: 6px; font-size: 12px; color: var(--text-secondary); }
.scenarios .toggle { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--text-primary); }
.scenarios .toggle input { accent-color: var(--accent-bg); }
.scenarios .num { display: grid; gap: 4px; }
.scenarios .num span { font-size: 12px; }
@media (max-width: 800px) {
  .layout { grid-template-columns: 1fr; }
  .agents { border-right: 0; padding: 0; }
  .settings { grid-template-columns: 1fr; }
  .run { grid-template-columns: 1fr; }
  .scenario-grid, .scenario-sub { grid-template-columns: 1fr; }
}
</style>
