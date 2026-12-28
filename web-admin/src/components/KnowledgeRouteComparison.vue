<template>
  <el-dialog v-model="visible" append-to-body width="min(1280px, 94vw)" top="5vh" title="路由试查"
    :close-on-click-modal="false" @opened="queryBox?.focus()" @close="cancel" @closed="emit('close')">
    <template #header>
      <div class="heading"><b>路由试查</b>
        <HelpTip title="路由试查">
          <p>只使用中枢已保存的路由、知识库与排序配置。当前编辑中的改动不会参与，开始试查仅对比检索，回答对比另行调用回答模型。两者都不会改变路由。</p>
          <p>回答对比使用本轮范围内的同一批资料，各生成一次回答。不读取用户会话，不调用业务工具，不消耗用户套餐。模型调用可能产生费用。</p>
          <p>按回车开始试查，Shift + 回车换行。要测试拆分，可输入两个完整问题，每个问题都带相应范围的名称或别名。</p>
          <p>对照列真实检索该路由绑定的全部知识库。范围列按问题选择知识库，可能拆成多个子问。涉及向量化和重排时可能产生费用。</p>
          <p>每列的 [1]、[2] 是本次检索的候选资料编号。只有回答采用对应资料时，才会引用这些编号。</p>
        </HelpTip>
        <span>已保存的路由 · 单轮试查</span>
      </div>
    </template>
    <div class="preview">
      <div class="query">
        <el-select v-model="routeKey" size="default" placeholder="选择路由" aria-label="试查路由" filterable
          :loading="loadingRoutes" no-data-text="暂无启用且已绑定知识库的路由">
          <el-option v-for="r in routes" :key="r.key" :value="r.key" :label="routeName(r)" :disabled="r.rerank && !canRerank">
            {{ routeName(r) }}{{ r.rerank && !canRerank ? ' · 缺少重排权限' : '' }}
          </el-option>
        </el-select>
        <el-input v-model="query" ref="queryBox" type="textarea" :autosize="{ minRows: 1, maxRows: 4 }" maxlength="2000" aria-label="试查问题"
          placeholder="输入试查问题，如物流进度怎么查？" @keydown.enter="onEnter" />
        <el-button size="default" :type="canAnswer ? 'default' : 'primary'" :disabled="!selected || !allowed || loading"
          :loading="loading && !generating" @click="compare()">开始试查</el-button>
        <div v-if="canAnswer" class="generate">
          <el-button size="default" type="primary" :disabled="loading" :loading="loading && generating"
            @click="compare(true)">回答对比</el-button>
          <HelpTip title="回答对比会产生模型用量">
            <p>三档共用资料和同一个回答模型。范围不明时，优先依据和严格依据直接追问，不调用回答模型。试答不执行工具，不写入会话。只输入适合发给路由模型的问题。</p>
          </HelpTip>
        </div>
      </div>
      <el-alert v-if="loadError" type="error" :title="loadError" show-icon :closable="false">
        <el-button link type="primary" @click="loadRoutes">重新读取</el-button>
      </el-alert>
      <div v-else-if="!loadingRoutes && !routes.length" class="message">暂无已启用并绑定知识库的路由。</div>
      <div v-else-if="!canRerank && routes.length && routes.every(r => r.rerank)" class="notice">这些路由均启用了重排，试查需要知识库写入和模型凭证读取权限。</div>
      <div v-else-if="initialRouteKey && !selected && !loadingRoutes" class="notice">原路由已停用或不再绑定知识库，请重新选择。</div>
      <template v-if="selected">
        <div class="summary">
          <span v-if="canAnswer">回答对比最多调用回答模型 3 次，可能产生费用</span>
          <b>{{ selected.hybrid ? '混合检索' : '向量检索' }} · {{ (result?.inject ?? selected.inject) === 'doc' ? '整篇' : '片段' }}</b>
          <span>已绑定 {{ selected.ids.length }} 个库 <HelpTip title="对照查询的知识库">
            <p>{{ baseNames(selected.ids) }}</p>
            <p>对照列包含路由绑定的全部库。范围列会显示本次参与和排除的库。</p>
          </HelpTip></span>
          <span v-if="selected.labels.length">已配范围 {{ selected.labels.join('、') }}</span>
          <span v-else>未分组</span>
        </div>
        <div v-if="selected.rerank && !generating && !answers" class="notice">
          {{ canRerank ? '「开始试查」包含全部已选库的对照检索，回答对比只检索本轮适用范围。' : '试查此路由需要知识库写入和模型凭证读取权限。' }}
        </div>
      </template>
      <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
      <div v-else-if="loading" class="message" role="status">{{ generating ? '正在用同一批资料生成三种回答…' : '正在试查…' }}</div>
      <KnowledgeAnswers v-else-if="answers" :result="answers" />
      <template v-else-if="result">
        <section class="decision" aria-live="polite">
          <div class="summary">
            <b :class="{ notice: stopped }">{{ result.mode === 'all' && selected?.labels.length
              ? '未匹配到范围名称或别名，合查全部已选库' : scopeModes[result.mode] }}</b>
            <span v-if="result.labels.length">命中范围 {{ result.labels.join('、') }}</span>
            <span v-if="result.reused">两列复用同一次检索</span>
          </div>
          <div class="summary">
            <span>参与库 <b>{{ baseNames(result.kb_ids) }}</b></span>
            <span>排除库 {{ baseNames(result.excluded_kb_ids) }}</span>
          </div>
          <div v-if="result.mode === 'split'" class="questions">
            <div v-for="(part, i) in result.parts" :key="i" class="summary">
              <b>子问 {{ i + 1 }}</b><span>{{ part.query }}</span>
              <span>{{ part.labels.join('、') }} · {{ baseNames(part.kb_ids) }}</span>
              <span v-if="!result.scoped.hits.some(h => h.part === i + 1)" class="notice">无候选资料</span>
            </div>
          </div>
        </section>
        <div class="scroll">
          <table aria-label="路由候选资料对比">
            <thead>
              <tr>
                <th v-for="column in columns" :key="column.id" scope="col">
                  <div class="line">
                    <b>{{ column.title }} · {{ column.panel.hits.length }} 条候选</b>
                    <span>{{ column.panel.elapsed_ms }} ms</span>
                  </div>
                  <div class="summary metrics" v-if="column.id === 'baseline' || !stopped">
                    <span>重排 {{ column.panel.reranked }} 段</span>
                    <span>向量 Token {{ column.panel.embedding_tokens ?? '未返回' }}</span>
                    <span v-if="selected?.rerank || column.panel.rerank_tokens != null">重排 Token {{ column.panel.rerank_tokens ?? '未返回' }}</span>
                    <HelpTip title="耗时与用量">
                      <p>耗时按每路检索统计，拆分时同一列汇总各子问。复用同一次检索时，请勿重复计算两列用量。</p>
                      <p>未返回用量时无法据此判断费用。候选的向量分只反映语义相似度，排序还可能受关键词、重排和子问分配影响。</p>
                    </HelpTip>
                  </div>
                  <div v-if="column.panel.failed_bases" class="notice">{{ column.panel.failed_bases }} 次知识库检索失败，结果可能不完整。</div>
                  <div v-if="column.panel.fallback" class="notice">{{ comparisonNotice(column.panel.fallback, column.panel.reranked > 0) }}</div>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, i) in rows" :key="i">
                <td v-for="cell in row" :key="cell.id">
                  <template v-if="cell.hit">
                    <div class="line">
                      <b><span class="number">[{{ cell.hit.seq }}]</span> {{ cell.hit.title }}</b>
                      <span v-if="cell.hit.part" class="part">子问 {{ cell.hit.part }}</span>
                      <el-tag v-if="cell.id === 'baseline' && !stopped && result.excluded_kb_ids.includes(cell.hit.kb_id)"
                        effect="plain" type="info">范围外</el-tag>
                    </div>
                    <div class="summary source">
                      <b v-if="cell.hit.source_label">{{ cell.hit.source_label }}</b>
                      <span>{{ baseNames([cell.hit.kb_id]) }}</span>
                      <span>文档 #{{ cell.hit.doc_id }}</span>
                      <span>向量分 {{ cell.hit.score }}</span>
                    </div>
                    <div class="snippet">{{ cell.hit.snippet }}</div>
                  </template>
                  <div v-else class="message">{{ i ? '—' : cell.id === 'scoped' && stopped ? '未执行范围检索' : '无候选资料' }}</div>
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
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { api } from '../request';
import { useMe } from '../store';
import { comparisonNotice } from '../knowledge-retrieval';
import {
  checkAnswerComparison, type AnswerComparison, checkRouteComparison, routePreviewPayload, savedKnowledgeRoute, scopeModes,
  type BaseChoice, type RouteComparison, type SavedKnowledgeRoute,
} from '../knowledge-scopes';
import HelpTip from './HelpTip.vue';
import KnowledgeAnswers from './KnowledgeAnswers.vue';

const props = defineProps<{
  bases: BaseChoice[]; initialRouteKey?: string; initialQuery?: string; initialKb?: string;
}>();
const emit = defineEmits<{ close: [] }>();
const me = useMe();
const visible = ref(true);
const routes = ref<SavedKnowledgeRoute[]>([]);
const routeKey = ref('');
const query = ref(props.initialQuery ?? '');
const queryBox = ref<{ focus: () => void }>();
const loadingRoutes = ref(false), loading = ref(false);
const loadError = ref(''), error = ref('');
const result = ref<RouteComparison>();
const answers = ref<AnswerComparison>();
const generating = ref(false);
const canRead = computed(() => me.can('routes:read') && me.can('kb:read') && me.hasModule('routes') && me.hasModule('kb'));
const canRerank = computed(() => me.can('kb:write') && me.can('credentials:read'));
const selected = computed(() => routes.value.find(r => r.key === routeKey.value));
const allowed = computed(() => canRead.value && (!selected.value?.rerank || canRerank.value));
const canAnswer = computed(() => allowed.value && selected.value?.hosted && canRerank.value && me.can('routes:write'));
const stopped = computed(() => result.value?.mode === 'clarify' || result.value?.mode === 'invalid');
const columns = computed(() => result.value ? [
  { id: 'baseline', title: '全部已选库', panel: result.value.baseline },
  { id: 'scoped', title: '按当前范围', panel: result.value.scoped },
] : []);
const rows = computed(() => Array.from({ length: Math.max(1, ...columns.value.map(c => c.panel.hits.length)) },
  (_, i) => columns.value.map(c => ({ id: c.id, hit: c.panel.hits[i] }))));
let pending: AbortController | undefined;
const catalogue = new AbortController();

function baseNames(ids: string[]): string {
  return ids.map(id => {
    const name = props.bases.find(k => k.kb_id === id)?.name;
    return name && name !== id ? name + '（' + id + '）' : id;
  }).join('、') || '无';
}
function routeName(route: SavedKnowledgeRoute): string {
  return route.name && route.name !== route.key ? route.name + '（' + route.key + '）' : route.key;
}
function invalidate(): void {
  pending?.abort();
  pending = undefined;
  result.value = undefined;
  answers.value = undefined;
  generating.value = false;
  error.value = '';
  loading.value = false;
}
function cancel(): void {
  catalogue.abort();
  invalidate();
}
watch([query, routeKey, canRead, canRerank, canAnswer], invalidate, { flush: 'sync' });
watch(canRead, allowed => { if (!allowed) visible.value = false; });
onBeforeUnmount(cancel);

async function loadRoutes(): Promise<void> {
  if (!canRead.value || loadingRoutes.value || catalogue.signal.aborted) return;
  loadingRoutes.value = true;
  loadError.value = '';
  try {
    const list = await api<unknown[]>('/admin/api/routes', { signal: catalogue.signal });
    if (catalogue.signal.aborted || !canRead.value) return;
    if (!Array.isArray(list)) throw new Error('路由列表返回格式异常。');
    routes.value = list.map(savedKnowledgeRoute).filter((r): r is SavedKnowledgeRoute => !!r);
    const preferred = props.initialRouteKey
      ? routes.value.find(r => r.key === props.initialRouteKey)
      : routes.value.find(r => props.initialKb && r.ids.includes(props.initialKb) && (!r.rerank || canRerank.value));
    routeKey.value = preferred?.key ?? '';
  } catch (e) {
    if (!catalogue.signal.aborted) loadError.value = (e as Error).message || '路由列表读取失败，请重试。';
  } finally {
    loadingRoutes.value = false;
  }
}
onMounted(loadRoutes);

function onEnter(event: KeyboardEvent): void {
  if (event.isComposing || event.shiftKey) return;
  event.preventDefault();
  if (!event.repeat) void compare();
}
async function compare(withAnswers = false): Promise<void> {
  if (withAnswers && !canAnswer.value) return;
  if (loading.value || loadingRoutes.value || !visible.value || !canRead.value) return;
  invalidate();
  const controller = pending = new AbortController();
  try {
    const body = routePreviewPayload(selected.value, query.value, canRerank.value);
    loading.value = true;
    generating.value = withAnswers;
    if (withAnswers) {
      const response = await api<AnswerComparison>('/admin/api/kb/compare-answers', {
        method: 'POST', body: JSON.stringify(body), signal: controller.signal,
      });
      if (pending === controller) answers.value = checkAnswerComparison(response, body.route_key);
      return;
    }
    const response = await api<RouteComparison>('/admin/api/kb/compare-route', {
      method: 'POST', body: JSON.stringify(body), signal: controller.signal,
    });
    if (pending === controller) result.value = checkRouteComparison(response, body.route_key);
  } catch (e) {
    if (pending === controller) error.value = (e as Error).message || '试查失败，请重试。';
  } finally {
    if (pending === controller) { pending = undefined; loading.value = false; }
  }
}
</script>

<style scoped>
.heading, .summary, .line { display: flex; flex-wrap: wrap; align-items: center; overflow-wrap: anywhere; }
.heading { color: var(--el-text-color-primary); font-size: 16px; }
.heading > span:last-child { margin-left: 12px; font-size: 13px; color: var(--el-text-color-secondary); }
.preview { display: flex; flex-direction: column; gap: 12px; max-height: 79vh; overflow: auto; }
.query { display: grid; grid-template-columns: minmax(210px, 28%) minmax(180px, 1fr) auto auto; gap: 10px; }
.generate { display: inline-flex; align-items: center; gap: 6px; height: 32px; }
.query :deep(.el-textarea__inner) { padding: 5px 12px; line-height: 22px; }
.summary { gap: 4px 16px; color: var(--el-text-color-secondary); line-height: 1.6; font-size: 13px; }
.summary b, .line b { color: var(--el-text-color-primary); font-weight: 600; }
.decision { padding: 10px 14px; background: var(--el-fill-color-light); border-left: 3px solid var(--el-color-primary); }
.decision .summary + .summary { margin-top: 4px; }
.questions { margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--el-border-color); }
.scroll { overflow: auto; min-height: min(30vh, 240px); }
table { width: 100%; min-width: 680px; table-layout: fixed; border-spacing: 0; border-left: 1px solid var(--el-border-color); }
th, td { padding: 12px 16px; text-align: left; vertical-align: top; border-right: 1px solid var(--el-border-color); border-bottom: 1px solid var(--el-border-color); }
th { position: sticky; top: 0; z-index: 1; background: var(--el-bg-color); border-top: 1px solid var(--el-border-color); font-weight: normal; }
.line { justify-content: space-between; gap: 8px; font-variant-numeric: tabular-nums; }
.source, .metrics, .notice { margin-top: 5px; font-size: 12px; line-height: 1.6; }
.notice, .summary .notice { color: var(--el-color-warning); }
.number, .part { color: var(--el-color-primary); font-family: var(--bz-mono); }
.snippet { margin-top: 6px; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.65; font-size: 13px; }
.message { color: var(--el-text-color-secondary); text-align: center; padding: 16px; }
@media (max-width: 730px) { .query { grid-template-columns: 1fr auto; } .query > .el-select { grid-column: 1/-1; } }
</style>
