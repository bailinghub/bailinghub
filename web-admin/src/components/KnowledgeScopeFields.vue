<template>
  <section ref="container" class="scopes" aria-label="知识范围">
    <div class="heading">
      <span>知识范围 <HelpTip title="按问题选择知识库">
        <p>把产品、部门或主题的名称和别名关联到上方已选的知识库。同一知识库可属于多组。未设分组或未提及任何组时，默认查询全部已选库。</p>
        <p>同一问题涉及多组时合查相关库。多个独立问题可按组分别检索。遇到“甲还是乙”这类范围歧义，先请用户确认。</p>
        <p>例如把“配送”和别名“物流”指向配送手册，提问“物流进度怎么查”就只查该范围的资料。分组只影响检索，不能代替访问权限。</p>
        <p>最多 16 组，每组最多 16 个别名。名称与别名各 1 到 40 字，不区分大小写和全半角。不同组不能共用同一个词。</p>
        <p>引用序号由本次检索分配，候选来源随结果变化。可保存后用「路由试查」核对不同问题的检索范围。</p>
      </HelpTip></span>
      <span v-if="groups" class="count">{{ groups.length ? groups.length + ' / 16 组' : '未分组' }}</span>
      <el-button v-if="groups" type="primary" link :disabled="groups.length >= 16 || !selected.length" @click="add">
        + 添加分组
      </el-button>
    </div>
    <div v-if="!groups" class="warning">
      原知识范围格式不受支持，请先核对原配置。
      <el-popconfirm width="290" title="确认移除原范围？保存后将按全部已选库检索。" @confirm="groups = []">
        <template #reference><el-button type="danger" link>移除无效配置</el-button></template>
      </el-popconfirm>
    </div>
    <template v-else>
      <div v-for="(group, i) in groups" :key="group.id" class="scope-group">
        <div class="heading">
          <b>第 {{ i + 1 }} 组</b>
          <el-popconfirm width="288" :title="groups.length === 1
            ? '移除最后一组？保存后将按全部已选库检索。'
            : '移除此分组？保存后，原名称和别名将不再匹配该组。'" @confirm="remove(i)">
            <template #reference><el-button type="danger" link>移除分组</el-button></template>
          </el-popconfirm>
        </div>
        <div class="fields">
          <el-form-item label="范围名称">
            <el-input v-model="group.label" placeholder="如 配送" :aria-label="'第 ' + (i + 1) + ' 组范围名称'" />
          </el-form-item>
          <el-form-item label="范围内知识库">
            <el-select v-model="group.kb_ids" multiple filterable placeholder="至少选择一个已选库"
              :aria-label="'第 ' + (i + 1) + ' 组知识库'" no-data-text="请先在知识注入中选择库">
              <el-option v-for="choice in options" :key="choice.id" :value="choice.id" :label="choice.text" />
            </el-select>
          </el-form-item>
          <el-form-item label="别名" class="aliases">
            <ElInputTag :model-value="group.aliases" :delimiter="separator" save-on-blur tag-type="info"
              placeholder="可选，输入后按回车或逗号分隔" :aria-label="'第 ' + (i + 1) + ' 组别名'"
              @update:model-value="group.aliases = $event ?? []" />
          </el-form-item>
        </div>
        <div v-if="missing(group).length" class="warning" role="alert">
          已取消选择 {{ missing(group).join('、') }}。请恢复选择或手动调整本组。
        </div>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { ElInputTag } from 'element-plus/es/components/input-tag/index';
import HelpTip from './HelpTip.vue';
import { newScope, type BaseChoice, type ScopeDraft } from '../knowledge-scopes';

const props = defineProps<{ selected: string[]; bases: BaseChoice[] }>();
const groups = defineModel<ScopeDraft[] | null>({ required: true });
const container = ref<HTMLElement>();
const separator = /[,，\r\n]/u;
const options = computed(() => props.selected.map(id => {
  const name = props.bases.find(b => b.kb_id === id)?.name;
  return { id, text: name ? id + '（' + name + '）' : id };
}));
function missing(group: ScopeDraft): string[] {
  return group.kb_ids.filter(id => !props.selected.includes(id));
}
async function add(): Promise<void> {
  if (!groups.value || groups.value.length >= 16 || !props.selected.length) return;
  groups.value.push(newScope());
  await nextTick();
  container.value?.querySelector<HTMLInputElement>('.scope-group:last-child input')?.focus();
}
function remove(i: number): void {
  groups.value?.splice(i, 1);
}
</script>

<style scoped>
.scopes { margin-bottom: 22px; }
.heading { display: flex; align-items: center; gap: 8px; font-size: 13px; line-height: 24px; }
.heading > .el-button { margin-left: auto; }
.count { font-size: 12px; color: var(--el-text-color-secondary); }
.scope-group { margin-top: 8px; border: 1px solid var(--el-border-color); padding: 8px 12px 12px; }
.fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr); gap: 8px 12px; margin-top: 6px; }
.fields :deep(.el-form-item) { margin: 0; min-width: 0; }
.fields :deep(.el-form-item__label) { font-size: 12px; margin-bottom: 4px; }
.aliases { grid-column: 1 / -1; }
.aliases :deep(.el-input-tag) { min-height: 32px; width: 100%; }
.warning { margin-top: 6px; color: var(--el-color-warning); line-height: 1.6; font-size: 12px; overflow-wrap: anywhere; }
@media (max-width: 530px) { .fields { grid-template-columns: 1fr; } }
</style>
