(() => {
  window.ShortVideoPublisherAdapters ||= {};

  window.ShortVideoPublisherAdapters.bilibili = async function publishToBilibili(task, bridge, utils) {
    const warnings = [];

    if (task.workbenchAttempt) {
      if (utils.hasVisibleText(["不用了"], { dialogOnly: true }) || isEditorReady(utils)) {
        throw new Error("B站投稿页已打开草稿或编辑表单。请先在官方页面处理，再重试同步。");
      }
    }

    if (!isEditorReady(utils)) {
      await bridge.updateStatus({ status: "uploading", message: "B站：正在准备上传视频", active: true });
      const dismissedDraft = !task.workbenchAttempt && utils.clickFirstByText(["不用了"]);
      if (dismissedDraft) {
        await utils.sleep(600);
      }

      const video = await bridge.getFile("video");
      await bridge.updateStatus({ status: "uploading", message: "B站：正在读取并上传视频", active: true });
      await utils.uploadFile(video, {
        kind: "video",
        clickTexts: ["上传视频", "点击上传", "选择视频"],
        hintTexts: ["点击上传或将视频拖拽到此区域", "点击上传或拖拽视频到此区域", "上传视频"],
        timeout: 30000,
      });
    } else {
      await bridge.updateStatus({ status: "uploading", message: "B站：检测到编辑页，跳过视频重复上传", active: true });
    }

    await bridge.updateStatus({ status: "uploading", message: "B站：等待编辑表单出现", active: true });
    await utils.waitFor(() => isEditorReady(utils), {
      timeout: 300000,
      interval: 1000,
      message: "等待B站编辑表单超时",
    });

    if (task.workbenchAttempt) {
      await bridge.updateStatus({ status: "uploading", message: "B站：等待视频上传完成", active: true });
      await utils.waitFor(() => {
        const rows = [...document.querySelectorAll(".file-item-content-text")].filter(isVisible);
        return rows.length === 1 &&
          rows[0].querySelector(".file-item-content-status-text")?.innerText.trim() === "上传完成";
      }, { timeout: 240000, interval: 750, message: "B站未确认视频上传完成，请检查原投稿页的上传状态。" });
    }
    await bridge.updateStatus({ status: "filling", message: "B站：正在填充稿件文案", active: true, enterEditor: true });
    if (task.title) {
      await setTitle(task.title, utils);
    }
    if (task.description) {
      const field = utils.findFieldByPlaceholder(["请输入稿件简介", "请输入视频简介", "请输入简介", "填写简介"]);
      if (field) {
        utils.setTextField(field, task.description);
      } else {
        await utils.setTextNearLabel(["简介", "稿件简介", "视频简介"], task.description, {
          fieldSelector: "textarea, [contenteditable], [role='textbox']",
        });
      }
    }

    let coverProof;
    if (task.cover) {
      try {
        await bridge.updateStatus({ status: "filling", message: "B站：正在尝试设置封面", active: true });
        const cover = await bridge.getFile("cover");
        if (task.coverOrientation === "widescreen") {
          coverProof = await setWidescreenCover(cover, task, bridge, utils);
        } else {
          await setCover(cover, utils, task.coverOrientation);
          if (task.workbenchAttempt) coverProof = await utils.proveSavedCover(cover, () => document.querySelector(".cover .cover-img"), task, bridge);
        }
      } catch (error) {
        warnings.push(`B站封面需手动设置：${error.message || String(error)}`);
      }
    }

    if (task.tags?.length) {
      await bridge.updateStatus({ status: "filling", message: "B站：正在核对投稿标签", active: true });
      await setTags(task.tags, utils);
    }

    let formIssue = "";
    if (task.workbenchAttempt && !task.publishAccountId) {
      const categories = [...document.querySelectorAll(".video-human-type")].filter(isVisible);
      const category = categories.length === 1 && categories[0].innerText.replace(/\s/g, "").replace(/^\*?分区/, "");
      const missing = [];
      if (!category || /请选择|选择分区/.test(category)) missing.push("分区");
      if (![...document.querySelectorAll(".tag-pre-wrp .label-item-v2-container")].some(isVisible)) missing.push("标签");
      if (missing.length) formIssue = "B 站投稿待确认：" + missing.join("、") + "未就绪。";
    }
    return {
      formIssue,
      message: warnings.length ? "稿件文案已填充，封面可能需要手动确认" : "视频和文案已同步，请在B站核对分区、稿件类型等信息后提交稿件。",
      warnings,
      coverProof,
    };
  };

  async function setTitle(title, utils) {
    const directTitle = document.querySelector("input[placeholder='请输入稿件标题']");
    if (directTitle) {
      utils.setTextField(directTitle, title);
      return;
    }

    try {
      await utils.setTextNearLabel(["标题"], title, {
        timeout: 30000,
        fieldSelector: "input, textarea, [contenteditable], [role='textbox']",
      });
      return;
    } catch (error) {
      await utils.setTextByPlaceholder(["请输入稿件标题", "填写标题", "标题"], title, 30000);
    }
  }

  async function setTags(rawTags, utils) {
    const tags = normalizeTags(rawTags).slice(0, 10);
    if (!tags.length) {
      return;
    }

    const initialInput = await utils.waitFor(() => findTagInput(utils), {
      timeout: 30000,
      interval: 500,
      message: "未找到B站标签输入框",
    });
    const root = initialInput.closest("#tag-container") || findFormRowByLabel(["标签"]) || initialInput.parentElement;

    await clearExistingTags(root, utils);

    for (const tag of tags) {
      for (let attempt = 0; attempt < 2 && !hasTag(tag); attempt++) {
        const input = await utils.waitFor(() => findTagInput(utils), {
          timeout: 5000, interval: 300, message: "B站标签输入框已失效",
        });
        input.scrollIntoView({ block: "center" });
        input.focus();
        if (input instanceof HTMLInputElement) {
          // The generic field setter fires blur, which can discard the tag before Enter.
          if (input.value && input.value !== tag) throw new Error("B站标签输入框有未确认的内容，请核对。");
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, tag);
          input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: tag }));
        } else {
          utils.setTextField(input, tag);
        }
        await utils.sleep(400);
        if (hasTag(tag)) break;
        if (input.isConnected && (input.value ?? input.textContent).trim() === tag) {
          input.focus();
          pressEnter(input);
        }
        await utils.waitFor(() => hasTag(tag), {
          timeout: 5000, interval: 300, message: "B站标签未创建：" + tag,
        }).catch(error => { if (attempt) throw error; });
      }
    }
  }

  async function setCover(cover, utils, orientation) {
    await openCoverEditor(utils);
    const beforeSignature = getCoverSignature(utils);
    const savedCover = () => document.querySelector(".cover .cover-img")?.style.backgroundImage || "";
    const beforeSaved = savedCover();
    const previews = () => [...document.querySelectorAll('.cover-editor img[src^="blob:"]')]
      .filter(isVisible).map(image => image.currentSrc || image.src);
    const previousPreviews = new Set(previews());
    const coverInputSelector = ".cover-editor input[type='file'][accept*='image'], .bcc-dialog input[type='file'][accept*='image']";

    try {
      await utils.uploadFile(cover, {
        kind: "image",
        inputSelector: coverInputSelector,
        rootSelector: ".cover-editor, .bcc-dialog",
        clickTexts: ["上传封面", "上传图片", "本地上传", "选择图片", "重新上传"],
        hintTexts: ["上传封面", "选择图片", "封面设置"],
        timeout: 30000,
        dialogOnly: true,
      });
    } catch (dialogError) {
      await utils.uploadFile(cover, {
        kind: "image",
        inputSelector: coverInputSelector,
        rootSelector: ".cover-editor, .bcc-dialog",
        clickTexts: ["上传封面", "上传图片", "本地上传", "选择图片", "重新上传"],
        hintTexts: ["上传封面", "选择图片", "封面设置"],
        timeout: 30000,
      });
    }

    await utils.waitFor(() => orientation
      ? previews().filter(url => !previousPreviews.has(url)).length >= 2
      : isCoverChanged(utils, beforeSignature), {
      timeout: 60000,
      interval: 800,
      message: "B站封面上传后未检测到预览变化",
    });

    await confirmCover(utils, beforeSaved, orientation);
  }

  function ratioPreview(orientation) {
    const selector = orientation === "landscape" ? ".cover-phone-view-home-video-img img" : ".cover-phone-view-space-video-img img";
    return document.querySelector(`.cover-editor ${selector}`);
  }

  async function selectSpacePreview(utils) {
    const space = await utils.waitFor(() => [...document.querySelectorAll(".cover-app-preview-buttons .button")]
      .find(button => isVisible(button) && button.innerText.trim() === "个人空间"),
      { timeout: 10000, interval: 300, message: "B站未找到个人空间封面预览" });
    space.click();
  }

  async function enableSynchronizedCovers(utils, requireWidescreen = false) {
    const selector = requireWidescreen ? ".cover-editor .ratio_16_9 .sync-checkbox" : ".cover-editor .sync-checkbox";
    const sync = await utils.waitFor(() => [...document.querySelectorAll(selector)].find(isVisible),
      { timeout: 5000, message: "B站未找到双比例同步改动选项" });
    if (!sync.classList.contains("bcc-checkbox-checked")) sync.click();
    await utils.waitFor(() => sync.classList.contains("bcc-checkbox-checked"),
      { timeout: 5000, message: "B站未开启双比例同步改动" });
  }

  async function setWidescreenCover(file, task, bridge, utils) {
    await openCoverEditor(utils);
    const beforeSaved = document.querySelector(".cover .cover-img")?.style.backgroundImage || "";
    const input = ".cover-editor .ratio_16_9 input[type='file']";
    let inputSelector = input;
    if (!document.querySelector(input)) {
      const canvas = await utils.waitFor(() => document.querySelector(".cover-editor .editor_16_9 .upper-canvas"),
        { timeout: 10000, message: "未找到B站对应比例的封面编辑区" });
      clickElement(canvas);
      await enableSynchronizedCovers(utils, true);
      inputSelector = ".cover-editor .cover-upload input[type='file']";
    }
    await selectSpacePreview(utils);
    const previous = ratioPreview("widescreen")?.currentSrc || ratioPreview("widescreen")?.src;
    await utils.uploadFile(file, { kind: "image", inputSelector, rootSelector: ".cover-editor", timeout: 30000 });
    await selectSpacePreview(utils);
    let checkedPrevious = false;
    await utils.waitFor(async () => {
      const image = ratioPreview("widescreen");
      const source = image?.currentSrc || image?.src;
      if (!source || !image.complete || !image.naturalWidth) return false;
      if (source !== previous) return true;
      if (checkedPrevious || !task.workbenchAttempt) return false;
      checkedPrevious = true;
      return utils.verifyCoverImage(file, source, bridge.getCoverPreview).catch(() => false);
    }, { timeout: 60000, interval: 500, message: "B站16:9封面上传后未出现新预览" });
    await enableSynchronizedCovers(utils);
    await waitForBothRatios(utils);
    await confirmCover(utils, beforeSaved, true, true);
    if (!task.workbenchAttempt) return;

    // The collapsed form displays only 4:3. Reopen the saved editor and
    // verify the original 16:9 image plus the generated 4:3 preview.
    for (let attempt = 0; attempt < 2; attempt++) {
      await openCoverEditor(utils);
      try {
        await selectSpacePreview(utils);
        await waitForBothRatios(utils);
        await utils.proveSavedCover(file, () => ratioPreview("widescreen"), task, bridge);
        break;
      } catch (error) {
        if (attempt === 1) throw error;
      } finally {
        const cancel = document.querySelector(".cover-editor-button > .button:not(.submit)");
        if (cancel && isVisible(cancel)) cancel.click();
        await utils.waitFor(() => ![...document.querySelectorAll(".cover-editor")].some(isVisible),
          { timeout: 8000, message: "B站封面核对窗口未关闭" });
      }
    }
    const node = document.querySelector(".cover .cover-img");
    const signature = node && getComputedStyle(node).backgroundImage;
    if (!signature || signature === "none") throw new Error("B站未保存封面");
    node.setAttribute("data-zolytech-cover-attempt", task.workbenchAttempt);
    // The main card may remain identical when only the space cover changes.
    // Invalidate the two verified images if the cover editor is opened again.
    const observer = new MutationObserver(() => {
      if (!node.isConnected || node.getAttribute("data-zolytech-cover-attempt") !== task.workbenchAttempt ||
          [...document.querySelectorAll(".cover-editor")].some(isVisible)) {
        node.removeAttribute("data-zolytech-cover-attempt");
        observer.disconnect();
      }
    });
    observer.observe(node.closest(".cover"), { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
    return { kind: "background", signature };
  }

  async function waitForBothRatios(utils) {
    await utils.waitFor(() => [["landscape", 4 / 3], ["widescreen", 16 / 9]].every(([orientation, ratio]) => {
      const image = ratioPreview(orientation);
      return image?.complete && image.naturalHeight && Math.abs(image.naturalWidth / image.naturalHeight / ratio - 1) < 0.05;
    }), { timeout: 15000, interval: 500, message: "B站未生成4:3和16:9两种封面" });
  }

  async function confirmCover(utils, beforeSaved, orientation, allowSame = false) {
    const savedCover = () => document.querySelector(".cover .cover-img")?.style.backgroundImage || "";
    const confirmButton = () => [...document.querySelectorAll(".cover-editor-button .submit")]
      .find(button => isVisible(button) && button.innerText.trim() === "完成" &&
        button.getAttribute("aria-disabled") !== "true");
    const confirm = await utils.waitFor(confirmButton,
    { timeout: 8000, message: "B站封面完成按钮未就绪" });
    confirm.click();
    const editorOpen = () => [...document.querySelectorAll(".cover-editor")].some(isVisible);
    const accepted = await utils.waitFor(() => {
      if (!editorOpen()) return { saved: true };
      const sync = [...document.querySelectorAll(".modal-footer > *")].find(button => isVisible(button) &&
        button.innerText.trim() === "确认同步" && /检测到个人空间封面/.test(button.parentElement.parentElement.innerText));
      return sync && { sync };
    }, { timeout: 12000, message: "B站未确认封面保存" });
    if (accepted.sync) {
      accepted.sync.click();
      await utils.waitFor(() => !isVisible(accepted.sync), { timeout: 8000, message: "B站仍在处理同步封面" });
      if (editorOpen()) {
        const nextConfirm = await utils.waitFor(confirmButton, { timeout: 8000, message: "B站封面完成按钮未就绪" });
        nextConfirm.click();
      }
    }
    await utils.waitFor(() => !editorOpen() && (!orientation || Boolean(savedCover() && (allowSame || savedCover() !== beforeSaved))),
      { timeout: 25000, message: "B站未确认封面已应用" });
  }

  async function openCoverEditor(utils) {
    if ([...document.querySelectorAll(".cover-editor")].some(isVisible)) {
      return;
    }

    const coverTrigger = document.querySelector(".cover .cover-img, .cover .cover-empty");
    if (coverTrigger && isVisible(coverTrigger)) {
      coverTrigger.click();
      await utils.waitFor(() => [...document.querySelectorAll(".cover-editor")].some(isVisible),
        { timeout: 10000, message: "B站封面弹窗未打开" });
      return;
    }

    const coverRow = await utils.waitFor(() => findFormRowByLabel(["封面"]), {
      timeout: 30000,
      interval: 500,
      message: "未找到B站封面区域",
    });
    const trigger =
      findTextElement(["添加封面", "封面设置", "设置封面", "更换封面", "编辑封面"], {
        root: coverRow,
        maxLength: 24,
      }) || findLargestClickableCoverElement(coverRow);

    clickElement(trigger);
    await utils.waitFor(() => findCoverEditorImageInput() || findLikelyDialogRoot(), {
      timeout: 30000,
      interval: 500,
      message: "B站封面弹窗未打开",
    });
  }

  async function clearExistingTags(root, utils) {
    for (let index = 0; index < 10; index += 1) {
      const close = findTagCloseButton(root);
      if (!close) {
        return;
      }
      clickElement(close);
      await utils.sleep(250);
    }
  }

  function isEditorReady(utils) {
    const text = document.body?.innerText || "";
    return Boolean(
      findTagInput(utils) ||
        (text.includes("基本设置") && text.includes("封面") && text.includes("标题") && text.includes("标签")),
    );
  }

  function findTagInput(utils) {
    return (
      document.querySelector("#tag-container input[placeholder='按回车键Enter创建标签']") ||
      utils.findFieldByPlaceholder(["按回车键Enter创建标签", "Enter创建标签", "创建标签"]) ||
      findEditableInRow(["标签"], "input, [contenteditable], [role='textbox']")
    );
  }

  function findEditableInRow(labels, selector) {
    const row = findFormRowByLabel(labels);
    if (!row) {
      return null;
    }

    return [...row.querySelectorAll(selector)].find((element) => isVisible(element) && element.getBoundingClientRect().width >= 80) || null;
  }

  function findFormRowByLabel(labels) {
    const label = findLabelElement(labels);
    if (!label) {
      return null;
    }

    let current = label.parentElement;
    let best = null;
    for (let depth = 0; current && current !== document.body && depth < 8; depth += 1) {
      const text = normalizeText(current.textContent);
      const rect = current.getBoundingClientRect();
      const hasControl = Boolean(current.querySelector("input, textarea, [contenteditable], [role='textbox'], img, canvas, [style*='background-image']"));
      if (hasControl && rect.width >= 240 && rect.height >= 30 && text.length <= 500) {
        best = current;
        if (current.querySelector("input, textarea, [contenteditable], [role='textbox']")) {
          break;
        }
      }
      current = current.parentElement;
    }

    return best;
  }

  function findLabelElement(labels) {
    const normalizedLabels = labels.map((item) => normalizeLabel(item)).filter(Boolean);
    const candidates = [...document.querySelectorAll("label, span, div, p")]
      .filter(isVisible)
      .map((element) => ({ element, text: normalizeText(element.textContent), rect: element.getBoundingClientRect() }))
      .filter(({ text, rect }) => text && text.length <= 24 && rect.width > 0 && rect.height > 0);

    return (
      candidates.find(({ text }) => normalizedLabels.includes(normalizeLabel(text)))?.element ||
      candidates.find(({ text }) => normalizedLabels.some((label) => normalizeLabel(text).includes(label)))?.element ||
      null
    );
  }

  function findTextElement(texts, { root = document, maxLength = 80 } = {}) {
    const patterns = texts.map(normalizeText).filter(Boolean);
    const elements = [...root.querySelectorAll("button, [role='button'], a, label, div, span")]
      .filter(isVisible)
      .map((element) => ({ element, text: normalizeText(element.textContent) }))
      .filter(({ text }) => text && text.length <= maxLength);

    return elements.find(({ text }) => patterns.some((pattern) => text === pattern || text.includes(pattern)))?.element || null;
  }

  function findLargestClickableCoverElement(root) {
    const candidates = [...root.querySelectorAll("button, [role='button'], label, div, img, canvas")]
      .filter(isVisible)
      .map((element) => ({ element, rect: element.getBoundingClientRect(), text: normalizeText(element.textContent) }))
      .filter(({ rect, text }) => rect.width >= 80 && rect.height >= 60 && text.length <= 120)
      .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);

    return candidates[0]?.element || root;
  }

  function findTagCloseButton(root) {
    const candidates = [...root.querySelectorAll("button, [role='button'], i, svg, span")]
      .filter(isVisible)
      .map((element) => ({
        element,
        text: normalizeText(element.textContent),
        attrs: normalizeText(
          [
            element.getAttribute("aria-label"),
            element.getAttribute("title"),
            element.getAttribute("class"),
            element.parentElement?.getAttribute("class"),
          ]
            .filter(Boolean)
            .join(" "),
        ).toLowerCase(),
      }));

    const close = candidates.find(({ text, attrs }) => {
      return text === "×" || text === "x" || /(^|[-_\s])(close|delete|remove|clear|del)([-_\s]|$)|关闭|删除|移除/u.test(attrs);
    });
    if (close) {
      return close.element.closest("button, [role='button']") || close.element;
    }

    const chip = [...root.querySelectorAll("span, div")]
      .filter(isVisible)
      .find((element) => {
        const text = normalizeText(element.textContent);
        return text.length <= 24 && /[×xX]$/u.test(text);
      });

    return chip?.lastElementChild || chip || null;
  }

  function hasTag(tag) {
    return [...document.querySelectorAll(".tag-pre-wrp .label-item-v2-container")]
      .some(chip => isVisible(chip) && normalizeText(chip.innerText).replace(/×$/u, "").trim() === tag);
  }

  function findCoverEditorImageInput() {
    return document.querySelector(".cover-editor input[type='file'][accept*='image'], .bcc-dialog input[type='file'][accept*='image']");
  }

  function getCoverSignature(utils) {
    const row = findFormRowByLabel(["封面"]);
    const dialogRoot = findLikelyDialogRoot();
    const rowSignature = row ? createMediaSignature(row) : "";
    const dialogSignature = dialogRoot ? createMediaSignature(dialogRoot) : "";
    return `${rowSignature}|${dialogSignature}|${utils.getVisibleSelectorSignature("img, [style*='background-image']", { attribute: "src" })}`;
  }

  function isCoverChanged(utils, beforeSignature) {
    const current = getCoverSignature(utils);
    return Boolean(current && current !== beforeSignature);
  }

  function createMediaSignature(root) {
    return [...root.querySelectorAll("img, canvas, [style*='background-image']")]
      .filter(isVisible)
      .map((element) => {
        const rect = element.getBoundingClientRect();
        const value = element.currentSrc || element.src || element.getAttribute("style") || "";
        return `${element.tagName}:${Math.round(rect.width)}x${Math.round(rect.height)}:${value.length}:${value.slice(0, 60)}:${value.slice(-40)}`;
      })
      .join("|");
  }

  function findLikelyDialogRoot() {
    const candidates = [
      ...document.querySelectorAll("[role='dialog'], .bcc-dialog, .bcc-modal, .bili-modal, .modal, .dialog, body > div"),
    ]
      .filter(isVisible)
      .map((element) => ({ element, rect: element.getBoundingClientRect(), style: getComputedStyle(element) }))
      .filter(({ rect, style }) => {
        return rect.width > 260 && rect.height > 180 && ["fixed", "absolute", "sticky"].includes(style.position);
      })
      .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);

    return candidates[0]?.element || null;
  }

  function pressEnter(element) {
    const options = {
      bubbles: true,
      cancelable: true,
      view: window,
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
    };
    element.dispatchEvent(new KeyboardEvent("keydown", options));
    element.dispatchEvent(new KeyboardEvent("keypress", options));
    element.dispatchEvent(new KeyboardEvent("keyup", options));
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

  function normalizeTags(tags) {
    const seen = new Set();
    const result = [];
    for (const tag of tags || []) {
      const normalized = String(tag || "")
        .trim()
        .replace(/^#+/u, "")
        .replace(/[，,。.!！?？:：;；]+$/u, "")
        .trim();
      if (!normalized || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      result.push(normalized);
    }
    return result;
  }

  function normalizeLabel(value) {
    return normalizeText(value).replace(/^[*＊]\s*/u, "").replace(/\s+/g, "");
  }

  function normalizeText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function isVisible(element) {
    if (!element) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  }

})();
