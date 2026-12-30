// Temporary: the staged web build as a page host asks it for copies: what comes, what it leaves alone, and how long it holds the page.
import { once } from "node:events";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join, resolve, sep } from "node:path";
import { strict as assert } from "node:assert";
const id = process.env.EDITOR_ID, dist = join(process.env.RUNNER_TEMP, "out", `craft-${id}-web`);
const { chromium } = createRequire(join(process.env.RUNNER_TEMP, "pictures", "package.json"))("playwright");
const files = JSON.parse(readFileSync(join(dist, "moss-editor.json"), "utf8"));
const server = createServer((q, r) => {
  const h = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }, route = new URL(q.url, "http://127.0.0.1").pathname;
  if (route === "/") { r.writeHead(200, { ...h, "Content-Type": "text/html" }); return r.end(`<!doctype html><style>body{margin:0}canvas{display:block;width:900px;height:698px}</style><canvas id="${id === "pdfcraft" ? "pdfcraft" : id + "_canvas"}" data-command-key="Ctrl" data-host="page" data-chrome="none" tabindex="0"></canvas>`); }
  const path = resolve(dist, route.slice(1)), stat = path.startsWith(dist + sep) && statSync(path, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return r.writeHead(404, h).end();
  const mime = { ".wasm": "application/wasm", ".js": "text/javascript", ".json": "application/json", ".ttf": "font/ttf" };
  r.writeHead(200, { ...h, "Content-Type": mime[extname(path)] ?? "application/octet-stream", "Content-Length": stat.size });
  createReadStream(path).pipe(r);
});
function pdf(pages, words) {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${pages} /MediaBox [0 0 595 842] >>`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (let i = 0; i < pages; i++) {
    let body = "BT /F1 9 Tf 40 800 Td 11 TL ";
    for (let w = 0; w < words / 10; w++) body += `(Page ${i + 1} line ${w} the quick brown fox jumps over ${(i * 7919 + w * 104729) % 1000003}) Tj T* `;
    body += "ET";
    objs.push(`<< /Type /Page /Parent 2 0 R /Contents ${5 + 2 * i} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`, `<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
  }
  let out = "%PDF-1.7\n"; const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("") + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
let browser;
try {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") console.log("console", m.text().slice(0, 300)); });
  page.on("pageerror", (e) => console.log("pageerror", e.message.slice(0, 300)));
  await page.route("**/*", (r) => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
  await page.goto(origin + "/?webgl&control");
  await page.evaluate(async ({ id, files }) => {
    const canvas = document.querySelector("canvas");
    window.got = [];
    canvas.addEventListener(id + ":ready", () => { canvas.dataset.ready = "yes"; });
    canvas.addEventListener(id + ":save", (e) => { const b = new Uint8Array(e.detail.bytes); window.last = b; window.got.push({ id: e.detail.id, name: e.detail.name, saveAs: e.detail.saveAs, size: b.length, head: String.fromCharCode(...b.slice(0, 4)) }); });
    const mod = await import("/" + files.glue);
    await mod.default({ module_or_path: new URL(files.wasm, location.href).href });
  }, { id, files });
  await page.locator("canvas[data-ready=yes]").waitFor({ timeout: 120000 }).catch(async (e) => { console.log("not ready", await page.evaluate(() => document.body.innerText.slice(0, 500))); throw e; });
  // Input makes the editors draw, and they answer on a frame.
  await page.evaluate((canvasId) => { let i = 0; setInterval(() => { i++; const c = document.getElementById(canvasId), at = { bubbles: true, clientX: 120 + (i % 9), clientY: 120 + (i % 7), buttons: 0 }; c.dispatchEvent(new PointerEvent("pointermove", { ...at, pointerType: "mouse", pointerId: 0 })); c.dispatchEvent(new MouseEvent("mousemove", at)); }, 50); }, id === "pdfcraft" ? "pdfcraft" : id + "_canvas");
  const ask = (method, params) => page.evaluate(async ({ id, method, params }) => {
    const raw = await window[id].request(method, params), r = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (r?.ok === false) throw new Error(method + ": " + r.error);
    return r?.result ?? r;
  }, { id, method, params });
  /** A copy, and the longest the page's thread was held meanwhile. */
  const copy = async (path, more = {}) => {
    const n = await page.evaluate(() => { window.got.length = 0; window.long = 0; let at = performance.now(); clearInterval(window.beat); window.beat = setInterval(() => { const now = performance.now(); window.long = Math.max(window.long, now - at); at = now; }, 5); return 0; });
    const at = Date.now(), said = await ask("file.saveCopy", { path, ...more }), took = Date.now() - at;
    await page.waitForTimeout(100);
    return { said, took, held: Math.round(await page.evaluate(() => window.long)), got: await page.evaluate(() => window.got) };
  };
  for (const method of ["file.saveCopy", "file.saveCopies"]) console.log("PROBE", method, await page.evaluate(({ id, method }) => window[id].request(method, {}).then((r) => "answers " + JSON.stringify(r), (e) => "rejects " + String(e)), { id, method }));
  if (id === "photocraft") {
    const run = (command, params = {}) => ask("engine.execute", { command, params });
    const standing = async () => { const s = await run("session.inspect"), d = s.documents[s.active]; return [d.name, d.path, d.dirty]; };
    for (const [width, height, layers] of [[1600, 1000, 2], [6000, 4000, 1], [6000, 4000, 3]]) {
      await run("file.new", { width, height, background: "white", name: `P${width}x${layers}` });
      for (let i = 0; i < layers; i++) {
        if (i > 0) await run("layer.duplicate").catch((e) => console.log("duplicate", String(e).slice(0, 200)));
        await run("filter.noise.addNoise", { amount: 12 }).catch((e) => console.log("noise", String(e).slice(0, 200)));
      }
      const before = await standing();
      for (const [path, more] of [["k.psd", {}], ["k.psd", { maximizeCompatibility: false }], ["k.pcraft", {}], ["k.pcraft", {}]]) {
        const r = await copy(path, more).catch((e) => ({ error: String(e).slice(0, 300) }));
        console.log("COPY", width, height, layers, path, JSON.stringify(more), JSON.stringify(r));
        if (r.error === undefined) { assert.equal(r.got.length, 1); assert.equal(r.got[0].id, "asked"); assert.equal(r.got[0].size, r.said.bytes); }
        assert.deepEqual(await standing(), before);
      }
    }
  } else {
    const state = async () => { const s = await ask("ui.state"); return s.documents.find((d) => d.active) ?? s.documents[0]; };
    for (const [name, pages, words] of [["small.pdf", 3, 400], ["long.pdf", 600, 700], ["heavy.pdf", 1500, 1500]]) {
      const bytes = pdf(pages, words);
      await page.evaluate(({ id, name, data }) => { const bin = atob(data), b = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i); document.querySelector("canvas").dispatchEvent(new CustomEvent(id + ":open", { detail: { name, bytes: b } })); }, { id, name, data: bytes.toString("base64") });
      for (let i = 0; i < 300 && (await state())?.name !== name; i++) await page.waitForTimeout(100);
      await ask("ui.command", { id: "page.rotate" });
      await page.waitForTimeout(300);
      const before = await state();
      assert.equal(before.dirty, true);
      const r = await copy("kept.pdf");
      console.log("COPY", name, bytes.length, JSON.stringify(r));
      assert.deepEqual(r.got, [{ id: "asked", name: "kept.pdf", saveAs: true, size: r.said.bytes, head: "%PDF" }]);
      assert.deepEqual(await state(), before);
      const save = await ask("ui.command", { id: "file.save" });
      await page.waitForTimeout(1500);
      const got = await page.evaluate(() => window.got.at(-1));
      assert.equal(got.id ?? undefined, undefined, "a save carries no id");
      console.log("SAVE", JSON.stringify(got), JSON.stringify(save), JSON.stringify((await state()).dirty));
    }
  }
  console.log("PAGE OK");
} finally { await browser?.close(); server.close(); }
