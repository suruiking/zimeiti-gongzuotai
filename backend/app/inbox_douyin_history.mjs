export function readDouyinHistory({ panel, message, name, id }) {
  const root = document.querySelector(panel);
  const title = root?.querySelector('.StackLayoutStackChatHeadertitle')?.innerText?.trim() ?? '';
  const rows = [...(root?.querySelectorAll(message) ?? [])].filter(element => element.getClientRects().length);
  // Read the selected conversation's loaded model without copying rendered
  // delivery labels into the message body.
  let model;
  for (const element of root?.querySelectorAll('[data-e2e="conversation-item"]') ?? []) {
    if (element.querySelector('.conversationConversationItemtitle')?.innerText.trim() !== name) continue;
    const fiberKey = Object.keys(element).find(key => key.startsWith('__reactFiber$'));
    for (let node = element[fiberKey], depth = 0; node && depth < 16; node = node.return, depth++) {
      const candidate = node.memoizedProps?.conversation;
      if (typeof candidate?.getMessageList === 'function' && (!id || String(candidate.id) === id)) {
        model = candidate;
        break;
      }
    }
    if (model) break;
  }
  const owner = String(model?.ctx?.option?.userId ?? '');
  const peer = String(model?.toParticipantUserId ?? '');
  const loaded = model?.getMessageList();
  const verified = [];
  const cdnDomains = ['douyinpic.com', 'douyincdn.com', 'byteimg.com', 'ibytedtos.com', 'pstatp.com', 'douyin.com'];
  const mediaUrl = address => {
    if (typeof address !== 'string' || address.length > 4000 || /[\u0000-\u001f\u007f]/.test(address)) return '';
    try {
      const url = new URL(address.startsWith('//') ? 'https:' + address : address);
      return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        cdnDomains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain)) ? url.href : '';
    } catch { return ''; }
  };
  const imageAddress = value => {
    const urls = typeof value === 'string' ? [value] : Array.isArray(value) ? value : value?.url_list ?? value?.urlList;
    return Array.isArray(urls) ? urls.map(mediaUrl).find(Boolean) || '' : '';
  };
  const renderedMedia = new Map();
  for (const row of rows) {
    const key = Object.keys(row).find(name => name.startsWith('__reactFiber$'));
    let item;
    for (let node = row[key], depth = 0; node && depth < 10; node = node.return, depth++) {
      const candidate = node.memoizedProps?.message;
      if (candidate?.serverId && String(candidate.conversationId) === String(model?.id)) { item = candidate; break; }
    }
    if (!item || item.type === 7) continue;
    const sticker = row.querySelector('img[class*="MessageItemEmoji"]');
    const photos = [...row.querySelectorAll('img[class*="commonMyImage"], img[class*="MessageItemImage"], img[class*="MessageItemPicture"]')]
      .filter(image => !image.closest('a, .semi-avatar, [class*="Video"], [class*="Card"], [class*="Share"], [class*="Emoji"]'));
    const photo = photos.length === 1 ? photos[0] : undefined;
    const image = sticker || photo;
    if (image) renderedMedia.set(String(item.serverId), {
      kind: sticker ? 'sticker' : 'image', url: mediaUrl(image.currentSrc || image.src),
    });
  }
  const seen = new Set();
  if (owner && peer && owner !== peer && Array.isArray(loaded)) {
    for (const item of loaded.slice(-100)) {
      const sender = String(item.sender ?? '');
      const outgoing = sender === owner;
      const id = String(item.serverId ?? '');
      if (!/^[1-9]\d*$/.test(id) || id === String(item.clientId) || seen.has(id) || item.isRecalled ||
          item.visible !== true || item.isOffline || String(item.conversationId) !== String(model.id) ||
          (sender !== owner && sender !== peer) || item.isFromMe !== outgoing) continue;
      let content;
      try { content = JSON.parse(item.content); } catch {}
      const text = item.type === 7 && typeof content?.text === 'string' ? content.text : '';
      const rendered = renderedMedia.get(id);
      const photo = content?.image ?? content?.image_info ?? content?.imageInfo ?? content?.image_url ?? content?.picture;
      const photoUrl = imageAddress(photo) || imageAddress(photo?.url);
      const isSticker = item.type === 5 && !!content?.url;
      const kind = item.type === 7 ? 'message' : isSticker ? 'sticker' : rendered?.kind ?? (photo ? 'image' : '');
      if (!kind || (kind === 'message' && !text.trim())) continue;
      const image_url = kind === 'message' ? '' : rendered?.url || (kind === 'sticker' ? imageAddress(content?.url) : photoUrl);
      const date = new Date(item.createdAt);
      seen.add(id);
      const rejected = [item.ext?.['s:send_response_check_code'], item.ext?.['s:send_response_status']]
        .some(value => value != null && value !== '' && String(value) !== '0');
      verified.push({ id, text, created_at_ms: Number.isFinite(date.getTime()) ? date.getTime() : null,
        time: Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', {timeZone:'Asia/Shanghai'}) : '',
        kind, ...(image_url && { image_url }), direction: outgoing ? 'outbound' : 'inbound', status: outgoing ? (rejected ? 'rejected' : 'sent') : 'received' });
    }
  }
  return {
    model_verified: Boolean(owner && peer && owner !== peer && Array.isArray(loaded)),
    conversation_id: String(model?.id ?? ''), owner_id: owner,
    title, hasList: Boolean(root?.querySelector('.messageMessageListwrapper')),
    messages: verified.length ? verified : rows.slice(-100).map(element => {
      const time = element.querySelector('.MessageBoxTimetimeLayout')?.innerText?.trim() ?? '';
      const content = element.innerText.trim();
      return {
        time, text: time && content.startsWith(time) ? content.slice(time.length).trim() : content,
        kind: element.classList.contains('messageMessageBoxisFullRowCenterMessage') ? 'system' : 'message',
      };
    }),
  };
}
