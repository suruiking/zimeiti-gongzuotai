import { appendTagsToDescription } from "./shared/payload.js";
import { prepareBilibiliCreatorTab, verifyPublisherAccount } from "./workbench-accounts.js";

export const managementPages = {
  wechat: "https://channels.weixin.qq.com/platform/post/list",
  douyin: "https://creator.douyin.com/creator-micro/content/manage",
  xiaohongshu: "https://creator.xiaohongshu.com/new/note-manager",
  bilibili: "https://member.bilibili.com/platform/upload-manager/article",
};
const recentManagementRows = new Map();

// Injected in the management tab. Only read the creator's own management list.
export async function readWorkRows(platform, management, collect = false, page = 1) {
  const count = value => {
    if (typeof value === "string" && /^\d+$/u.test(value)) value = Number(value);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  const metrics = (...values) => Object.fromEntries(
    ["views", "likes", "comments", "shares"].map((key, index) => [key, count(values[index])]));
  const millis = value => {
    const timestamp = Number(value);
    return Number.isFinite(timestamp) && timestamp > 0 ? (timestamp >= 1e12 ? timestamp : timestamp * 1000) : null;
  };
  const scheduledTime = text => {
    const date = text.match(/(?:定时发布|定时发表|定时投稿|已预约|将于)\s*(?:于|时间[：:]?)?\s*(\d{4})[-年/.](\d{1,2})[-月/.](\d{1,2})日?\s*(\d{1,2}):(\d{2})/) ??
      text.match(/(\d{4})[-年/.](\d{1,2})[-月/.](\d{1,2})日?\s*(\d{1,2}):(\d{2})\s*(?:定时发布|定时发表|定时投稿|已预约)/);
    return date ? Date.UTC(+date[1], +date[2]-1, +date[3], +date[4]-8, +date[5]) : null;
  };
  const deletionLabel = text => /^(?:笔记|作品|视频|稿件)?已删除$/.test((text || "").trim());

  if (location.origin !== new URL(management).origin) return [];
  const path = location.pathname.replace(/\/$/, "");
  if (platform === "wechat") {
    if (!["/micro/content/post/list", "/platform/post/list"].includes(path)) return [];
    const root = document.querySelector("wujie-app")?.shadowRoot ||
      document.querySelector('iframe[src*="/micro/content/post/list"]')?.contentDocument || document;
    return [...root.querySelectorAll(".post-feed-item")].filter(card => card.getClientRects().length).map(card => {
      const post = card.__vue__?.$props?.post || card.__vueParentComponent?.props?.post;
      if (post?.mediaType !== 4 || typeof post.objectId !== "string") return null;
      const labels = card.querySelector(".posted-info")?.innerText || "";
      const cardStatusText = (card.innerText || "").replace(post.desc?.description || "", "")
        .replace(post.desc?.shortTitle?.[0]?.shortTitle || (typeof post.desc?.shortTitle === "string" ? post.desc.shortTitle : ""), "");
      const scheduled = scheduledTime(labels) || scheduledTime(cardStatusText);
      const share_url = [...card.querySelectorAll("a[href]")].map(a => a.href).find(url =>
        /^https:\/\/(?:weixin\.qq\.com\/sph|channels\.weixin\.qq\.com\/s)\/[\w-]+$/.test(url));
      const status = labels.split("\n").some(deletionLabel) ? "deleted"
        : /审核不通过|未通过审核|发表失败/.test(labels) ? "failed"
        : /私密|仅自己|不可见|已下架|已删除|草稿/.test(labels) ? ""
        : scheduled ? scheduled <= Date.now() && /审核中/.test(labels) ? "review" : "submitted"
        : /审核中/.test(labels) ? "review"
        : post.status === 1 && post.visibleType === 1 && post.createTime * 1000 <= Date.now() &&
          !/定时|预约|私密|仅自己|不可见|已下架/.test(labels) && card.querySelector(".post-data") ? "published" : "";
      return { id: post.objectId, title: post.desc?.shortTitle?.[0]?.shortTitle ?? post.desc?.shortTitle, description: post.desc?.description,
        time: scheduled || millis(post.createTime), created_at: millis(post.createTime), status, share_url, cover_url: post.thumbUrl || post.desc?.media?.[0]?.coverUrl,
        ...(collect && { metrics: metrics(post.readCount, post.likeCount, post.commentCount, post.forwardCount) }) };
    }).filter(Boolean);
  }
  if (path !== new URL(management).pathname) return [];
  if (platform === "bilibili") {
    const response = await fetch("/x/web/archives?status=is_pubing%2Cpubed%2Cnot_pubed&pn=" + page + "&ps=50&coop=1",
      { credentials: "same-origin", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (!response.ok) {
      if (collect) throw new Error("作品列表读取失败");
      return [];
    }
    const data = await response.json();
    if (data.code !== 0 || !Array.isArray(data.data?.arc_audits)) {
      if (collect) throw new Error("作品列表返回异常");
      return [];
    }
    return data.data.arc_audits.map(({ Archive: a, stat }) => {
      const labels = a?.state_desc || "";
      const scheduled = millis(a?.dtime) || (/定时|预约/.test(labels)
        ? scheduledTime(labels) || [millis(a?.ptime), millis(a?.pubdate)].find(time => time > Date.now()) : null);
      const reserved = scheduled && (scheduled > Date.now() || /定时|预约/.test(labels));
      const status = deletionLabel(labels) ? "deleted"
        : a?.state === -2 || /审核不通过|未通过审核|投稿失败/.test(labels) ? "failed"
        : /私密|仅自己|不可见|已删除|草稿|已下架/.test(labels) ? ""
        : reserved ? scheduled <= Date.now() && a?.state === -1 ? "review" : "submitted"
        : a?.state === 0 ? "published" : a?.state === -1 ? "review" : "";
      return { id: a?.bvid, title: a?.title, cover_url: a?.cover,
        time: reserved ? scheduled : millis(a?.pubdate) || millis(a?.ptime) || millis(a?.ctime), created_at: millis(a?.ctime),
        status, ...(collect && { metrics: metrics(stat?.view, stat?.like, stat?.reply, stat?.share) }) };
    });
  }
  const root = document;
  const selector = { xiaohongshu: ".note-card",
    douyin: '[class*="video-card-"],[data-aweme-id],[data-work-id],a[href*="douyin.com/video/"]' }[platform];
  const rows = [];
  for (const node of root.querySelectorAll(selector)) {
    if (!node.getClientRects().length || node.closest('[hidden],[aria-hidden="true"]')) continue;
    let card = node, title, id, video;
    if (platform === "xiaohongshu") {
      try { id = JSON.parse(card.dataset.impression).noteTarget.value.noteId; } catch { /* link fallback */ }
      id ||= card.querySelector('a[href*="/explore/"]')?.href.match(/\/explore\/([a-f0-9]{24})/)?.[1];
      title = card.querySelector(".note-card__title")?.innerText;
    } else if (node.matches('[class*="video-card-"]')) {
      // New management cards can omit the public anchor. Only read the rendered item's metadata.
      let fiber = node[Object.keys(node).find(k => k.startsWith("__reactFiber"))];
      for (let i = 0; fiber && i < 25; i++, fiber = fiber.return) {
        video = Object.values(fiber.memoizedProps || {}).find(value =>
          typeof value?.aweme_id === "string" && value.desc !== undefined);
        if (video) break;
      }
      if (!video) continue;
      id = video.aweme_id;
      title = video.item_title || video.desc;
    } else {
      id = node.dataset.awemeId || node.dataset.workId || node.href?.match(/\/video\/(\d+)/)?.[1];
      for (let i = 0; card && i < 6 && !card.innerText.includes("编辑作品"); i++) card = card.parentElement;
      if (!card || card.innerText.split("编辑作品").length !== 2) continue;
      title = card.querySelector('[class*="title"]')?.innerText || card.innerText.split("\n")[0];
    }
    const text = card.innerText.replace(title || "", "").replace(video?.desc || "", "");
    const stamp = text.match(/(\d{4})[-年/.](\d{1,2})[-月/.](\d{1,2})日?\s+(\d{1,2}):(\d{2})/);
    const shortStamp = text.match(/(?:^|\s)(\d{1,2})[-月/.](\d{1,2})日?\s+(\d{1,2}):(\d{2})/);
    const relativeStamp = text.match(/(今天|昨天|前天)\s*(\d{1,2}):(\d{2})/);
    const beijing = new Date(Date.now() + 8 * 3600000);
    let visibleTime = stamp ? Date.UTC(+stamp[1], +stamp[2]-1, +stamp[3], +stamp[4]-8, +stamp[5]) : null;
    if (!visibleTime && relativeStamp) {
      const offset = { 今天: 0, 昨天: 1, 前天: 2 }[relativeStamp[1]];
      visibleTime = Date.UTC(beijing.getUTCFullYear(), beijing.getUTCMonth(), beijing.getUTCDate() - offset,
        +relativeStamp[2]-8, +relativeStamp[3]);
    }
    if (!visibleTime && shortStamp) {
      const year = beijing.getUTCFullYear();
      visibleTime = Date.UTC(year, +shortStamp[1]-1, +shortStamp[2], +shortStamp[3]-8, +shortStamp[4]);
      if (visibleTime > Date.now() + 86400000) {
        visibleTime = Date.UTC(year-1, +shortStamp[1]-1, +shortStamp[2], +shortStamp[3]-8, +shortStamp[4]);
      }
    }
    const publishTime = millis(video?.publish_time);
    const noteCreatedAt = platform === "xiaohongshu" && /^[0-9a-f]{24}$/i.test(id || "")
      ? millis(parseInt(id.slice(0, 8), 16)) : null;
    const createdAt = millis(video?.create_time) || (noteCreatedAt && noteCreatedAt <= Date.now() + 300000 ? noteCreatedAt : null);
    const reservationTime = scheduledTime(text) || (platform === "douyin" && publishTime && publishTime > Date.now() ? publishTime : null);
    const time = reservationTime || publishTime || createdAt || visibleTime;
    const statusFlag = value => value === true || value === 1 || value === "1";
    const explicitlyDeleted = statusFlag(video?.status?.is_delete) ||
      (platform === "xiaohongshu" && [...card.querySelectorAll('[class*="status"],[class*="state"]')]
        .some(element => deletionLabel(element.innerText)));
    const status = explicitlyDeleted ? "deleted"
      : /审核不通过|审核未通过|未通过审核|发布失败|笔记未通过/.test(text) ? "failed"
      : /草稿|已删除|仅自己可见|已下架|私密|不可见/.test(text) || statusFlag(video?.status?.is_delete) ||
        (video?.status?.private_status != null && Number(video.status.private_status) !== 0) ? ""
      : reservationTime ? reservationTime <= Date.now() && /审核中|审核进行中/.test(text) ? "review" : "submitted"
      : /定时发布|定时发表|已预约|未发布/.test(text) ? ""
      : statusFlag(video?.status?.in_reviewing) || /审核中|审核进行中/.test(text) ? "review"
      : /已发布|已发表|发布于|发表于/.test(text) ? "published" : "";
    let observed;
    if (platform === "xiaohongshu") {
      const stats = [...card.querySelectorAll(".note-card__stat")];
      if (stats.length === 5) {
        const values = stats.map(element => element.innerText.trim().replace(/[,，]/g, ""));
        observed = metrics(values[0], values[2], values[1], values[4]);
      }
    } else if (collect && video) {
      const s = video.statistics;
      observed = metrics(s?.play_count, s?.digg_count, s?.comment_count, s?.share_count);
    }
    // Management cards include action buttons such as "删除作品", even for published videos.
    const notPublished = /定时发布|定时发表|已预约|未发布|草稿|审核中|审核进行中|未通过审核|审核不通过|审核未通过|发布失败|已删除|删除中|仅自己可见|已下架|下架中|私密|不可见/.test(text);
    const listed = !notPublished && time > 0 && time <= Date.now() &&
      (platform === "xiaohongshu" ? Object.values(observed ?? {}).some(value => value !== null) :
        !!video?.statistics && !statusFlag(video?.status?.in_reviewing) && !statusFlag(video?.status?.is_delete) &&
        (video?.status?.private_status == null || Number(video.status.private_status) === 0));
    const image = card.querySelector('img[class*="cover"],[class*="cover"] img');
    const cover_url = video?.video?.cover?.url_list?.[0] || image?.currentSrc || image?.src;
    rows.push({ id, title, cover_url, time, created_at: createdAt, status: status || (listed ? "published" : ""), ...(collect && { metrics: observed }) });
  }
  return rows;
}

// Only operate list navigation controls in the temporary creator management tab.
export function advanceCreatorWorkList(platform, management) {
  if (location.origin !== new URL(management).origin) return "none";
  const path = location.pathname.replace(/\/$/, "");
  if (platform === "wechat" ? !["/micro/content/post/list", "/platform/post/list"].includes(path)
    : path !== new URL(management).pathname) return "none";
  const root = platform === "wechat" ? document.querySelector("wujie-app")?.shadowRoot ||
    document.querySelector('iframe[src*="/micro/content/post/list"]')?.contentDocument || document : document;
  const visible = element => element.getClientRects().length && !element.closest('[hidden],[aria-hidden="true"]');
  const navs = [...root.querySelectorAll('[class*="pagination"],[class*="pager"],[aria-label*="分页"]')].filter(visible);
  const controls = [...new Set(navs.flatMap(nav => [...nav.querySelectorAll('button,a,[role="button"],li')]))];
  const next = controls.find(element => visible(element) &&
    /^(下一页|Next|Next page|›|»|>)(?:\s*)$/i.test((element.getAttribute("aria-label") || element.title || element.innerText || "").trim()));
  if (next) {
    if (next.disabled || next.getAttribute("aria-disabled") === "true" || /(?:^|[\s_-])disabled(?:$|[\s_-])/.test(String(next.className))) return "end";
    next.click();
    return "next";
  }
  const text = root.body?.innerText || root.textContent || "";
  if (/没有更多作品|没有更多笔记|没有更多视频|已加载全部|已经到底了|暂无作品|暂无视频|暂无稿件|暂无投稿/.test(text)) return "end";
  const selector = { wechat: ".post-feed-item", xiaohongshu: ".note-card", douyin: '[class*="video-card-"],[data-aweme-id],[data-work-id]' }[platform];
  const last = selector && [...root.querySelectorAll(selector)].filter(visible).at(-1);
  if (!last) return "none";
  last.scrollIntoView({ block: "end", behavior: "instant" });
  for (let element = last.parentElement; element; element = element.parentElement) {
    if (element.scrollHeight > element.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(element).overflowY)) {
      element.scrollTop = element.scrollHeight;
      break;
    }
  }
  return "scroll";
}

export function matchWork(task, rows) {
  const norm = s => String(s || "").replace(/\s+/g, " ").trim();
  const reference = [task.submitted_at, task.scheduled_at].filter(Boolean).map(Date.parse);
  const earliest = Date.parse(task.created_at || task.submitted_at) - 60000;
  const latest = Date.now() + 300000;
  const planned = Date.parse(task.scheduled_at);
  // A manual recovery can remove punctuation rejected by the creator form.
  // Require the full description, the equivalent title and the normal time checks.
  const wechatTitleKey = value => norm(value).normalize("NFKC").replace(/[\s\p{P}]+/gu, "");
  const sameDescription = row => Boolean(norm(task.description)) &&
    [task.description, appendTagsToDescription(task.description, task.tags)].some(value => norm(value) === norm(row.description));
  const correctedWechatTitle = row => task.platform === "wechat" && task.manual &&
    norm(task.title) && norm(row.title) !== norm(task.title) &&
    wechatTitleKey(task.title) === wechatTitleKey(row.title) &&
    sameDescription(row);
  const priority = row => {
    if (task.work_id) return row.id === task.work_id ? 4 : 0;
    const nameMatches = typeof row.title === "string" && norm(task.title) && norm(row.title) === norm(task.title);
    const textMatches = task.platform === "wechat" && !norm(row.title) && sameDescription(row);
    if (!(nameMatches || textMatches || correctedWechatTitle(row)) || !(row.time > 0)) return 0;
    if (task.strict_creation && !(row.created_at >= earliest && row.created_at <= latest)) return 0;
    if (row.status === "submitted") {
      if (Math.abs(row.time - planned) < 60000) return 3;
      return task.manual && row.created_at >= earliest && row.created_at <= latest && row.time >= row.created_at ? 2 : 0;
    }
    if (Math.abs(row.time - planned) <= 300000 && row.time <= latest) return 3;
    if (task.manual) {
      if (row.time < earliest || row.time > latest) return 0;
      return row.created_at >= earliest && row.created_at <= latest ? 2 : 1;
    }
    return reference.some(ts => Math.abs(row.time - ts) <= 300000) ? 1 : 0;
  };
  const ranked = rows.map(row => ({ row, rank: priority(row) })).filter(item => item.rank > 0);
  const best = Math.max(0, ...ranked.map(item => item.rank));
  const candidates = ranked.filter(item => item.rank === best).map(item => item.row);
  const row = candidates[0];
  if (!row?.id || !row.status || row.status === "deleted" || candidates.some(r => r.id !== row.id || r.status !== row.status)) return null;
  if (row.status === "published" && (row.time > latest || planned > Date.now() && !task.manual && !task.work_id)) return null;
  return { work_id: row.id, status: row.status, share_url: row.share_url || "", observed_at: row.time ? new Date(row.time).toISOString() : null,
    ...(task.attempt_id && { attempt_id: task.attempt_id }),
    ...(task.platform === "wechat" && (!norm(row.title) || correctedWechatTitle(row)) && { matched_by_description: true }),
    ...(row.created_at && { platform_created_at: new Date(row.created_at).toISOString() }) };
}

function confirmsEmptyWorkList(platform, management) {
  const expected = new URL(management);
  if (location.origin !== expected.origin || location.pathname.replace(/\/$/, "") !== expected.pathname) return false;
  const root = platform === "wechat" ? document.querySelector("wujie-app")?.shadowRoot ?? document : document;
  const text = root.body?.innerText || root.textContent || "";
  return /^(?:暂无作品|暂无视频|暂无笔记|暂无稿件|暂无投稿|一个稿件都没有，请换个筛选条件)$/m.test(text);
}

export async function readPublication(task, reuseRecent = false, windowId) {
  const platform = task.platform || "douyin";
  const url = managementPages[platform];
  if (!url || !task.account_id) return null;
  const key = windowId + "|" + platform + "|" + task.account_id;
  if (reuseRecent && !task.retry_check) {
    const cached = recentManagementRows.get(key);
    if (cached && Date.now() - cached.at < 15000) {
      const match = matchWork(task, cached.rows);
      if (match) return match;
      if (platform !== "bilibili" || !task.scheduled_at) return { note: "已查平台作品管理，暂未找到唯一匹配的作品。", completed: true };
    }
  }
  if (platform === "bilibili") await prepareBilibiliCreatorTab();
  const { id: tabId } = await chrome.tabs.create({ url, active: false, windowId });
  try {
    for (let i = 0; i < 32; i++) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete" && tab.url?.startsWith(new URL(url).origin + "/")) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (!await verifyPublisherAccount(tabId, platform, task.account_id)) throw new Error("未能核对绑定账号，请检查官网登录状态");
    let lastRows = [];
    const rounds = platform === "bilibili" ? (task.scheduled_at ? 4 : 1) : 10;
    for (let i = 0; i < rounds; i++) {
      const frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: platform === "wechat" }, world: ["douyin", "wechat"].includes(platform) ? "MAIN" : "ISOLATED",
        func: readWorkRows, args: [platform, url] });
      const rows = frames.flatMap(f => f.result || []);
      if (platform === "bilibili" && task.scheduled_at && rows.length >= 50 && !matchWork(task, rows)) {
        for (let page = 2; page <= 3; page++) {
          const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func: readWorkRows,
            args: [platform, url, false, page] });
          rows.push(...(frame?.result ?? []));
          if ((frame?.result?.length ?? 0) < 50 || matchWork(task, rows)) break;
        }
      }
      if (rows.length) {
        lastRows = rows;
        recentManagementRows.set(key, { at: Date.now(), rows });
      }
      const match = matchWork(task, rows);
      if (match) return match;
      if (i + 1 < rounds) await new Promise(resolve => setTimeout(resolve, platform === "bilibili" ? 1500 : 800));
    }
    const norm = value => String(value || "").normalize("NFKC").replace(/[\s\u200B\uFEFF]+/g, "");
    const matching = lastRows.filter(row => norm(row.title) === norm(task.title) || task.work_id && row.id === task.work_id);
    if (!lastRows.length) {
      const frames = await chrome.scripting.executeScript({ target: { tabId }, func: confirmsEmptyWorkList, args: [platform, url] }).catch(() => []);
      return frames.some(frame => frame.result === true)
        ? { note: "平台作品列表显示暂无作品。", completed: true }
        : { note: "作品管理页尚未读取到作品，请稍后回查。", completed: false };
    }
    const note = !matching.length ? `已读取 ${lastRows.length} 条作品，未找到同标题作品`
      : `找到 ${matching.length} 条同名作品，编号 ${matching.filter(row => row.id).length} 条、有效时间 ${matching.filter(row => row.time > 0 && row.time <= Date.now()).length} 条、明确状态 ${matching.filter(row => row.status).length} 条，暂时无法唯一核实`;
    return { note, completed: true };
  } finally {
    await chrome.tabs.remove(tabId).catch(() => {});
  }
}
