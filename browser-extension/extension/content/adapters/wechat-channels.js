(() => {
  window.ShortVideoPublisherAdapters ||= {};

  window.ShortVideoPublisherAdapters.wechatChannels = async function publishToWechatChannels(task, bridge, utils) {
    const warnings = [];
    const editorRoot = () => document.querySelector("wujie-app")?.shadowRoot ?? document;
    const findAll = selector => [...editorRoot().querySelectorAll(selector)];
    const visible = node => [...node.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
    const coverDialogTexts = ["编辑封面", "编辑个人主页卡片", "编辑分享卡片"];
    const imageFileInput = "input[type=file]:is([accept*='image' i], [accept*='.jpg' i], [accept*='.jpeg' i], [accept*='.png' i])";
    const coverEditorInput = `.edit-cover-dialog ${imageFileInput}`;
    // The editor wrapper and its file input remain mounted after closing.
    // Its visible text is empty while closed, even when it has client rects.
    const coverDialogMatches = titles => findAll(".edit-cover-dialog").some(dialog =>
      titles.some(title => dialog.innerText?.includes(title)));
    const isCoverDialogOpen = () => coverDialogMatches(coverDialogTexts);
    const coverPreview = () => findAll(".edit-cover-dialog img.preview-image, .edit-cover-dialog img.preview-image-center")
      .filter(image => visible(image) && image.complete && image.naturalWidth > 0)
      .map(image => image.currentSrc || image.src).join("|");
    const cropDialogOpen = () => findAll(".edit-cover-dialog .weui-desktop-dialog")
      .some(dialog => visible(dialog) && dialog.innerText.includes("裁剪封面图"));
    async function clickCoverButton(label) {
      const button = await utils.waitFor(() => findAll(".edit-cover-dialog button").find(button =>
        visible(button) && button.innerText.trim() === label && !button.disabled && button.getAttribute("aria-disabled") !== "true"),
      { timeout: 30000, message: `视频号封面弹窗${label}按钮未就绪` });
      button.click();
    }
    const isEditorReady = () =>
      isCoverDialogOpen() ||
      utils.findFieldByPlaceholder(["添加描述", "视频描述", "概括视频主要内容"], { visibleOnly: true }) ||
      document.body?.innerText?.includes("视频描述");

    const existingVideo = () => findAll(".video-content video")
      .some(video => video.getClientRects().length && (video.currentSrc || video.src));
    const existingCopy = () => findAll(".post-desc-box [contenteditable], input[placeholder*='填写短标题']")
      .some(field => field.getClientRects().length && (field.value ?? field.innerText).trim());
    const findVideoInput = () => {
      const inputs = findAll('.upload-wrap input[type="file"], .ant-upload input[type="file"]')
        .filter(input => !input.disabled && /video\/|\.mp4/i.test(input.accept));
      return inputs.length === 1 ? inputs[0] : null;
    };
    const uploadStatus = () => {
      const text = findAll(".video-content, .video-uploading, [role='alert'], .weui-desktop-toast")
        .filter(visible).map(node => node.innerText).join("\n");
      const failed = /上传失败|转码失败|视频处理失败|无法上传|不支持此视频/.test(text);
      return { failed, busy: /取消上传|正在上传|上传中|正在转码|转码中|视频处理中/.test(text) };
    };
    async function openCardEditor(card, cardLabel, titles) {
      const directEdit = () => findAll("button, [role='button']")
        .find(node => visible(node) && node.innerText.trim() === "直接编辑");
      for (let attempt = 0; attempt < 3; attempt++) {
        if (coverDialogMatches(titles)) return;
        if (isCoverDialogOpen()) throw new Error("另一个封面编辑器尚未关闭，请先在官网核对");
        if (attempt === 0 || !directEdit()) {
          await utils.clickBySelector(`${card} .edit-btn`, { timeout: 12000, singleClick: true });
        }
        let editor;
        try {
          editor = await utils.waitFor(() => {
            if (coverDialogMatches(titles)) return { opened: true };
            const direct = directEdit();
            return direct && { direct };
          }, { timeout: 6000, interval: 300, message: `未找到视频号${cardLabel}编辑入口` });
        } catch (error) {
          if (attempt === 2 || isCoverDialogOpen()) throw error;
          continue;
        }
        if (editor.direct) editor.direct.click();
        await utils.waitFor(() => coverDialogMatches(titles), {
          timeout: 30000, message: `视频号${cardLabel}编辑器未打开`,
        });
        return;
      }
    }
    const startedOnEditor = isEditorReady();
    if (task.workbenchAttempt && (existingVideo() || existingCopy() || isCoverDialogOpen())) {
      throw new Error("视频号打开了已有编辑内容，请核对或清理该草稿，再返回工作台重试。");
    }
    if (task.workbenchAttempt || !startedOnEditor) {
      await bridge.updateStatus({ status: "uploading", message: "视频号：正在读取并上传视频", active: true });
      const video = await bridge.getFile("video");
      if (task.workbenchAttempt) {
        // Serialize only the handoff. Other editors can run while the video transcodes.
        await bridge.updateStatus({ status: "uploading", enterEditor: true, active: true,
          message: "视频号：正在交接视频文件" });
        // Wujie can replace its upload input on activation. Resolve it again
        // after rendering and never hand a file to an obsolete control.
        let candidate;
        await utils.waitFor(() => {
          const current = findVideoInput();
          const ready = current && current === candidate && current.isConnected &&
            !current.files?.length && !document.hidden;
          candidate = current;
          return ready;
        }, { timeout: 15000, interval: 400, message: "视频号上传入口尚未稳定，请核对发布页。" });
        if (existingVideo() || existingCopy() || isCoverDialogOpen()) {
          throw new Error("视频号等待上传期间编辑内容已变化，请核对原发布页。");
        }
      }
      await utils.uploadFile(video, {
        kind: "video",
        findInput: findVideoInput,
        timeout: 30000,
      });
      if (task.workbenchAttempt) {
        await bridge.updateStatus({ status: "uploading", message: "视频号：正在确认官网已接收视频文件", active: true });
        let nextCheck = Date.now() + 12000;
        let released = false;
        await utils.waitFor(async () => {
          const { busy, failed } = uploadStatus();
          if (failed) throw new Error("视频号提示上传或转码失败，请查看原发布页的说明后重试。");
          if (busy || existingVideo()) return true;
          if (Date.now() >= nextCheck) {
            nextCheck = Date.now() + 15000;
            // A slow acknowledgement must not monopolize the editor queue.
            await bridge.updateStatus({ status: "uploading", active: true, handoffWaiting: !released,
              resumePreview: released && document.hidden,
              message: "视频号：正在等待官网显示上传进度或视频预览" });
            released = true;
          }
          return false;
        }, { timeout: 90000, interval: 650,
          message: "视频号未显示已接收视频，任务停在上传步骤。请检查官网上传入口后重试。" });
        await bridge.updateStatus({ videoAccepted: true });
      }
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

    const covers = task.cover ? [{ key: "cover", share: task.coverTarget === "wechat_share" }] : [];
    if (task.secondaryCover) covers.push({ key: "secondaryCover", share: task.coverTarget !== "wechat_share" });
    if (covers.length && !isCoverDialogOpen()) {
      // The cards can already be displayed while a large video is still uploading.
      // Clicking their editor at that point may have no effect at all.
      await bridge.updateStatus({ status: "uploading", message: "视频号：等待视频上传完成后设置封面", active: true });
      let uploadFailure = "";
      try {
        let nextProgress = Date.now() + 30000;
        let emptySince = 0;
        await utils.waitFor(() => {
          const { busy, failed } = uploadStatus();
          if (failed) {
            uploadFailure = "视频号提示上传或转码失败，请查看原发布页的说明后重试。";
            throw new Error(uploadFailure);
          }
          if (Date.now() >= nextProgress) {
            nextProgress = Date.now() + 30000;
            void bridge.updateStatus({
              status: "uploading", active: true, resumePreview: document.hidden,
              message: busy ? "视频号：正在原发布页等待上传或转码完成" : "视频号：正在等待原视频预览加载",
            });
          }
          const video = editorRoot().querySelector(".video-content video");
          if (!busy && !existingVideo() && findVideoInput()) {
            emptySince ||= Date.now();
            if (Date.now() - emptySince >= 20000) {
              uploadFailure = "视频号已回到选择视频的界面，未保留本次上传。请在工作台核对后重试。";
              throw new Error(uploadFailure);
            }
          } else {
            emptySince = 0;
          }
          // A background player can stay at HAVE_METADATA until playback.
          if (!busy && video && (video.currentSrc || video.src) && video.preload === "none") video.preload = "metadata";
          return !busy &&
            video?.readyState >= 1 && video.videoWidth > 0 && video.videoHeight > 0 &&
            Number.isFinite(video.duration) && video.duration > 0;
        }, { timeout: 600000, interval: 1000, message: "视频号上传或转码尚未完成" });
      } catch {
        if (uploadFailure) throw new Error(uploadFailure);
        return { message: "视频号上传或转码尚未完成。请打开原发布页查看进度，并在完成后检查两张封面。", uploadPending: true };
      }
    }
    const saved = [];
    for (const { key, share } of covers) {
      const cardLabel = share ? "分享卡片" : "个人主页卡片";
      const card = share ? ".horizon-cover-wrap" : ".vertical-cover-wrap";
      const imageSelector = `${card} img.${share ? "horizon-img-size" : "vertical-img-size"}`;
      const savedCover = () => utils.getVisibleSelectorSignature(imageSelector, { attribute: "src" });
      await bridge.updateStatus({ status: "filling", message: `视频号：正在设置${cardLabel}封面`, active: true, enterEditor: true });
      try {
        const cover = await bridge.getFile(key);
        const previousCover = savedCover();
        const titles = share ? ["编辑分享卡片"] : ["编辑封面", "编辑个人主页卡片"];

        if (!isCoverDialogOpen()) {
          if (share) {
            const video = editorRoot().querySelector(".video-content video");
            if (video?.videoWidth && video.videoWidth <= video.videoHeight) {
              throw new Error("只有横版视频提供 4:3 分享卡片，请改选个人主页 3:4 封面");
            }
          }
          await utils.waitFor(() => findAll(imageSelector).some(image => visible(image) && image.complete && image.naturalWidth > 0),
            { timeout: 60000, message: `视频号${cardLabel}尚未加载` });
          await openCardEditor(card, cardLabel, titles);
        } else if (!coverDialogMatches(titles)) {
          throw new Error(`另一个封面编辑器尚未关闭，请先在官网核对`);
        }

        const previousPreview = coverPreview();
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
            const currentPreview = coverPreview();
            return (currentPreview && currentPreview !== previousPreview) || cropDialogOpen();
          },
          {
            timeout: 60000,
            interval: 800,
            message: `视频号封面上传后未出现${cardLabel}预览`,
          },
        );

        if (cropDialogOpen()) {
          await clickCoverButton("确定");
          await utils.waitFor(() => !cropDialogOpen() && coverPreview() && coverPreview() !== previousPreview,
            { timeout: 30000, message: `视频号${cardLabel}裁剪后未出现新预览` });
        }

        await clickCoverButton("确认");
        await utils.waitFor(() => !isCoverDialogOpen(), { timeout: 60000, message: "视频号封面编辑器未关闭" });
        if (!task.workbenchAttempt && task.coverTarget) {
          await utils.waitFor(() => savedCover() && savedCover() !== previousCover,
            { timeout: 20000, message: `视频号未保留${cardLabel}的自定义封面` });
        }
        saved.push({ key, cover, imageSelector, cardLabel });
      } catch (error) {
        warnings.push(`视频号${cardLabel}封面设置失败：${error.message || String(error)}`);
      }
    }

    // Verify both cards after all uploads have completed, since changing the
    // share card or the profile card can affect the other preview.
    const proofs = {};
    if (task.workbenchAttempt && saved.length) {
      await bridge.updateStatus({ status: "filling", message: "视频号：正在核对官网封面", active: true });
      for (const { key, cover, imageSelector, cardLabel } of saved) {
        try {
          proofs[key] = await utils.proveSavedCover(cover, () => findAll(imageSelector), task, bridge);
        } catch (error) {
          warnings.push(`视频号${cardLabel}封面核对失败：${error.message || String(error)}`);
        }
      }
    }

    return {
      message: warnings.length ? "文案已填充，封面需手动确认" : "已填充，等待人工确认发布",
      warnings,
      coverProof: proofs.cover,
      secondaryCoverProof: proofs.secondaryCover,
    };
  };
})();
