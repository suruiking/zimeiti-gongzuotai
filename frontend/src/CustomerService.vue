<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import RagflowKnowledge from './RagflowKnowledge.vue'

type Account = { id: string; name: string; external_id: string }
type Profile = { account_id: string; external_id: string; name: string; enabled: boolean; auto_greeting: boolean; auto_reception: boolean; needs_rebind: boolean }
type Article = { id: string; title: string; keywords: string; content: string }
type Settings = { profiles: Profile[]; accounts: Account[]; active_account_id: string | null; model: string; model_configured: boolean; articles: Article[] }

const props = defineProps<{ api: <T>(route: string, init?: RequestInit) => Promise<T> }>()
const emit = defineEmits<{ 'configure-ai': []; 'open-accounts': [] }>()
const settings = ref<Settings>()
const tab = ref<'profiles' | 'articles'>('profiles')
const loading = ref(true)
const saving = ref(false)
const notice = ref('')
const pageError = ref('')
const formError = ref('')
const profileDialog = ref<HTMLDialogElement>()
const articleDialog = ref<HTMLDialogElement>()
const editingProfile = ref(false)
const profile = ref({ account_id: '', name: '', enabled: true, auto_greeting: false, auto_reception: false })
const article = ref<Article>({ id: 'new', title: '', keywords: '', content: '' })
const removeArticle = ref(false)

const availableAccounts = computed(() => settings.value?.accounts.filter(account =>
  account.id === profile.value.account_id || !settings.value?.profiles.some(item => item.account_id === account.id)) ?? [])
const unusedAccounts = computed(() => settings.value?.accounts.filter(account =>
  !settings.value?.profiles.some(item => item.account_id === account.id)) ?? [])
const hasStarterGuides = computed(() => ['guide-tape-edge', 'guide-shuttleless'].every(
  id => settings.value?.articles.some(item => item.id === id),
))
const accountName = (id: string) => settings.value?.accounts.find(account => account.id === id)?.name ?? '抖音账号'

async function refresh() {
  loading.value = true
  pageError.value = ''
  try {
    settings.value = await props.api<Settings>('/customer-service')
  } catch (error) {
    pageError.value = error instanceof Error ? error.message : '读取智能客服配置失败。'
  } finally {
    loading.value = false
  }
}
onMounted(refresh)

function openProfile(item?: Profile) {
  const active = settings.value?.active_account_id
  editingProfile.value = Boolean(item)
  formError.value = ''
  profile.value = item ? { account_id: item.account_id, name: item.name, enabled: item.enabled, auto_greeting: item.auto_greeting, auto_reception: item.auto_reception }
    : { account_id: unusedAccounts.value.find(account => account.id === active)?.id ?? unusedAccounts.value[0]?.id ?? '',
        name: '设备销售客服', enabled: true, auto_greeting: false, auto_reception: false }
  profileDialog.value?.showModal()
}

function openArticle(item?: Article) {
  formError.value = ''
  removeArticle.value = false
  article.value = item ? { ...item } : { id: 'new', title: '', keywords: '', content: '' }
  articleDialog.value?.showModal()
}

async function save(route: string, method: string, body?: object, dialog?: HTMLDialogElement) {
  if (saving.value) return
  saving.value = true
  formError.value = ''
  pageError.value = ''
  notice.value = ''
  try {
    await props.api(route, { method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    dialog?.close()
    notice.value = method === 'DELETE' ? '资料已移除。' : '已保存。'
    await refresh()
  } catch (error) {
    const message = error instanceof Error ? error.message : '操作失败，请重试。'
    if (dialog) formError.value = message
    else pageError.value = message
  } finally {
    saving.value = false
  }
}

function saveProfile() {
  const { account_id, ...input } = profile.value
  return save('/customer-service/profiles/' + encodeURIComponent(account_id), 'PUT', input, profileDialog.value)
}

function saveArticle() {
  const { id, ...input } = article.value
  return save('/customer-service/article/' + encodeURIComponent(id),
    removeArticle.value ? 'DELETE' : 'PUT', removeArticle.value ? undefined : input, articleDialog.value)
}
</script>

<template>
  <section class="support">
    <div class="support-toolbar">
      <div class="support-tabs" aria-label="智能客服设置">
        <button type="button" :aria-pressed="tab === 'profiles'" @click="tab = 'profiles'">客服配置</button>
        <button type="button" :aria-pressed="tab === 'articles'" @click="tab = 'articles'">企业知识库</button>
      </div>
      <div class="support-tools">
        <button v-if="tab === 'profiles'" class="support-primary" :disabled="loading || !unusedAccounts.length" @click="openProfile()">＋ 新建客服</button>
        <button v-else class="support-primary" :disabled="loading" @click="openArticle()">＋ 添加资料</button>
      </div>
    </div>

    <p v-if="pageError" class="support-feedback" role="alert">{{ pageError }} <button class="support-link" @click="refresh">重试</button></p>
    <p v-else-if="notice" class="support-feedback" role="status">{{ notice }}</p>
    <p v-if="loading && !settings" class="support-empty">正在加载智能客服…</p>
    <template v-if="settings">
      <div v-if="tab === 'profiles'" class="support-panel">
        <div class="support-model">
          <span>DeepSeek <strong>{{ settings.model }}</strong></span>
          <span class="support-status" :class="{ ready: settings.model_configured }">{{ settings.model_configured ? '已配置' : '待绑定 API Key' }}</span>
          <button class="support-link" @click="emit('configure-ai')">AI 设置</button>
        </div>
        <div class="support-table-wrap">
          <table role="table" class="compact-table" aria-label="客服配置">
            <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">客服名称</th><th role="columnheader" scope="col">关联抖音账号</th><th role="columnheader" scope="col">会话模式</th><th role="columnheader" scope="col">状态</th><th role="columnheader" scope="col">操作</th></tr></thead>
            <tbody role="rowgroup">
              <tr role="row" v-for="item in settings.profiles" :key="item.account_id">
                <td role="cell" class="compact-primary"><strong>{{ item.name }}</strong></td>
                <td role="cell" data-label="关联抖音账号">{{ accountName(item.account_id) }}<small>抖音号 {{ item.external_id }}</small></td>
                <td role="cell" data-label="会话模式">{{ item.enabled && !item.needs_rebind && item.auto_reception ? '自动接待' : item.enabled && item.auto_greeting && !item.needs_rebind ? '问候自动回复' : '拟稿 · 人工发送' }}</td>
                <td role="cell" data-label="状态"><span class="support-status" :class="{ ready: item.enabled && !item.needs_rebind }">{{ item.needs_rebind ? '待重新绑定' : item.enabled ? '已启用' : '已停用' }}</span></td>
                <td role="cell" class="compact-actions"><button class="support-link" @click="openProfile(item)">编辑</button></td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="!settings.profiles.length" class="support-empty">
          <strong>{{ settings.accounts.length ? '新建一个设备销售客服' : '先登记抖音账号' }}</strong>
          <p>{{ settings.accounts.length ? '绑定账号后，就能在抖音私信里生成回复建议。' : '账号管理页登记抖音号后，可以将它绑定到客服。' }}</p>
          <button v-if="!settings.accounts.length" class="support-link" @click="emit('open-accounts')">打开账号管理</button>
        </div>
      </div>

      <div v-else class="support-panel">
        <RagflowKnowledge :api="api" />
        <div class="support-model knowledge-description">
          <p>保存已核实的产品资料和常见问答，生成回复时会匹配相关条目。</p>
          <button v-if="!hasStarterGuides" class="support-link" :disabled="saving" @click="save('/customer-service/starter-guides', 'POST')">添加接待示例</button>
        </div>
        <div v-if="!settings.articles.length" class="support-empty">添加产品资料或接待示例，供客服起草回复时参考。</div>
        <ul v-else class="support-articles">
          <li v-for="item in settings.articles" :key="item.id">
            <div><strong>{{ item.title }}</strong><small v-if="item.keywords">{{ item.keywords }}</small><p>{{ item.content }}</p></div>
            <button class="support-link" :aria-label="'编辑' + item.title" @click="openArticle(item)">编辑</button>
          </li>
        </ul>
      </div>
    </template>

    <dialog ref="profileDialog" aria-labelledby="support-profile-title" @cancel.prevent="!saving && profileDialog?.close()">
      <form @submit.prevent="saveProfile">
        <h2 id="support-profile-title">{{ editingProfile ? '编辑客服' : '新建客服' }}</h2>
        <label class="field">客服名称<input v-model="profile.name" required maxlength="60"></label>
        <label class="field">关联抖音账号<select v-model="profile.account_id" :disabled="editingProfile" required>
          <option v-for="account in availableAccounts" :value="account.id" :key="account.id">{{ account.name }} · {{ account.external_id }}</option>
        </select></label>
        <label class="support-check"><input v-model="profile.enabled" type="checkbox">启用 AI 回复建议</label>
        <label class="support-check"><input v-model="profile.auto_reception" type="checkbox" :disabled="!profile.enabled" @change="profile.auto_reception && (profile.auto_greeting = false)">自动接待</label>
        <p v-if="profile.auto_reception" class="support-feedback">消息中心连接期间，自动接待新私信。型号不清时会先询问。同问参数和价格时，AI 可先答已核实的参数，报价交给客服。</p>
        <label class="support-check"><input v-model="profile.auto_greeting" type="checkbox" :disabled="!profile.enabled || profile.auto_reception">仅自动回复问候</label>
        <p v-if="profile.auto_greeting" class="support-feedback">仅回复消息中心当前打开的抖音会话中新收到的纯问候，由 AI 结合近期对话生成回复。</p>
        <p v-if="formError" class="field-error" role="alert">{{ formError }}</p>
        <div class="dialog-actions"><button type="button" class="secondary" :disabled="saving" @click="profileDialog?.close()">取消</button><button class="support-primary" :disabled="saving || !profile.account_id">{{ saving ? '正在保存…' : '保存客服' }}</button></div>
      </form>
    </dialog>

    <dialog ref="articleDialog" aria-labelledby="support-article-title" @cancel.prevent="!saving && articleDialog?.close()">
      <form @submit.prevent="saveArticle">
        <h2 id="support-article-title">{{ article.id === 'new' ? '添加资料' : '编辑资料' }}</h2>
        <template v-if="!removeArticle">
          <label class="field">资料标题<input v-model="article.title" required maxlength="100"></label>
          <label class="field">产品关键词<input v-model="article.keywords" maxlength="200" placeholder="可填写产品别名，方便匹配"></label>
          <label class="field">内容<textarea v-model="article.content" rows="7" required maxlength="3000" placeholder="粘贴已核实的参数或常见问答"></textarea></label>
        </template>
        <p v-else class="support-feedback">移除「{{ article.title }}」后，生成回复时将不再使用这条资料。</p>
        <p v-if="formError" class="field-error" role="alert">{{ formError }}</p>
        <div class="dialog-actions">
          <button v-if="article.id !== 'new' && !removeArticle" class="support-link support-remove" type="button" :disabled="saving" @click="removeArticle = true">移除资料</button>
          <button class="secondary" type="button" :disabled="saving" @click="removeArticle ? removeArticle = false : articleDialog?.close()">取消</button>
          <button :class="removeArticle ? 'danger-primary' : 'support-primary'" :disabled="saving">{{ removeArticle ? '确认移除' : '保存资料' }}</button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.support { color: #263d60; }
.support-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid #dce6f3; margin-bottom: 16px; }
.support-tabs { display: flex; align-self: stretch; gap: 18px; }
.support-tabs button { border: 0; border-bottom: 2px solid transparent; color: #526782; padding: 12px 6px; background: transparent; font-size: 13px; }
.support-tabs button[aria-pressed="true"] { color: #215bc6; border-bottom-color: #2864d9; font-weight: 650; }
.support-tools { margin-bottom: 8px; }
.support-primary { border: 1px solid transparent; background: #2864d9; color: #fff; padding: 8px 12px; border-radius: 6px; white-space: nowrap; font-size: 13px; }
.support-primary:hover { background: #1f53b9; }
.support-link { border: 0; padding: 4px 0; color: #215bc6; background: transparent; font-size: 13px; }
.support-link:hover { text-decoration: underline; text-underline-offset: 3px; }
.support-panel { background: #fff; border: 1px solid #e0e8f3; border-radius: 9px; overflow: hidden; }
.support-model { display: flex; align-items: center; flex-wrap: wrap; gap: 10px 14px; padding: 14px 17px; font-size: 13px; border-bottom: 1px solid #e6ecf5; }
.support-model > button { margin-left: auto; }
.support-status { border-radius: 5px; padding: 3px 7px; font-size: 12px; color: #576d88; background: #edf3fa; white-space: nowrap; }
.support-status.ready { background: #eaf5f0; color: #1d6652; }
.support-table-wrap { overflow-x: auto; }
.support table { border-collapse: collapse; width: 100%; min-width: 540px; text-align: left; font-size: 13px; }
.support th, .support td { padding: 13px 17px; border-bottom: 1px solid #e6ecf5; }
.support th { background: #f6f9fd; color: #526782; font-weight: 550; }
.support td small { display: block; color: #5b708d; margin-top: 4px; }
.support-empty { padding: 50px 16px; color: #536983; text-align: center; font-size: 13px; line-height: 1.7; }
.support-empty strong { color: #263d60; font-size: 15px; }
.support-empty p { margin: 6px 0; }
.support-feedback { padding: 11px 13px; margin: 0 0 12px; border-radius: 6px; background: #eaf2ff; font-size: 13px; }
.support-feedback[role="alert"] { background: #fff3ed; color: #852a1f; }
.support-articles { list-style: none; margin: 0; padding: 0; }
.support-articles li { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; padding: 16px 17px; }
.support-articles li + li { border-top: 1px solid #e6ecf5; }
.support-articles strong { font-size: 14px; overflow-wrap: anywhere; }
.support-articles small { display: block; color: #526782; margin: 6px 0; }
.support-articles p { color: #435a78; max-width: 74ch; font-size: 13px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
.support-articles button { flex-shrink: 0; }
.support-check { display: flex; align-items: center; gap: 8px; margin-top: 16px; font-size: 13px; }
.support-remove { color: #9a3a32; margin-right: auto; }
.support dialog form > .support-feedback { margin-top: 12px; }
@media (max-width: 560px) {
  .support-tabs { gap: 8px; }
  .support th, .support td { padding-inline: 12px; }
}
</style>
