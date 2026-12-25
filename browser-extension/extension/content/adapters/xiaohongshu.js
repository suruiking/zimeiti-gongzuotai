(() => {
  window.ShortVideoPublisherAdapters ||= {};

  window.ShortVideoPublisherAdapters.xiaohongshu = async function publishToXiaohongshu(task, bridge, utils) {
    const warnings = [];
    const coverModalSelector = ".cover-modal";
    const coverCardSelector = ".cover-plugin-preview .cover > .default";
    const videoInputSelector = ".upload-input[type='file']:not([accept*='image' i])";
    const videoTitleLabels = ["填写标题", "标题会有更多赞", "请输入标题"];
    const videoTitle = () => utils.findFieldByPlaceholder(videoTitleLabels, { visibleOnly: true });
    const isEditorReady = () =>
      videoTitle() ||
      document.body?.innerText?.includes("输入正文描述") ||
      document.body?.innerText?.includes("设置封面");
    const isVisible = (element) => {
      if (!element) return false;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0 &&
        !element.closest?.('[hidden], [inert], [aria-hidden="true"]');
    };
    const currentCoverModal = () => [...document.querySelectorAll(coverModalSelector)].find(isVisible);
    const localCoverLabels = new Set(["上传图片", "上传封面", "重新上传", "本地上传", "选择图片", "本地图片", "自定义封面"]);
    const localCoverControl = node => localCoverLabels.has(utils.normalizeText(node.innerText));
    const findCoverInput = root => {
      if (!root || root !== currentCoverModal()) return null;
      const inputs = [...root.querySelectorAll("input[type='file']:not(:disabled)")];
      const imageInputs = inputs.filter(input => /(?:image\/|\.(?:jpe?g|png|webp|gif)\b)/i.test(input.accept));
      if (imageInputs.length === 1) return imageInputs[0];
      if (inputs.length !== 1 || inputs[0].accept.trim()) return null;
      const input = inputs[0];
      const controls = [...(input.labels ?? []), ...root.querySelectorAll("button, [role='button'], [role='tab'], label, .item")];
      return controls.some(control => isVisible(control) && localCoverControl(control)) ? input : null;
    };
    const revealLocalCoverInput = () => {
      const modal = currentCoverModal();
      if (findCoverInput(modal) || !modal) return;
      const controls = [...modal.querySelectorAll(".item, [role='tab'], label, button, [role='button']")]
        .filter(node => isVisible(node) && localCoverControl(node));
      const control = controls.find(node => node.matches(".item, [role='tab']")) || controls[0];
      control?.click();
    };
    const clickElement = (element) => {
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
      element.dispatchEvent(new MouseEvent("click", options));
      element.click();
    };
    const openCoverEditor = async () => {
      if (currentCoverModal()) {
        return;
      }

      const findCard = () => [...document.querySelectorAll(coverCardSelector)].find(isVisible);
      const card = await utils.waitFor(
        findCard,
        { timeout: 30000, interval: 500, message: "未找到小红书当前封面卡片" },
      );
      card.scrollIntoView({ block: "center" });

      const findEntry = (root) => root?.querySelector(".cover-edit-entry-text") || root?.querySelector(".cover-edit-entry") || root?.querySelector(".operator");
      const currentEntry = () => {
        const current = findCard();
        return findEntry(current) || findEntry(current?.parentElement);
      };
      const editorOpen = () => Boolean(currentCoverModal());
      const revealEntry = async current => {
        current.scrollIntoView({ block: "center" });
        for (const type of ["mouseover", "mouseenter"]) {
          current.dispatchEvent(new MouseEvent(type, { bubbles: type === "mouseover", view: window }));
        }
        await utils.sleep(300);
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        if (editorOpen()) return;
        if (attempt) {
          await bridge.updateStatus({ status: "filling", active: true, enterEditor: true,
            message: "小红书：正在重新定位封面编辑入口" });
          const current = await utils.waitFor(findCard, { timeout: 5000, message: "小红书封面卡片已变化" });
          await revealEntry(current);
        }
        if (editorOpen()) return;
        const entry = currentEntry();
        const target = entry || findCard();
        if (target && !target.disabled && target.getAttribute?.("aria-disabled") !== "true") target.click();
        if (!entry && !attempt) {
          await utils.sleep(300);
          if (!editorOpen() && findCard()) await revealEntry(findCard());
          if (!editorOpen()) currentEntry()?.click();
        }
        try {
          await utils.waitFor(editorOpen, { timeout: attempt ? 15000 : 6000, interval: 350,
            message: "小红书封面编辑器未打开" });
          return;
        } catch (error) {
          if (attempt || !task.workbenchAttempt) throw error;
        }
      }
    };
    const waitForCoverModalPreview = async (previousPreviewSrc) => {
      await utils.waitFor(
        () => {
          const modal = currentCoverModal();
          const preview = modal?.querySelector(".preview img.cover");
          const src = preview?.currentSrc || preview?.src || "";
          return isVisible(preview) && preview.complete && preview.naturalWidth > 0 && src !== previousPreviewSrc;
        },
        { timeout: 60000, interval: 500, message: "小红书封面上传后未出现预览" },
      );
    };
    const uploadedCoverThumbnail = () => currentCoverModal()?.querySelector(".upload-slot button.uploaded-thumbnail");
    const usesUploadSlot = () => Boolean(currentCoverModal()?.querySelector(".upload-slot"));
    const selectUploadedCover = async (cover) => {
      const thumbnail = uploadedCoverThumbnail();
      const image = thumbnail?.querySelector("img.uploaded-thumbnail-img");
      const url = image?.currentSrc || image?.src;
      if (!isVisible(thumbnail) || !url) return false;
      if (!await utils.verifyCoverImage(cover, url, bridge.getCoverPreview, image).catch(() => false)) return false;
      if (thumbnail.querySelector(".uploaded-thumbnail-inactive-mask")) {
        thumbnail.click();
      }
      await utils.waitFor(() => {
        const current = uploadedCoverThumbnail();
        return isVisible(current) && !current.querySelector(".uploaded-thumbnail-inactive-mask");
      }, { timeout: 5000, message: "小红书未选中已上传的封面" });
      return true;
    };
    const coverSignature = () => {
      const card = document.querySelector(coverCardSelector);
      return card ? getComputedStyle(card).backgroundImage : "";
    };
    const waitForCoverCardReady = async (previousCover) => {
      await utils.waitFor(
        () => {
          const card = document.querySelector(coverCardSelector);
          const loading = card?.querySelector(".loading");
          const current = coverSignature();
          return card && current && current !== "none" && (task.workbenchAttempt || current !== previousCover) && (!loading || !isVisible(loading));
        },
        { timeout: 35000, interval: 500, message: "小红书未确认新版封面已替换" },
      );
    };
    const verifySavedCover = async (cover, previousCover) => {
      await waitForCoverCardReady(previousCover);
      if (!task.workbenchAttempt) return;
      let readError;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const signature = coverSignature();
        const url = signature.match(/^url\(["']?(.*?)["']?\)$/)?.[1];
        try {
          if (!url) throw new Error("官网封面图片地址不可读取");
          if (await utils.verifyCoverImage(cover, url, bridge.getCoverPreview, document.querySelector(coverCardSelector))) {
            await utils.sleep(800);
            if (signature === coverSignature()) {
              window.__zolytechXhsCoverProof = { attempt: task.workbenchAttempt, id: task.cover.id, signature };
              return;
            }
          }
          readError = undefined;
        } catch (error) {
          readError = error;
        }
        if (attempt < 7) await utils.sleep(1000);
      }
      throw Object.assign(readError ?? new Error("官网显示的封面与任务选中的图片不一致"), { coverRetry: true });
    };
    const enableOriginalStatement = async () => {
      const row = await utils.waitFor(
        () => {
          const current = findOriginalStatementRow();
          if (!current) {
            window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
          }
          return current;
        },
        { timeout: 60000, interval: 800, message: "未找到小红书原创声明开关" },
      );

      row.scrollIntoView({ block: "center" });
      await utils.sleep(500);
      if (isOriginalStatementEnabled(row)) {
        return;
      }

      clickElement(findOriginalStatementSwitch(row) || row);
      await utils.sleep(800);

      const dialog = await utils.waitFor(
        () => findOriginalStatementDialog() || isOriginalStatementEnabled(findOriginalStatementRow()),
        { timeout: 30000, interval: 500, message: "小红书原创声明弹窗未出现" },
      );
      if (dialog === true) {
        return;
      }

      await ensureOriginalStatementAgreementChecked();
      const confirmButton = await utils.waitFor(
        () => findOriginalStatementDialogButton("声明原创"),
        { timeout: 30000, interval: 500, message: "未找到小红书声明原创按钮" },
      );
      clickElement(confirmButton);

      await utils.waitFor(
        () => !findOriginalStatementDialog() || isOriginalStatementEnabled(findOriginalStatementRow()),
        { timeout: 60000, interval: 500, message: "小红书原创声明确认后未生效" },
      );
    };
    const findOriginalStatementRow = () => {
      const labels = [...document.querySelectorAll("div, span, label, button, [role='button']")]
        .filter(isVisible)
        .filter((element) => utils.normalizeText(element.textContent) === "原创声明");

      for (const label of labels) {
        let current = label;
        let best = null;
        for (let depth = 0; current && current !== document.body && depth < 8; depth += 1) {
          const text = utils.normalizeText(current.textContent);
          const rect = current.getBoundingClientRect();
          if (
            text.includes("原创声明") &&
            !text.includes("原创声明须知") &&
            !text.includes("笔记完成原创声明后") &&
            text.length <= 40 &&
            rect.width >= 120 &&
            rect.height >= 24 &&
            rect.height <= 120
          ) {
            best = current;
          }
          current = current.parentElement;
        }
        if (best) {
          return best;
        }
      }

      return null;
    };
    const findOriginalStatementSwitch = (row) => {
      if (!row) {
        return null;
      }

      return (
        row.querySelector("input[type='checkbox'], [role='switch'], button[aria-checked], [class*='switch'], [class*='Switch']") ||
        null
      );
    };
    const isOriginalStatementEnabled = (row) => {
      const currentRow = row || findOriginalStatementRow();
      if (!currentRow) {
        return false;
      }

      const controls = [
        findOriginalStatementSwitch(currentRow),
        ...currentRow.querySelectorAll("input[type='checkbox'], [role='switch'], button[aria-checked], [class*='switch'], [class*='Switch']"),
      ].filter(Boolean);

      return controls.some((control) => {
        const className = String(control.className || "").toLowerCase();
        const ariaChecked = control.getAttribute("aria-checked");
        const checked = control.checked === true || ariaChecked === "true";
        const activeClass = /(checked|active|selected|open|on)/.test(className);
        const colors = [control, ...control.children]
          .map((element) => getComputedStyle(element).backgroundColor)
          .join(" ");
        const activeColor = /rgb\(\s*255\s*,\s*(36|42|46|48|49|51|59|62)/.test(colors);
        return checked || activeClass || activeColor;
      });
    };
    const findOriginalStatementDialog = () => {
      const candidates = [...document.querySelectorAll("[role='dialog'], div, section")]
        .filter(isVisible)
        .map((element) => ({
          element,
          rect: element.getBoundingClientRect(),
          text: utils.normalizeText(element.textContent),
        }))
        .filter(({ rect, text }) => {
          return (
            text.includes("声明原创") &&
            text.includes("我已阅读并同意") &&
            rect.width >= 360 &&
            rect.height >= 180 &&
            rect.width < window.innerWidth * 0.95 &&
            rect.height < window.innerHeight * 0.95
          );
        })
        .sort((a, b) => a.rect.width * a.rect.height - b.rect.width * b.rect.height);

      return candidates[0]?.element || null;
    };
    const ensureOriginalStatementAgreementChecked = async () => {
      const button = findOriginalStatementDialogButton("声明原创");
      if (button && !isElementDisabled(button)) {
        return;
      }

      const dialog = findOriginalStatementDialog();
      const agreement = [...(dialog?.querySelectorAll("div, label, span, button, [role='checkbox']") || [])]
        .filter(isVisible)
        .find((element) => utils.normalizeText(element.textContent).includes("我已阅读并同意"));
      if (agreement) {
        clickElement(agreement.closest("label, button, [role='checkbox']") || agreement);
      }

      await utils.waitFor(
        () => {
          const currentButton = findOriginalStatementDialogButton("声明原创");
          return currentButton && !isElementDisabled(currentButton);
        },
        { timeout: 10000, interval: 300, message: "小红书原创声明协议未勾选" },
      );
    };
    const findOriginalStatementDialogButton = (text) => {
      const dialog = findOriginalStatementDialog();
      return [...(dialog?.querySelectorAll("button, [role='button'], div") || [])]
        .filter(isVisible)
        .find((element) => {
          const normalized = utils.normalizeText(element.textContent);
          return normalized === text && normalized.length <= 8 && !isElementDisabled(element);
        });
    };
    const isElementDisabled = (element) => {
      return (
        element.disabled ||
        element.getAttribute("aria-disabled") === "true" ||
        String(element.className || "").toLowerCase().includes("disabled")
      );
    };
    const topicEditor = () => {
      const editors = [...document.querySelectorAll(".tiptap.ProseMirror[contenteditable=true]")].filter(isVisible);
      return editors.length === 1 ? editors[0] : undefined;
    };
    const topicName = value => String(value ?? "").normalize("NFKC").trim().toLowerCase();
    const linkedTopics = () => [...(topicEditor()?.querySelectorAll("a.tiptap-topic[data-topic]") || [])].flatMap(anchor => {
      try {
        const { id, name } = JSON.parse(anchor.dataset.topic);
        return typeof id === "string" && /^[a-f0-9]{24}$/i.test(id) && name ? [topicName(name)] : [];
      } catch { return []; }
    });
    const addOfficialTopics = async tags => {
      for (const tag of tags) {
        if (linkedTopics().includes(topicName(tag))) continue;
        const editor = topicEditor();
        if (!editor) break;
        editor.focus();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        const query = "#" + tag;
        if (!document.execCommand("insertText", false, (editor.textContent.trim() ? "\n" : "") + query)) continue;
        const candidates = await utils.waitFor(() => {
          if (!topicEditor()?.innerText.trimEnd().endsWith(query)) return;
          const exact = [...document.querySelectorAll("#creator-editor-topic-container .item")].filter(item =>
            isVisible(item) && topicName(item.querySelector(".name")?.innerText) === topicName(query) &&
            /浏览\s*$/.test(item.querySelector(".num")?.innerText ?? ""));
          return exact.length ? exact : undefined;
        }, { timeout: 4200, interval: 160, message: "未找到同名话题" }).catch(() => []);
        if (candidates.length !== 1) continue;
        candidates[0].click();
        await utils.waitFor(() => linkedTopics().includes(topicName(tag)),
          { timeout: 1800, interval: 120, message: "话题链接未写入正文" }).catch(() => {});
      }
      topicEditor()?.blur();
    };

    const editorReady = isEditorReady();
    if (task.workbenchAttempt && editorReady) {
      throw new Error("小红书打开了已有编辑内容，请核对或清理该草稿，再返回工作台重试。");
    }
    if (!editorReady) {
      await bridge.updateStatus({ status: "uploading", message: "小红书：正在读取工作台视频", active: true });
      const video = await bridge.getFile("video");
      if (task.workbenchAttempt && isEditorReady()) {
        throw new Error("读取素材期间小红书已进入编辑页，请先核对当前视频。");
      }
      await bridge.updateStatus({ status: "uploading", message: "小红书：正在把视频交给官网上传控件", active: true });
      await utils.uploadFile(video, {
        kind: "video",
        inputSelector: videoInputSelector,
        timeout: 30000,
      });
    }

    await bridge.updateStatus({ status: "uploading", message: "小红书：视频已交给官网，等待上传并进入编辑页", active: true });
    const editorTimeout = "小红书上传后未进入视频编辑页。请在官网核对上传进度或错误提示，再决定是否重试。";
    const uploadError = () => [...document.querySelectorAll("[role='alert'], .d-message, .upload-error")]
      .filter(isVisible)
      .map(element => element.innerText.trim())
      .find(text => /(?:视频|文件|上传).*(?:失败|错误|过大|不支持|超限)|(?:不支持|无法上传).*(?:视频|文件|格式)/.test(text));
    await utils.waitFor(() => {
      const title = videoTitle();
      if (title) return title;
      const error = uploadError();
      if (error) throw new Error(`小红书上传失败：${error}`);
      return null;
    }, { timeout: 300000, interval: 500, message: editorTimeout });

    await bridge.updateStatus({ status: "filling", message: "小红书：正在填充标题和正文", active: true });
    const requestedTopics = task.workbenchAttempt ? task.tags ?? [] : [];
    if (task.title) {
      await utils.setTextByPlaceholder(videoTitleLabels, task.title, 30000);
    }
    if (requestedTopics.length) {
      const editor = await utils.waitFor(topicEditor, { timeout: 30000, message: "未找到小红书正文编辑器" });
      if (task.description) utils.setTextField(editor, task.description);
      await bridge.updateStatus({ status: "filling", message: "小红书：正在核对官网话题", active: true });
      await addOfficialTopics(requestedTopics);
    } else {
      await utils.setTextByPlaceholderOrVisibleText(
        ["输入正文描述", "正文描述", "真诚有价值的分享予人温暖", "添加正文"],
        utils.descriptionWithTags(task.description, task.tags),
        30000,
      );
    }

    let coverVerified = !task.cover;
    if (task.cover) {
      try {
        delete window.__zolytechXhsCoverProof;
        if (task.workbenchAttempt) {
          await bridge.updateStatus({ status: "filling", message: "小红书：等待视频上传完成后设置封面", active: true });
          await utils.waitFor(() => {
            const error = uploadError();
            if (error) throw new Error(error);
            const action = document.querySelector(".video-plugin-title-action");
            return action?.innerText.trim() === "重新上传" &&
              !/上传中|取消上传|正在上传/.test(document.body?.innerText || "");
          }, { timeout: 300000, interval: 500, message: "视频尚未确认上传完成" });
        }
        await bridge.updateStatus({ status: "filling", message: "小红书：正在尝试设置封面", active: true, enterEditor: true });
        const cover = await bridge.getFile("cover");
        const applyCover = async () => {
          const previousCover = coverSignature();
          document.activeElement?.blur?.();
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
          await utils.sleep(500);
          await openCoverEditor();
          const previousPreview = currentCoverModal()?.querySelector(".preview img.cover");
          const previousPreviewSrc = previousPreview?.currentSrc || previousPreview?.src || "";
          if (!await selectUploadedCover(cover)) {
            await bridge.updateStatus({ status: "filling", message: "小红书：正在上传自定义封面", active: true });
            revealLocalCoverInput();
            await utils.uploadFile(cover, {
              kind: "image",
              findInput: findCoverInput,
              rootSelector: coverModalSelector,
              timeout: 30000,
              dialogOnly: true,
            });
            if (usesUploadSlot()) {
              await utils.waitFor(async () => {
                const image = uploadedCoverThumbnail()?.querySelector("img.uploaded-thumbnail-img");
                return image?.complete && image.naturalWidth > 0 && await selectUploadedCover(cover);
              }, { timeout: 60000, interval: 900, message: "小红书未显示与工作台所选图片一致的封面" });
            } else {
              await waitForCoverModalPreview(previousPreviewSrc);
            }
          }
          const ratio = { landscape: "4:3", portrait: "3:4" }[task.coverOrientation];
          if (ratio) {
            await bridge.updateStatus({ status: "filling", message: `小红书：正在设置 ${ratio} 封面`, active: true });
            const crop = await utils.waitFor(() => [...(currentCoverModal()?.querySelectorAll(".item") ?? [])]
              .find(item => isVisible(item) && item.innerText.trim() === "裁剪"),
            { timeout: 5000, message: "小红书封面编辑器未显示裁剪选项" });
            if (!crop.classList.contains("active")) crop.click();
            const ratioText = node => node.innerText?.normalize("NFKC").replace(/\s+/g, "") === ratio;
            const choices = ".ratio-option, [role='radio'], button";
            const findRatioButton = () => {
              const modal = currentCoverModal();
              const options = [...(modal?.querySelectorAll(choices) ?? [])];
              const choice = options.find(button => isVisible(button) &&
                ratioText(button.querySelector?.(".ratio-label") || button));
              if (choice) return choice;
              const labels = [...(modal?.querySelectorAll("span, label, div") ?? [])]
                .filter(node => !node.childElementCount && isVisible(node) && ratioText(node));
              if (labels.length === 1) return labels[0].closest(choices) || labels[0].parentElement;
            };
            const selected = button => button?.classList.contains("active") ||
              button?.getAttribute("aria-checked") === "true" || button?.getAttribute("aria-pressed") === "true";
            const ratioButton = await utils.waitFor(findRatioButton,
              { timeout: 5000, message: `小红书未提供 ${ratio} 封面选项` }).catch(error => {
              if (!task.workbenchAttempt || usesUploadSlot()) throw error;
              return null;
            });
            if (ratioButton && !selected(ratioButton)) ratioButton.click();
            // The uploaded source is pre-cropped. The saved image comparison
            // below still rejects a different aspect ratio or a different crop.
            if (ratioButton) {
              await utils.waitFor(() => selected(findRatioButton()),
                { timeout: 5000, message: `小红书未保留 ${ratio} 封面设置` });
              // In the AI cover editor the selected tab updates before the
              // canvas has exported the crop. Give the editor time to render.
              if (usesUploadSlot()) {
                await utils.sleep(1500);
                if (!selected(findRatioButton())) throw new Error(`小红书未保留 ${ratio} 封面设置`);
              }
            }
          }
          await bridge.updateStatus({ status: "filling", message: "小红书：正在核对封面是否已保存", active: true, enterEditor: true });
          const savingModal = currentCoverModal();
          const findConfirm = () => {
            if (!savingModal || currentCoverModal() !== savingModal ||
                savingModal.querySelector?.('[aria-busy="true"], [role="progressbar"]')?.getClientRects?.().length) return;
            const buttons = [...savingModal.querySelectorAll("button")].filter(button => isVisible(button) &&
              /^(确定|完成)$/.test(button.innerText.trim()) && !button.disabled &&
              button.getAttribute("aria-disabled") !== "true" && button.getAttribute("aria-busy") !== "true" &&
              !/loading|disabled/i.test(button.className));
            if (buttons.length === 1) return buttons[0];
          };
          const waitForClose = timeout => utils.waitFor(() => !currentCoverModal(),
            { timeout, message: "小红书封面弹窗未关闭" });
          const confirm = await utils.waitFor(findConfirm,
            { timeout: 25000, message: "小红书封面确认按钮未就绪" });
          confirm.click();
          try {
            await waitForClose(12000);
          } catch (error) {
            const openModal = currentCoverModal();
            if (openModal) {
              if (openModal !== savingModal) throw error;
              if (task.workbenchAttempt) {
                await bridge.updateStatus({ enterEditor: true });
                const retry = findConfirm();
                if (retry) {
                  retry.scrollIntoView?.({ block: "nearest" });
                  retry.click();
                }
              }
              await waitForClose(30000);
            }
          }
          await bridge.updateStatus({ status: "filling", message: "小红书：正在比对官网封面与选中图片", active: true });
          await verifySavedCover(cover, previousCover);
        };
        try {
          await applyCover();
        } catch (error) {
          if (!task.workbenchAttempt || !error.coverRetry || currentCoverModal()) throw error;
          await bridge.updateStatus({ status: "filling", message: "小红书：正在重新保存并核对封面", active: true });
          await applyCover();
        }
        coverVerified = true;
      } catch (error) {
        warnings.push(`封面需手动设置：${error.message}`);
      }
    }

    if (!task.workbenchAttempt) {
      try {
        await bridge.updateStatus({ status: "filling", message: "小红书：正在勾选原创声明", active: true });
        await enableOriginalStatement();
      } catch (error) {
        warnings.push(`原创声明需手动勾选：${error.message}`);
      }
    }

    const verifiedTopics = linkedTopics();
    return {
      message: warnings.length ? "文案已填充，部分设置可能需要手动确认" : task.cover && coverVerified && task.workbenchAttempt
        ? "封面已核验一致，等待人工确认发布" : "已填充，等待人工确认发布",
      warnings,
      coverVerified,
      topicResults: requestedTopics.map(tag => ({ tag, linked: verifiedTopics.filter(name => name === topicName(tag)).length === 1 })),
    };
  };
})();
