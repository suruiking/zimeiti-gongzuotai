const fs = await import('node:fs/promises');
const {
  queries, today, publicationStart, observedAt, titleTerms = [], excludeTitleTerms = [],
  aiTitleRequested = false, aiTitleExchange = false,
} = JSON.parse(
  await fs.readFile(new URL(globalThis.workbenchSearchInput), 'utf8')
);
const spaceName = 'Zolytech Workbench Douyin search';
const existing = (await listTaskSpaces()).find(space => space.name === spaceName);
const task = !existing ? await taskSpace(spaceName)
  : existing.ownership === 'agentDelegatedToUser' ? await takeOverTaskSpace(existing.id)
  : existing.ownership === 'user' ? await claimTaskSpace(existing.id)
  : await taskSpace(existing.id);
const tabs = await task.tabs();
const activeTab = tabs.find(tab => tab.active);
const firstPage = activeTab?.label ? task.page(activeTab.label)
  : (await task.pages())[0] ?? await task.adopt((activeTab ?? tabs[0]).page);
const cardSelector = '[id^="waterfall_item_"]:has(.videoImage)';
const itemSelector = '[data-e2e="comment-item"]';
const listSelector = '[data-e2e="comment-list"]';
const searchInput = 'input[placeholder="搜索你感兴趣的内容"]';
let deadline = Date.now() + 240000;
const day = 86400000;
const localDates = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
let verificationPage = null;
let pointerQueue = Promise.resolve();

function interact(action) {
  const result = pointerQueue.then(() => verificationPage || Date.now() >= deadline ? undefined : action());
  pointerQueue = result.then(() => {}, () => {});
  return result;
}

function publishedDate(label) {
  const text = label.trim().replace(/^[·\s]+/, '');
  const now = Date.parse(today);
  if (/^(刚刚|今天)/.test(text)) return today;
  if (text.startsWith('昨天')) return new Date(now - day).toISOString().slice(0, 10);
  if (text.startsWith('前天')) return new Date(now - 2 * day).toISOString().slice(0, 10);
  const relative = text.match(/^(\d+)\s*(分钟|小时|天|周)前$/);
  if (relative) {
    const offset = Number(relative[1]);
    if (relative[2] === '分钟' || relative[2] === '小时') {
      return localDates.format(observedAt - offset * (relative[2] === '小时' ? 3600000 : 60000));
    }
    return new Date(now - offset * (relative[2] === '周' ? 7 : 1) * day).toISOString().slice(0, 10);
  }
  const absolute = text.match(/^(?:(\d{4})[-/年])?(\d{1,2})[-/月](\d{1,2})日?$/);
  if (!absolute) return '';
  const month = Number(absolute[2]), date = Number(absolute[3]);
  let year = Number(absolute[1] || today.slice(0, 4));
  if (!absolute[1] && Date.UTC(year, month - 1, date) > now) year--;
  const stamp = new Date(Date.UTC(year, month - 1, date));
  return stamp.getUTCMonth() === month - 1 && stamp.getUTCDate() === date ? stamp.toISOString().slice(0, 10) : '';
}

const inRange = date => date >= publicationStart && date <= today;
function needsDateCheck(date) {
  return !date || Math.abs(Date.parse(date) - Date.parse(publicationStart)) <= day;
}

async function navigate(page, url) {
  if (await page.url() === url) return;
  try {
    await page.goto(url, { timeout: 14500 });
  } catch (error) {
    if (!String(error).includes('navigation committed')) throw error;
  }
}

async function waitForSearch(page) {
  await page.waitForFunction(selector => document.querySelector(selector) ||
    /登录后即可搜索|请完成安全验证|验证后继续访问|暂无搜索结果|没有找到相关视频|502 Bad Gateway/.test(document.body?.innerText ?? ''),
  cardSelector, { timeout: 8500 }).catch(() => {});
}

async function searchPageState(page, { terms, equipment }) {
  return page.evaluate(({ cardSelector, terms, equipment, titleTerms, excludeTitleTerms, aiTitleExchange }) => {
    const cards = [];
    const allCards = [];
    const ids = [];
    for (const card of document.querySelectorAll(cardSelector)) {
      const id = card.id.match(/^waterfall_item_(\d{10,24})$/)?.[1];
      if (!id || !card.getClientRects().length) continue;
      ids.push(id);
      const lines = card.innerText.split('\n').map(text => text.trim()).filter(Boolean);
      const dateIndex = lines.findIndex(text => text.startsWith('·'));
      const authorIndex = lines.findIndex((text, index) => text.startsWith('@') && (dateIndex < 0 || index < dateIndex));
      const title = lines.slice(2, authorIndex > 2 ? authorIndex : dateIndex > 2 ? dateIndex : undefined).join(' ');
      const publisher = authorIndex >= 0 ? lines[authorIndex].slice(1).trim() || lines[authorIndex + 1] || '' : '';
      const normalized = title.normalize('NFKC').toLowerCase();
      const cardInfo = { id, title, publisher, dateLabel: dateIndex >= 0 ? lines[dateIndex] : '' };
      const excluded = excludeTitleTerms.some(term => normalized.includes(term));
      if (aiTitleExchange && !excluded) allCards.push(cardInfo);
      if (excluded) {
        cards.push({ ...cardInfo, titleExcluded: true });
        continue;
      }
      if (titleTerms.length) {
        cards.push({ ...cardInfo, titleMatch: titleTerms.find(term => normalized.includes(term)) ?? '' });
        continue;
      }
      const edgeProcess = equipment === '床垫围边机' && /围边.{0,18}床垫|床垫.{0,18}围边/.test(normalized);
      if (!terms.some(term => normalized.includes(term)) && !edgeProcess) continue;
      if (equipment === '床垫围边机' && !/床垫|席梦思|床具|mattress/.test(normalized + publisher.toLowerCase())) continue;
      cards.push(cardInfo);
    }
    const lines = (document.body?.innerText ?? '').split('\n');
    return { cards, allCards, ids,
      login: lines.some(text => /登录后即可搜索|请完成安全验证|验证后继续访问/.test(text)),
      ended: lines.some(text => /^(?:暂时没有更多(?:了|内容|作品)?|没有更多(?:了|内容)|已经到底了|没有找到相关视频|暂无搜索结果)[。！!…\s]*$/.test(text.trim())),
    };
  }, { cardSelector, terms, equipment, titleTerms, excludeTitleTerms, aiTitleExchange });
}

function mergeVideo(videos, incoming) {
  const previous = videos.get(incoming.id);
  if (!previous || (!previous.titleExcluded && (
    incoming.titleExcluded || (incoming.titleMatch && !previous.titleMatch) ||
    (!previous.date && incoming.date && !previous.titleMatch)
  ))) {
    videos.set(incoming.id, { ...incoming, date: incoming.date || previous?.date || '' });
  } else if (!previous.date && incoming.date) {
    videos.set(incoming.id, { ...previous, date: incoming.date });
  }
}

function mergeTitleCandidate(videos, incoming) {
  const previous = videos.get(incoming.id);
  videos.set(incoming.id, previous ? {
    ...previous, title: previous.title || incoming.title, date: previous.date || incoming.date,
  } : incoming);
}

async function requestAiTitleLabels(videos) {
  if (!aiTitleExchange) return { status: 'fallback' };
  if (!videos.size) return { status: 'used', labels: {} };
  const start = Date.now();
  const stopAt = start + 50000;
  const input = new URL('titles.tmp', globalThis.workbenchSearchInput);
  const request = new URL('titles.json', globalThis.workbenchSearchInput);
  const response = new URL('title-result.json', globalThis.workbenchSearchInput);
  try {
    const titles = [...videos.values()].map(({ id, title }) => [id, title]);
    await fs.default.writeFile(input, JSON.stringify(titles), 'utf8');
    await fs.default.rename(input, request);
    while (Date.now() < stopAt) {
      try {
        return JSON.parse(await fs.readFile(response, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  } catch (error) {
    console.warn('AI title screening unavailable:', String(error));
  } finally {
    deadline += Date.now() - start;
  }
  return { status: 'fallback' };
}

async function openKeyword(worker, query) {
  const page = worker.page;
  try {
    await navigate(page, 'https://www.douyin.com/search/' + encodeURIComponent(query.keyword));
    await waitForSearch(page);
    const state = await searchPageState(page, query);
    if (state.ids.length || state.ended || state.login) return state;
  } catch {
    // Retry through the site's own search box if the direct result page fails.
  }
  if (verificationPage || Date.now() >= deadline) return null;
  await navigate(page, 'https://www.douyin.com/jingxuan');
  await page.waitForSelector(searchInput, { timeout: 10000 });
  await interact(async () => {
    await page.fill(searchInput, query.keyword);
    const receipt = await page.click('loc=role:button[name="搜索"]', { label: '提交抖音站内关键词' });
    if (receipt?.popups?.length) worker.page = task.page(receipt.popups[0].label);
  });
  if (verificationPage) return null;
  await waitForSearch(worker.page);
  return searchPageState(worker.page, query);
}

const filterOptions = page => page.evaluate(() => [...document.querySelectorAll('div,span,button')]
  .filter(el => !el.children.length && el.getClientRects().length &&
    ['综合排序', '最新发布', '半年内', '一天内', '一周内', '不限'].includes(el.textContent.trim()))
  .map(el => ({ name: el.textContent.trim(), style: el.className })));

async function applySearchFilters(page) {
  let options = await filterOptions(page);
  if (!options.some(option => option.name === '半年内')) {
    const lines = (await page.snapshot()).split('\n');
    const at = lines.findIndex(line => line.trim() === 'text "筛选"');
    const ref = lines.slice(Math.max(0, at - 4), at).reverse()
      .map(line => line.match(/\[ref=(\d+)\]/)?.[1]).find(Boolean);
    if (!ref) throw new Error('未找到抖音筛选入口');
    await page.click('text="筛选"', { label: '打开抖音筛选面板' });
    try {
      await page.waitForSelector('text="半年内"', { timeout: 2000 });
    } catch {
      await page.click('@' + ref, { label: '打开抖音筛选面板' });
      await page.waitForSelector('text="半年内"', { timeout: 5000 });
    }
    options = await filterOptions(page);
  }
  const styleFor = (name, available = options) => available.find(option => option.name === name)?.style;
  // The selected option shares the active style of the other default filters.
  const defaultStyle = options.filter(option => option.name === '不限').at(-1)?.style;
  if (!defaultStyle || !styleFor('综合排序') || !styleFor('半年内')) throw new Error('未能读取抖音筛选状态');
  if (styleFor('综合排序') !== defaultStyle) {
    await page.click('text="综合排序"', { label: '选择抖音综合排序' });
  }
  if (styleFor('半年内') !== defaultStyle) {
    await page.click('text="半年内"', { label: '只看半年内发布' });
  }
  await page.waitForFunction(activeStyle => {
    const selected = new Set([...document.querySelectorAll('div,span,button')]
      .filter(el => !el.children.length && el.getClientRects().length && el.className === activeStyle)
      .map(el => el.textContent.trim()));
    return selected.has('半年内') && selected.has('综合排序');
  }, defaultStyle, { timeout: 5500 });
}

async function scrollDown(page, selector, label) {
  const point = await page.evaluate(selector => {
    const last = [...document.querySelectorAll(selector)].findLast(node => node.getClientRects().length > 0);
    if (!last) return null;
    last.scrollIntoView({ block: 'center' });
    const rect = last.getBoundingClientRect();
    return {
      x: Math.max(8, Math.min(innerWidth - 8, (rect.left + rect.right) / 2)),
      y: Math.max(8, Math.min(innerHeight - 8, (rect.top + rect.bottom) / 2)),
    };
  }, selector);
  if (!point) return false;
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(0, selector === cardSelector ? 1300 : 850, { label });
  return true;
}

function checkSearchLogin(page, state) {
  if (!state.login) return false;
  verificationPage ??= page;
  return true;
}

async function searchPage(worker, query) {
  let state = await openKeyword(worker, query);
  const page = worker.page;
  if (!state) return { status: verificationPage ? 'paused' : 'timeout', ids: [], cards: [] };
  if (checkSearchLogin(page, state) || (state.ended && !state.ids.length)) return { status: state.login ? 'login' : 'done', ids: [], cards: [] };
  try {
    await interact(() => applySearchFilters(page));
    if (!verificationPage) await waitForSearch(page);
  } catch (error) {
    state = await searchPageState(page, query);
    if (!checkSearchLogin(page, state)) console.warn('Douyin filter unavailable:', String(error));
    return { status: state.login ? 'login' : 'unavailable', ids: [], cards: [] };
  }
  const matches = new Map(), seen = new Set();
  const all = new Map();
  let quiet = 0;
  let status = 'timeout';
  while (!verificationPage && Date.now() < deadline) {
    state = await searchPageState(page, query);
    const previous = seen.size;
    state.ids.forEach(id => seen.add(id));
    for (const card of state.allCards) {
      mergeTitleCandidate(all, { ...card, date: publishedDate(card.dateLabel), keyword: query.keyword });
    }
    for (const card of state.cards) {
      const date = publishedDate(card.dateLabel);
      mergeVideo(matches, { ...card, date, keyword: query.keyword });
    }
    if (checkSearchLogin(page, state)) { status = 'login'; break; }
    if (state.ended) { status = 'done'; break; }
    quiet = seen.size === previous ? quiet + 1 : 0;
    if (quiet >= 2) { status = 'stalled'; break; }
    const scrolled = await interact(() => scrollDown(page, cardSelector, '加载更多抖音作品'));
    if (verificationPage || Date.now() >= deadline) break;
    if (!scrolled) { status = 'stalled'; break; }
    await page.waitForFunction(({ prior, selector }) => {
      const known = new Set(prior);
      return [...document.querySelectorAll(selector)].some(card => {
        const id = card.id.match(/^waterfall_item_(\d{10,24})$/)?.[1];
        return Boolean(id && !known.has(id) && card.getClientRects().length);
      }) ||
        /请完成安全验证|暂时没有更多|没有找到相关视频/.test(document.body?.innerText ?? '');
    }, { prior: [...seen], selector: cardSelector }, { timeout: 4800 }).catch(() => {});
  }
  return {
    status: status === 'timeout' && verificationPage ? 'paused' : status,
    ids: [...seen], cards: [...matches.values()], allCards: [...all.values()],
  };
}

function commentPageState(page) {
  return page.evaluate(({ itemSelector, listSelector }) => {
    const list = document.querySelector(listSelector);
    const heading = document.querySelector('h1')?.innerText?.trim() ?? '';
    const text = list?.innerText ?? '';
    const body = document.body?.innerText ?? '';
    const counter = document.querySelector('[data-e2e="feed-comment-icon"]')?.innerText.trim() ?? '';
    const rows = [...(list?.querySelectorAll(itemSelector) ?? [])]
      .filter(row => row.getClientRects().length && !row.parentElement?.closest(itemSelector))
      .map(row => {
        const info = row.querySelector('.comment-item-info-wrap');
        const author = info?.querySelector('a') ?? info?.firstElementChild;
        const avatar = row.querySelector(':scope > .comment-item-avatar img');
        const id = row.querySelector('[data-e2e="video-comment-more"] [id^="tooltip_"]')
          ?.id.match(/^tooltip_(\d+)$/)?.[1] ?? null;
        const profileUrl = author instanceof HTMLAnchorElement ? author.href : null;
        let avatarUrl = avatar?.currentSrc || avatar?.src || null;
        if (!avatarUrl?.startsWith('https://') && id && profileUrl) {
          // Off-screen rows can have an empty avatar container until they enter the viewport.
          const profilePath = new URL(profileUrl).pathname;
          const key = Object.keys(row).find(name => name.startsWith('__reactFiber$'));
          for (let node = row[key], depth = 0; node && depth < 8; node = node.return, depth++) {
            const comment = node.memoizedProps?.commentInfo;
            const user = comment?.user;
            if (String(comment?.cid) !== id || '/user/' + user?.secUid !== profilePath) continue;
            const urls = user?.avatarThumb?.urlList;
            if (Array.isArray(urls)) avatarUrl = urls.find(url => typeof url === 'string' && url.startsWith('https://')) || null;
            break;
          }
        }
        const content = info?.nextElementSibling;
        const date = content?.nextElementSibling;
        return {
          id,
          author: author?.innerText.trim() ?? '',
          profileUrl,
          avatarUrl,
          text: content?.innerText.trim() ?? '',
          time: date?.innerText.split('\n')[0]?.split('·')[0]?.trim() ?? '',
        };
      });
    return {
      heading,
      published: body.match(/发布时间[：:\s]*(\d{4}-\d{2}-\d{2})/)?.[1] ?? '',
      publisher: [...document.querySelectorAll('[data-e2e="user-info"] a')]
        .map(link => link.innerText.trim()).find(Boolean) ?? '',
      displayed: /^\d+$/.test(counter) ? Number(counter) : counter === '抢首评' ? 0 : null,
      rows,
      hasList: !!list,
      finished: /暂时没有更多评论|暂无评论|还没有评论/.test(text),
      limited: /登录后可查看更多评论/.test(text),
      login: /请完成安全验证|验证后继续访问/.test(body) || (!list && /扫码登录|登录后免费畅享/.test(body)),
    };
  }, { itemSelector, listSelector });
}

async function readVideo(page, video) {
  await navigate(page, 'https://www.douyin.com/video/' + video.id);
  await page.waitForFunction(() => /发布时间|请完成安全验证|验证后继续访问/.test(document.body?.innerText ?? ''),
    undefined, { timeout: 7000 }).catch(() => {});
  let state = await commentPageState(page);
  if (state.login) return { ...video, login: true };
  const date = state.published || (needsDateCheck(video.date) ? '' : video.date);
  if (!date || !inRange(date)) return { ...video, date, skipped: true };
  if (!state.rows.length && !state.finished && state.displayed !== 0) {
    await page.waitForFunction(({ itemSelector, listSelector }) => document.querySelector(itemSelector) ||
      /暂无评论|还没有评论/.test(document.querySelector(listSelector)?.innerText ?? ''),
    { itemSelector, listSelector }, { timeout: 6000 }).catch(() => {});
    state = await commentPageState(page);
  }

  const rows = new Map();
  let quiet = 0;
  while (true) {
    const previous = rows.size;
    for (const row of state.rows) rows.set(row.id ?? JSON.stringify([row.author, row.text, row.time]), row);
    if (rows.size === previous) quiet++; else quiet = 0;
    if (state.login || state.finished || state.limited || state.displayed === 0 || !rows.size ||
        (state.displayed !== null && rows.size >= state.displayed) || quiet >= 2 || Date.now() >= deadline) break;
    if (!await scrollDown(page, itemSelector, '继续加载作品评论')) break;
    await page.waitForFunction(({ itemSelector, listSelector, count }) =>
      document.querySelectorAll(itemSelector).length > count ||
      /暂时没有更多评论|登录后可查看更多评论/.test(document.querySelector(listSelector)?.innerText ?? ''),
    { itemSelector, listSelector, count: state.rows.length }, { timeout: 5000 }).catch(() => {});
    state = await commentPageState(page);
  }
  const complete = !state.limited && (state.finished || state.displayed === 0 ||
    (state.displayed !== null && rows.size >= state.displayed));
  return {
    ...video, date, title: state.heading || video.title, publisher: video.publisher || state.publisher,
    rows: [...rows.values()], accessed: state.hasList || state.displayed === 0, complete, login: state.login,
  };
}

let handedOff = false;
try {
  const keywordDetails = [];
  const visible = new Set();
  const related = new Map();
  const all = new Map();
  const resolvedDates = new Map();
  const videos = [];
  const workers = [{ page: firstPage }];
  if (queries.length > 1) {
    try { workers.push({ page: await task.newPage() }); }
    catch (error) { console.warn('Could not open a second search tab:', String(error)); }
  }
  for (let offset = 0; offset < queries.length; offset += workers.length) {
    const batch = queries.slice(offset, offset + workers.length);
    const results = await Promise.all(batch.map(async (query, index) => {
      if (verificationPage || Date.now() >= deadline) {
        return { status: verificationPage ? 'paused' : 'timeout', ids: [], cards: [] };
      }
      try { return await searchPage(workers[index], query); }
      catch (error) {
        console.warn('Douyin search unavailable:', String(error));
        return { status: verificationPage ? 'paused' : 'unavailable', ids: [], cards: [] };
      }
    }));
    // Merge in keyword order so completion timing does not change video priority.
    for (const [index, result] of results.entries()) {
      keywordDetails.push({ keyword: batch[index].keyword, status: result.status, count: result.ids.length });
      result.ids.forEach(id => visible.add(id));
      for (const card of result.allCards ?? []) mergeTitleCandidate(all, card);
      for (const card of result.cards) {
        mergeVideo(related, card);
      }
    }
  }
  if (verificationPage) {
    await verificationPage.cdp('Page.bringToFront').catch(() => {});
    await task.handOff();
    handedOff = true;
  }
  for (const video of related.values()) {
    if (video.titleExcluded) all.delete(video.id);
  }
  const aiResult = aiTitleRequested && !handedOff ? await requestAiTitleLabels(all) : null;
  const aiUsed = aiResult?.status === 'used';
  const relevantVideos = aiUsed ? [...all.values()].filter(video => aiResult.labels[video.id] === 'R')
    : [...related.values()].filter(video => !video.titleExcluded);
  const dateCandidates = relevantVideos.filter(video => inRange(video.date) || needsDateCheck(video.date));
  const useTitleTerms = !aiUsed && titleTerms.length;
  const priority = useTitleTerms ? dateCandidates.filter(video => video.titleMatch) : dateCandidates;
  const unconfirmed = useTitleTerms ? dateCandidates.filter(video => !video.titleMatch) : [];
  const samples = unconfirmed.slice(0, 3);
  const targets = [];
  for (const [index, sample] of samples.entries()) {
    targets.push(...priority.slice(index * 5, (index + 1) * 5), sample);
  }
  targets.push(...priority.slice(samples.length * 5));
  const titleReview = !aiUsed && (titleTerms.length || excludeTitleTerms.length) ? {
    matched: titleTerms.length ? priority.length : 0,
    excluded: related.size - relevantVideos.length,
    sampled: samples.length,
    notSelected: unconfirmed.length - samples.length,
  } : null;
  const aiTitleReview = aiResult ? {
    status: aiResult.status, usage: aiResult.usage ?? null,
    ...(aiUsed ? {
      screened: all.size, related: relevantVideos.length,
      uncertain: Object.values(aiResult.labels).filter(label => label === 'U').length,
      excluded: [...related.values()].filter(video => video.titleExcluded).length,
    } : {}),
  } : null;
  for (const video of targets) {
    if (handedOff || Date.now() >= deadline) break;
    let result;
    try { result = await readVideo(workers[0].page, video); }
    catch {
      result = needsDateCheck(video.date) ? { ...video, date: '', skipped: true }
        : { ...video, rows: [], accessed: false, complete: false };
    }
    if (!result.login || result.rows) {
      videos.push(result);
      resolvedDates.set(video.id, result.date);
    }
    if (result.login) {
      await task.handOff();
      handedOff = true;
    }
  }
  if (!handedOff) await task.finish({ keep: [] });
  const dates = relevantVideos.map(video => resolvedDates.get(video.id) ?? (needsDateCheck(video.date) ? '' : video.date));
  console.log('WORKBENCH_RESULT ' + JSON.stringify({
    state: handedOff ? 'login' : 'done', videos, planned: targets.length,
    budgetExhausted: Date.now() >= deadline && videos.length < targets.length,
    searchLimited: keywordDetails.some(result => result.status !== 'done'),
    searchedKeywords: keywordDetails.filter(result => result.count || result.status === 'done').map(result => result.keyword),
    keywordDetails, discovered: visible.size, related: relevantVideos.length, titleReview, aiTitleReview,
    eligible: dates.filter(inRange).length, unknownPublication: dates.filter(date => !date).length,
  }));
} catch (error) {
  if (!handedOff) await task.finish({ keep: [] }).catch(() => {});
  throw error;
}
