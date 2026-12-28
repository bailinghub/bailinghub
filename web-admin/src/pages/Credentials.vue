<template>
  <el-card shadow="never">
    <template #header>
      <div class="head"><b>模型凭证</b> <HelpTip title="模型凭证是什么">
          <p>中枢调用模型服务时按凭证名取用密钥，API Key 不进入业务配置。</p>
          <p>生成与理解、向量化、知识重排分别建凭证。同一平台允许复用密钥时，也请按用途分别选择默认模型。</p>
        </HelpTip>
        <el-button v-if="canWrite" type="primary" style="margin-left: auto" @click="openCreate">新建凭证</el-button></div>
    </template>
    <el-alert v-if="listError" :title="listError" type="error" :closable="false" show-icon><el-button link :disabled="listLoading" @click="load">重新读取</el-button></el-alert>
    <ListLocationBar v-model="listQuery" :count="locatedRows.length" :total="list.length" :focus="listFocus" :return-to="listReturnTo" @clear="clearListLocation" />
    <el-empty v-if="!listLoading && !listError && !list.length" description="暂无模型凭证">
      <el-button v-if="canWrite" type="primary" @click="openCreate">添加第一把</el-button>
    </el-empty>
    <el-table v-else v-loading="listLoading" :data="locatedRows" :empty-text="listQuery || listFocus ? '没有匹配的对象，请调整或清除筛选' : '暂无数据'">
      <el-table-column label="凭证" min-width="240" show-overflow-tooltip>
        <template #default="{ row }">
          <div class="cred-main">
            <b>{{ row.name }}</b>
            <span v-if="row.description" class="muted ellipsis">{{ row.description }}</span>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="能力与模型" min-width="230">
        <template #default="{ row }">
          <div class="cred-stack">
            <div>
              <el-tag effect="plain" type="info">{{ KIND[row.kind] || row.kind }}</el-tag>
              <el-tag v-if="row.enabled === false" type="warning" effect="plain">已停用</el-tag>
            </div>
            <code>{{ row.default_model || '未设置默认模型' }}</code>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="连接" min-width="300" show-overflow-tooltip>
        <template #default="{ row }">
          <div class="cred-stack">
            <span class="mono muted ellipsis">{{ row.base_url }}</span>
            <code>{{ row.api_key }}</code>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="最近使用" width="140"><template #default="{ row }"><span class="muted">{{ lastUsedLabel(row.last_used_at) }}</span></template></el-table-column>
      <el-table-column width="160" align="right">
        <template #default="{ row }">
          <el-button link type="primary" v-if="canWrite" :disabled="row.enabled === false || !!listError" @click="openVerify(row)">验证</el-button>
          <el-button v-if="canWrite" link type="primary" @click="openEdit(row)">编辑</el-button>
          <el-popconfirm v-if="canWrite" title="删除该凭证？引用它的路由/知识库会立即失效。" width="250" @confirm="del(row.name)">
            <template #reference><el-button link type="danger">删</el-button></template>
          </el-popconfirm>
        </template>
      </el-table-column>
    </el-table>
  </el-card>

  <el-drawer v-model="open" :title="editing ? '编辑凭证' : '新建凭证'" size="480px" :before-close="formGuard.beforeClose">
    <el-alert v-if="saveError" :title="saveError" type="error" :closable="false" show-icon />
    <el-form name="model-credential-settings" autocomplete="off" label-position="top" :disabled="saving || !canWrite">
      <el-tabs v-model="credFormTab" class="console-tabs">
        <el-tab-pane label="基础" name="basic">
      <el-form-item>
        <template #label>{{ fieldTitle('name', '名称') }} <span v-if="fieldRequired('name')" class="field-required">*</span> <HelpTip :title="fieldTitle('name', '名称')">
          <p>{{ fieldDesc('name', '凭证稳定标识，路由和知识库按该名称引用。') }}</p>
        </HelpTip></template>
        <el-input v-model="form.name" name="model-credential-name" autocomplete="off" :disabled="editing" placeholder="如 dashscope-main / openrouter-prod" class="mono" />
      </el-form-item>
      <el-form-item>
        <template #label>平台 <span class="field-required">*</span> <HelpTip title="模型平台">
          <p>选择平台后自动填入 Base URL，并提供常用模型建议；自定义平台可手动填写。</p>
          <p v-if="curProvider?.note">{{ curProvider.note }}</p>
          <p v-if="curProvider?.keyUrl">获取 API Key：{{ curProvider.keyUrl }}</p>
        </HelpTip></template>
        <el-select v-model="form.platform" filterable style="width: 100%" placeholder="选择平台" @change="onPlatform">
          <el-option v-for="p in providers" :key="p.id" :value="p.id" :label="p.label" />
          <el-option :value="CUSTOM" label="自定义（手填 Base URL 与模型）" />
        </el-select>
      </el-form-item>
      <el-form-item>
        <template #label>{{ fieldTitle('kind', '用途') }} <HelpTip title="用途怎么选">
          <p><b>生成/理解类</b>用于文本、图片、音频和文件理解。</p>
          <p><b>向量化</b>用于知识库和工具语义检索。</p>
          <p><b>重排</b>用于给知识库检索到的片段重新排序。请先确认服务商可以接收问题和候选片段。保存后可在「触发路由」的「知识」中选择。</p>
          <p v-if="capHint">{{ capHint }}</p>
        </HelpTip></template>
        <el-radio-group v-model="credKind" class="kind-radios" @change="resetModel">
          <el-radio value="chat">生成/理解类</el-radio>
          <el-radio value="embedding">向量化</el-radio>
          <el-radio value="rerank">重排</el-radio>
          <el-radio v-if="original?.kind === 'both'" value="both">复合凭证</el-radio>
        </el-radio-group>
      </el-form-item>
        </el-tab-pane>
        <el-tab-pane label="连接与模型" name="connection">
      <el-form-item>
        <template #label>{{ fieldTitle('base_url', 'Base URL') }} <span v-if="fieldRequired('base_url')" class="field-required">*</span> <HelpTip :title="fieldTitle('base_url', 'Base URL')">
          <template v-if="credKind === 'rerank'">
            <p>通用重排服务填写 HTTPS 前缀，中枢自动追加 <code>/rerank</code>。也可填写完整重排地址。</p>
            <p>百炼保留预填地址即可，中枢会调用同一主机的原生重排接口。本机 HTTP 需明确填写回环地址和端口。</p>
          </template>
          <p v-else>{{ fieldDesc('base_url', '模型服务的 OpenAI 兼容接口前缀。') }}</p>
        </HelpTip></template>
        <el-input v-model="form.base_url" name="model-service-base-url" type="url" autocomplete="off" placeholder="https://…/v1" class="mono" />
      </el-form-item>
      <el-form-item>
        <template #label>{{ fieldTitle('api_key', 'API Key') }} <span v-if="!editing || mustReplaceKey" class="field-required">*</span> <HelpTip :title="fieldTitle('api_key', 'API Key')">
          <p>{{ fieldDesc('api_key', '中枢出站调用模型服务时使用的密钥。') }}</p>
          <p>编辑时可留空保留原值。切换到或离开重排用途、修改重排地址时需要重新填写。</p>
        </HelpTip></template>
        <el-input v-model="form.api_key" name="model-service-api-key" type="password" show-password autocomplete="new-password"
          :placeholder="mustReplaceKey ? '重排用途或地址已变更，请重新填写' : editing ? '留空保留原密钥' : '填写 API Key'" />
      </el-form-item>
      <el-form-item>
        <template #label>{{ fieldTitle('default_model', '默认模型') }} <HelpTip :title="fieldTitle('default_model', '默认模型')">
          <p v-if="credKind === 'rerank'">选择重排凭证时会预填这个模型，可改为同一服务支持的其他模型。修改默认值不会覆盖路由已保存的选择。</p>
          <p v-else>{{ fieldDesc('default_model', '路由或知识库未显式指定模型时使用的默认模型。') }}</p>
          <p v-if="curProvider?.freeModel">该平台模型较多，部分模型可能需要接入点 ID；列表只提供常用建议，也可直接手填。</p>
        </HelpTip></template>
        <el-select v-model="form.default_model" filterable allow-create default-first-option clearable style="width: 100%"
          :placeholder="modelGroups.length ? '选一个，或手填模型名' : '手填模型名'">
          <el-option-group v-for="g in modelGroups" :key="g.label" :label="g.label">
            <el-option v-for="mname in g.models" :key="mname" :value="mname" :label="g.tag ? mname + '  · ' + g.tag : mname" />
          </el-option-group>
        </el-select>
        <el-alert v-if="modelIdHasWhitespace(form.default_model)" type="warning" :closable="false" show-icon class="model-id-alert"
          title="模型 ID 含空白字符，可能填入了展示名称；请优先从平台文档或 /models 复制精确 ID。" />
      </el-form-item>
        </el-tab-pane>
        <el-tab-pane label="发布" name="publish">
      <el-form-item label="启用"><el-switch v-model="form.enabled" /></el-form-item>
      <el-form-item>
        <template #label>{{ fieldTitle('description', '说明') }} <HelpTip :title="fieldTitle('description', '说明')">
          <p>{{ fieldDesc('description', '给后台管理员看的补充备注。') }}</p>
        </HelpTip></template>
        <el-input v-model="form.description" />
      </el-form-item>
        </el-tab-pane>
      </el-tabs>
    </el-form>
    <template #footer>
      <span v-if="formGuard.dirty.value" class="muted" style="margin-right:12px">有未保存修改</span>
      <el-button :disabled="saving" @click="closeForm">取消</el-button>
      <el-button type="primary" :loading="saving" :disabled="!canWrite" @click="save">保存</el-button>
    </template>
  </el-drawer>

  <el-dialog v-model="verifyOpen" title="验证模型凭证" width="560px">
    <el-form label-position="top">
      <el-form-item label="凭证">
        <div class="test-credential">
          <b>{{ verifyForm.name }}</b>
          <span class="mono muted ellipsis">{{ verifyForm.base_url }}</span>
        </div>
      </el-form-item>
      <el-form-item label="验证类型">
        <el-radio-group v-model="verifyForm.capability" :disabled="verifying" @change="onVerifyCapabilityChange">
          <el-radio v-if="verifyForm.kind === 'rerank'" value="rerank">重排</el-radio>
          <template v-else>
            <el-radio value="chat">文本对话</el-radio>
            <el-radio value="vision">图片理解</el-radio>
            <el-radio value="embedding">向量化</el-radio>
          </template>
        </el-radio-group>
      </el-form-item>
      <el-form-item label="验证模型">
        <el-select v-model="verifyForm.model" :disabled="verifying" filterable allow-create default-first-option clearable style="width: 100%" @change="verifyResult = null"
          :placeholder="verifyModelGroups.length ? '选择或手填模型名' : '手填模型名'">
          <el-option-group v-for="g in verifyModelGroups" :key="g.label" :label="g.label">
            <el-option v-for="mname in g.models" :key="mname" :value="mname" :label="g.tag ? mname + '  · ' + g.tag : mname" />
          </el-option-group>
        </el-select>
        <el-alert v-if="modelIdHasWhitespace(verifyForm.model)" type="warning" :closable="false" show-icon class="model-id-alert"
          :title="verifyForm.kind === 'rerank' ? '重排模型 ID 不能含空白字符。' : '当前值含空白字符，请核对平台给出的模型 ID。'" />
      </el-form-item>
      <el-alert v-if="verifyResult" :type="verifyResult.ok ? 'success' : 'error'" :closable="false" show-icon>
        <template #title>{{ verifyResult.ok ? '验证通过' : '验证失败' }}</template>
        <div class="verify-result">
          <div>{{ verifyResult.message }}</div>
          <div class="muted mono">
            {{ verifyResult.endpoint }} · {{ verifyResult.status ? 'HTTP ' + verifyResult.status + ' · ' : '' }}{{ verifyResult.duration_ms }}ms
          </div>
        </div>
      </el-alert>
    </el-form>
    <template #footer>
      <el-button @click="verifyOpen = false">关闭</el-button>
      <el-button type="primary" :loading="verifying" @click="runVerify">开始验证</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import ListLocationBar from '../components/ListLocationBar.vue';
import { useListLocation } from '../use-list-location';
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus/es/components/message/index';
import { ElMessageBox } from 'element-plus/es/components/message-box/index';
import { api } from '../request';
import { fmtTime } from '../util';
import { LLM_PROVIDERS, CUSTOM_PROVIDER, detectProvider } from '../llm-catalog';
import HelpTip from '../components/HelpTip.vue';
import { validRankerModel } from '../knowledge-retrieval';
import { useUnsavedForm } from '../use-unsaved-form';
import { useMe } from '../store';
import { schemaDescription, schemaRequired, schemaTitle, useConfigSchema } from '../schema';

const KIND: Record<string, string> = { both: '复合凭证', chat: '生成/理解', embedding: '向量化', rerank: '重排' };
const CUSTOM = CUSTOM_PROVIDER;
const providers = LLM_PROVIDERS;
const credentialSchema = useConfigSchema('credential');
const me = useMe();
const canWrite = computed(() => me.can('credentials:write'));
const saveError = ref('');
const list = ref<any[]>([]);
const listLoading = ref(false), listError = ref('');
const { keyword: listQuery, focus: listFocus, rows: locatedRows, returnTo: listReturnTo, clear: clearListLocation } = useListLocation(list, { id: r => String(r.name), text: r => `${r.name} ${r.kind || ""} ${KIND[r.kind] || ""} ${r.default_model || ""}` });
const open = ref(false);
const editing = ref(false);
const saving = ref(false);
const verifyOpen = ref(false);
const verifying = ref(false);
const verifyResult = ref<any | null>(null);
const credFormTab = ref<'basic' | 'connection' | 'publish'>('basic');
const blank = { name: '', platform: 'dashscope', base_url: '', api_key: '', default_model: '', description: '', enabled: true };
const form = reactive({ ...blank });
const formGuard = useUnsavedForm({ active: () => open.value, saving: () => saving.value, snapshot: () => ({ form, kind: credKind.value }), name: '模型凭证配置' });
async function closeForm(): Promise<void> { if (await formGuard.confirmLeave()) open.value = false; }

const verifyForm = reactive({
  name: '',
  base_url: '',
  kind: 'chat',
  platform: 'dashscope',
  capability: 'chat' as 'chat' | 'vision' | 'embedding' | 'rerank',
  model: '',
  default_model: '',
});
const credKind = ref<'chat' | 'embedding' | 'rerank' | 'both'>('chat');
const original = ref<{ kind: string; base_url: string } | null>(null);
const mustReplaceKey = computed(() => !!original.value
  && (original.value.kind === 'rerank' || credKind.value === 'rerank')
  && (original.value.kind !== credKind.value || original.value.base_url !== form.base_url.trim()));

function fieldTitle(field: string, fallback: string): string {
  return schemaTitle(credentialSchema.schema.value, field, fallback);
}
function fieldDesc(field: string, fallback = ''): string {
  return schemaDescription(credentialSchema.schema.value, field, fallback);
}
function fieldRequired(field: string): boolean {
  return schemaRequired(credentialSchema.required.value, field);
}
function lastUsedLabel(v?: string): string {
  return v ? fmtTime(v) : '尚未使用';
}

const curProvider = computed(() => providers.find((p) => p.id === form.platform));
// 按平台 + 主用途过滤出可选模型建议；自定义或无预设则空（仍可手填）
const modelGroups = computed(() => {
  const p = curProvider.value;
  if (!p) return [] as Array<{ label: string; tag?: string; models: string[] }>;
  const g: Array<{ label: string; tag?: string; models: string[] }> = [];
  if (credKind.value === 'rerank') {
    if (p.rerank?.length) g.push({ label: '重排', models: p.rerank });
    return g;
  }
  if (credKind.value === 'chat' || credKind.value === 'both') {
    if (p.chat?.length) g.push({ label: '文本对话 / 推理', models: p.chat });
    if (p.vision?.length) g.push({ label: '视觉理解 / 图片输入', tag: '图片', models: p.vision });
    if (p.audio?.length) g.push({ label: '语音转写 / 音频理解', tag: '语音', models: p.audio });
    if (p.file?.length) g.push({ label: '文件 / 长文档理解', tag: '文件', models: p.file });
  }
  if (credKind.value !== 'chat' && p.embedding?.length) {
    g.push({ label: '向量化', models: p.embedding });
  }
  return g;
});
const verifyModelGroups = computed(() => {
  const p = providers.find((x) => x.id === verifyForm.platform);
  if (!p) return [] as Array<{ label: string; tag?: string; models: string[] }>;
  const g: Array<{ label: string; tag?: string; models: string[] }> = [];
  if (verifyForm.capability === 'rerank') {
    if (p.rerank?.length) g.push({ label: '重排', models: p.rerank });
  } else if (verifyForm.capability === 'embedding') {
    if (p.embedding?.length) g.push({ label: '向量化', models: p.embedding });
  } else if (verifyForm.capability === 'vision') {
    if (p.vision?.length) g.push({ label: '视觉理解 / 图片输入', tag: '图片', models: p.vision });
    if (p.chat?.length) g.push({ label: '文本对话 / 推理', models: p.chat });
  } else {
    if (p.chat?.length) g.push({ label: '文本对话 / 推理', models: p.chat });
    if (p.vision?.length) g.push({ label: '视觉理解 / 图片输入', tag: '图片', models: p.vision });
    if (p.file?.length) g.push({ label: '文件 / 长文档理解', tag: '文件', models: p.file });
  }
  return g;
});
// 当前主用途在平台预设里没有对应模型 → 温和提示（不禁用，目录可能不全/可手填）
const capHint = computed(() => {
  const p = curProvider.value;
  if (!p || form.platform === CUSTOM) return '';
  const msgs: string[] = [];
  if (credKind.value === 'chat' && !(p.chat?.length || p.vision?.length || p.audio?.length || p.file?.length)) msgs.push('该平台预设无生成/理解类模型');
  if (credKind.value === 'embedding' && !(p.embedding?.length)) msgs.push('该平台预设无向量模型（如确有可手填模型名）');
  if (credKind.value === 'rerank' && !p.rerank?.length) msgs.push('请确认平台支持重排接口并填写模型名');
  return msgs.join('；');
});
function modelIdHasWhitespace(model: unknown): boolean {
  return /\s/u.test(String(model ?? '').trim());
}
function resetModel(): void {
  form.default_model = credKind.value === 'rerank' ? curProvider.value?.rerank?.[0] || '' : '';
}
function onPlatform(): void {
  const p = curProvider.value;
  if (p) form.base_url = p.base_url; // 选平台自动带 base_url（自定义不动）
  resetModel();
}

async function load(): Promise<void> {
  if (listLoading.value) return;
  listLoading.value = true;
  try {
    list.value = await api('/admin/api/credentials');
    listError.value = '';
  } catch { listError.value = list.value.length ? '模型凭证列表刷新失败，当前保留旧快照。' : '模型凭证列表读取失败，请重试。'; }
  finally { listLoading.value = false; }
}

function openCreate(): void { if (!canWrite.value || saving.value || open.value) return; editing.value = false; original.value = null; credKind.value = 'chat'; credFormTab.value = 'basic'; Object.assign(form, { ...blank }); onPlatform(); saveError.value = ''; formGuard.begin(); open.value = true; }
function openEdit(row: any): void { if (!canWrite.value || saving.value || open.value || listError.value) return;
  editing.value = true;
  credFormTab.value = 'basic';
  Object.assign(form, {
    name: row.name, platform: detectProvider(row.base_url || ''),
    base_url: row.base_url, api_key: '', default_model: row.default_model || '', description: row.description || '', enabled: row.enabled !== false,
  });
  credKind.value = row.kind || 'chat';
  original.value = { kind: credKind.value, base_url: form.base_url };
  saveError.value = ''; formGuard.begin(); open.value = true;
}
function defaultVerifyModel(): string {
  const firstGroup = verifyModelGroups.value[0];
  return verifyForm.default_model || firstGroup?.models?.[0] || '';
}
function openVerify(row: any): void {
  if (!canWrite.value || verifying.value) return;
  Object.assign(verifyForm, {
    name: row.name,
    base_url: row.base_url || '',
    kind: row.kind || 'chat',
    platform: detectProvider(row.base_url || ''),
    capability: row.kind === 'embedding' || row.kind === 'rerank' ? row.kind : 'chat',
    model: row.default_model || '',
    default_model: row.default_model || '',
  });
  if (!verifyForm.model) verifyForm.model = defaultVerifyModel();
  verifyResult.value = null;
  verifyOpen.value = true;
}
function onVerifyCapabilityChange(): void {
  verifyResult.value = null;
  verifyForm.model = defaultVerifyModel();
}
async function runVerify(): Promise<void> {
  if (!canWrite.value || verifying.value) return;
  if (!verifyForm.model?.trim()) { ElMessage.error('请先填写要验证的模型名'); return; }
  if (verifyForm.kind === 'rerank' && !validRankerModel(verifyForm.model.trim())) {
    ElMessage.error('重排模型名最多 128 个字符，不能含空白或控制字符。');
    return;
  }
  verifying.value = true;
  verifyResult.value = null;
  try {
    verifyResult.value = await api('/admin/api/credentials/' + encodeURIComponent(verifyForm.name) + '/verify', {
      method: 'POST',
      body: JSON.stringify({ capability: verifyForm.capability, model: verifyForm.model.trim() }),
    });
    if (verifyResult.value?.ok) ElMessage.success('模型凭证验证通过');
    else ElMessage.error(verifyResult.value?.message || '模型凭证验证失败');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    verifying.value = false;
  }
}
async function save(): Promise<void> {
  if (!canWrite.value || saving.value) return;
  saveError.value = '';
  const kind = credKind.value;
  if (mustReplaceKey.value && !form.api_key.trim()) {
    credFormTab.value = 'connection';
    saveError.value = '重排用途或连接地址已更改，请重新填写 API Key。';
    return;
  }
  if (kind === 'rerank' && form.default_model?.trim() && !validRankerModel(form.default_model.trim(), 64)) {
    credFormTab.value = 'connection';
    saveError.value = '重排凭证的默认模型名最多 64 个字符，不能含空白或控制字符。';
    return;
  }
  if (modelIdHasWhitespace(form.default_model)) {
    try {
      await ElMessageBox.confirm(
        '默认模型含空白字符，可能填入了平台展示名称而不是 API 模型 ID。少数自建兼容服务允许空白字符；如果这是你确认过的精确 ID，可以继续保存。',
        '请检查模型 ID',
        { type: 'warning', confirmButtonText: '仍然保存', cancelButtonText: '返回修改' },
      );
    } catch {
      return;
    }
  }
  if (!canWrite.value || saving.value || !open.value) return;
  saving.value = true;
  try {
    const body = { name: form.name, kind, base_url: form.base_url, api_key: form.api_key, default_model: form.default_model?.trim() || '', description: form.description, enabled: form.enabled };
    await api('/admin/api/credentials', { method: 'POST', body: JSON.stringify(body) });
    ElMessage.success('已保存（key 不再回显完整值）'); formGuard.markSaved(); open.value = false; await load();
  } catch (e) { saveError.value = `未能确认保存成功：${(e as Error).message}。输入已保留，请核对后重试。`; }
  finally { saving.value = false; }
}
async function del(name: string): Promise<void> {
  if (!canWrite.value) return;
  try { await api('/admin/api/credentials/' + encodeURIComponent(name), { method: 'DELETE' }); await load(); }
  catch (e) { ElMessage.error((e as Error).message); }
}
onMounted(async () => {
  await Promise.all([credentialSchema.load().catch(() => undefined), load()]);
});
</script>

<style scoped>
.head { display: flex; align-items: center; gap: 10px; }
.kind-radios {
  display: grid;
  gap: 10px;
}
.kind-radios .muted { margin-left: 4px; }
.muted { color: var(--el-text-color-secondary); font-size: 12px; }
.mono { font-family: var(--bz-mono); font-size: 12px; }
.hint { margin-top: 4px; line-height: 1.5; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.cred-main,
.cred-stack {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  min-width: 0;
  line-height: 1.35;
}
.cred-main b {
  max-width: 100%;
  overflow: hidden;
  color: var(--el-text-color-primary);
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cred-stack code {
  max-width: 100%;
  overflow: hidden;
  color: var(--el-text-color-secondary);
  font-family: var(--bz-mono);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.test-credential,
.test-result {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.model-id-alert {
  margin-top: 8px;
}
</style>
