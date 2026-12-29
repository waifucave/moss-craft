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
const width = 1100;
const height = 698;
// Serve the large wasm files as streams, outside the browser automation channel.
const server = createServer((request, response) => {
  const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };
  const route = new URL(request.url, "http://127.0.0.1").pathname;
  if (route === "/") {
    response.writeHead(200, { ...headers, "Content-Type": "text/html" });
    return response.end(`<!doctype html><style>body{margin:0}canvas{display:block;width:100vw;height:100vh;outline:none}</style>
      <canvas id="${id}_canvas" data-host="page" data-chrome="none" data-author="Reader" tabindex="0"></canvas>`);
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
  for (const [locale, appearance] of [["en-US", "light"], ["ja-JP", "dark"], ["ja-JP", "light"], ["en-US", "dark"]]) {
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: appearance, locale });
    const theme = readFileSync(new URL("./fixtures/moss-theme-" + appearance + ".json", import.meta.url), "utf8");
    const row = { id, locale, appearance, errors: [], actions: [], states: {} };
    records.push(row);
    page.on("pageerror", e => row.errors.push(e.message.slice(0, 180)));
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin);
    const paint = () => page.evaluate(async () => {
      for (let i=0;i<8;i++) await new Promise(requestAnimationFrame);
    });
    const shot = async name => {
      await paint();
      row.states[name] = await page.locator("canvas").first().getAttribute("data-quiet");
      await page.screenshot({path:join(out,[id,locale,appearance,name].join("-")+".png")});
    };
    const ask = async detail => {
      await page.evaluate(({id,detail}) => document.querySelector("canvas").dispatchEvent(new CustomEvent(id+":quiet",{detail})), {id,detail});
      row.actions.push(detail);
      await paint();
    };
    const key = async k => {
      await page.keyboard.press(k);
      row.actions.push(k);
      await paint();
    };
    try {
      row.boot = await page.evaluate(async ({ id, files }) => {
        const c = document.querySelector("canvas");
        c.addEventListener(id+":ready",()=>c.dataset.ready="yes");
        const mod = await import("/"+files.glue);
        await mod.default({module_or_path:new URL(files.wasm,location.href).href});
        if (["filmcraft","effectcraft"].includes(id)) await mod.start(c.id);
        return Object.keys(mod).filter(k=>!k.startsWith("_")).slice(0,30);
      },{id,files});
      await page.waitForFunction(()=>document.querySelector("canvas[data-quiet],canvas[data-ready]"),undefined,{timeout:30000});
      await page.evaluate(({id,theme,appearance})=>document.querySelector("canvas").dispatchEvent(new CustomEvent(id+":theme",{detail:{theme,appearance}})),{id,theme,appearance});
      await shot("start");
      const command = async (name,params={}) => {
        const result = await page.evaluate(async ({name,params,id})=>{
          const a=window[id];
          if (!a?.execute && !a?.command) return "no command API";
          try {
            const raw=await (a.execute?a.execute(name,params):a.command(name,JSON.stringify(params)));
            const answer=typeof raw==="string"?JSON.parse(raw):raw;
            return answer?.ok===false ? "refused" : "returned";
          } catch {return "refused"}
        },{name,params,id});
        row.actions.push([name,result]);
        await paint();
      };
      if (id==="filmcraft") await command("file.openDemoProject");
      else if (id!=="lightcraft") await command("file.new",id==="photocraft"?{width:640,height:360,background:"white"}:{});
      if (id==="gridcraft") await command("range.setValues",{range:"A1",values:[["春の予定",3],["Notes 🌸",4]]});
      if (id==="wordcraft") await command("document.setText",{text:"春の予定 🌸   Notes"});
      if (id==="deckcraft") await command("insert.textBox",{text:"春の予定 🌸",rect:[120,160,300,60]});
      await page.locator("canvas").first().focus();
      for (const k of ["Control+z","Control+Shift+z","Escape"]) await key(k);
      if (locale==="en-US" && appearance==="light") {
        row.api=await page.evaluate(async id=>{
          const a=window[id];
          const summary={names:Object.keys(a??{}),keys:[],sample:[]};
          if(!a)return summary;
          const json=r=>typeof r==="string"?JSON.parse(r):r;
          try {
            const raw=json(await (a.uiInspect?a.uiInspect():a.request?.("ui.inspect",{})));
            const data=raw?.result??raw;
            summary.keys=Object.keys(data??{});
            for(const [k,v] of Object.entries(data??{}))if(Array.isArray(v)&&v.length)summary.sample.push([k,v.length,Object.keys(v[0]??{}).slice(0,20)]);
            const cmd=json(await a.commands?.());
            const list=cmd?.result??cmd;
            const items=Array.isArray(list)?list:list?.commands;
            summary.catalog=items?.map(x=>typeof x==="string"?x:x.id??x.name).filter(Boolean);
            summary.commands=Object.keys(list??{}).slice(0,10);
            summary.first=items?.length?Object.keys(items[0]??{}).slice(0,24):[];
          } catch {summary.error="inspect unavailable"}
          return summary;
        },id);
      }
      await ask("left");
      await shot("left");
      await ask("left");
      await page.setViewportSize({width:380,height:620});
      await ask("right");
      await shot("narrow");
      await ask("right");
      await key("Escape");
      await key("Control+s");
      await key("Escape");
    } catch (e) {
      row.errors.push(String(e).slice(0,240));
      await page.screenshot({path:join(out,id+"-problem.png")}).catch(()=>{});
    } finally {
      console.log(id,locale,appearance,row.errors,row.actions.length);
      await page.close();
      writeFileSync(join(out,id+"-walk.json"),JSON.stringify(records,null,2));
    }
  }
  assert.equal(records.filter(r=>r.errors.length).length,0,"panel error during walk");
} finally {
  server.close();
  await browser?.close();
}
