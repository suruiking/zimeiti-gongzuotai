(() => {
  window.ShortVideoPublisherAdapters ||= {};

  window.ShortVideoPublisherAdapters.wechatChannels = async function publishToWechatChannels(task, bridge, utils) {
    const warnings = [];
    const editorRoot = () => document.querySelector("wujie-app")?.shadowRoot ?? document;
    const findAll = selector => [...editorRoot().querySelectorAll(selector)];
    const coverDialogTexts = ["编辑封面", "编辑个人主页卡片", "编辑分享卡片"];
    const imageFileInput = "input[type=file]:is([accept*='image' i], [accept*='.jpg' i], [accept*='.jpeg' i], [accept*='.png' i])";
    const coverEditorInput = `.edit-cover-dialog ${imageFileInput}`;
    const hasCoverEditor = () => findAll(coverEditorInput)
      .some(input => input.closest(".edit-cover-dialog")?.getClientRects().length);
    const coverDialogMatches = titles => hasCoverEditor() ||
      utils.hasVisibleText(titles.filter(title => title !== "编辑封面"), { maxLength: 28 }) ||
      utils.hasVisibleText(titles, { dialogOnly: true, maxLength: 80 });
    const isCoverDialogOpen = () => coverDialogMatches(coverDialogTexts);
    const isEditorReady = () =>
      isCoverDialogOpen() ||
      utils.findFieldByPlaceholder(["添加描述", "视频描述", "概括视频主要内容"], { visibleOnly: true }) ||
      document.body?.innerText?.includes("视频描述");

    const existingVideo = () => findAll(".video-content video")
      .some(video => video.getClientRects().length && (video.currentSrc || video.src));
    const existingCopy = () => findAll(".post-desc-box [contenteditable], input[placeholder*='填写短标题']")
      .some(field => field.getClientRects().length && (field.value ?? field.innerText).trim());
    const startedOnEditor = isEditorReady();
    if (task.workbenchAttempt && (existingVideo() || existingCopy() || isCoverDialogOpen())) {
      throw new Error("视频号打开了已有编辑内容，请核对或清理该草稿，再返回工作台重试。");
    }
    if (task.workbenchAttempt || !startedOnEditor) {
      await bridge.updateStatus({ status: "uploading", message: "视频号：正在读取并上传视频", active: true });
      const video = await bridge.getFile("video");
      await utils.uploadFile(video, {
        kind: "video",
        clickTexts: ["上传", "点击上传", "选择视频"],
        hintTexts: ["上传时长", "20GB", "分辨率720P", "码率10Mbps", "MP4/H.264"],
        timeout: 30000,
      });
    }

    await bridge.updateStatus({ status: "uploading", message: "视频号：等待编辑表单出现", active: true });
    await utils.waitFor(
      () => isEditorReady(),
      {
        timeout: 300000,
        interval: 1000,
        message: "等待视频号编辑表单超时",
      },
    );

    if (!isCoverDialogOpen()) {
      await bridge.updateStatus({ status: "filling", message: "视频号：正在填充描述和短标题", active: true });
      const description = utils.descriptionWithTags(task.description, task.tags);
      if (description) {
        await utils.setTextNearLabel(["视频描述"], description, {
          timeout: 30000,
          fieldSelector: "textarea, [contenteditable], [role='textbox'], .input-editor",
        });
      }

      if (task.title) {
        await utils.setTextNearLabel(["短标题"], task.title, {
          timeout: 30000,
          fieldSelector: "input, textarea, [contenteditable], [role='textbox']",
        });
      }
    }

    let coverProof;
    if (task.cover) {
      const share = task.coverTarget === "wechat_share";
      const cardLabel = share ? "分享卡片" : "个人主页卡片";
      const card = share ? ".horizon-cover-wrap" : ".vertical-cover-wrap";
      const savedCover = () => utils.getVisibleSelectorSignature(`${card} img`, { attribute: "src" });
      await bridge.updateStatus({ status: "filling", message: `视频号：正在设置${cardLabel}封面`, active: true });
      try {
        const cover = await bridge.getFile("cover");
        const previousCover = savedCover();

        if (!isCoverDialogOpen()) {
          if (share) {
            const video = editorRoot().querySelector(".video-content video");
            if (video?.videoWidth && video.videoWidth <= video.videoHeight) {
              throw new Error("只有横版视频提供 4:3 分享卡片，请改选个人主页 3:4 封面");
            }
          }
          await utils.waitForVisibleSelector(`${card} img`, { timeout: 60000 });
          await utils.clickBySelector(`${card} .edit-btn`, { timeout: 12000, singleClick: true });
          const titles = share ? ["编辑分享卡片"] : ["编辑封面", "编辑个人主页卡片"];
          const editor = await utils.waitFor(() => {
            if (coverDialogMatches(titles)) return { opened: true };
            const popover = findAll(".ant-popover").find(node =>
              node.getClientRects().length && node.innerText.includes("使用此素材作为封面"));
            const direct = popover && [...popover.querySelectorAll("button, a, span, div")].find(node =>
              node.getClientRects().length && !node.childElementCount && node.innerText.trim() === "直接编辑");
            return direct && { direct };
          }, { timeout: 12000, message: `未找到视频号${cardLabel}编辑入口` });
          if (editor.direct) editor.direct.click();
          await utils.waitFor(() => coverDialogMatches(titles), {
            timeout: 30000, message: `视频号${cardLabel}编辑器未打开`,
          });
        }

        const previewSelector = [
          ".profile-preview-container img.preview-image",
          ".profile-preview-container img.preview-image-center",
          ".cover-preview-container img.preview-image",
          ".cover-preview-container img.preview-image-center",
          ".share-card-preview-container img.preview-image",
          ".edit-cover-dialog .finish-wrap img",
          ".edit-cover-dialog img[src^='blob:']",
        ].join(", ");
        const previousPreview = utils.getVisibleSelectorSignature(previewSelector, {
          dialogOnly: true,
          attribute: "src",
        });
        await utils.uploadFile(cover, {
          kind: "image",
          inputSelector: coverEditorInput,
          clickTexts: ["上传封面"],
          hintTexts: ["上传封面", "裁剪封面图"],
          timeout: 30000,
          dialogOnly: true,
        });

        await utils.waitFor(
          () => {
            const currentPreview = utils.getVisibleSelectorSignature(previewSelector, {
              dialogOnly: true,
              attribute: "src",
            });
            return (currentPreview && currentPreview !== previousPreview) ||
              utils.hasVisibleText(["裁剪封面图"], { dialogOnly: true, maxLength: 24 });
          },
          {
            timeout: 60000,
            interval: 800,
            message: `视频号封面上传后未出现${cardLabel}预览`,
          },
        );

        if (utils.hasVisibleText(["裁剪封面图"], { dialogOnly: true, maxLength: 24 })) {
          await utils.clickDialogButtonByText(["确定"], { timeout: 30000, singleClick: true });
          await utils.sleep(800);
        }

        await utils.clickDialogButtonByText(["确认"], { timeout: 30000, singleClick: true });
        await utils.waitFor(() => !isCoverDialogOpen(), { timeout: 60000, message: "视频号封面编辑器未关闭" });
        if (task.coverTarget) {
          await utils.waitFor(() => savedCover() && savedCover() !== previousCover,
            { timeout: 20000, message: `视频号未保留${cardLabel}的自定义封面` });
        }
        if (task.workbenchAttempt) coverProof = await utils.proveSavedCover(cover, () => findAll(`${card} img`), task, bridge);
      } catch (error) {
        warnings.push(`视频号${cardLabel}封面设置失败：${error.message || String(error)}`);
      }
    }

    return {
      message: warnings.length ? "文案已填充，封面需手动确认" : "已填充，等待人工确认发布",
      warnings,
      coverProof,
    };
  };
})();
