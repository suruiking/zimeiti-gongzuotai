import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {automaticPublishPlatforms, workbenchPlatforms} from "../extension/workbench-sync.js";
import {PLATFORM_CONFIGS} from "../extension/shared/payload.js";

for (const id of ["youtube","instagram","x"]) {
  test(id + " uploads only to the editor, verifies copy and preserves a draft",async () => {
    assert.ok(workbenchPlatforms().includes(id));
    assert.ok(!automaticPublishPlatforms.includes(id));
    const config = PLATFORM_CONFIGS[id];
    const window = {};
    window.top = window;
    const element = () => ({isConnected:true, innerText:"",getClientRects:()=>[1],closest:()=>null,
      getAttribute:()=>"",matches:()=>true,click:()=>assert.fail("unexpected click")});
    const file = {...element(), files:[]};
    const dialog = {...element(),innerText:"Create new post"};
    const title = element(), body = element();
    let uploaded = 0;
    const document = {
      querySelector:()=> file,
      querySelectorAll(selector) {
        if(selector.includes("Filedata") || selector.includes("fileInput") || selector.includes("input[type=file]")) return [file];
        if(selector === '[role="dialog"]') return [dialog];
        if(selector.includes("#textbox")) return uploaded ? [title,body] : [];
        if(selector.includes("contenteditable")) return id === "instagram" && !uploaded ? [] : [body];
        if(selector.includes("video")) return [element()];
        return [];
      }
    };
    runInNewContext(readFileSync(new URL("../extension/"+config.adapterFile,import.meta.url),"utf8"),
      {window,document,location:new URL(config.url)});
    const run = window.ShortVideoPublisherAdapters[id];
    const bridge = {updateStatus:async()=>{},getFile:async()=>({name:"sample.mp4"})};
    const utils = {sleep:async()=>{},waitFor:async fn=>{const v=fn();assert.ok(v);return v;},
      uploadFile:async()=>{uploaded++},setTextField:(target,value)=>{target.innerText=value}};
    const task={title:"机器",publishDescription:"试机 #设备"};
    await assert.rejects(run({...task,publishAccountId:"123"},bridge,utils));
    await run(task,bridge,utils);
    assert.equal(body.innerText,id==="youtube"?task.publishDescription:"机器\n试机 #设备");
    if(id==="youtube") assert.equal(title.innerText,task.title);
    await assert.rejects(run(task,bridge,utils));
    assert.equal(uploaded,1);
  });
}
