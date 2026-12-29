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
} finally {server.close();await browser?.close()}
