(() => {
  window.ShortVideoPublisherAdapters ||= {};
  const sites = {
    x: ["https://x.com", "X", '[role="dialog"] [data-testid="tweetTextarea_0"][contenteditable="true"]', '[role="dialog"] input[data-testid="fileInput"]'],
    instagram: ["https://www.instagram.com", "Instagram", '[role="dialog"] [contenteditable="true"][role="textbox"],[role="dialog"] textarea', '[role="dialog"] input[type=file][accept*="video"]'],
  };
  const visible = el => el.getClientRects().length && !el.closest('[aria-hidden="true"]');
  const one = (selector, root = document) => {
    const options = [...root.querySelectorAll(selector)].filter(visible);
    return options.length === 1 ? options[0] : null;
  };
  const click = (selector, pattern) => {
    const options = [...document.querySelectorAll(selector)].filter(el => visible(el) &&
      pattern.test((el.getAttribute("aria-label") || el.innerText || "").trim()));
    if (options.length === 1) options[0].click();
  };
  const normalize = text => String(text || "").replace(/[\s\u200b]+/g, " ").trim();
  for (const [platform, [origin, name, editor, file]] of Object.entries(sites)) {
    window.ShortVideoPublisherAdapters[platform] = async (task, bridge, utils) => {
      if (location.origin !== origin || window !== window.top || task.publishAccountId || task.nativeScheduleAt) {
        throw new Error("请在对应平台的发布页手动确认发表");
      }
      const progress = message => bridge.updateStatus({ status: "filling", active: true, message: name + " · " + message });
      const dialog = () => one('[role="dialog"]');
      if (platform === "instagram" && !dialog()) {
        const create = await utils.waitFor(() => one('svg[aria-label="New post"],svg[aria-label="新帖子"]'), { timeout: 12000 }).catch(() => null);
        if (create) create.closest('a,[role="link"],[role="button"],button')?.click();
        else click('a,[role="link"],[role="button"]', /^(创建|新建|Create)$/i);
        await utils.sleep(1000);
        if (!dialog()) click('a,[role="link"],[role="menuitem"]', /^(帖子|发帖|Post)$/i);
      }
      await progress("请核对登录账号，如未打开编辑器，请在本页选择创建帖子并打开视频上传区");
      const composer = () => {
        if (platform === "x") return location.pathname.startsWith("/compose/") && one(editor);
        const box = dialog();
        if (!box) return null;
        const label = [box.getAttribute("aria-label"), box.innerText].join(" ");
        if (platform === "instagram") return /创建新帖|新帖子|新贴文|Create new post|Drag photos|拖放照片/i.test(label) && box;
      };
      const input = () => {
        if (!composer()) return null;
        const matches = [...document.querySelectorAll(file)];
        return matches.length === 1 && !matches[0].disabled ? matches[0] : null;
      };
      const upload = await utils.waitFor(input,{ timeout: 90000, message: "未找到唯一的发帖视频上传区，请检查登录状态和创建帖子页面" });
      const existing = one(editor);
      if (upload.files?.length || normalize(existing?.value || existing?.innerText)) throw new Error("编辑器已有草稿，请先处理原内容");
      const video = await bridge.getFile("video");
      if (input() !== upload || upload.files?.length || normalize(existing?.value || existing?.innerText)) throw new Error("编辑页已变化，已停止上传");
      await utils.uploadFile(video, { kind: "video", inputSelector: file });
      if (platform === "instagram") {
        await progress("正在进入说明页，请在发表前核对裁剪与原声");
        await utils.waitFor(() => one('[role="dialog"] video') || one('[role="dialog"] svg[aria-label*="crop" i],[role="dialog"] svg[aria-label*="裁剪"]'),
          {timeout: 90000, message: "未检测到视频裁剪页，请在 Instagram 检查视频"});
        const crop = one('[role="dialog"] svg[aria-label*="crop" i],[role="dialog"] svg[aria-label*="裁剪"]')?.closest('button,[role="button"]');
        if (crop) {
          crop.click();
          await utils.sleep(350);
          click('[role="dialog"] button,[role="dialog"] [role="button"]', /^(原版|原始比例|Original)$/i);
          await utils.sleep(350);
        }
        for (let i = 0; i < 2; i++) {
          const step = await utils.waitFor(() => one(editor) ||
            [...document.querySelectorAll('[role="dialog"] button,[role="dialog"] [role="button"]')]
              .find(el => visible(el) && /^(下一步|继续|Next)$/i.test(el.innerText.trim()) && el.getAttribute("aria-disabled") !== "true"),
            { timeout: 90000, message: "已选择视频，请在 Instagram 检查裁剪并继续填写" });
          if (step.matches(editor)) break;
          step.click();
          await utils.sleep(1200);
        }
      }
      const field = await utils.waitFor(() => one(editor), { timeout: 60000, message: "视频已选择，未找到唯一的正文栏，请在官网核对" });
      const read = () => normalize(field.value || field.innerText);
      if (read()) throw new Error("正文已有内容，已保留原文，请在官网核对");
      const caption = [task.title, task.publishDescription].filter(Boolean).join("\n");
      utils.setTextField(field, caption);
      await utils.sleep(550);
      if (!field.isConnected || read() !== normalize(caption)) throw new Error("正文回读不一致，请在官网核对视频与文案");
      const preview = await utils.waitFor(() => {
        const scope = field.closest('[role="dialog"]') || field.closest('form') || document;
        return one('video, [data-testid="attachments"], [data-testid="videoPlayer"]', scope) ||
          [...scope.querySelectorAll('video,[data-testid="attachments"]')].find(visible);
      }, { timeout: 18000, message: "未确认视频预览，请在官网检查附件和文案" }).catch(() => null);
      if (!preview) throw new Error("未确认视频预览，请在官网检查附件，勿重复上传");
      return {message: "视频预览与文案已核对，请在官网确认上传结果、裁剪和可见范围后手动发表", warnings: []};
    };
  }
})();
