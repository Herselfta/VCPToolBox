<template>
  <section class="config-section active-section">
    <Teleport to="#page-header-actions">
      <UiPageActions>
        <UiBadge v-if="statusMessage" :variant="statusVariant()">{{ statusMessage }}</UiBadge>
        <UiButton size="lg" variant="secondary" @click="saveProviders">
          <template #leading>
            <span class="material-symbols-outlined">save</span>
          </template>
          保存全部 Provider
        </UiButton>
      </UiPageActions>
    </Teleport>

    <p class="description">
      这里管理 <strong>后端多服务商注册表</strong>（<code>providers.json</code>）。每个 provider 用名字引用，
      调用时通过 <code>X-VCP-Provider: &lt;名字&gt;</code> 头选择。<strong>url / key 留空 = 回退 config.env 默认服务商</strong>。
      修改保存后靠文件热监听即时生效，无需重启服务器。
    </p>

    <div class="providers-container">
      <UiSettingsCard
        class="providers-surface"
        title="服务商（Provider）列表"
        description="name 是引用用的唯一标识；url 为服务商地址，key 为对应 API 密钥（明文保存于服务器本地 providers.json）。"
        variant="subtle"
      >
        <template #action>
          <UiButton size="sm" variant="outline" @click="addProvider">添加 Provider</UiButton>
        </template>

        <UiEmptyState
          v-if="providers.length === 0"
          title="尚未配置任何 provider"
          description="点击「添加 Provider」创建第一个，或留空则全部调用回退 config.env 默认服务商。"
        />

        <div v-else class="provider-cards">
          <UiCard
            v-for="(provider, index) in providers"
            :key="provider.localId"
            class="provider-card"
            size="sm"
            variant="flat"
          >
            <div class="provider-card-header">
              <span class="provider-index">#{{ index + 1 }}</span>
              <UiButton variant="danger" size="sm" @click="removeProvider(index)">删除</UiButton>
            </div>
            <UiSettingsForm as="div" :columns="1" gap="sm">
              <UiField
                label="Provider 名称"
                description="引用名，例如 gg、abrdns。留空则该行不会保存。"
              >
                <UiInput
                  type="text"
                  v-model="provider.name"
                  placeholder="例如：gg"
                  autocomplete="off"
                />
              </UiField>
              <UiField
                label="服务商地址（url）"
                description="留空 = 回退 config.env 的 API_URL。"
              >
                <UiInput
                  type="text"
                  v-model="provider.url"
                  placeholder="https://your-provider-endpoint.example.com"
                  autocomplete="off"
                />
              </UiField>
              <UiField
                label="API 密钥（key）"
                description="留空 = 回退 config.env 的 API_Key。"
              >
                <UiInput
                  type="text"
                  v-model="provider.key"
                  placeholder="sk-..."
                  autocomplete="off"
                />
              </UiField>
            </UiSettingsForm>
          </UiCard>
        </div>
      </UiSettingsCard>
    </div>
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from "vue";
import { providerApi } from "@/api";
import { askConfirm } from "@/platform/feedback/feedbackBus";
import { showMessage } from "@/utils";
import { createLogger } from "@/utils/logger";
import UiBadge from "@/components/ui/UiBadge.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiCard from "@/components/ui/UiCard.vue";
import UiEmptyState from "@/components/ui/UiEmptyState.vue";
import UiField from "@/components/ui/UiField.vue";
import UiInput from "@/components/ui/UiInput.vue";
import UiPageActions from "@/components/ui/UiPageActions.vue";
import UiSettingsCard from "@/components/ui/UiSettingsCard.vue";
import UiSettingsForm from "@/components/ui/UiSettingsForm.vue";

const logger = createLogger("ProvidersManager");

interface ProviderRow {
  localId: string;
  name: string;
  url: string;
  key: string;
}

let nextLocalId = 0;

function createProviderRow(
  entry: Partial<Omit<ProviderRow, "localId">> = {}
): ProviderRow {
  nextLocalId += 1;
  return {
    localId: `provider-row-${nextLocalId}`,
    name: entry.name ?? "",
    url: entry.url ?? "",
    key: entry.key ?? "",
  };
}

const providers = ref<ProviderRow[]>([]);
const statusMessage = ref("");
const statusType = ref<"info" | "success" | "error">("info");

function statusVariant(): "success" | "danger" | "info" {
  if (statusType.value === "success") return "success";
  if (statusType.value === "error") return "danger";
  return "info";
}

async function loadProviders() {
  try {
    const data = await providerApi.getProviders({
      showLoader: false,
      loadingKey: "providers.load",
    });
    providers.value = Object.entries(data || {}).map(([name, entry]) =>
      createProviderRow({ name, url: entry.url || "", key: entry.key || "" })
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("Failed to load providers:", message);
    showMessage(`加载 provider 失败：${message}`, "error");
  }
}

function addProvider() {
  providers.value.push(createProviderRow());
}

async function removeProvider(index: number) {
  const target = providers.value[index];
  if (
    !(await askConfirm({
      message: `确定要删除 provider「${target?.name || "未命名"}」吗？`,
      danger: true,
      confirmText: "删除",
    }))
  ) {
    return;
  }
  providers.value.splice(index, 1);
}

async function saveProviders() {
  const record: Record<string, { url: string; key: string }> = {};
  for (const provider of providers.value) {
    const name = provider.name.trim();
    if (!name) continue;
    if (record[name]) {
      showMessage(`Provider 名「${name}」重复，请检查后重试。`, "error");
      return;
    }
    record[name] = { url: provider.url.trim(), key: provider.key.trim() };
  }

  try {
    await providerApi.saveProviders(record, { loadingKey: "providers.save" });
    const count = Object.keys(record).length;
    statusMessage.value = `已保存 ${count} 个 provider。`;
    statusType.value = "success";
    showMessage(statusMessage.value, "success");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    statusMessage.value = `保存失败：${message}`;
    statusType.value = "error";
    showMessage(statusMessage.value, "error");
  }
}

onMounted(() => {
  loadProviders();
});
</script>

<style scoped>
.providers-container {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.providers-surface {
  --providers-border: color-mix(in srgb, var(--border-color) 96%, transparent);
}

.provider-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
  gap: var(--space-3);
  max-width: 100%;
  overflow: visible;
}

.provider-card {
  box-sizing: border-box;
  max-width: 100%;
  overflow: hidden;
  border-color: color-mix(in srgb, var(--border-color) 84%, transparent);
}

.provider-card-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}

.provider-index {
  color: var(--secondary-text);
  font-size: var(--font-size-helper);
  font-weight: 600;
}

@media (max-width: 768px) {
  .provider-cards {
    grid-template-columns: 1fr;
  }
}
</style>
