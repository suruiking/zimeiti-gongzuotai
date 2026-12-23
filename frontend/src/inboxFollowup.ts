import { reactive } from 'vue'

type Message = { id?: string; direction?: string; text: string }
export type SendCheck = { key: string; text: string; ids: Set<string>; anchor?: string }

export function useInboxFollowup() {
  const needsReply = reactive(new Set<string>())
  const awaiting = reactive(new Map<string, SendCheck>())
  const key = (account?: string, conversation?: string | null) =>
    account && conversation ? JSON.stringify([account, conversation]) : ''

  function begin(scope: string, text: string, messages: Message[] = []): SendCheck {
    return {
      key: scope,
      text: text.trim(),
      ids: new Set(messages.flatMap(message => message.id ? [message.id] : [])),
      anchor: messages.at(-1)?.id,
    }
  }

  function observe<T extends Message>(scope: string, messages: T[], confirmed: (message: T) => boolean) {
    if (!scope) return
    const latest = [...messages].reverse().find(message => message.id && (
      message.direction === 'inbound' || (message.direction === 'outbound' && confirmed(message))))
    if (latest?.direction === 'inbound') needsReply.add(scope)
    else if (latest?.direction === 'outbound') needsReply.delete(scope)

    const check = awaiting.get(scope)
    // Require the previous end of the same thread to still be visible.
    if (!check?.anchor) return
    const anchor = messages.findIndex(message => message.id === check.anchor)
    if (anchor < 0) return
    const matches = messages.slice(anchor + 1).filter(message => message.id &&
      !check.ids.has(message.id) && message.direction === 'outbound' &&
      confirmed(message) && message.text.trim() === check.text)
    if (matches.length === 1) {
      awaiting.delete(scope)
      return check
    }
  }

  function uncertain(check?: SendCheck) {
    if (check?.key) awaiting.set(check.key, check)
  }

  return { key, needsReply, awaiting, begin, observe, uncertain }
}
