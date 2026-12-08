<template>
  <el-dialog v-model="open" title="业务账户授权" width="min(640px, 94vw)" :close-on-click-modal="false" :before-close="close">
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <el-form v-if="policy" label-position="top" :disabled="saving || !canWrite">
      <el-form-item label="接入来源">{{ policy.issuer_id }}</el-form-item>
      <el-form-item label="允许的操作">
        <el-checkbox-group v-model="selected">
          <el-checkbox v-for="item in managedPermissions" :key="item.value" :value="item.value">{{ item.label }}</el-checkbox>
        </el-checkbox-group>
      </el-form-item>
      <el-form-item>
        <template #label>准发套餐 <UsageHelp title="准发套餐范围"><p>业务账户只能开通或更换为选中的模板。首次保存会为该来源建立明确的套餐名单，留空时无法发放。</p></UsageHelp></template>
        <el-select v-model="plans" multiple filterable>
          <el-option v-for="p in templates" :key="p.id" :label="p.label" :value="p.id" />
        </el-select>
      </el-form-item>
      <el-form-item>
        <template #label>模型服务 <UsageHelp title="模型服务范围"><p>准发套餐中每项模型服务都须在来源范围内。缩小范围会使旧来源修订的用量凭据失效。</p></UsageHelp></template>
        <el-select v-model="models" multiple filterable>
          <el-option v-for="s in services" :key="s.id" :label="s.label" :value="s.id"/>
        </el-select>
      </el-form-item>
    </el-form>
    <template #footer><el-button @click="close()">关闭</el-button><el-button type="primary" v-if="canWrite" :disabled="!changed" :loading="saving" @click="save">保存</el-button></template>
  </el-dialog>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue';
import { ElCheckboxGroup } from 'element-plus/es/components/checkbox/index';
import { api } from '../request';
import UsageHelp from './UsageHelp.vue';
interface Policy { issuer_id:string; revision:number; issuer_revision:number; permissions:string[]; service_ids:string[]; account_ids:string[]; plan_ids:string[] | null }
interface Option { id:string; label:string }
const props = defineProps<{canWrite:boolean; services:Option[]; permissions:{value:string;label:string}[]}>();
const emit = defineEmits<{ saved:[] }>();
const managedPermissions = computed(() => props.permissions.filter(p => p.value.startsWith('accounts:') || p.value === 'usage:read'));
const base='/admin/api/usage';
const policy=ref<Policy>(), templates=ref<Option[]>([]), selected=ref<string[]>([]), plans=ref<string[]>([]), models=ref<string[]>([]);
const open=ref(false), saving=ref(false), error=ref('');
function sameIds(a:string[], b:string[]) {
  return a.length===b.length && a.every(id=>b.includes(id));
}
const changed=computed(()=>{
  const p=policy.value;
  return p && (!sameIds(p.permissions.filter(id=>managedPermissions.value.some(item=>item.value===id)),selected.value)
    || !sameIds(p.plan_ids ?? [],plans.value) || !sameIds(p.service_ids,models.value));
});
const policyPath=(id:string)=>base+'/issuers/'+encodeURIComponent(id).replaceAll('%3A', ':')+'/billing-policy';
let generation=0;
let lastSave: {payload:string; requestKey:string} | undefined;
function close(done?:()=>void) {
  if (saving.value) return;
  ++generation;
  open.value=false;
  done?.();
}
async function show(issuerId:string) {
  const current=++generation;
  open.value=true; error.value=''; policy.value=undefined; lastSave=undefined;
  try {
    const [p, catalog] = await Promise.all([
      api<Policy>(policyPath(issuerId)),
      api<{items:Option[]}>(base+'/billing/plans'),
    ]);
    if (current!==generation) return;
    policy.value=p; templates.value=catalog.items; plans.value=[...(p.plan_ids ?? [])]; models.value=[...p.service_ids];
    selected.value=p.permissions.filter(id=>managedPermissions.value.some(item=>item.value===id));
  } catch (e) { if (current===generation) error.value=e instanceof Error ? e.message : '读取授权失败'; }
}
async function save() {
  const p=policy.value;
  if (!props.canWrite || !changed.value || !p || saving.value) return;
  saving.value=true; error.value='';
  try {
    const unchanged=p.permissions.filter(id=>!managedPermissions.value.some(item=>item.value===id));
    const input = {expected_revision:p.revision, expected_issuer_revision:p.issuer_revision, permissions:[...unchanged,...selected.value].sort(),
      account_ids:p.account_ids, plan_ids:[...plans.value].sort(), service_ids:[...models.value].sort()};
    const payload = JSON.stringify(input);
    if (lastSave?.payload !== payload) lastSave={payload,requestKey:crypto.randomUUID()};
    const receipt=await api<Policy>(policyPath(p.issuer_id),{
      method:'PUT', body:JSON.stringify({...input,request_key:lastSave.requestKey}),
    });
    if (receipt.revision!==p.revision+1) throw new Error('授权修订不符，请重新打开核对。');
    open.value=false; emit('saved');
  } catch (e) { error.value=(e instanceof Error ? e.message : '未收到保存回执')+'。可重试当前设置，或重新打开核对。'; }
  finally { saving.value=false; }
}
defineExpose({show});
</script>
