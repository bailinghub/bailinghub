<template>
  <el-dialog v-model="open" title="检索对比" width="min(1340px, 94vw)" top="5vh" append-to-body
    :close-on-click-modal="false" @close="invalidate" @opened="queryBox?.focus()">
    <template #header>
      <div class="dialog-heading">
        <b>检索对比</b>
        <HelpTip title="检索对比">
          <p>同一个问题只做一次向量化，同时比较向量检索和混合检索。这里的选择只用于本次试验，不会修改路由。</p>
          <p>请使用允许发给模型的问题。开启重排后，问题与候选片段还会发给选定的重排服务。</p>
          <p v-if="!canRerank">重排对比需要知识库写入和模型凭证读取权限。</p>
        </HelpTip>
        <span class="kb-name">{{ name }}</span>
      </div>
    </template>
    <div class="comparison">
      <div class="search">
        <el-input ref="queryBox" v-model="form.query" placeholder="输入检索问题，如型号、错误码或操作步骤"
          maxlength="2000" clearable aria-label="检索问题" @keyup.enter="onEnter" />
        <el-button size="default" type="primary" :loading="loading" @click="compare">开始对比</el-button>
      </div>
      <el-form label-position="top" class="options" size="default" @submit.prevent>
        <el-form-item label="检索条数">
          <el-input-number v-model="form.top_k" :min="1" :max="20" :precision="0" aria-label="检索条数" />
        </el-form-item>
        <el-form-item>
          <template #label>向量最低相关度 <HelpTip title="向量最低相关度">
            <p>只过滤向量结果。混合检索仍会纳入命中关键词的片段，包括向量相似度低于门槛的片段。</p>
          </HelpTip></template>
          <el-input-number v-model="form.min_score" :min="0" :max="1" :step="0.05" :precision="2" aria-label="向量最低相关度" />
        </el-form-item>
        <KnowledgeRerankFields v-if="canRerank" v-model="form.rerank" :credentials="credentials" @refresh="emit('refresh')" />
        <el-form-item v-if="canRerank && form.rerank.candidates" label="重排依据">
          <el-radio-group v-model="form.retrieval" aria-label="重排依据">
            <el-radio-button value="vector">向量</el-radio-button>
            <el-radio-button value="hybrid">混合</el-radio-button>
          </el-radio-group>
        </el-form-item>
      </el-form>
      <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
      <div v-else-if="loading" class="waiting" role="status">正在检索…</div>
      <template v-else-if="result">
        <div class="stats" aria-live="polite">
          <span>共享向量 Token <b>{{ result.embedding_tokens ?? '未返回' }}</b></span>
          <span>关键词索引 <b>{{ keywordState(result.keyword_index) }}</b></span>
          <span>如何读结果 <HelpTip title="对比结果">
            <p>耗时包含共享的检索阶段，不能相加。向量化只统计一次，重排 Token 单独列出。未返回用量时无法据此推算费用。</p>
            <p>混合检索的名次变化以左侧向量检索为基准。重排列以所选的重排依据为基准。新入选表示该片段此前未出现在展示范围内。</p>
            <p>向量分衡量语义相似度，关键词分衡量文本匹配，融合分由两路名次计算，重排分由所选模型给出。不同分数不能直接比较。</p>
            <p>悬停或聚焦可在各列标出同一片段。点击片段可查看全部内容。</p>
          </HelpTip></span>
        </div>
        <div class="results">
          <table aria-label="检索结果与名次">
            <thead>
              <tr>
                <th v-for="column in columns" :key="column.id" scope="col">
                  <div class="line">
                    <b>{{ column.title }}</b>
                    <span class="timing">{{ column.panel.elapsed_ms }} ms</span>
                  </div>
                  <div class="counts">
                    <span>命中 {{ column.panel.hits.length }} 段</span>
                    <span>候选 {{ column.panel.candidate_count }} 段</span>
                    <span v-if="column.id === 'rerank'">重排 Token {{ tokenLabel(column.panel) }}</span>
                  </div>
                  <div v-if="column.panel.reason" class="notice">{{ comparisonNotice(column.panel.reason, column.id === 'rerank') }}</div>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in rows" :key="row.rank">
                <td v-for="cell in row.cells" :key="cell.id" :class="{ linked: cell.key && active === cell.key }"
                  @mouseenter="active = cell.key" @mouseleave="active = ''">
                  <template v-if="cell.hit">
                    <div class="line">
                      <b class="doc-title"><span class="rank">#{{ row.rank }}</span>{{ cell.hit.title }}</b>
                      <span v-if="cell.change" class="delta" :class="{ down: cell.change.startsWith('↓') }">{{ cell.change }}</span>
                    </div>
                    <div class="source">文档 #{{ cell.hit.doc_id }} · 第 {{ cell.hit.seq + 1 }} 段</div>
                    <button type="button" class="passage" :aria-expanded="expanded.has(cell.id + cell.key)"
                      @focus="active = cell.key" @blur="active = ''" @click="toggle(cell.id + cell.key)">
                      <span>{{ cell.hit.content }}</span>
                      <small>{{ expanded.has(cell.id + cell.key) ? '收起片段' : '展开片段' }}</small>
                    </button>
                    <div class="scores">
                      <span v-if="cell.hit.rerank_score != null">重排分 <b>{{ formatScore(cell.hit.rerank_score) }}</b></span>
                      <span v-else-if="cell.id === 'rerank' && row.rank > form.rerank.candidates">保留原顺序</span>
                      <span v-if="cell.hit.fusion_score != null">融合分 <b>{{ formatScore(cell.hit.fusion_score) }}</b></span>
                      <span>向量分 <b>{{ formatScore(cell.hit.score) }}</b><template v-if="cell.hit.vector_rank"> · #{{ cell.hit.vector_rank }}</template></span>
                      <span v-if="cell.hit.keyword_score != null">关键词分 <b>{{ formatScore(cell.hit.keyword_score) }}</b><template v-if="cell.hit.keyword_rank"> · #{{ cell.hit.keyword_rank }}</template></span>
                    </div>
                  </template>
                  <div v-else class="empty">{{ row.rank === 1 ? '未命中片段' : '—' }}</div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { useMe } from '../store';
import { api } from '../request';
import {
  checkComparison, comparisonNotice, comparisonPayload, keywordState, rankChange, readRerank,
  type KeywordIndex, type ModelChoice, type RetrievalComparison, type RetrievalMode, type RetrievalPanel,
} from '../knowledge-retrieval';
import HelpTip from './HelpTip.vue';
import KnowledgeRerankFields from './KnowledgeRerankFields.vue';

const props = defineProps<{ kbId: string; name: string; initialQuery: string; credentials: ModelChoice[] }>();
const open = defineModel<boolean>({ required: true });
const emit = defineEmits<{ refresh: []; index: [kbId: string, index: KeywordIndex] }>();
const me = useMe();
const canRerank = computed(() => me.can('kb:write') && me.can('credentials:read'));
const form = reactive({
  query: props.initialQuery, top_k: 5, min_score: 0.35, retrieval: 'hybrid' as RetrievalMode, rerank: readRerank(),
});
const queryBox = ref<{ focus: () => void }>();
const result = ref<RetrievalComparison>();
const error = ref('');
const loading = ref(false);
const active = ref('');
const expanded = reactive(new Set<string>());
let pending: AbortController | undefined;

interface Column {
  id: 'vector' | 'hybrid' | 'rerank';
  title: string;
  panel: RetrievalPanel;
  previous?: RetrievalPanel;
}
const columns = computed<Column[]>(() => {
  const r = result.value;
  if (!r) return [];
  const list: Column[] = [
    { id: 'vector', title: '向量检索', panel: r.vector },
    { id: 'hybrid', title: '混合检索', panel: r.hybrid, previous: r.vector },
  ];
  if (r.rerank) list.push({
    id: 'rerank', title: form.retrieval === 'hybrid' ? '混合检索 + 重排' : '向量检索 + 重排',
    panel: r.rerank, previous: r[form.retrieval],
  });
  return list;
});
const rows = computed(() => Array.from({ length: Math.max(1, ...columns.value.map(c => c.panel.hits.length)) }, (_, i) => ({
  rank: i + 1,
  cells: columns.value.map(c => {
    const hit = c.panel.hits[i];
    return { id: c.id, hit, key: hit ? hit.doc_id + '/' + hit.seq : '', change: hit ? rankChange(hit, i, c.previous) : '' };
  }),
})));

function toggle(key: string): void {
  if (expanded.has(key)) expanded.delete(key);
  else expanded.add(key);
}
function formatScore(n: number): string {
  return Number.isFinite(n) ? String(Number(n.toPrecision(5))) : '—';
}
function tokenLabel(panel: RetrievalPanel): string | number {
  if (panel.reason === 'single_candidate' || panel.reason === 'no_candidates' || panel.reason === 'credential_unavailable') return '未调用';
  return panel.rerank_tokens ?? '未返回';
}
function invalidate(): void {
  pending?.abort();
  pending = undefined;
  result.value = undefined;
  error.value = '';
  active.value = '';
  expanded.clear();
  loading.value = false;
}
watch([form, () => props.kbId, canRerank, open], invalidate, { deep: true, flush: 'sync' });
watch(canRerank, allowed => { if (!allowed) form.rerank = readRerank(); });
watch(() => props.credentials, () => { if (form.rerank.candidates) invalidate(); });
onBeforeUnmount(invalidate);

function onEnter(event: KeyboardEvent): void {
  if (!event.isComposing) void compare();
}
async function compare(): Promise<void> {
  if (loading.value || !open.value) return;
  invalidate();
  const controller = pending = new AbortController();
  const kbId = props.kbId;
  try {
    const payload = comparisonPayload(form, props.credentials, canRerank.value);
    loading.value = true;
    const response = await api<{ comparison: RetrievalComparison }>('/admin/api/kb/' + encodeURIComponent(kbId) + '/hittest', {
      method: 'POST', body: JSON.stringify(payload), signal: controller.signal,
    });
    if (controller !== pending) return;
    result.value = checkComparison(response?.comparison, !!payload.rerank);
    emit('index', kbId, result.value.keyword_index);
  } catch (e) {
    if (controller === pending) error.value = (e as Error).message || '检索对比失败，请重试。';
  } finally {
    if (controller === pending) {
      pending = undefined;
      loading.value = false;
    }
  }
}
</script>

<style scoped>
.dialog-heading, .stats, .line, .counts, .scores { display: flex; align-items: center; flex-wrap: wrap; }
.dialog-heading { color: var(--el-text-color-primary); font-size: 16px; }
.kb-name { margin-left: 14px; font-size: 13px; color: var(--el-text-color-secondary); overflow-wrap: anywhere; }
.comparison { display: flex; flex-direction: column; max-height: 79vh; overflow: auto; gap: 14px; }
.search { display: flex; gap: 12px; }
.options { display: flex; flex-wrap: wrap; gap: 10px 18px; }
.options :deep(.el-form-item) { margin: 0; min-width: 0; }
.options :deep(.el-form-item:has(.el-select)) { flex: 1 1 176px; max-width: 350px; }
.options :deep(.el-form-item__content) { min-height: 32px; }
.stats { gap: 6px 24px; font-size: 13px; }
.stats b, .scores b { font-weight: 600; color: var(--el-text-color-primary); font-variant-numeric: tabular-nums; }
.stats > span:last-child { margin-left: auto; }
.results { overflow: auto; min-height: min(36vh, 300px); }
table { width: 100%; min-width: 800px; table-layout: fixed; border-spacing: 0; border-left: 1px solid var(--el-border-color); }
th, td { padding: 13px 16px; text-align: left; vertical-align: top; border-right: 1px solid var(--el-border-color); border-bottom: 1px solid var(--el-border-color); }
th { position: sticky; top: 0; z-index: 1; background: var(--el-bg-color); border-top: 1px solid var(--el-border-color); font-weight: normal; }
.line { justify-content: space-between; align-items: flex-start; gap: 6px; color: var(--el-text-color-primary); }
.counts, .scores, .source, .notice { margin-top: 6px; font-size: 12px; line-height: 1.6; color: var(--el-text-color-secondary); gap: 3px 14px; }
.notice { color: var(--el-color-warning); }
.timing { font-family: var(--bz-mono); }
.rank { color: var(--el-color-primary); font-family: var(--bz-mono); margin-right: 8px; }
.doc-title { flex: 1; overflow-wrap: anywhere; font-weight: 600; }
.delta { color: var(--el-color-success); font-size: 12px; }
.down { color: var(--el-text-color-secondary); }
td.linked { background-color: var(--el-color-primary-light-9); }
.passage { display: block; background: transparent; border: 0; padding: 0; margin: 8px 0; text-align: left; cursor: pointer; font: inherit; font-size: 13px; line-height: 1.65; color: var(--el-text-color-regular); width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; }
.passage[aria-expanded=false] span { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.passage small { display: block; margin-top: 4px; color: var(--el-color-primary); font-size: 12px; }
.empty, .waiting { color: var(--el-text-color-secondary); text-align: center; padding: 24px 0; }
</style>
