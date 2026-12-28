<template>
  <el-form-item>
    <template #label>重排 <HelpTip title="重排候选片段">
      <p>开启后，问题、候选标题和正文会发给所选的重排模型，可能产生额外费用。请先确认这些资料可以交给该服务处理。</p>
      <p>仅对选定数量的候选重新排序，之后的片段保留原顺序。模型不可用时沿用检索顺序。</p>
      <p v-if="!credentials.length">先在「模型凭证」中添加并启用重排用途的凭证。</p>
    </HelpTip></template>
    <el-radio-group v-model="draft.candidates" aria-label="重排" class="rank-choices">
      <el-radio-button :value="0">关闭</el-radio-button>
      <el-radio-button :value="8">前 8 段</el-radio-button>
      <el-radio-button :value="20">前 20 段</el-radio-button>
    </el-radio-group>
  </el-form-item>
  <template v-if="draft.candidates">
    <el-form-item>
      <template #label>重排凭证 <HelpTip title="重排凭证">
        <p>仅可选择已启用的重排专用凭证。选择后会预填该凭证的默认模型。</p>
      </HelpTip></template>
      <el-select v-model="draft.credential" filterable aria-label="重排凭证" placeholder="选择重排凭证"
        no-data-text="没有已启用的重排凭证" @change="selectCredential">
        <el-option v-for="c in credentials" :key="c.name" :value="c.name" :label="c.name" />
      </el-select>
      <div v-if="!credentials.length || (draft.credential && !selected)" class="rank-missing">
        {{ draft.credential ? '请重新选择可用凭证' : '暂无可用重排凭证' }}
        <router-link v-if="me.can('credentials:write') && me.hasModule('credentials')" to="/credentials" target="_blank" rel="noopener">管理凭证 ↗</router-link>
        <el-button v-if="me.can('credentials:read')" link type="primary" @click="emit('refresh')">刷新</el-button>
      </div>
    </el-form-item>
    <el-form-item>
      <template #label>重排模型 <HelpTip title="重排模型">
        <p>可以选择建议模型，也可以填写服务商给出的准确模型 ID，按回车确认。</p>
        <p>向量分、关键词分和重排分的含义不同。重排分用于确定顺序，不能直接当作答案正确率。</p>
      </HelpTip></template>
      <el-select v-model="draft.model" filterable allow-create default-first-option clearable
        aria-label="重排模型" placeholder="选择或填写重排模型 ID" :disabled="!selected">
        <el-option v-for="name in modelChoices" :key="name" :value="name" :label="name" />
      </el-select>
    </el-form-item>
  </template>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useMe } from '../store';
import { rankerModels, type ModelChoice, type RerankDraft } from '../knowledge-retrieval';
import HelpTip from './HelpTip.vue';

const me = useMe();
const props = defineProps<{ credentials: ModelChoice[] }>();
const draft = defineModel<RerankDraft>({ required: true });
const emit = defineEmits<{ refresh: [] }>();
const selected = computed(() => props.credentials.find(c => c.name === draft.value.credential));
const modelChoices = computed(() => rankerModels(selected.value));

function selectCredential(name: string): void {
  draft.value.model = props.credentials.find(c => c.name === name)?.default_model?.trim() || '';
}
</script>

<style scoped>
.rank-choices { flex-wrap: wrap; }
.rank-missing { display: flex; align-items: baseline; flex-wrap: wrap; gap: 0 8px; font-size: 12px; line-height: 1.6; margin-top: 4px; color: var(--el-text-color-secondary); }
.rank-missing a { color: var(--el-color-primary); }
</style>
