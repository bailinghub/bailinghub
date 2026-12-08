<template>
  <section aria-label="模型凭据">
    <div class="credentials-heading">
      <h3>模型凭据 <UsageHelp title="业务账户的模型凭据">
        <p>可信业务后端可以按来源授权签发短票或模型 Key。轮换模型 Key 由业务后端发起。凭据编号保持不变，新密钥立即替换旧密钥。</p>
        <p>在“身份来源”的“账户授权”中设置允许签发的凭据和模型服务。此处显示凭据编号及状态，明文只在签发时交付给业务后端。</p>
        <p>操作者引用由业务系统提供。未限定单个模型的凭据仍受来源、账户和套餐的模型范围约束。</p>
      </UsageHelp></h3>
      <div class="controls">
        <el-select v-model="kind" aria-label="凭据类型" style="width: 128px" @change="refresh">
          <el-option label="全部类型" value="all" />
          <el-option label="模型 Key" value="key" />
          <el-option label="短票" value="ticket" />
        </el-select>
        <el-button :loading="loading" @click="refresh">刷新凭据</el-button>
      </div>
    </div>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <el-table :data="rows" row-key="id" v-loading="loading" empty-text="暂无此类凭据">
      <el-table-column label="类型 / 凭据编号" min-width="210">
        <template #default="{ row }">
          <b>{{ row.kind === 'key' ? '模型 Key' : '短票' }}</b>
          <div class="identifier">{{ row.id }}</div>
        </template>
      </el-table-column>
      <el-table-column label="限定模型服务" min-width="140">
        <template #default="{ row }">{{ row.service_id || '未限定单个模型' }}</template>
      </el-table-column>
      <el-table-column label="操作者引用" min-width="130">
        <template #default="{ row }">{{ row.actor_ref || '—' }}</template>
      </el-table-column>
      <el-table-column label="状态" width="90">
        <template #default="{ row }"><el-tag :type="row.state === 'active' ? 'success' : 'info'">{{ stateLabel[row.state as CredentialState] }}</el-tag></template>
      </el-table-column>
      <el-table-column label="到期时间" min-width="165">
        <template #default="{ row }">{{ new Date(row.expires_at).toLocaleString('zh-CN', { hour12: false }) }}</template>
      </el-table-column>
      <el-table-column v-if="canRevoke" label="操作" align="right" width="72">
        <template #default="{ row }"><el-button link type="danger" :disabled="busy || loading || row.state === 'revoked'" @click="emit('revoke', row)">撤销</el-button></template>
      </el-table-column>
    </el-table>
    <el-button v-if="cursor" class="load-more" :loading="loading" @click="load(true)">加载更多凭据</el-button>
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api } from '../request';
import UsageHelp from './UsageHelp.vue';

type CredentialState = 'active' | 'expired' | 'revoked' | 'invalidated';
interface Credential {
  id: string;
  kind: 'key' | 'ticket';
  state: CredentialState;
  actor_ref?: string;
  service_id?: string;
  expires_at: number;
  revision: number;
}
const props = defineProps<{ accountId: string; canRevoke: boolean; busy: boolean }>();
const emit = defineEmits<{ revoke: [credential: Credential] }>();
const stateLabel: Record<CredentialState, string> = { active: '有效', expired: '已过期', revoked: '已撤销', invalidated: '已失效' };
const kind = ref<'all' | 'key' | 'ticket'>('all');
const rows = ref<Credential[]>([]);
const cursor = ref<string | null>(null);
const loading = ref(false);
const error = ref('');
let generation = 0;

async function load(more: boolean) {
  if (more && (!cursor.value || loading.value)) return;
  const current = ++generation;
  const query = new URLSearchParams({ limit: '30' });
  if (kind.value !== 'all') query.set('kind', kind.value);
  if (more) query.set('cursor', cursor.value!);
  else { rows.value = []; cursor.value = null; }
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ items: Credential[]; nextCursor: string | null }>(
      '/admin/api/usage/accounts/' + encodeURIComponent(props.accountId) + '/model-credentials?' + query,
    );
    if (current !== generation) return;
    rows.value = more ? [...rows.value, ...result.items] : result.items;
    cursor.value = result.nextCursor;
  } catch (e) {
    if (current === generation) error.value = '读取模型凭据失败，请刷新重试。' + (e instanceof Error ? ' ' + e.message : '');
  } finally {
    if (current === generation) loading.value = false;
  }
}
const refresh = () => load(false);
defineExpose({ refresh });
onMounted(refresh);
</script>

<style scoped>
.credentials-heading, .controls { display: flex; align-items: center; gap: 10px; }
.credentials-heading { justify-content: space-between; flex-wrap: wrap; margin: 12px 0; }
h3 { display: flex; align-items: center; gap: 6px; margin: 0; }
.identifier { font-family: monospace; color: var(--el-text-color-secondary); overflow-wrap: anywhere; }
.load-more { margin-top: 12px; }
</style>
