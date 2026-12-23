export async function installInboxEvents(page) {
  return page.evaluate(() => {
    const key = Symbol.for('workbench.douyin.events');
    window[key]?.dispose?.();
    const state = { revision: 1, changedAt: Date.now(), mode: 'page-events', receipts: [], incoming: [] };
    const disposers = [];
    const changed = () => { state.revision++; state.changedAt = Date.now(); };
    const rootElement = document.querySelector('[data-e2e="conversation-item"]');
    const pointer = rootElement && Object.keys(rootElement).find(name => name.startsWith('__reactFiber$'));
    let root = rootElement?.[pointer];
    for (let depth = 0; root?.return && depth < 80; depth++) root = root.return;
    const queue = [root?.stateNode?.current ?? root];
    const seen = new Set();
    let provider;
    for (let index = 0; index < queue.length && index < 12000 && !provider; index++) {
      const node = queue[index];
      if (!node || seen.has(node)) continue;
      seen.add(node);
      const values = [node.memoizedProps, node.memoizedProps?.value];
      for (let hook = node.memoizedState, depth = 0; hook && depth < 24; hook = hook.next, depth++) values.push(hook.memoizedState);
      provider = values.find(value => typeof value?.saasApi?.registerReceiveAllNewMessage === 'function');
      if (node.child) queue.push(node.child);
      if (node.sibling) queue.push(node.sibling);
    }
    if (provider) {
      const receive = provider.saasApi.registerReceiveAllNewMessage(event => {
        changed();
        const payload = [event, event?.message, event?.data, event?.payload, event?.data?.message]
          .flatMap(value => Array.isArray(value) ? value.slice(0, 8) : [value])
          .filter(value => value && typeof value === 'object')
          .find(value => value.conversationId != null || value.serverId != null || value.sender != null);
        let body = payload?.content;
        if (typeof body === 'string') {
          try { body = JSON.parse(body); } catch { body = null; }
        }
        state.incoming.push({
          revision: state.revision,
          at: state.changedAt,
          conversationId: String(payload?.conversationId ?? ''),
          hasMessageId: /^[1-9]\d*$/.test(String(payload?.serverId ?? '')) && String(payload.serverId) !== String(payload.clientId),
          hasSender: Boolean(payload?.sender),
          hasText: typeof body?.text === 'string' && Boolean(body.text.trim()),
          inbound: payload?.isFromMe === false,
          messageId: String(payload?.serverId ?? ''),
          sender: String(payload?.sender ?? ''),
        });
        state.incoming = state.incoming.slice(-24);
      });
      if (typeof receive === 'function') {
        disposers.push(receive);
        state.mode = 'sdk-events';
      }
      const manager = provider.imSdkService?.sendMessageManager;
      for (const method of ['registerSendFinished', 'registerMessageCreate']) {
        const callback = method === 'registerSendFinished' ? event => {
          const response = event?.res;
          const payload = response?.payload;
          let text;
          try { text = JSON.parse(payload?.content)?.text; } catch {}
          const checks = [payload?.ext?.['s:send_response_check_code'], payload?.ext?.['s:send_response_status']];
          state.receipts.push({ at: Date.now(), success: response?.success === true && response?.statusCode === 0 &&
              checks.every(value => value == null || value === '' || String(value) === '0'),
            id: String(payload?.serverId ?? ''), clientId: String(payload?.clientId ?? ''),
            ownerId: String(payload?.sender ?? ''), conversationId: String(payload?.conversationId ?? ''), text });
          state.receipts = state.receipts.slice(-16);
          changed();
        } : changed;
        const dispose = manager?.[method]?.(callback);
        if (typeof dispose === 'function') disposers.push(dispose);
      }
    }
    const panel = document.querySelector('[data-e2e="im-dialog"]');
    if (panel) {
      const observer = new MutationObserver(changed);
      observer.observe(panel, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['src', 'srcset'] });
      disposers.push(() => observer.disconnect());
    }
    state.dispose = () => { for (const dispose of disposers) dispose(); delete window[key]; };
    window[key] = state;
    return { revision: state.revision, mode: state.mode };
  });
}

export function inboxRevision(page) {
  return page.evaluate(() => {
    const state = window[Symbol.for('workbench.douyin.events')];
    return state ? { revision: state.revision, mode: state.mode, changedAt: state.changedAt, receipts: state.receipts, incoming: state.incoming } : null;
  });
}

export function disposeInboxEvents(page) {
  return page.evaluate(() => window[Symbol.for('workbench.douyin.events')]?.dispose?.());
}
