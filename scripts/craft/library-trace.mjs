// Exercise the staged web build as a page host. Only the editor canvas is in the pictures.
import { once } from "node:events";
import { writeFileSync, createReadStream, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join, resolve, sep } from "node:path";
import { strict as assert } from "node:assert";

const id = process.env.EDITOR_ID;
const out = join(process.env.RUNNER_TEMP, "pictures");
const dist = join(process.env.RUNNER_TEMP, "out", `craft-${id}-web`);
const { chromium } = createRequire(join(out, "package.json"))("playwright");
const files = JSON.parse(readFileSync(join(dist, "moss-editor.json"), "utf8"));
const html = readFileSync(join(dist,"index.html"),"utf8");
const canvasId = html.match(/<canvas\b[^>]*\bid=["']([\w-]+)["']/i)?.[1] ?? id+"_canvas";
console.log(id,"host canvas",canvasId);
const width = 1100;
const height = 698;
// Serve the large wasm files as streams, outside the browser automation channel.
const server = createServer((request, response) => {
  const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };
  const route = new URL(request.url, "http://127.0.0.1").pathname;
  if (route === "/") {
    response.writeHead(200, { ...headers, "Content-Type": "text/html" });
    return response.end(`<!doctype html><style>body{margin:0}canvas{display:block;width:100vw;height:100vh;outline:none}</style>
      <canvas id="${canvasId}" data-command-key="Ctrl" data-control="true" data-host="page" data-chrome="none" data-author="Reader" tabindex="0"></canvas>`);
  }
  const path = resolve(dist, route.slice(1));
  const stat = path.startsWith(dist + sep) && statSync(path, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return response.writeHead(404, headers).end();
  const mime = { ".wasm": "application/wasm", ".js": "text/javascript", ".json": "application/json", ".ttf": "font/ttf" };
  response.writeHead(200, { ...headers, "Content-Type": mime[extname(path)] ?? "application/octet-stream", "Content-Length": stat.size });
  createReadStream(path).on("error", () => response.destroy()).pipe(response);
});
const records = [];
let browser;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
  if (process.env.PANEL_IMPORTS==="1") {
    await importWalk(origin,browser);
  } else {
  const record={id,actions:[],states:{},errors:[]};
  const flush=()=>writeFileSync(join(out,"lightcraft-trace.json"),JSON.stringify(record,null,2));
  async function step(name,action) {
    const entry={name,result:"pending"};
    record.actions.push(entry);
    console.log("begin",name);
    flush();
    let timeout;
    try {
      const result=await Promise.race([action(),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error("no reply to "+name)),12000)})]);
      entry.result="returned";
      return result;
    } catch(e) {
      entry.result=String(e).slice(0,200);
      console.log(name,entry.result);
      if(entry.result.includes("no reply"))throw e;
    } finally {clearTimeout(timeout);flush()}
  }
  for(const phase of ["empty","opened"]) {
    const page=await browser.newPage({viewport:{width,height},locale:"ja-JP",colorScheme:"dark"});
    page.on("pageerror",e=>{record.errors.push(e.message.slice(0,200));flush()});
    page.on("filechooser",chooser=>void chooser.setFiles([]));
    page.on("dialog",dialog=>void dialog.dismiss());
    await page.route("**/*",route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    await page.goto(origin+"/?webgl&control");
    await page.evaluate(async({files})=>{
      const mod=await import("/"+files.glue);
      await mod.default({module_or_path:new URL(files.wasm,location.href).href});
      const font=await fetch("/lightcraft_zh_hans.otf");
      await mod.start(new Uint8Array(await font.arrayBuffer()));
      window.lightcraft={command:mod.command,commands:()=>mod.command("engine.commands","{}")};
    },{files});
    await page.waitForFunction(()=>document.querySelector("canvas[data-quiet]"));
    await page.evaluate(theme=>document.querySelector("canvas").dispatchEvent(new CustomEvent("lightcraft:theme",{detail:{theme,appearance:"dark"}})),readFileSync(new URL("./fixtures/moss-theme-dark.json",import.meta.url),"utf8"));
    const paint=()=>page.evaluate(async()=>{for(let i=0;i<6;i++)await new Promise(requestAnimationFrame)});
    const cmd=(name,args={})=>step(phase+" "+name,()=>page.evaluate(async ({name,args})=>JSON.parse(await window.lightcraft.command(name,JSON.stringify(args))),{name,args}));
    if(phase==="opened"){
      await page.evaluate(()=>{
        const pic=document.createElement("canvas");
        pic.width=96;pic.height=64;
        const ctx=pic.getContext("2d");ctx.fillStyle="#567768";ctx.fillRect(0,0,96,64);
        ctx.fillStyle="#f1c57b";ctx.fillRect(15,18,30,30);
        const bytes=Uint8Array.from(atob(pic.toDataURL().split(",")[1]),x=>x.charCodeAt(0));
        document.querySelector("canvas").dispatchEvent(new CustomEvent("lightcraft:open",{detail:{name:"写真🌸.png",bytes:bytes.buffer}}));
      });
      await paint();
    }
    await step(phase+" frame",paint);
    await page.screenshot({path:join(out,"library-"+phase+".png")});
    const {pressBar}=await import("./panel-files.mjs");
    await step(phase+" toolbar",()=>pressBar(page,id,record,paint,phase+"Bar"));
    const list=await cmd("engine.commands");
    const catalog=new Set((Array.isArray(list)?list:list?.commands??[]).map(c=>c.id??c.name));
    const patch=readFileSync("vendor/craft/lightcraft/patches/0016-quiet.patch","utf8");
    const ids=[...new Set(patch.split("\n").filter(l=>l.startsWith("+")).flatMap(l=>Array.from(l.matchAll(/"([a-z][a-zA-Z]+\.[a-z][A-Za-z0-9.]+)"/g),m=>m[1])))].sort();
    record[phase+"Actions"]=[];
    for(const name of ids){
      if(!catalog.has(name)){record[phase+"Actions"].push([name,"not in catalog"]);continue;}
      if(/^(app\.|engine\.|file\.(backup|restore))/.test(name)){record[phase+"Actions"].push([name,"outside offline walk"]);continue;}
      const answer=await cmd(name);
      record[phase+"Actions"].push([name,"command",answer===undefined?"refused":"returned"]);
      await page.keyboard.press("Escape");
    }
    if(phase==="opened")await cmd("export.contactSheet",{path:"一覧.pdf"});
    await step(phase+" last frame",paint);
    await page.screenshot({path:join(out,"library-"+phase+"-after.png")});
    await page.close();
  }
  flush();
  assert.equal(record.errors.length,0);
  }
} finally {server.close();await browser?.close()}

async function importWalk(origin, browser) {
  const page=await browser.newPage({viewport:{width,height},locale:"ja-JP",colorScheme:"dark"});
  const info={id,cases:[],errors:[]};
  const flush=()=>writeFileSync(join(out,id+"-imports.json"),JSON.stringify(info,null,2));
  page.on("pageerror",e=>{info.errors.push(e.message.slice(0,170));flush()});
  page.on("crash",()=>{info.errors.push("page crash");flush()});
  page.on("dialog",d=>void d.dismiss());
  page.on("filechooser",c=>void c.setFiles([]));
  await page.route("**/*",route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await page.goto(origin+"/?webgl&control");
  await page.evaluate(async({files,id})=>{
    const canvas=document.querySelector("canvas");
    window.receipts=[];
    for(const kind of ["ready","opened","dirty","failed","save","status"]){
      canvas.addEventListener(id+":"+kind,e=>{
        if(kind==="save"&&e.detail?.bytes)window.exported=new Uint8Array(e.detail.bytes);
        window.receipts.push([kind,String(e.detail?.name??e.detail?.error??e.detail?.message??"").slice(0,120)]);
      });
    }
    const mod=await import("/"+files.glue);
    await mod.default({module_or_path:new URL(files.wasm,location.href).href});
    if(["filmcraft","effectcraft"].includes(id))await mod.start(canvas.id);
    if(id==="lightcraft"){
      const font=await fetch("/lightcraft_zh_hans.otf");await mod.start(new Uint8Array(await font.arrayBuffer()));
      window.lightcraft={command:mod.command};
    }
    if(id==="effectcraft"&&!window[id])window[id]={request:mod.request,execute:(command,params)=>mod.request("engine.execute",{command,params})};
    window.testInputs=new Map();
  },{files,id});
  await page.waitForFunction(()=>document.querySelector("canvas[data-quiet]")||window.receipts.some(x=>x[0]==="ready"));
  await page.evaluate(({id,theme})=>{
    document.querySelector("canvas").dispatchEvent(new CustomEvent(id+":theme",{detail:{theme,appearance:"dark"}}));
    const b=s=>new TextEncoder().encode(s);
    const pic=document.createElement("canvas");pic.width=160;pic.height=110;
    const c=pic.getContext("2d");c.fillStyle="#65958a";c.fillRect(0,0,160,110);c.fillStyle="#f1cd7a";c.fillRect(20,25,48,48);
    for(const t of ["png","jpeg","webp"])window.testInputs.set(t,Uint8Array.from(atob(pic.toDataURL("image/"+t).split(",")[1]),x=>x.charCodeAt(0)));
    window.testInputs.set("svg",b('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="110"><rect x="20" y="25" width="60" height="60" fill="#65958a"/></svg>'));
    window.testInputs.set("txt",b("朝の予定 🌸\nNotes."));
    window.testInputs.set("md",b("# 春の予定\n\n- 朝\n- 夕方\n"));
    window.testInputs.set("csv",b("春,夏\n12,34\n"));
    window.testInputs.set("tsv",b("春\t夏\n12\t34\n"));
    window.testInputs.set("html",b("<html><body><table><tr><td>春</td></tr></table></body></html>"));
    let s="%PDF-1.4\n";
    const objects=["<< /Type /Catalog /Pages 2 0 R >>","<< /Type /Pages /Count 1 /Kids [3 0 R] >>","<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 380] /Resources << >> >>"];
    const offsets=["0000000000 65535 f "];
    for(const [i,o] of objects.entries()){offsets.push(String(s.length).padStart(10,"0")+" 00000 n ");s+=(i+1)+" 0 obj\n"+o+"\nendobj\n"}
    const pos=s.length;
    s+="xref\n0 4\n"+offsets.join("\n")+"\ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n"+pos+"\n%%EOF\n";
    window.testInputs.set("pdf",b(s));
  },{id,theme:readFileSync(new URL("./fixtures/moss-theme-dark.json",import.meta.url),"utf8")});
  const formats={
    gridcraft:"xlsx csv tsv json html",wordcraft:"docx odt rtf txt md html",deckcraft:"pptx deckcraft txt md",
    figcraft:"fig svg png jpeg",vectorcraft:"vectorcraft svg pdf png jpeg",photocraft:"psd png jpeg webp gif tiff bmp",
    pdfcraft:"pdf",lightcraft:"png jpeg webp",effectcraft:"png jpeg",filmcraft:"png jpeg"
  }[id].split(" ");
  await page.evaluate(async id=>{
    const a=window[id];
    if(!a?.execute)return;
    try{
      if(["gridcraft","wordcraft","deckcraft","figcraft","vectorcraft","photocraft"].includes(id))
        await a.execute("file.new",id==="photocraft"?{width:128,height:96,background:"white"}:{});
      if(id==="wordcraft")await a.execute("document.setText",{text:"春の予定"});
      if(id==="gridcraft")await a.execute("cell.set",{cell:"A1",input:"72"});
      if(id==="deckcraft")await a.execute("insert.textBox",{text:"春の予定",rect:[120,160,300,60]});
      if(id==="figcraft")await a.execute("node.create",{type:"rectangle",x:0,y:0,width:80,height:60});
    }catch{}
  },id);
  for(const format of formats){
    const made=await page.evaluate(async({id,format})=>{
      const a=window[id], incoming=window.testInputs;
      if(incoming.has(format)&&!(id==="gridcraft"&&format!=="pdf"))return incoming.get(format).length;
      window.exported=null;
      try{
        let r;
        if(id==="gridcraft"||id==="deckcraft")r=await a.execute("file.saveBytes",{format});
        else if(id==="wordcraft")r=await a.execute("file.saveAs",{path:"原稿."+format,format});
        else if(id==="photocraft")r=await a.request("app.save",{path:"写真."+format});
        else if(id==="vectorcraft")r=await a.execute("document.export",{format});
        else if(id==="figcraft")r=await a.execute("file.export",{format});
        if(typeof r==="string")r=JSON.parse(r);
        const o=r?.result??r,s=o?.base64??o?.dataBase64??o?.data;
        if(typeof s==="string"&&s.length>4)incoming.set(format,Uint8Array.from(atob(s),x=>x.charCodeAt(0)));
        else if(window.exported)incoming.set(format,window.exported);
      }catch{}
      return incoming.get(format)?.length??0;
    },{id,format});
    info.cases.push({format,fixture:made});
    flush();
  }
  for(const f of info.cases){
    f.tests=[];
    for(const variant of ["valid","empty","wrong","half","large"]) {
      if((variant==="valid"||variant==="half")&&!f.fixture)continue;
      const item={variant};
      f.tests.push(item);
      flush();
      console.log(id,f.format,variant);
      await page.keyboard.press("Escape");
      const r=await page.evaluate(async({id,format,variant})=>{
        const src=window.testInputs.get(format);
        const b=variant==="valid"?src:variant==="empty"?new Uint8Array():variant==="wrong"?new Uint8Array([0,255,1,0,19]):variant==="half"?src.slice(0,Math.floor(src.length/2)):new Uint8Array((["txt","md","svg","csv","json","html","tsv"].includes(format)?2:64)*1024*1024);
        const name="資料🌸."+format;
        const canvas=document.querySelector("canvas");
        window.receipts.length=0;
        canvas.dispatchEvent(new CustomEvent(id+":open",{detail:{name,bytes:b.buffer}}));
        for(let i=0;i<18;i++)await new Promise(requestAnimationFrame);
        const result={sent:b.length,events:window.receipts.slice(0,8),responsive:true};
        const api=window[id];
        if(api?.uiInspect)try{
          let raw=await Promise.race([api.uiInspect(),new Promise(resolve=>setTimeout(()=>resolve(null),1600))]);
          if (typeof raw==="string")raw=JSON.parse(raw);
          const data=raw?.result??raw;
          result.documents=data?.documents?.length;
          result.named=JSON.stringify(data?.documents??[]).includes("資料");
          result.status=typeof data?.status==="string"?data.status.slice(0,140):undefined;
        }catch{}
        return result;
      },{id,format:f.format,variant});
      Object.assign(item,r);flush();
      if(variant==="valid")await page.screenshot({path:join(out,id+"-open-"+f.format+".png")});
    }
  }
  flush();await page.close();
  assert.equal(info.errors.length,0);
}
