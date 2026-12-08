<template>
  <el-drawer :model-value="true" title="组织模型访问" size="min(520px,100vw)" @close="$emit('close')" :close-on-click-modal="!busy" :close-on-press-escape="!busy" :show-close="!busy">
    <el-form label-position="top" :disabled="busy">
      <el-form-item label="身份来源">{{ issuer.label }}</el-form-item>
      <el-form-item label="组织账户">
        <el-select v-model="account" filterable placeholder="选择来源已获准使用的组织账户">
          <el-option v-for="id in accountIds" :key="id" :value="id" :label="accounts.find(a => a.id === id)?.label || id" />
        </el-select>
      </el-form-item>
      <el-form-item label="接入服务">
        <el-select v-model="service" filterable placeholder="选择来源的接入服务">
          <el-option v-for="id in issuer.serviceIds" :key="id" :value="id" :label="services.find(s => s.id === id)?.label || id" />
        </el-select>
      </el-form-item>
      <el-alert v-if="error" :title="error" type="error" :closable="false" />
      <el-button v-if="path" link :loading="loading" @click="load">刷新状态</el-button>
      <template v-if="grant && keyInfo">
        <el-form-item>
          <template #label>组织系统调用 <UsageHelp title="授权范围"><p>授权此来源通过所选服务使用该组织的对话模型套餐。短票换取另需来源具备“组织系统使用模型”权限。撤销授权后，新请求停止，已派发的费用仍归原账户。</p></UsageHelp></template>
          {{ grant.enabled ? '已授权' : '未授权' }}
          <el-button link :disabled="!canWrite" @click="write(grant.enabled ? 'disable' : 'enable')">{{ grant.enabled ? '撤销授权' : '授权' }}</el-button>
        </el-form-item>
        <el-form-item>
          <template #label>组织模型 Key <UsageHelp title="组织模型 Key"><p>可信调用方可直接用此 Key 列出模型、发消息和查询本主体的原请求。共享同一 Key 的调用按组织系统记录。轮换立即替换旧 Key，密钥只在成功签发或轮换时显示一次。</p></UsageHelp></template>
          <span>{{ keyStates[keyInfo.state] }}<template v-if="keyInfo.expires_at"> · 到期 {{ new Date(keyInfo.expires_at).toLocaleString() }}</template></span>
        </el-form-item>
        <div class="model-key-actions" v-if="canWrite">
          <el-button v-if="grant.enabled" type="primary" :disabled="issuer.state !== 'active'" @click="write(hasKey ? 'rotate' : 'issue')">{{ hasKey ? '轮换 Key' : '签发 Key' }}</el-button>
          <el-button v-if="hasKey" @click="write('revoke')">撤销 Key</el-button>
        </div>
        <el-form-item v-if="secret" label="本次签发的 Key，请立即保存">
          <el-input :model-value="secret.credential" readonly type="password" show-password autocomplete="off" spellcheck="false" />
          <el-button link @click="copy">复制 Key</el-button>
        </el-form-item>
      </template>
    </el-form>
  </el-drawer>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { ElMessage } from 'element-plus/es/components/message/index';
import { ElMessageBox } from 'element-plus/es/components/message-box/index';
import { api, ApiError } from '../request';
import UsageHelp from './UsageHelp.vue';

const props = defineProps<{
  issuer: { id: string; label: string; state: string; serviceIds: string[]; accountIds: string[] };
  accounts: { id: string; label: string; kind: string }[];
  services: { id: string; label: string }[];
  canWrite: boolean;
}>();
defineEmits<{close: []}>();
type Grant = { enabled: boolean; revision: number };
type KeyInfo = { key_id: string|null; state: 'absent'|'issued'|'expired'|'revoked'|'invalidated'; expires_at: number|null; revision: number };
type Action = 'enable'|'disable'|'issue'|'rotate'|'revoke';
const keyStates = { absent:'尚未签发', issued:'已签发', expired:'已到期', revoked:'已撤销', invalidated:'授权变更，需轮换' };
const accountIds = computed(() => props.issuer.accountIds.filter(id => !props.accounts.some(a => a.id===id && a.kind==='personal')));
const account = ref(''), service = ref(''), error = ref('');
const secret = ref<{credential:string; keyId:string; revision:number} | null>(null);
const loading = ref(false), busy = ref(false), grant = ref<Grant|null>(null), keyInfo = ref<KeyInfo|null>(null);
const hasKey = computed(() => keyInfo.value && !['revoked','absent'].includes(keyInfo.value.state));
const path = computed(() => account.value && service.value ? '/admin/api/usage/issuers/' + encodeURIComponent(props.issuer.id)
  + '/organization-service-grants/' + encodeURIComponent(account.value) + '/' + encodeURIComponent(service.value) : '');
let generation = 0;
let mounted = true;
let retry: { path:string; action:Action; revision:number; requestKey:string } | null = null;
onBeforeUnmount(() => { mounted = false; ++generation; secret.value = null; });
async function load() {
  const version = ++generation, target = path.value;
  grant.value = null; keyInfo.value = null; error.value = ''; loading.value = !!target;
  if (!target) return false;
  try {
    const [g,k] = await Promise.all([api<Grant>(target, {cache:'no-store'}), api<KeyInfo>(target+'/model-key', {cache:'no-store'})]);
    if (version !== generation) return false;
    if (!g.enabled || k.state !== 'issued' || secret.value?.keyId !== k.key_id || secret.value?.revision !== k.revision) secret.value = null;
    grant.value = g; keyInfo.value = k;
    return true;
  } catch(e) {
    if (version === generation) error.value = (e as Error).message;
    return false;
  } finally { if (version === generation) loading.value = false; }
}
watch(path, () => { secret.value = null; retry = null; void load(); }, {flush:'sync'});
async function write(action: Action) {
  if (!grant.value || !keyInfo.value || busy.value || !props.canWrite) return;
  const isGrant = action === 'enable' || action === 'disable';
  const issuing = action === 'issue' || action === 'rotate';
  const rev = isGrant ? grant.value.revision : keyInfo.value.revision;
  const scope = path.value;
  const target = scope + (isGrant ? '' : '/model-key');
  const current = () => mounted && scope === path.value;
  busy.value = true;
  try {
    if (['rotate','disable','revoke'].includes(action)) {
      const message = action === 'disable' ? '撤销后，此授权下的凭据将停止接受新请求。' : '已有调用方使用的旧 Key 将立即失效。';
      await ElMessageBox.confirm(message, '确认变更', {confirmButtonText:'确认', cancelButtonText:'取消'});
    }
    if (!current()) return;
    if (!retry || retry.path !== target || retry.action !== action || retry.revision !== rev) {
      retry = {path:target, action, revision:rev, requestKey:crypto.randomUUID()};
    }
    const body = {request_key:retry.requestKey, expected_revision:rev, ...(isGrant ? {enabled:action==='enable'} : {action})};
    const result = await api<KeyInfo & {credential?:string|null; replayed?:boolean}>(target, {method:'PUT', body:JSON.stringify(body)});
    if (!current()) return;
    retry = null;
    secret.value = result.credential && result.key_id ? {credential:result.credential, keyId:result.key_id, revision:result.revision} : null;
    await load();
    if (current() && issuing && result.replayed && !result.credential) {
      error.value = '原操作已受理，密钥明文不会再次返回。若尚未保存，请轮换 Key。';
    }
  } catch(e) {
    if (e === 'cancel' || e === 'close' || !current()) return;
    const rejected = e instanceof ApiError && e.status < 500;
    if (rejected) retry = null;
    secret.value = null;
    const refreshed = await load();
    if (!current()) return;
    if (rejected) error.value = (e as Error).message;
    else if (!refreshed) error.value = '未收到变更回执，也未能读取当前状态。请先刷新状态。';
    else if (issuing && keyInfo.value?.state === 'issued' && keyInfo.value.revision > rev) {
      error.value = '当前 Key 已签发，本页未收到密钥明文。若尚未保存，请轮换 Key。';
    } else error.value = '未收到变更回执，已重新读取当前状态。再次执行同一操作将核对原请求。';
  } finally { busy.value = false; }
}
async function copy() {
  if (!secret.value) return;
  try { await navigator.clipboard.writeText(secret.value.credential); ElMessage.success('已复制'); }
  catch { error.value='请显示 Key 后手动复制。'; }
}
</script>
<style scoped>.model-key-actions { display:flex; gap:8px; margin-bottom:20px; }</style>
