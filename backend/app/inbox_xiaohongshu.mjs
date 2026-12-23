const fs = await import('node:fs/promises');
const { randomUUID } = await import('node:crypto');
const { setTimeout: sleep } = await import('node:timers/promises');
const exchange = new URL(globalThis.workbenchInboxExchange);
const file = name => new URL(name, exchange);
const input = JSON.parse(await fs.readFile(file('input.json'), 'utf8'));
const name = input.live ? '工作台 · 小红书实时消息 ' + input.session : '工作台 · 小红书消息同步';
const existing = (await listTaskSpaces()).find(space => space.name === name);
const task = await taskSpace(existing?.id ?? name);
const page = task.page('p1');
const list = '.xhs-im-conv-list__scroll';
const chatUrl = 'https://www.xiaohongshu.com/chat';
const nativeEditor = '.xhs-im-input-bar-editor[contenteditable="true"]';

async function openChat() {
  await page.goto(chatUrl, { timeout: 15000 });
  await page.waitForFunction(selector => {
    const rows = document.querySelector(selector);
    return !!rows?.querySelector('[data-conv-id], .xhs-im-conv-list__empty') ||
      /登录后|安全验证/.test(document.body?.innerText ?? '');
  }, list, { timeout: 9000 }).catch(() => {});
}

async function readList() {
  return page.evaluate(selector => {
    const account = document.querySelector('a[href^="/user/profile/"]')?.getAttribute('href')?.split(/[/?]/)[3];
    const root = document.querySelector(selector);
    const conversations = [...(root?.querySelectorAll('[data-conv-id]') ?? [])].map(row => {
      const text = suffix => row.querySelector('.xhs-im-conv-item__' + suffix)?.textContent.trim() ?? '';
      const badge = row.querySelector('.xhs-im-conv-item__badge');
      return { id: row.getAttribute('data-conv-id'), name: text('name'), preview: text('summary-text'),
        time: text('time'), unread: badge ? badge.textContent.trim() || '•' : null };
    }).filter(row => row.id && row.name);
    return { account, conversations, empty: !!root?.querySelector('.xhs-im-conv-list__empty'),
      activeId: root?.querySelector('.xhs-im-conv-item--active')?.getAttribute('data-conv-id') };
  }, list);
}

async function selectConversation(id) {
    const option = `[data-conv-id=${JSON.stringify(id)}]`;
    await page.click(option, { label: '读取所选小红书会话' });
    await page.waitForFunction(id => {
      const active = document.querySelector('.xhs-im-conv-item--active');
      const history = document.querySelector('.xhs-im-msg-list');
      return active?.getAttribute('data-conv-id') === id && history &&
        !history.querySelector('.xhs-im-msg-skeleton');
    }, id, { timeout: 7000 });
}

async function readHistory(conversationId) {
    return page.evaluate(id => {
      const active = document.querySelector('.xhs-im-conv-item--active');
      const history = document.querySelector('.xhs-im-msg-list');
      if (active?.getAttribute('data-conv-id') !== id || !history || history.querySelector('.xhs-im-msg-skeleton')) return null;
      let time = '';
      const messages = new Map();
      for (const row of history.children) {
        if (row.classList.contains('xhs-im-msg-list__time-divider')) time = row.textContent.trim();
        const id = row.getAttribute('data-message-id') || row.getAttribute('data-store-id');
        if (!id) continue;
        const bubble = row.querySelector('.chat-item__bubble');
        const image = bubble?.querySelector('img');
        let imageUrl = '';
        try {
          const url = new URL(image?.currentSrc || image?.src);
          if (url.protocol === 'https:' && url.hostname.endsWith('.xhscdn.com')) imageUrl = url.href;
        } catch {}
        const direction = row.querySelector('.chat-item__content--right') ? 'outbound' :
          row.querySelector('.chat-item__content--left') ? 'inbound' : 'system';
        const nativeMessageId = row.getAttribute('data-message-id') ?? '';
        const text = bubble?.innerText.trim() || (image ? '图片消息' : '在小红书查看此消息');
        messages.set(id, { id, native_message_id: nativeMessageId, time, direction, text, image_url: imageUrl });
      }
      return [...messages.values()];
    }, conversationId);
}

function listState(snapshot) {
  if (!snapshot.account) return 'login';
  if (!snapshot.conversations.length && !snapshot.empty) return 'list-unavailable';
  return 'ready';
}

async function sync() {
  await openChat();
  let { account, conversations, empty } = await readList();
  const state = listState({ account, conversations, empty });
  if (state !== 'ready') return { state };
  if (input.account && input.account !== account) return { state: 'account-changed' };
  let messages = null;
  if (input.conversation_id) {
    if (!conversations.some(row => row.id === input.conversation_id)) return { state: 'conversation-changed' };
    await selectConversation(input.conversation_id);
    messages = await readHistory(input.conversation_id);
    const current = await readList();
    if (current.account !== account) return { state: 'account-changed' };
    if (!messages || current.activeId !== input.conversation_id) return { state: 'conversation-changed' };
    conversations = current.conversations;
  }
  return { state, account, conversations, messages };
}

async function editorState({ account, id, text, mark }) {
  return page.evaluate(({ nativeEditor, account, id, text, mark }) => {
    const profile = document.querySelector('a[href^="/user/profile/"]')?.getAttribute('href')?.split(/[/?]/)[3];
    const active = document.querySelector('.xhs-im-conv-item--active')?.getAttribute('data-conv-id');
    const box = document.querySelector(nativeEditor);
    const history = document.querySelector('.xhs-im-msg-list');
    if (profile !== account || active !== id || !box?.isContentEditable || !box.getClientRects().length ||
      !history || history.querySelector('.xhs-im-msg-skeleton')) return 'changed';
    const current = box.innerText.replace(/[\u200B\uFEFF]/g, '').trim();
    if (text === undefined && current) return 'draft-present';
    if (text !== undefined && (current !== text || document.activeElement !== box ||
      box.getAttribute('data-workbench-editor') !== mark)) return 'changed';
    if (mark) box.setAttribute('data-workbench-editor', mark);
    return 'ready';
  }, { nativeEditor, account, id, text, mark });
}

async function send(command) {
  const target = { account: command.account, id: command.conversation_id };
  const mark = randomUUID();
  const ready = await editorState({ ...target, mark });
  if (ready !== 'ready') return ready;
  const before = await readHistory(target.id);
  if (!before) return 'changed';
  const known = new Set(before.map(row => row.id));
  const trackedEditor = nativeEditor + `[data-workbench-editor="${mark}"]`;
  await page.focus(trackedEditor);
  await page.keyboard.insertText(command.text);
  if (await editorState({ ...target, text: command.text, mark }) !== 'ready') return 'changed';
  // The official editor submits on Enter. Use it once and look for a new outbound bubble.
  await page.press(trackedEditor, 'Enter');
  const deadline = Date.now() + 6500;
  while (Date.now() < deadline) {
    const current = await readList();
    if (current.account !== target.account || current.activeId !== target.id) return 'unknown';
    const messages = await readHistory(target.id);
    if (messages?.some(row => row.direction === 'outbound' && row.native_message_id &&
      !known.has(row.id) && row.text === command.text)) return 'visible';
    await sleep(180);
  }
  return 'unknown';
}

async function monitor() {
  await openChat();
  const first = await readList();
  const state = listState(first);
  if (state !== 'ready') return { state };
  const emit = event => fs.appendFile(file('events'), JSON.stringify(event) + '\n');
  let selected = '';
  let binding = '';
  let previous = '';

  while (await fs.stat(file('lease')).then(info => Date.now() - info.mtimeMs < 20000, () => false)) {
    if (await fs.stat(file('stop')).then(() => true, () => false)) break;
    let found = await readList();
    if (found.account !== first.account) return { state: found.account ? 'account-changed' : 'login' };
    const raw = await fs.readFile(file('command.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    let ack;
    if (raw) {
      const command = JSON.parse(raw);
      await fs.unlink(file('command.json'));
      let status = 'changed';
      const sameAccount = command.account === found.account;
      if (command.action === 'select' && sameAccount &&
          found.conversations.some(row => row.id === command.conversation_id)) {
        selected = '';
        binding = '';
        try {
          await selectConversation(command.conversation_id);
          selected = command.conversation_id;
          binding = randomUUID();
          status = 'selected';
        } catch {}
      } else if (command.action === 'send' && sameAccount && found.activeId === selected &&
          selected === command.conversation_id && binding && binding === command.binding) {
        try { status = await send(command); } catch { status = 'unknown'; }
      }
      found = await readList();
      ack = { type: 'ack', action: command.action, id: command.id, status };
    }
    if (found.account !== first.account) return { state: found.account ? 'account-changed' : 'login' };
    const history = selected && found.activeId === selected ? await readHistory(selected) : null;
    const snapshot = { type: 'snapshot', state: 'ready', account: found.account, conversations: found.conversations,
      conversation_id: history ? selected : '', messages: history, binding: history ? binding : '' };
    const signature = JSON.stringify(snapshot);
    if (signature !== previous) {
      await emit({ ...snapshot, observed_at: new Date().toISOString() });
      previous = signature;
    }
    if (ack) await emit(ack);
    await sleep(400);
  }
  return { state: 'disconnected' };
}

try {
  const result = await (input.live ? monitor() : sync());
  await fs.writeFile(file('output.json'), JSON.stringify(result), 'utf8');
} catch (error) {
  await fs.writeFile(file('output.json'), JSON.stringify({ state: 'disconnected', error: error.name }), 'utf8');
} finally {
  await task.finish({ keep: [] });
}
