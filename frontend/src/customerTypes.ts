export const stages = { new: '新线索', contacted: '已联系', quoted: '已报价', trial: '待试机', won: '已成交', closed: '已关闭' }
export const intents = { unrated: '未评估', low: '低意向', medium: '中意向', high: '高意向' }
export const customerPlatforms = { douyin: '抖音', xiaohongshu: '小红书', wechat: '微信视频号' }
export const customerSourcePlatforms = { manual: '手动录入', ...customerPlatforms, other: '其他渠道' }

export type CustomerChat = {
  kind: 'chat'
  platform: 'douyin' | 'xiaohongshu'
  account: string
  conversation_id: string
  name: string
  avatar?: string
}

export type CustomerInquiry = {
  kind: 'inquiry'
  lead_id: string
  platform: 'douyin' | 'wechat'
  name: string
  commenter: string
  comment: string
  video_url: string
  commenter_profile_url: string | null
  equipment: string
  comment_time: string
}

export type CustomerOrigin = CustomerChat | CustomerInquiry
export type CustomerEntryPoint = CustomerChat | Pick<CustomerInquiry, 'kind' | 'lead_id' | 'name' | 'platform' | 'equipment'>
export type CustomerProfile = {
  phone: string; wechat: string; email: string; company: string; country: string; website: string
  source_platform: keyof typeof customerSourcePlatforms | ''
  source_account: string; owner: string; source_note: string; tags: string; ad_account: string; ad_lead_id: string
}
export type CustomerDetails = {
  name: string
  contact: string
  equipment: string
  intent: keyof typeof intents
  stage: keyof typeof stages
  next_followup_at: string | null
  notes: string
  profile: CustomerProfile
}
export type Customer = CustomerDetails & { id: string; updated_at: string; sources: CustomerOrigin[]; avatar?: string }
export type CustomerApi = <T>(route: string, init?: RequestInit) => Promise<T>

export function blankCustomer(source?: CustomerEntryPoint): CustomerDetails {
  return { name: source?.name ?? '', contact: '', equipment: source?.kind === 'inquiry' ? source.equipment : '',
    intent: 'unrated', stage: 'new', next_followup_at: null, notes: '', profile: {
      phone: '', wechat: '', email: '', company: '', country: '', website: '',
      source_platform: source?.platform ?? 'manual', source_account: source?.kind === 'chat' ? source.account : '',
      owner: '', source_note: '', tags: '', ad_account: '', ad_lead_id: '',
    } }
}

export function customerContact(customer: CustomerDetails) {
  return customer.profile.phone || customer.profile.wechat || customer.profile.email || customer.contact
}

export function customerWrite(method: 'POST' | 'PATCH' | 'PUT', body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}
