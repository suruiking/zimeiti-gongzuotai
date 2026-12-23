import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { installInboxEvents, inboxRevision, disposeInboxEvents } from './inbox_events.mjs';

export function confirmedSendReceipt(item, target) {
  return item.at >= target.dispatchedAt && item.success &&
    /^[1-9]\d*$/.test(item.id) && item.id !== item.clientId && Boolean(item.clientId) &&
    item.ownerId === target.ownerId && item.conversationId === target.conversationId &&
    !target.previousIds.has(item.id) && item.text === target.text;
}

export async function monitor({ page, exchange, result, readList, readHistory, currentHistory, backgroundHistory, openLeadConversation, openInboxPanel, panel }) {
  const file = name => new URL(name, exchange);
  const emit = event => fs.appendFile(file('events'), JSON.stringify(event) + '\n');
  const editor = panel + ' .messageEditorinputArea[contenteditable=true]';
  let selected = result.history?.status === 'loaded' ? result.history.conversation : null;
  let ownerId = result.history?.owner_id || '';
  let binding = '';
  let previous = '';
  let observedIncoming = 0;
  const started = Date.now();
  let sendTiming;

  async function openVerifiedConversation(conversationId, found) {
    if (!ownerId || !conversationId) return null;
    const matches = found.conversations.filter(item => item.id === conversationId);
    if (matches.length !== 1) return null;
    const [target] = matches;
    if (found.conversations.filter(item => item.name === target.name).length !== 1) return null;
    const active = selected?.id === target.id;
    let history = active ? await currentHistory(target) : null;
    if (history?.status !== 'loaded') history = await readHistory(target, found, true);
    if (history.status !== 'loaded' || !history.model_verified || history.conversation_id !== target.id || history.owner_id !== ownerId) {
      return null;
    }
    return { status: 'selected', selected: target, ownerId };
  }

  async function bind() {
    binding = '';
    if (!selected) return;
    const key = randomUUID();
    const ok = await page.evaluate(({ editor, key, name }) => {
      const box = document.querySelector(editor);
      const header = document.querySelector('[data-e2e="im-dialog"] .StackLayoutStackChatHeadertitle');
      if (!box || header?.innerText.trim() !== name) return false;
      box.setAttribute('data-workbench-chat', key);
      header.setAttribute('data-workbench-chat', key);
      return true;
    }, { editor, key, name: selected.name });
    if (ok) binding = key;
  }

  async function send(command, found) {
    const startedAt = Date.now();
    sendTiming = { queue_ms: command.enqueued_at ? Math.max(0, startedAt - command.enqueued_at) : null };
    sendTiming.client_to_server_ms = command.client_sent_at && command.enqueued_at ?
      Math.max(0, command.enqueued_at - command.client_sent_at) : null;
    if (!binding || binding !== command.binding || !selected ||
        found.conversations.filter(r => r.name === selected.name).length !== 1) return 'changed';
    const selector = editor + '[data-workbench-chat="' + binding + '"]';
    const guard = { selector, key: binding, name: selected.name, text: command.text };
    const ready = await page.evaluate(({ selector, key, name }) => {
      const box = document.querySelector(selector);
      const header = document.querySelector('.StackLayoutStackChatHeadertitle[data-workbench-chat="' + key + '"]');
      // The native editor keeps U+200B in an otherwise empty ace-line.
      const empty = box && !box.innerText.replace(/\u200b/g, '').trim();
      if (!box?.isContentEditable || !box.getClientRects().length || header?.innerText.trim() !== name) return 'changed';
      return empty ? 'ready' : 'draft-present';
    }, guard);
    if (ready !== 'ready') return ready;
    const before = await currentHistory(selected);
    if (before.status !== 'loaded' || !before.model_verified) return 'changed';
    if (command.expected_inbound_id &&
        (before.conversation_id !== command.conversation_id || before.messages.at(-1)?.id !== command.expected_inbound_id)) return 'changed';
    if (command.expected_owner_id && before.owner_id !== command.expected_owner_id) return 'changed';
    const previousIds = new Set(before.messages.map(item => item.id).filter(Boolean));
    await page.focus(selector);
    await page.keyboard.insertText(command.text);
    // Recheck and activate the native control within the same DOM task.
    const dispatchedAt = Date.now();
    sendTiming.prepare_ms = dispatchedAt - startedAt;
    const clicked = await page.evaluate(({ selector, key, name, text }) => {
      const box = document.querySelector(selector);
      const header = document.querySelector('.StackLayoutStackChatHeadertitle[data-workbench-chat="' + key + '"]');
      const button = box?.closest('.messageMsgInputinputColumn')?.querySelector('.e2e-send-msg-btn');
      if (header?.innerText.trim() !== name || box?.innerText.replace(/\u200b/g, '').trim() !== text.replace(/\u200b/g, '').trim() ||
          !button?.getClientRects().length || button.closest('[disabled],[aria-disabled="true"]')) return false;
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    }, guard);
    if (!clicked) return 'changed';
    const deadline = Date.now() + 6500;
    while (Date.now() < deadline) {
      const events = await inboxRevision(page);
      const receipt = events?.receipts?.find(item => confirmedSendReceipt(item, {
        dispatchedAt, ownerId: before.owner_id, conversationId: before.conversation_id,
        previousIds, text: command.text,
      }));
      if (receipt) {
        sendTiming.receipt_ms = Date.now() - dispatchedAt;
        sendTiming.total_ms = Date.now() - (command.enqueued_at ?? startedAt);
        return 'sent';
      }
      await sleep(40);
    }
    return 'unknown';
  }

  await bind();
  await installInboxEvents(page);
  let lastRevision = -1;
  let lastRefresh = 0;
  try {
  // Stop on an expired backend lease even when the HTTP process exited abruptly.
  while (Date.now() - (await fs.stat(file('lease'))).mtimeMs < 20000) {
    if (await fs.stat(file('stop')).then(() => true, () => false)) break;
    let command;
    try { command = JSON.parse(await fs.readFile(file('command.json'), 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    const change = await inboxRevision(page);
    if (!command && change && change.revision === lastRevision && Date.now() - lastRefresh < 2000) {
      await sleep(40);
      continue;
    }
    if (!change) {
      observedIncoming = 0;
      await installInboxEvents(page);
    }
    let found = await readList();
    if (!found.hasList && !command) {
      await sleep(500);
      continue;
    }
    lastRevision = change?.revision ?? -1;
    lastRefresh = Date.now();
    if (command) {
      await fs.unlink(file('command.json'));
      let status = 'changed';
      if (command.action === 'select') {
        const target = command.conversation;
        const r = found.conversations.find(r => target.id ? r.id === target.id :
          r.index === target.index && r.name === target.name && r.preview === target.preview && r.time === target.time);
        selected = null;
        try {
          if (r && (await readHistory(r, found, true)).status === 'loaded') {
            selected = r;
            status = 'selected';
          }
        } catch { status = 'changed'; }
        await bind();
      } else if (command.action === 'open-lead') {
        binding = '';
        status = 'lead-unavailable';
        let loadedProfile = false;
        try {
          if (command.account === result.account) {
            let opened = await openVerifiedConversation(command.verified_conversation_id, found).catch(() => null);
            selected = null;
            if (!opened) {
              loadedProfile = true;
              opened = await openLeadConversation(command.profile_url, result.account, ownerId);
            }
            status = opened.status;
            if (opened.selected) {
              selected = opened.selected;
              ownerId = opened.ownerId;
              await bind();
              if (!binding) { selected = null; status = 'lead-unavailable'; }
            }
          } else { selected = null; status = 'lead-account-changed'; }
        } catch { selected = null; status = 'lead-unavailable'; }
        if (loadedProfile) {
          found = await readList().catch(() => ({ hasList: false }));
          if (!found.hasList) {
            await openInboxPanel().catch(() => {});
            found = await readList();
          }
          await installInboxEvents(page);
          observedIncoming = 0;
        }
      } else if (command.action === 'auto-send') {
        const previousSelection = selected;
        const target = found.conversations.find(item => item.id === command.conversation_id);
        try {
          if (command.account === result.account && target &&
              found.conversations.filter(item => item.name === target.name).length === 1) {
            const verified = selected?.id === target.id ? await currentHistory(target) : await readHistory(target, found, true);
            if (verified.model_verified && verified.conversation_id === target.id &&
                verified.owner_id === command.expected_owner_id &&
                verified.messages.at(-1)?.id === command.expected_inbound_id) {
              selected = target;
              await bind();
              status = await send({ ...command, binding }, found);
            }
          }
        } catch { status = 'unknown'; }
        finally {
          if (previousSelection?.id && previousSelection.id !== target?.id) {
            const restored = await readHistory(previousSelection, found, true).catch(() => null);
            selected = restored?.status === 'loaded' ? previousSelection : null;
            await bind().catch(() => {});
          }
        }
      } else {
        try { status = await send(command, found); } catch { status = 'unknown'; }
      }
      await emit({ type: 'ack', id: command.id, action: command.action, status,
        ...(command.action === 'open-lead' && status === 'selected' ? { conversation_id: selected.id,
          lead_id: command.lead_id, account: result.account, conversation_name: selected.name, conversation_avatar: selected.avatar } : {}),
        ...(command.action === 'send' ? { timing: sendTiming, client_build: command.client_build ?? '' } : {}) });
    }
    const history = selected ? await currentHistory(selected) : null;
    for (const incoming of change?.incoming ?? []) {
      if (incoming.revision <= observedIncoming) continue;
      const { conversationId, messageId, sender, revision, ...metadata } = incoming;
      observedIncoming = revision;
      await emit({
        type: 'incoming-diagnostic', ...metadata,
        hasConversationId: Boolean(conversationId),
        listedConversation: Boolean(conversationId && found.conversations.some(item => item.id === conversationId)),
        openedConversation: Boolean(conversationId && selected?.id === conversationId),
      });
      const candidate = found.conversations.find(item => item.id === conversationId);
      if (candidate && metadata.inbound && metadata.hasMessageId && metadata.hasText && sender) {
        const details = await backgroundHistory(candidate).catch(() => null);
        const last = details?.messages.at(-1);
        if (details?.model_verified && details.conversation_id === conversationId &&
            details.owner_id !== sender && last?.id === messageId && last.direction === 'inbound' &&
            last.created_at_ms >= started) {
          await emit({ type: 'auto-inbound', account: result.account, conversation_id: conversationId,
            owner_id: details.owner_id, message_id: messageId, at: last.created_at_ms, messages: details.messages.slice(-12) });
        } else if (last?.id !== messageId) {
          await emit({ type: 'auto-inbound', account: result.account, conversation_id: conversationId,
            message_id: messageId, at: metadata.at, messages: [] });
        }
      }
    }
    const snapshot = { state: 'ready', account: result.account, account_profile: result.account_profile, conversations: found.conversations,
      unread_badge: found.badge, history, binding: history?.status === 'loaded' ? binding : '', update_mode: change?.mode ?? 'page-events' };
    const signature = JSON.stringify(snapshot);
    if (signature !== previous) {
      await emit({ type: 'snapshot', ...snapshot, observed_at: new Date().toISOString(),
        event_observed_at: change?.changedAt ?? null });
      previous = signature;
    }
    await sleep(40);
  }
  } finally { await disposeInboxEvents(page).catch(() => {}); }
}

