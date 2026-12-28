import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CFB, utils, write } from "@e965/xlsx";
import { build } from "vite";
import { expect, it } from "vitest";

const chrome = process.env.CHROME_BIN ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(path => path && existsSync(path));
const rawRoute = "/api/v1/channels/fixture/file/raw";
const capability = "Bearer fixture-capability";

function zip(parts: Record<string, string>): Buffer {
  const archive = CFB.utils.cfb_new();
  for (const [name, xml] of Object.entries(parts)) CFB.utils.cfb_add(archive, name, Buffer.from(xml));
  return CFB.write(archive, { type: "buffer", fileType: "zip" });
}

function officeFixtures() {
  const relationships = "http://schemas.openxmlformats.org/package/2006/relationships";
  const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const rootRel = (target: string) => `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="${target}"/></Relationships>`;
  const contentTypes = (part: string, type: string, extra = "") =>
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}.main+xml"/>${extra}</Types>`;
  const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const presentation = "http://schemas.openxmlformats.org/presentationml/2006/main";
  const drawing = "http://schemas.openxmlformats.org/drawingml/2006/main";
  const docx = zip({
    "[Content_Types].xml": contentTypes("word/document.xml", "wordprocessingml.document"),
    "_rels/.rels": rootRel("word/document.xml"),
    "word/document.xml": `<w:document xmlns:w="${word}"><w:body><w:p><w:r><w:t>Remote Word fixture</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="21600"/></w:sectPr></w:body></w:document>`,
  });
  const pptx = (count: number) => {
    const slides = Array.from({ length: count }, (_, index) => index + 1);
    const slideTypes = slides.map(page => `<Override PartName="/ppt/slides/slide${page}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join("");
    const slideIds = slides.map(page => `<p:sldId id="${255 + page}" r:id="rId${page}"/>`).join("");
    const slideRelationships = slides.map(page => `<Relationship Id="rId${page}" Type="${office}/slide" Target="slides/slide${page}.xml"/>`).join("");
    return zip({
      "[Content_Types].xml": contentTypes("ppt/presentation.xml", "presentationml.presentation", slideTypes),
      "_rels/.rels": rootRel("ppt/presentation.xml"),
      "ppt/presentation.xml": `<p:presentation xmlns:p="${presentation}" xmlns:r="${office}"><p:sldIdLst>${slideIds}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<Relationships xmlns="${relationships}">${slideRelationships}</Relationships>`,
      ...Object.fromEntries(slides.map(page => [`ppt/slides/slide${page}.xml`,
        `<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Fixture"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="6400800" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2400"/><a:t>Remote PowerPoint fixture page ${page}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      ])),
    });
  };
  const book = utils.book_new(utils.aoa_to_sheet([["Remote Excel fixture"]]), "Test");
  return { docx, pptx: pptx(36), singleSlide: pptx(1), xlsx: write(book, { type: "buffer", bookType: "xlsx" }),
    xls: write(book, { type: "buffer", bookType: "biff8" }) };
}

function pdfFixture() {
  let pdf = "%PDF-1.4\n";
  const offsets = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 1600] >>",
  ].map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return String(offset).padStart(10, "0");
  });
  return pdf + `xref\n0 4\n0000000000 65535 f \n${offsets.map(n => n + " 00000 n \n").join("")}trailer\n<< /Root 1 0 R /Size 4 >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

async function poll<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(30);
  }
  throw new Error(`Waiting for ${label}`);
}

async function checkNativePdfWheel(profile: string, url: string, browser: string) {
  const port = await poll(async () => {
    const file = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    return file.split(/\r?\n/)[0] || undefined;
  }, "Chromium DevTools");
  const endpoint = await poll(async () => {
    const targets: { url: string; webSocketDebuggerUrl: string }[] = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
    return targets.find(target => target.url === url)?.webSocketDebuggerUrl;
  }, "preview test tab");
  const socket = new WebSocket(endpoint);
  let requestId = 0;
  const sessions = new Set<string>();
  const autoAttach = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
  const send = <T = unknown>(method: string, params: object, sessionId?: string): Promise<T> => new Promise((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(() => {
      socket.removeEventListener("message", receive);
      reject(new Error(`Chromium did not answer ${method}`));
    }, 5000);
    function receive(event: MessageEvent) {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener("message", receive);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    }
    socket.addEventListener("message", receive);
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const evaluate = async <T>(expression: string, sessionId?: string) => {
    const { result, exceptionDetails } = await send<{
      result: { value?: T }; exceptionDetails?: { text: string; exception?: { description: string } };
    }>(
      "Runtime.evaluate", { expression, returnByValue: true }, sessionId,
    );
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  try {
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    socket.addEventListener("message", event => {
      const message = JSON.parse(String(event.data));
      if (message.method === "Target.attachedToTarget") {
        const { sessionId } = message.params;
        sessions.add(sessionId);
        // The extension and its PDF content can be separate nested targets.
        void send("Target.setAutoAttach", autoAttach, sessionId).catch(() => {});
      } else if (message.method === "Target.detachedFromTarget") sessions.delete(message.params.sessionId);
    });
    await send("Target.setAutoAttach", autoAttach);
    const point = await poll(() => evaluate<{ x: number; y: number; dpr: number }>(`(() => {
      if (document.querySelector("#app")?.dataset.pdfWheel !== "ready") return;
      const box = document.querySelector("iframe").getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2, dpr: devicePixelRatio };
    })()`), "remote PDF iframe");
    const resumeFixture = () => evaluate('document.querySelector("#app").dataset.pdfWheel = "done"');
    if (/^(?:msedge|microsoft[ -]edge)(?:-stable|\.exe)?$/i.test(basename(browser))) {
      // Edge's PDF viewer has different internals. Run the other preview checks here.
      await resumeFixture();
      return;
    }
    const readViewer = (session: string) => evaluate<{ zoom: number; toolbar: number }>(`(() => {
      const viewer = document.querySelector("pdf-viewer");
      const toolbar = viewer?.shadowRoot?.querySelector("viewer-toolbar");
      if (!toolbar?.viewportZoom || !viewer.documentDimensions) return;
      return { zoom: viewer.viewport.getZoom(), toolbar: toolbar.viewportZoom };
    })()`, session);
    const native = await poll(async () => {
      for (const session of sessions) {
        const state = await readViewer(session);
        // Wait for FitH to be applied to the 600-point page.
        if (state && state.zoom > 0.8 && state.zoom < 1 && state.zoom === state.toolbar) return { session, state };
      }
    }, "Chromium native PDF viewer");
    const { x, y, dpr } = point;
    const wheel = (deltaY: number, modifiers = 0) =>
      send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY, modifiers });
    const read = () => readViewer(native.session);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    await wheel(240);
    await delay(200);
    expect(await read()).toEqual(native.state);
    await wheel(-120, 2);
    const enlarged = await poll(async () => {
      const state = await read();
      return state && state.zoom > native.state.zoom && state.toolbar === state.zoom ? state : undefined;
    }, "PDF zoom in and toolbar update");
    await wheel(120, 2);
    await poll(async () => {
      const state = await read();
      return state && state.zoom < enlarged.zoom && state.toolbar === state.zoom ? state : undefined;
    }, "PDF zoom out and toolbar update");
    expect(await evaluate<number>("devicePixelRatio")).toBe(dpr);
    await resumeFixture();
  } finally {
    socket.close();
  }
}

it("renders and zooms authorized SSH document previews and cleans up on file switches", async context => {
  if (!chrome) return context.skip("Chromium not found. Set CHROME_BIN to run the preview test.");
  const fixtures = officeFixtures();
  const pdf = pdfFixture();
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=", "base64");
  const model = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteLength: 36 }], buffers: [{ byteLength: 36, uri: "triangle.bin" }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }], images: [{ uri: "pixel.png" }],
  };
  const resources = new Map<string, [string, string | Buffer]>([
    ["paper.pdf", ["application/octet-stream", pdf]],
    ["local.pdf", ["application/pdf", pdf]],
    ["word.docx", ["application/octet-stream", fixtures.docx]],
    ["slides.pptx", ["application/octet-stream", fixtures.pptx]],
    ["single-slide.pptx", ["application/octet-stream", fixtures.singleSlide]],
    ["sheet.xlsx", ["application/octet-stream", fixtures.xlsx]],
    ["legacy.xls", ["application/octet-stream", fixtures.xls]],
    ["broken.docx", ["application/octet-stream", "not a Word document"]],
    ["models/triangle.bin", ["application/octet-stream", Buffer.from(Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0).buffer)]],
    ["models/pixel.png", ["image/png", png]],
  ]);
  const root = fileURLToPath(new URL("../", import.meta.url));
  const fixture = fileURLToPath(new URL("./file-preview.browser-fixture.tsx", import.meta.url));
  const built = await build({
    root, configFile: false, logLevel: "silent",
    build: { write: false, rolldownOptions: { input: fixture } },
  });
  if (!("output" in built)) throw new Error("Expected a Vite preview bundle");
  const files = new Map(built.output.map(output => ["/" + output.fileName, output]));
  const entry = built.output.find(output => output.type === "chunk" && output.isEntry);
  if (!entry) throw new Error("Missing browser entry point");

  const requests: { path: string; authorized: boolean }[] = [];
  let finish = (_value: string | null) => {};
  const result = new Promise<string | null>(resolve => { finish = resolve; });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === rawRoute) {
      const path = url.searchParams.get("path") ?? "";
      const authorized = req.headers.authorization === capability;
      requests.push({ path, authorized });
      if (path === "denied.pdf" || path === "denied.docx" || (!authorized && path !== "local.pdf")) {
        res.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({
          code: "server.remoteFilesReadDesktopOnly", error: "Daemon authorization rejected",
        }));
      } else if (path === "unreadable.docx") {
        res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({
          code: "server.remotePreviewReadFailed",
        }));
      } else if (path !== "slow.pdf") {
        const resource = path === "models/scene.gltf" ? ["model/gltf+json", JSON.stringify({
          ...model, images: [{ uri: `http://${req.headers.host}${rawRoute}?path=models%2Fpixel.png` }],
        })] as const : resources.get(path);
        if (resource) res.writeHead(200, { "Content-Type": resource[0] }).end(resource[1]);
        else res.writeHead(404).end();
      }
    } else if (url.pathname === "/seen") {
      res.end(String(requests.some(request => request.path === url.searchParams.get("path"))));
    } else if (url.pathname === "/result") {
      finish(url.searchParams.get("value"));
      res.end();
    } else if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8">
        <style>#app iframe[title="paper.pdf"] { width: 760px; height: 500px; border: 0; }</style>
        <div id="app"></div>
        <script>window.__HAOAGENT_API__ = location.origin;
        window.__HAOAGENT_TERMINAL__ = {sshControl: async () => "${capability.slice(7)}"};
        </script><script type="module" src="/${entry.fileName}"></script>`);
    } else {
      const file = files.get(url.pathname);
      if (file && file.type === "chunk") res.setHeader("Content-Type", "text/javascript").end(file.code);
      else res.writeHead(404).end();
    }
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-file-preview-"));
  let browser: ChildProcess | undefined;
  const timeout = setTimeout(() => finish("Chromium did not report a result"), 50_000);
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    browser = spawn(chrome, [
      "--headless=new", "--disable-dev-shm-usage", "--no-first-run", "--no-sandbox",
      "--disable-background-networking", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
      "--remote-debugging-port=0", "--window-size=1000,820",
      `--user-data-dir=${profile}`,
      `http://127.0.0.1:${address.port}`,
    ], { stdio: "ignore", windowsHide: true });
    browser.once("error", error => finish(error.message));
    browser.once("exit", code => finish(`Chromium exited with code ${code}`));
    await checkNativePdfWheel(profile, `http://127.0.0.1:${address.port}/`, chrome);
    expect(await result).toBe("ok");
    expect(requests).toEqual(expect.arrayContaining([...resources.keys(), "models/scene.gltf", "denied.pdf", "denied.docx", "unreadable.docx", "slow.pdf"]
      .map(path => ({ path, authorized: path !== "local.pdf" }))));
    expect(requests.filter(request => request.path === "models/pixel.png")).toHaveLength(2);
    expect(requests.filter(request => !request.authorized).every(request => request.path === "local.pdf")).toBe(true);
  } finally {
    clearTimeout(timeout);
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const closed = once(browser, "close");
      browser.kill();
      await closed;
    }
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}, 120_000);
