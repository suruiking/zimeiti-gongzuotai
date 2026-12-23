import { readDouyinHistory } from './inbox_douyin_history.mjs';

const fs = (await import('node:fs/promises')).default;
const exchange = new URL(globalThis.workbenchInboxExchange);
const input = JSON.parse(await fs.readFile(new URL('input.json', exchange), 'utf8'));
const name = input.live ? '工作台 · 抖音消息' : '工作台抖音消息试接';
const owner = (await listTaskSpaces()).find(space => space.name === name);
const task = owner?.ownership === 'user' && input.live ? await claimTaskSpace(owner.id)
  : owner?.ownership === 'agentDelegatedToUser' && input.live ? await taskSpace(owner.id)
  : owner?.ownership === 'agentDelegatedToUser' ? await takeOverTaskSpace(owner.id)
  : await taskSpace(owner?.id ?? name);
async function waitForLogin(state) {
  await fs.appendFile(new URL('events', exchange), JSON.stringify({ type: 'login-required', state }) + '\n');
  await task.waitForControl({ timeout: 180000 });
}

if (input.live && owner?.ownership === 'agentDelegatedToUser') await waitForLogin('login');
const tabs = await task.tabs();
const douyin = tabs.find(tab => tab.url?.startsWith('https://www.douyin.com/'));
const page = douyin ? douyin.label ? task.page(douyin.label) : await task.adopt(douyin.page)
  : (await task.pages())[0] ?? (tabs[0] ? await task.adopt(tabs[0].page) : await task.newPage());
const panel = '[data-e2e="im-dialog"]';
const row = '[data-e2e="conversation-item"]';
const message = '.messageMessageBoxmessageBox';
const blocked = /请完成安全验证|验证后继续访问|拖动滑块|登录后查看消息|请先登录/;
let handedOff = false;
let accountProfile = null;

async function visit(tab, url) {
  try { await tab.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 }); }
  catch (error) { if (!String(error).includes('navigation committed')) throw error; }
}

async function handOff() {
  await page.cdp('Page.bringToFront').catch(() => {});
  await task.handOff();
  handedOff = true;
  return { state: 'login' };
}

async function accountHandle(reuse = false) {
  if (!reuse) await visit(page, 'https://www.douyin.com/user/self');
  await page.waitForFunction(() => /抖音号[：:]|请完成安全验证|登录后查看|请先登录/.test(document.body?.innerText ?? ''),
    undefined, { timeout: 7500 }).catch(() => {});
  accountProfile = await page.evaluate(() => {
    const text = document.body?.innerText ?? '';
    const external_id = text.match(/(?:^|\n)\s*抖音号[：:]\s*([^\s]{1,64})/)?.[1];
    if (!external_id) return null;
    const info = document.querySelector('[data-e2e="user-info"]');
    const nickname = info?.querySelector('h1')?.innerText.trim() ?? '';
    const image = info?.parentElement?.querySelector('[data-e2e="live-avatar"] img');
    const url = image?.currentSrc || image?.src || '';
    return { external_id, nickname, avatar_url: url.startsWith('https://') ? url : '' };
  });
  return accountProfile?.external_id ?? null;
}

async function connectAccount() {
  const existingProfile = douyin && /\/user\//.test(new URL(douyin.url).pathname);
  const tabUrl = await page.url();
  let handle = await accountHandle(Boolean(existingProfile && tabUrl.includes('/user/self')));
  if (handle) return handle;
  const verification = await page.evaluate(() => /请完成安全验证|验证后继续访问|拖动滑块/.test(document.body?.innerText ?? '') ||
    Boolean(document.getElementById('captcha_container')?.innerText.trim()));
  if (!verification) {
    const loginButton = await page.evaluate(() => [...document.querySelectorAll('button,[role="button"]')]
      .some(element => element.getClientRects().length && element.textContent.trim() === '登录'));
    if (loginButton) await page.click('text=登录');
  }
  await handOff();
  await waitForLogin(verification ? 'verification' : 'login');
  handedOff = false;
  handle = await accountHandle();
  return handle;
}

async function readList() {
  return page.evaluate(({ panel, row }) => {
    const root = document.querySelector(panel);
    const entry = document.querySelector('[data-e2e="im-entry"]');
    const list = root?.querySelector('.conversationConversationListwrapper');
    const unreadSelector = '[data-e2e*="unread" i],[class*="unread" i],[class*="badge" i],[aria-label*="未读"]';
    const visible = element => Boolean(element?.getClientRects().length);
    const text = element => element?.innerText?.trim() ?? '';
    const unread = element => {
      const nodes = [...(element?.querySelectorAll(unreadSelector) ?? [])].filter(visible);
      for (const node of nodes) {
        const count = text(node) || node.getAttribute('aria-label') || '';
        const match = count.match(/^(?:未读\s*)?(\d+\+?)(?:\s*条(?:未读)?消息)?$/);
        if (match) return match[1];
      }
      return nodes.length ? 'dot' : null;
    };
    const rendered = [...(list?.querySelectorAll(row) ?? [])].filter(visible);
    const conversations = rendered.map((element, index) => ({
      id: (() => {
        const key = Object.keys(element).find(name => name.startsWith('__reactFiber$'));
        for (let node = element[key], depth = 0; node && depth < 16; node = node.return, depth++) {
          const id = node.memoizedProps?.conversation?.id;
          if (typeof id === 'string' && id) return id;
        }
        return null;
      })(),
      index, name: text(element.querySelector('.conversationConversationItemtitle')),
      avatar: (() => { const src = element.querySelector('img')?.src ?? ''; try { return new URL(src).protocol === 'https:' ? src : ''; } catch { return ''; } })(),
      preview: text(element.querySelector('.ConversationItemHinttextBox')),
      time: text(element.querySelector('.ConversationItemTagNextToTitletimeStr')),
      unread: unread(element),
    }));
    const entryText = text(entry);
    const badge = unread(entry) ?? (/^\d+\+?$/.test(entryText) ? entryText : null);
    return {
      conversations, badge,
      empty: /暂无(?:消息|会话)|没有(?:消息|会话)/.test(text(root)),
      hasList: Boolean(list),
    };
  }, { panel, row });
}

async function readHistory(conversation, before, explicit = false) {
  if (!explicit && (conversation.unread !== null || before.badge !== null)) {
    return { conversation, status: 'unread-not-opened', messages: [] };
  }
  const after = await readList();
  const current = conversation.id ? after.conversations.find(item => item.id === conversation.id) : after.conversations[conversation.index];
  if ((!explicit && (after.badge !== null || current?.unread !== null)) || !current || current.name !== conversation.name ||
      (!conversation.id && (current.preview !== conversation.preview || current.time !== conversation.time))) {
    return { conversation, status: 'changed', messages: [] };
  }
  const activated = await page.evaluate(({ panel, row, index, name, id }) => {
    if (/请完成安全验证|拖动滑块/.test(document.body.innerText)) return false;
    const rows = [...(document.querySelector(panel)?.querySelectorAll(row) ?? [])].filter(element => element.getClientRects().length);
    const matches = id ? rows.filter(element => {
      const key = Object.keys(element).find(name => name.startsWith('__reactFiber$'));
      for (let node = element[key], depth = 0; node && depth < 16; node = node.return, depth++) {
        const model = node.memoizedProps?.conversation;
        if (model?.id) return String(model.id) === id;
      }
      return false;
    }) : [rows[index]];
    if (matches.length !== 1) return false;
    const [element] = matches;
    if (element?.querySelector('.conversationConversationItemtitle')?.innerText.trim() !== name) return false;
    element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, view: window }));
    return true;
  }, { panel, row, index: current.index, name: conversation.name, id: current.id });
  if (!activated) return { conversation, status: 'unavailable', messages: [] };
  await page.waitForFunction(({ panel, message, name }) => {
    const root = document.querySelector(panel);
    const list = root?.querySelector('.messageMessageListwrapper');
    return root?.querySelector('.StackLayoutStackChatHeadertitle')?.innerText?.trim() === name &&
      list && (list.querySelector(message) || /暂无消息|暂时没有消息|打个招呼/.test(list.innerText ?? '') ||
        root.querySelector('.messageEditorinputArea[contenteditable=true]'));
  }, { panel, message, name: conversation.name }, { timeout: 5500 }).catch(() => {});
  return currentHistory(conversation);
}

async function currentHistory(conversation) {
  const details = await page.evaluate(readDouyinHistory, { panel, message, name: conversation.name, id: conversation.id });
  if (details.title !== conversation.name || !details.hasList || (conversation.id && details.conversation_id !== conversation.id)) {
    return { conversation, status: 'unavailable', messages: [] };
  }
  return { conversation, status: 'loaded', messages: details.messages, model_verified: details.model_verified,
    conversation_id: details.conversation_id, owner_id: details.owner_id };
}

async function backgroundHistory(conversation) {
  return page.evaluate(readDouyinHistory, { panel, message, name: conversation.name, id: conversation.id });
}

async function openLeadConversation(profileUrl, account, ownerId) {
  const expected = new URL(profileUrl);
  const profileId = /^\/user\/([A-Za-z0-9_-]{1,512})$/.exec(expected.pathname)?.[1];
  if (expected.origin !== 'https://www.douyin.com' || !profileId || profileId === 'self') return { status: 'lead-unavailable' };
  if (!ownerId && await accountHandle() !== account) return { status: 'lead-account-changed' };
  await visit(page, profileUrl);
  await page.waitForSelector('[data-e2e="user-detail"] [data-e2e="user-info"]', { state: 'visible', timeout: 6500 }).catch(() => {});
  const target = await page.evaluate(profileId => {
    if (location.pathname !== '/user/' + profileId || /请完成安全验证|拖动滑块/.test(document.body.innerText)) return null;
    const buttons = [...document.querySelectorAll('[data-e2e="user-detail"] button')].filter(button =>
      button.getClientRects().length && !button.disabled && button.innerText.trim() === '私信');
    if (buttons.length !== 1) return null;
    const button = buttons[0];
    const key = Object.keys(button).find(name => name.startsWith('__reactFiber$'));
    let uid;
    for (let node = button[key], depth = 0; node && depth < 16; node = node.return, depth++) {
      const info = node.memoizedProps?.userInfo;
      if (info?.secUid === profileId && /^[1-9]\d+$/.test(String(info.uid))) { uid = String(info.uid); break; }
    }
    if (!uid) return null;
    button.setAttribute('data-workbench-lead-message', '');
    return uid;
  }, profileId);
  if (!target) return { status: 'lead-unavailable' };
  await page.click('[data-workbench-lead-message]', { label: '打开留言人的抖音私信' });
  const findConversation = ({ panel, target, ownerId }) => {
    const ids = new Set();
    for (const item of document.querySelectorAll(panel + ' [data-e2e="conversation-item"]')) {
      if (!item.getClientRects().length) continue;
      const key = Object.keys(item).find(name => name.startsWith('__reactFiber$'));
      for (let node = item[key], depth = 0; node && depth < 16; node = node.return, depth++) {
        const model = node.memoizedProps?.conversation;
        const owner = String(model?.ctx?.option?.userId ?? '');
        if (model?.id && owner && owner !== target && (!ownerId || ownerId === owner) &&
            String(model.toParticipantUserId) === target) {
          ids.add(String(model.id));
          break;
        }
      }
    }
    return ids.size === 1 ? [...ids][0] : '';
  };
  const identity = { panel, target, ownerId };
  await page.waitForFunction(findConversation, identity, { timeout: 6500 }).catch(() => {});
  const id = await page.evaluate(findConversation, identity);
  const found = await readList();
  const selected = found.conversations.find(item => item.id === id);
  if (!selected || found.conversations.filter(item => item.name === selected.name).length !== 1) return { status: 'lead-unavailable' };
  const history = await readHistory(selected, found, true);
  if (history.status !== 'loaded' || !history.model_verified || !history.owner_id ||
      (ownerId && history.owner_id !== ownerId)) return { status: 'lead-unavailable' };
  return { status: 'selected', selected, ownerId: history.owner_id };
}

async function openInboxPanel() {
  await visit(page, 'https://www.douyin.com/');
  await page.waitForSelector('[data-e2e="im-entry"]', { state: 'visible', timeout: 10000 });
  await page.click('[data-e2e="im-entry"]', { label: '打开当前抖音账号的私信' });
  await page.waitForFunction(({ panel, row }) => {
    const root = document.querySelector(panel);
    return root?.querySelector(row) || /暂无(?:消息|会话)|没有(?:消息|会话)|请先登录|请完成安全验证/.test(root?.innerText ?? '');
  }, { panel, row }, { timeout: 8500 }).catch(() => {});
}

async function sync() {
  if (input.login) {
    const handle = await accountHandle();
    if (handle) return { state: 'authenticated', account: handle };
    const loginButton = await page.evaluate(() => [...document.querySelectorAll('button,[role="button"]')]
      .find(element => element.getClientRects().length && element.textContent.trim() === '登录') !== undefined);
    if (loginButton) await page.click('text=登录');
    return handOff();
  }
  const handle = input.live ? await connectAccount() : await accountHandle();
  if (!handle) {
    const loginRequired = await page.evaluate(pattern =>
      new RegExp(pattern).test(document.body?.innerText ?? '') ||
      Boolean(document.getElementById('captcha_container')?.innerText.trim()), blocked.source);
    return loginRequired ? handOff() : { state: 'account-unavailable' };
  }
  if (input.account && input.account !== handle) return { state: 'account-changed' };
  await openInboxPanel();
  const found = await readList();
  if (!found.hasList || (!found.conversations.length && !found.empty)) return { state: 'list-unavailable' };
  let selected;
  if (input.conversation) {
    const { index, name, preview, time } = input.conversation;
    selected = found.conversations.find(item => item.index === index && item.name === name && item.preview === preview && item.time === time);
  } else {
    selected = found.conversations.find(item => item.name && item.unread === null && found.badge === null);
  }
  const history = selected ? await readHistory(selected, found) : null;
  return {
    state: 'ready', account: handle, account_profile: accountProfile, observed_at: new Date().toISOString(),
    conversations: found.conversations, unread_badge: found.badge, history,
  };
}

try {
  const result = await sync();
  if (input.live && result.state === 'ready') {
    const { monitor } = await import('./inbox_live.mjs');
    await monitor({ page, exchange, result, readList, readHistory, currentHistory, backgroundHistory, openLeadConversation, openInboxPanel, panel });
  } else {
    await fs.writeFile(new URL('output.json', exchange), JSON.stringify(result), 'utf8');
  }
} catch (error) {
  await fs.writeFile(new URL('output.json', exchange), JSON.stringify({
    state: 'disconnected', error: String(error?.name ?? 'Error'),
    detail: String(error?.message ?? '').slice(0, 300),
  }), 'utf8').catch(() => {});
} finally {
  if (!handedOff) await task.finish({ keep: input.live ? [page.label] : [] }).catch(() => {});
}
