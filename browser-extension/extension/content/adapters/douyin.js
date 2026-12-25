(() => {
  window.ShortVideoPublisherAdapters ||= {};

  window.ShortVideoPublisherAdapters.douyin = async function publishToDouyin(task, bridge, utils) {
    const warnings = [];
    const proofs = {};
    const titlePlaceholders = ["填写作品标题", "作品标题"];
    const editorReady = isEditorReady(utils, titlePlaceholders);

    if (task.workbenchAttempt && editorReady) {
      throw new Error("抖音打开了已有编辑内容，请核对或清理该草稿，再返回工作台重试。");
    }
    if (!editorReady) {
      await bridge.updateStatus({ status: "uploading", message: "抖音：正在读取并上传视频", active: true });
      const video = await bridge.getFile("video");
      await utils.uploadFile(video, {
        kind: "video",
        clickTexts: ["上传视频", "点击上传", "点击上传 或直接将视频文件拖入此区域"],
        timeout: 30000,
      });

      await bridge.updateStatus({ status: "uploading", message: "抖音：等待上传完成并进入编辑页", active: true });
    } else {
      await bridge.updateStatus({ status: "uploading", message: "抖音：检测到编辑页，跳过视频重复上传", active: true });
    }
    await utils.waitForField(titlePlaceholders, 300000, { visibleOnly: Boolean(task.workbenchAttempt) });

    await bridge.updateStatus({ status: "filling", message: "抖音：正在填充标题和描述", active: true, enterEditor: true });
    const requestedTopics = task.workbenchAttempt ? task.tags ?? [] : [];
    const description = requestedTopics.length ? task.description : utils.descriptionWithTags(task.description, task.tags);
    const editor = await utils.waitFor(() => findDescriptionField(utils), {
      timeout: 30000, message: "未找到抖音作品简介输入框",
    });
    if (copyText(descriptionValue(editor)) !== copyText(description)) utils.setTextField(editor, description);
    // Fill immediately so the title is visible during cover processing. The
    // final verification below still handles resets while the editor updates.
    const initialTitle = findTitleField();
    if (task.title && initialTitle && initialTitle.value !== task.title) utils.setTextField(initialTitle, task.title);

    const coverSlots = [];
    if (task.cover) coverSlots.push({ key: "cover", landscape: task.coverOrientation === "landscape" });
    if (task.secondaryCover) coverSlots.push({ key: "secondaryCover", landscape: task.coverOrientation !== "landscape" });
    const dual = coverSlots.length === 2;
    if (dual && !coverSlots[0].landscape) coverSlots.reverse();
    async function saveCovers() {
      const saved = [];
      let openedTogether = false;
      for (const { key, landscape } of coverSlots) {
        const label = landscape ? "横封面" : "竖封面";
        const shape = landscape ? /横(?:版)?封面\s*4\s*[:：]\s*3/ : /竖(?:版)?封面\s*3\s*[:：]\s*4/;
        const opposite = landscape ? /竖(?:版)?封面\s*3\s*[:：]\s*4/ : /横(?:版)?封面\s*4\s*[:：]\s*3/;
        try {
          await bridge.updateStatus({ status: "filling", message: `抖音：正在设置${label}`, active: true });
          const cover = await bridge.getFile(key);
          let beforeSignature;
          if (openedTogether && saved.length) {
            const tab = await utils.waitFor(() => findCoverDialogTab("设置竖封面"), {
              timeout: 10000, interval: 500, message: "未找到抖音封面弹窗内的竖封面页签",
            });
            tab.click();
            await utils.sleep(600);
          } else {
            if (isActiveCoverDialogOpen()) throw new Error("请先处理当前打开的封面编辑器");
            beforeSignature = await openCoverDialog(utils, shape, opposite, label);
          }

          await utils.waitFor(() => findDouyinCoverUploadInput(), {
            timeout: 30000,
            interval: 500,
            message: `未找到抖音${label}上传入口`,
          });

          const previousPreview = uploadedCoverSignature();
          await utils.uploadFile(cover, {
            kind: "image",
            inputSelector: ".dy-creator-content-modal .container-XzaV9h.upload-ZOJTUA input[type='file'].semi-upload-hidden-input, .dy-creator-content-modal .upload-ZOJTUA input[type='file'].semi-upload-hidden-input",
            rootSelector: ".dy-creator-content-modal",
            clickTexts: ["上传封面"],
            hintTexts: ["上传封面", "点击上传文件或拖拽文件到这里"],
            timeout: 30000,
          });

          await waitForUploadedCover(utils, bridge, cover, previousPreview, label, landscape, task.workbenchAttempt);

          if (dual && !saved.length) {
            openedTogether = Boolean(findCoverDialogTab("设置竖封面"));
          }
          if (!openedTogether) {
            await bridge.updateStatus({ status: "filling", message: `抖音：${label}已上传，正在写入页面`, active: true });
            await finishCoverDialog(utils);
            await utils.waitFor(() => isCoverApplied(utils, shape, opposite, beforeSignature), {
              timeout: 30000, interval: 500, message: `抖音${label}未写入页面`,
            });
            if (isActiveCoverDialogOpen()) {
              closeDouyinCoverDialog();
              await utils.sleep(800);
            }
          }
          saved.push({ key, cover, label, shape, opposite });
        } catch (error) {
          warnings.push(`${label}需手动设置：${error.message}`);
          if (dual) break;
        }
      }
      if (openedTogether && saved.length === 2) {
        try {
          await bridge.updateStatus({ status: "filling", message: "抖音：横版和竖版已上传，正在保存", active: true });
          await bridge.updateStatus({ enterEditor: true });
          // The second preview can appear before the crop canvas has finished drawing.
          await utils.sleep(800);
          const done = await finishCoverDialog(utils);
          const modal = done.closest?.(".dy-creator-content-modal");
          const closed = () => !isActiveCoverDialogOpen();
          try {
            await utils.waitFor(closed, { timeout: 12000, interval: 500, message: "抖音正在保存双封面" });
          } catch {
            if (!closed() && task.workbenchAttempt) {
              await bridge.updateStatus({ enterEditor: true });
              const retry = findCoverDialogButton("完成");
              if (modal && retry?.closest?.(".dy-creator-content-modal") === modal &&
                  ![...modal.querySelectorAll('[aria-busy="true"], [role="progressbar"]')].some(isVisible)) {
                retry.click();
              }
            }
            await utils.waitFor(closed, { timeout: 30000, interval: 500, message: "抖音未关闭双封面编辑器" });
          }
        } catch (error) {
          saved.length = 0;
          warnings.push(`双封面需手动确认：${error.message}`);
        }
      }
      return saved;
    }

    let saved = await saveCovers();
    await bridge.updateStatus({ status: "filling", message: "抖音：正在核对标题和描述", active: true });
    await fillAndVerifyCopy(task.title, description, utils);
    let topicResults = [];
    if (requestedTopics.length) {
      await bridge.updateStatus({ status: "filling", message: "抖音：正在核对官网话题", active: true });
      topicResults = await addOfficialTopics(requestedTopics, utils);
    }
    // Editing the second card can replace the first card's preview. Compare
    // both saved cards after all form changes have completed.
    async function verifySavedCovers(saved) {
      if (!task.workbenchAttempt || !saved.length) return;
      await bridge.updateStatus({ status: "filling", message: "抖音：正在核对官网封面", active: true });
      for (const { key, cover, label, shape, opposite } of saved) {
        try {
          proofs[key] = await utils.proveSavedCover(cover, () => {
            const card = findCoverCard(utils, shape, opposite);
            return card ? [...card.querySelectorAll("img[src], [style*='background-image']"), card] : [];
          }, task, bridge);
        } catch (error) {
          warnings.push(`${label}需手动设置：${error.message}`);
        }
      }
    }
    await verifySavedCovers(saved);
    if (task.workbenchAttempt && coverSlots.length && warnings.length && !isActiveCoverDialogOpen() &&
        coverSlots.some(({ key }) => !proofs[key])) {
      await bridge.updateStatus({ status: "filling", message: "抖音：正在重新同步官网封面", active: true });
      warnings.length = 0;
      for (const { key } of coverSlots) delete proofs[key];
      saved = await saveCovers();
      await fillAndVerifyCopy(task.title, description, utils);
      await verifySavedCovers(saved);
    }
    return {
      message: warnings.length ? "文案已填充，封面可能需要手动确认" : "已填充，等待人工确认发布",
      warnings,
      topicResults,
      coverProof: proofs.cover,
      secondaryCoverProof: proofs.secondaryCover,
    };
  };

  function isEditorReady(utils, titlePlaceholders) {
    return Boolean(utils.findFieldByPlaceholder(titlePlaceholders, { visibleOnly: true }) ||
      document.body?.innerText?.includes("设置封面"));
  }

  const copyText = value => String(value ?? "").normalize("NFC").replace(/[\s\u200B\uFEFF]+/gu, "");

  function findTitleField() {
    const inputs = [...document.querySelectorAll('input[placeholder*="填写作品标题"], input[placeholder="作品标题"]')]
      .filter(input => isVisible(input) && !input.disabled && !input.readOnly);
    return inputs.length === 1 ? inputs[0] : undefined;
  }

  function topicEditor() {
    const editors = [...document.querySelectorAll('.editor-comp-publish[contenteditable="true"]')].filter(isVisible);
    return { editor: editors.length === 1 ? editors[0] : undefined, count: editors.length };
  }

  function findDescriptionField(utils) {
    const { editor, count } = topicEditor();
    return count ? editor : utils.findFieldByPlaceholder(["添加作品简介", "作品简介", "输入简介"], { visibleOnly: true });
  }

  const topicName = value => String(value ?? "").normalize("NFKC").replace(/[\u200B\uFEFF]/gu, "").trim().replace(/^#/, "").toLowerCase();

  function linkedTopics() {
    return [...(topicEditor().editor?.querySelectorAll('[data-mention="#"]') ?? [])].map(node => topicName(node.innerText));
  }

  async function addOfficialTopics(tags, utils) {
    for (const tag of tags) {
      if (linkedTopics().includes(topicName(tag))) continue;
      const editor = topicEditor().editor;
      const actions = [...document.querySelectorAll('[class*="toolbar-button-"]')]
        .filter(node => isVisible(node) && node.innerText.trim() === "#添加话题");
      if (!editor || actions.length !== 1) break;
      editor.focus();
      const selection = window.getSelection();
      const line = [...editor.querySelectorAll(".ace-line")].at(-1);
      const lastText = [...(line?.querySelectorAll('[data-string="true"]:not([data-enter]), [data-zero-space="true"]') ?? [])]
        .filter(node => !node.closest('[contenteditable="false"]')).at(-1)?.firstChild ??
        line?.querySelector("[data-enter]")?.firstChild;
      if (lastText?.nodeType !== Node.TEXT_NODE) break;
      selection.collapse(lastText, lastText.length);
      await utils.sleep(200);
      const before = copyText(editor.innerText);
      actions[0].click();
      await utils.sleep(200);
      if (copyText(editor.innerText) !== before + "#") break;
      if (!document.execCommand("insertText", false, tag)) break;
      const query = before + "#" + copyText(tag);
      const candidates = await utils.waitFor(() => {
        if (copyText(topicEditor().editor?.innerText) !== query) return;
        const exact = [...document.querySelectorAll('.mention-suggest-mount-dom [class^="tag-hash-view-name-"]')]
          .filter(node => isVisible(node) && topicName(node.innerText) === topicName(tag));
        return exact.some(isExistingTopic) ? exact : undefined;
      }, { timeout: 4800, interval: 160, message: "未找到同名话题" }).catch(() => []);
      if (candidates.length === 1 && isExistingTopic(candidates[0])) {
        candidates[0].click();
        await utils.waitFor(() => linkedTopics().includes(topicName(tag)),
          { timeout: 1800, interval: 120, message: "抖音话题未写入简介" }).catch(() => {});
      }
      if (!linkedTopics().includes(topicName(tag))) {
        // Clear the unselected query and leave the remaining topics for review.
        const anchor = selection.anchorNode;
        const end = selection.anchorOffset;
        const typed = "#" + tag;
        if (selection.isCollapsed && editor.contains(anchor) && anchor.nodeValue?.slice(end - typed.length, end) === typed) {
          selection.setBaseAndExtent(anchor, end - typed.length, anchor, end);
          await utils.sleep(200);
          document.execCommand("delete");
        }
        editor.blur();
        break;
      }
      editor.blur();
    }
    const verified = linkedTopics();
    return tags.map(tag => ({ tag, linked: verified.filter(name => name === topicName(tag)).length === 1 }));
  }

  function isExistingTopic(candidate) {
    // Douyin shows a zero-count suggestion even when the typed name has no existing match.
    const row = candidate.parentElement?.closest('[class*="tag-hash-"]');
    const count = row?.querySelector('[class^="tag-hash-view-count-"]')?.innerText.trim().replace(/,/g, "") ?? "";
    return /^\d+(?:\.\d+)?\s*[万亿+]*$/u.test(count) && parseFloat(count) > 0;
  }

  function descriptionValue(editor) {
    return editor?.value ?? editor?.innerText;
  }

  async function fillAndVerifyCopy(title, description, utils) {
    const expectedDescription = copyText(description);
    const matchesDescription = () => {
      const field = findDescriptionField(utils);
      return !!field && copyText(descriptionValue(field)) === expectedDescription;
    };
    const matchesTitle = () => !title || findTitleField()?.value === title;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!matchesDescription()) {
        const editor = findDescriptionField(utils);
        if (editor) utils.setTextField(editor, description);
      }
      if (!matchesTitle()) {
        const input = findTitleField();
        if (input) utils.setTextField(input, title);
      }
      await utils.sleep(400);
      if (matchesTitle() && matchesDescription()) {
        await utils.sleep(400);
        if (matchesTitle() && matchesDescription()) return;
      }
    }
    if (!matchesTitle()) throw new Error("抖音未保留任务标题，请在官方发布页检查标题输入框。");
    throw new Error("抖音未保留任务简介，请在官方发布页检查简介输入框。");
  }

  async function openCoverDialog(utils, shape, opposite, label) {
    const card = await utils.waitFor(() => findCoverCard(utils, shape, opposite), {
      timeout: 30000,
      interval: 500,
      message: `未找到抖音${label}入口`,
    });

    const signature = coverSignature(card, utils);
    clickElement(card.querySelector("[class*='cover-'], [class*='filter']") || card);
    await utils.waitFor(() => isActiveCoverDialogOpen(), {
      timeout: 30000,
      interval: 500,
      message: `抖音${label}弹窗未打开`,
    });
    return signature;
  }

  function findCoverCard(utils, shape, opposite) {
    return [...document.querySelectorAll(".coverControl-CjlzqC, [class*='coverControl']")].find((element) => {
      const text = utils.normalizeText(element.textContent);
      return isVisible(element) && shape.test(text) && !opposite.test(text);
    });
  }

  function coverSignature(card, utils) {
    const background = card?.querySelector("[style*='background-image']")?.getAttribute("style") || "";
    const image = card?.querySelector("img[src]");
    return `${utils.normalizeText(card?.textContent)}|${background}|${image?.currentSrc || image?.src || ""}`;
  }

  function isCoverApplied(utils, shape, opposite, beforeSignature) {
    const card = findCoverCard(utils, shape, opposite);
    if (!card) {
      return false;
    }

    const text = utils.normalizeText(card.textContent);
    const actionText = utils.normalizeText(card.querySelector(".title-wA45Xd, [class*='title']")?.textContent);
    const signature = coverSignature(card, utils);
    return signature !== beforeSignature && (actionText.includes("编辑封面") || !text.includes("选择封面"));
  }

  function findDouyinCoverUploadInput() {
    return document.querySelector(
      ".dy-creator-content-modal .container-XzaV9h.upload-ZOJTUA input[type='file'].semi-upload-hidden-input, .dy-creator-content-modal .upload-ZOJTUA input[type='file'].semi-upload-hidden-input",
    );
  }

  function uploadedCoverSignature() {
    const uploadArea = document.querySelector(".dy-creator-content-modal .container-XzaV9h.upload-ZOJTUA, .dy-creator-content-modal .upload-ZOJTUA");
    if (!uploadArea) {
      return "";
    }

    return [...uploadArea.querySelectorAll(".bg-UvmtRj, [style*='background-image'], img[src]")]
      .filter(isVisible)
      .map(node => node.currentSrc || node.src || getComputedStyle(node).backgroundImage)
      .filter(value => value && value !== "none")
      .join("|");
  }

  async function waitForUploadedCover(utils, bridge, cover, previousPreview, label, landscape, workbenchAttempt) {
    const comparisons = new Map();
    await utils.waitFor(async () => {
      const preview = uploadedCoverSignature();
      if (preview && preview !== previousPreview) return true;
      if (!workbenchAttempt) return false;
      // The newer editor renders its visible preview on a canvas and keeps
      // the source in a decoded, hidden image inside the same cover dialog.
      const dialog = [...document.querySelectorAll(".dy-creator-content-modal")].find(isVisible);
      const ratio = landscape ? 4 / 3 : 3 / 4;
      const sources = dialog?.querySelectorAll("[class*='notImg-'] img, [class*='outer-img-wrap-'] > img") ?? [];
      for (const image of sources) {
        const url = image.currentSrc || image.src || "";
        if (!/^(?:blob:|data:image\/)/.test(url) || !image.complete || !image.naturalHeight ||
            Math.abs(image.naturalWidth / image.naturalHeight / ratio - 1) > 0.05) continue;
        if (!comparisons.has(url)) {
          comparisons.set(url, await utils.verifyCoverImage(cover, url, bridge.getCoverPreview).catch(() => false));
        }
        if (comparisons.get(url)) return true;
      }
      return false;
    }, { timeout: 60000, interval: 500, message: `抖音${label}上传后未出现预览` });
  }

  function findCoverDialogTab(text) {
    const matches = [...document.querySelectorAll(".dy-creator-content-modal [role='tab'], .dy-creator-content-modal span, .dy-creator-content-modal div")]
      .filter(node => isVisible(node) && copyText(node.textContent) === text);
    return matches.find(node => node.matches("[role='tab']")) || matches.find(node => !node.childElementCount);
  }

  async function finishCoverDialog(utils) {
    const button = await utils.waitFor(() => findCoverDialogButton("完成"), {
      timeout: 30000, interval: 500, message: "抖音封面编辑器的完成按钮不可用",
    });
    button.click();
    return button;
  }

  function findCoverDialogButton(text) {
    return [...document.querySelectorAll(".dy-creator-content-modal button, .dy-creator-content-modal [role='button']")].find((element) => {
      const normalized = String(element.textContent || "").replace(/\s+/g, " ").trim();
      const disabled =
        element.disabled ||
        element.getAttribute("aria-disabled") === "true" ||
        element.getAttribute("aria-busy") === "true" ||
        /disabled|loading/i.test(element.className || "");
      return normalized === text && !disabled && isVisible(element);
    });
  }

  function isActiveCoverDialogOpen() {
    // Hidden content can keep a full-size outer wrapper after the save.
    const contentNodes = [...document.querySelectorAll(".dy-creator-content-modal-content")];
    if (contentNodes.length) {
      return contentNodes.some(element => isVisible(element) && !String(element.className || "").includes("animate-hide"));
    }

    return [...document.querySelectorAll(".dy-creator-content-modal, .dy-creator-content-modal-wrap")].some((element) => {
      return isVisible(element) && !String(element.className || "").includes("animate-hide");
    });
  }

  function closeDouyinCoverDialog() {
    const closeButton = [...document.querySelectorAll(".dy-creator-content-modal .close-ksT2V8, .dy-creator-content-modal [class*='close'], .dy-creator-content-modal [class*='Close']")]
      .find(isVisible);
    if (closeButton) {
      clickElement(closeButton);
    }
  }

  function clickElement(element) {
    element.scrollIntoView({ block: "center", behavior: "smooth" });
    const rect = element.getBoundingClientRect();
    const options = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    };

    element.dispatchEvent(new PointerEvent("pointerdown", options));
    element.dispatchEvent(new MouseEvent("mousedown", options));
    element.dispatchEvent(new PointerEvent("pointerup", options));
    element.dispatchEvent(new MouseEvent("mouseup", options));
    element.click();
  }

  function isVisible(element) {
    if (!element) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none" &&
      !element.closest?.('.dy-creator-content-modal-content-animate-hide, [inert], [hidden], [aria-hidden="true"]');
  }
})();
