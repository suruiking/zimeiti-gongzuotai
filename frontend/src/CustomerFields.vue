<script setup lang="ts">
import { customerSourcePlatforms, stages, type CustomerDetails } from './customerTypes'

const fields = defineModel<CustomerDetails>({ required: true })
defineProps<{ lockPlatform?: boolean; lockAccount?: boolean; compact?: boolean }>()
</script>

<template>
  <div class="profile-fields" :class="{ compact }">
    <label>客户名称 <span aria-hidden="true">*</span><input v-model="fields.name" required maxlength="200" autocomplete="off" placeholder="姓名或称呼" /></label>
    <label>手机号 / 联系电话<input v-model="fields.profile.phone" type="tel" maxlength="80" autocomplete="off" placeholder="可填写国家区号" /></label>
    <label>微信号<input v-model="fields.profile.wechat" maxlength="100" autocomplete="off" /></label>
    <label>邮箱<input v-model="fields.profile.email" type="email" maxlength="254" autocomplete="off" /></label>
    <label>公司名称<input v-model="fields.profile.company" maxlength="200" /></label>
    <label>国家 / 地区<input v-model="fields.profile.country" maxlength="100" /></label>
    <label>公司网站<input v-model="fields.profile.website" maxlength="500" placeholder="例如 example.com" /></label>
    <label>跟进阶段<select v-model="fields.stage"><option v-for="(label, key) in stages" :key="key" :value="key">{{ label }}</option></select></label>
    <label>来源平台<select v-model="fields.profile.source_platform" :disabled="lockPlatform">
      <option value="">未记录</option><option v-for="(label, key) in customerSourcePlatforms" :key="key" :value="key">{{ label }}</option>
    </select></label>
    <label>来源账号<input v-model="fields.profile.source_account" maxlength="128" :readonly="lockAccount" /></label>
    <label>负责人<input v-model="fields.profile.owner" maxlength="100" placeholder="未分配" /></label>
    <label>感兴趣的设备<input v-model="fields.equipment" maxlength="200" /></label>
    <label>来源说明<input v-model="fields.profile.source_note" maxlength="300" /></label>
    <label>客户标签<input v-model="fields.profile.tags" maxlength="300" placeholder="多个标签用逗号分隔" /></label>
    <label class="wide">其他联系方式<input v-model="fields.contact" maxlength="200" /></label>
    <details class="wide" :open="Boolean(fields.profile.ad_account || fields.profile.ad_lead_id)">
      <summary>广告来源</summary>
      <div class="profile-fields">
        <label>广告账户<input v-model="fields.profile.ad_account" maxlength="160" /></label>
        <label>原始广告线索 ID<input v-model="fields.profile.ad_lead_id" maxlength="160" /></label>
      </div>
    </details>
  </div>
</template>

<style scoped>
.profile-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 14px; }
label { display: block; min-width: 0; color: #45607d; font-size: 13px; }
label span { color: #a33037; }
input, select { display: block; width: 100%; min-height: 37px; margin-top: 5px; padding: 6px 9px; border: 1px solid #d5e2f3; border-radius: 6px; background: #fff; color: #172f4b; }
input[readonly], select:disabled { background: #f4f7fc; color: #526d8b; opacity: 1; }
.wide { grid-column: 1 / -1; }
details { border-top: 1px solid #e1eaf6; padding-top: 10px; color: #45607d; }
summary { cursor: pointer; }
details .profile-fields { margin-top: 10px; }
@media (max-width: 550px) { .profile-fields:not(.compact) { grid-template-columns: minmax(0, 1fr); } }
</style>
