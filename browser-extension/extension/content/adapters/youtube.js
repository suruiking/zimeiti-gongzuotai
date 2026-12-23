(() => {
  window.ShortVideoPublisherAdapters ||= {};
  window.ShortVideoPublisherAdapters.youtube = async (task, bridge, utils) => {
    if (location.origin !== "https://studio.youtube.com" || window !== window.top || task.publishAccountId || task.nativeScheduleAt) {
      throw new Error("请在 YouTube Studio 核对频道后手动发表");
    }
    const fields = () => [...document.querySelectorAll("#textbox[contenteditable]")].filter(el => el.getClientRects().length);
    if (fields().length >= 2) throw new Error("已存在编辑中的视频，请先处理原草稿");
    const inputSelector = 'input[type="file"][name="Filedata"]';
    await bridge.updateStatus({status:"uploading",message:"YouTube · 请核对当前频道，等待视频上传窗口",active:true});
    const input = await utils.waitFor(() => document.querySelectorAll(inputSelector).length === 1 && document.querySelector(inputSelector),
      {timeout:60000,message:"请在 YouTube Studio 中打开上传视频窗口"});
    if (input.files.length || fields().length >= 2) throw new Error("视频已经选择，请先检查原草稿");
    const video = await bridge.getFile("video");
    if (!input.isConnected || input.files.length) throw new Error("视频上传页已变化，请重新核对");
    await utils.uploadFile(video, {kind:"video", inputSelector});
    await utils.waitFor(() => fields().length >= 2, {timeout:120000,message:"未找到 YouTube 视频详细信息"});
    const values = [task.title,task.publishDescription ?? utils.descriptionWithTags(task.description,task.tags)];
    const norm = s => String(s || "").replace(/[\s\u200b]+/g," ").trim();
    for (const [i,value] of values.entries()) {
      if (!value) continue;
      const field = fields()[i];
      if (!field || (i === 1 && norm(field.innerText))) throw new Error("请检查频道的默认说明，已保留原内容");
      utils.setTextField(field,value);
      await utils.sleep(450);
    }
    if (!values.every((v,i)=> !v || norm(fields()[i]?.innerText) === norm(v))) throw new Error("标题或说明核对失败，请在 YouTube Studio 检查");
    return {message:"标题和说明已填写，请检查上传进度、缩略图、受众及可见范围后手动发表",warnings:[]};
  };
})();
