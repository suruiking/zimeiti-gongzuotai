type InquiryOrigin = {
  platform: string
  work_id?: string | null
  video_url: string
  commenter_profile_url: string | null
}

export type InquiryChatTarget = {
  id: string
  commenter: string
  comment: string
  video_url: string
  commenter_profile_url: string | null
}

export function inquiryAccountKey(lead: InquiryOrigin): string | null {
  const work = lead.work_id || lead.video_url
  return work && lead.commenter_profile_url
    ? JSON.stringify([lead.platform, work, lead.commenter_profile_url])
    : null
}

export function groupInquiryComments<T>(items: T[], keyFor: (item: T) => string) {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const key = keyFor(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return [...groups].map(([key, comments]) => ({ key, comments }))
}
