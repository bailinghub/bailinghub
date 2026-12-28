<template>
  <section class="answers" aria-label="三种策略的回答对比">
    <div class="facts">
      <b>{{ scopeModes[result.mode] }}</b>
      <span v-if="result.labels.length">{{ result.labels.join('、') }}</span>
      <span>共用 {{ result.scoped.hits.length }} 条资料 · 检索 {{ result.scoped.elapsed_ms }} ms</span>
      <span v-if="result.scoped.embedding_tokens != null">向量 {{ result.scoped.embedding_tokens }} Token</span>
      <span v-if="result.scoped.rerank_tokens != null">重排 {{ result.scoped.rerank_tokens }} Token</span>
      <HelpTip title="如何比较回答">
        <p>三档策略共用资料。范围不明确时，优先依据和严格依据会直接追问。其他情况使用同一路由的回答模型，未带入会话、页面、用户身份、图片或工具。真实聊天可能得到不同结果。</p>
        <p>回答耗时单独统计。三列并行，合计等待 {{ result.answer_ms }} ms。向量和重排只计算一次，未返回的用量与费用不能按零计算。</p>
        <p>“核对通过”表示模型提供的摘录可在对应资料中找到，仍需检查原文是否支持具体结论。模型的回答以纯文本显示。</p>
      </HelpTip>
    </div>
    <p v-if="result.scoped.failed_bases" class="warning">部分检索未成功，可用资料可能不完整。</p>
    <p v-if="result.scoped.fallback" class="warning">{{ comparisonNotice(result.scoped.fallback, result.scoped.reranked > 0) }}</p>
    <div class="columns">
      <article v-for="panel in result.answers" :key="panel.policy" :class="{ active: panel.policy === result.saved_policy }">
        <header>
          <div class="title">
            <b>{{ answerPolicies[panel.policy] }}</b>
            <span v-if="panel.policy === result.saved_policy" class="flag">当前配置</span>
            <span>{{ panel.elapsed_ms }} ms</span>
          </div>
          <div v-if="panel.ok && panel.local_clarification" class="sub">中枢直接追问，未调用回答模型</div>
          <div v-else-if="panel.ok" class="sub">
            {{ panel.model }} · {{ panel.tokens == null ? '用量未返回' : panel.tokens + ' Token' }}
            · {{ panel.cost_usd == null ? '费用未返回' : panel.cost_usd + ' USD' }}
          </div>
        </header>
        <template v-if="panel.ok">
          <div class="answer">{{ panel.text }}</div>
          <footer>
            <div v-if="panel.accepted != null && !panel.local_clarification" class="facts">
              <span>摘录核对通过 {{ panel.accepted }} 项</span>
              <span v-if="panel.rejected" class="warning">已拦下 {{ panel.rejected }} 项</span>
            </div>
            <div v-if="panel.invalid?.length" class="warning">无效编号 {{ panel.invalid.join('、') }}</div>
            <div v-if="!panel.cited?.length" class="sub">未引用本轮资料</div>
            <button v-for="id in panel.cited" :key="id" type="button" class="source" @click="toggle(id)">
              [{{ id }}] {{ hitTitle(id) }}
            </button>
          </footer>
        </template>
        <p v-else class="warning failed">这次未取得回答，请核对模型配置或稍后重试。</p>
      </article>
    </div>
    <div v-if="result.scoped.hits.length" class="evidence">
      <b>本轮资料</b>
      <button v-for="hit in result.scoped.hits" :key="hit.seq" type="button" :aria-expanded="expanded === hit.seq"
        :class="{ chosen: expanded === hit.seq }" @click="toggle(hit.seq)">[{{ hit.seq }}] {{ hitTitle(hit.seq) }}</button>
      <div v-if="selectedHit" class="quote">
        <b>[{{ selectedHit.seq }}] {{ hitTitle(selectedHit.seq) }}</b>
        <div>{{ selectedHit.snippet }}</div>
        <span class="sub">文档 #{{ selectedHit.doc_id }} · 片段预览</span>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { answerPolicies, scopeModes, type AnswerComparison } from '../knowledge-scopes';
import { comparisonNotice } from '../knowledge-retrieval';
import HelpTip from './HelpTip.vue';

const props = defineProps<{ result: AnswerComparison }>();
const expanded = ref<number>();
const selectedHit = computed(() => expanded.value ? props.result.scoped.hits[expanded.value - 1] : undefined);
function toggle(id: number) { expanded.value = expanded.value === id ? undefined : id; }
function hitTitle(id: number) {
  const hit = props.result.scoped.hits[id - 1];
  return [hit?.source_label, hit?.title].filter(Boolean).join(' · ');
}
</script>

<style scoped>
.answers { display: grid; gap: 14px; min-width: 0; font-size: 13px; color: var(--el-text-color-regular); overflow-wrap: anywhere; }
.facts, .title, .evidence { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; line-height: 1.6; }
.columns { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
article { display: flex; flex-direction: column; border: 1px solid var(--el-border-color); border-top: 2px solid var(--el-border-color); }
article.active { border-top-color: var(--el-color-primary); }
header, footer, .answer, .failed { padding: 13px 16px; }
header { background: var(--el-fill-color-light); border-bottom: 1px solid var(--el-border-color-lighter); }
.title { color: var(--el-text-color-primary); margin-bottom: 5px; }
.title b { font-size: 15px; }
.title > span:last-child { margin-left: auto; font-variant-numeric: tabular-nums; }
.flag, .chosen { color: var(--el-color-primary); font-weight: 600; }
.sub { color: var(--el-text-color-secondary); font-size: 12px; line-height: 1.6; }
.answer, .quote { white-space: pre-wrap; line-height: 1.75; font-size: 14px; }
.answer { flex: 1; max-height: clamp(240px, 36vh, 470px); overflow: auto; }
footer { border-top: 1px solid var(--el-border-color-lighter); display: grid; gap: 6px; }
button { font: inherit; color: inherit; text-align: left; border: 0; padding: 2px 0; background: none; cursor: pointer; overflow-wrap: anywhere; }
.source, button:hover, button:focus-visible { color: var(--el-color-primary); }
.quote { width: 100%; background: var(--el-fill-color-light); padding: 12px 16px; }
.warning { color: var(--el-color-warning); margin: 0; }
@media (max-width: 840px) { .columns { grid-template-columns: 1fr; } }
</style>
