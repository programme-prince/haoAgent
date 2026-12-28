import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import React, { type ReactNode } from "react";
import { getChannelFileRawUrl, type DocumentFormat } from "./api.js";
import DocumentPreview from "./components/DocumentPreview.js";
import { FilePreviewThumbnail } from "./components/FilePreviewThumbnail.js";
import Model3DViewer from "./components/Model3DViewer.js";
import { i18n, initI18n } from "./i18n/index.js";

const container = document.querySelector("#app")!;
const root = createRoot(container);
initI18n();
const raw = (path: string) => getChannelFileRawUrl("fixture", path, "workspace");
const render = (node: ReactNode) => flushSync(() => root.render(node));
const documentPreview = (name: string, format: DocumentFormat, remote = true) =>
  render(<DocumentPreview name={name} format={format} url={raw(name)} remote={remote} />);
const iframe = () => container.querySelector("iframe");
const frameText = () => iframe()?.contentDocument?.body?.textContent;
const requested = async (path: string) => (await (await fetch(`/seen?path=${path}`)).text()) === "true";
const revoked = new Set<string>();
const revoke = URL.revokeObjectURL.bind(URL);
URL.revokeObjectURL = (url) => {
  revoked.add(url);
  revoke(url);
};
const originalFetch = window.fetch.bind(window);
let slowAborted = false;
window.fetch = (input, options) => {
  if (typeof input === "string" && input.includes("path=slow.pdf")) {
    options?.signal?.addEventListener("abort", () => { slowAborted = true; });
  }
  return originalFetch(input, options);
};

async function waitFor<T>(label: string, check: () => T | Promise<T>) {
  for (let attempt = 0; attempt < 450; attempt++) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Waiting for ${label}. ${container.textContent} ${frameText() ?? ""}`);
}

async function run() {
  await i18n.changeLanguage("en-US");
  documentPreview("paper.pdf", "pdf");
  const src = await waitFor("PDF iframe Blob URL", () => {
    const url = iframe()?.src;
    return url?.startsWith("blob:") ? url.split("#")[0] : undefined;
  });
  const pdf = await fetch(src);
  if (pdf.headers.get("Content-Type") !== "application/pdf" || !(await pdf.text()).startsWith("%PDF-1.4")) {
    throw new Error("Incorrect PDF Blob");
  }
  documentPreview("word.docx", "docx");
  await waitFor("PDF URL revocation on file switch", () => revoked.has(src));
  await waitFor("Word content", () => frameText()?.includes("Remote Word fixture"));

  documentPreview("slides.pptx", "pptx");
  const pptxFrame = iframe()!;
  pptxFrame.style.cssText = "width: 640px; height: 380px; border: 0";
  await waitFor("PowerPoint preview ready", () => container.querySelector<HTMLButtonElement>(".doc-controls button")?.disabled === false);
  let pptxBody = pptxFrame.contentDocument!.body;
  const slide = (page: number) => pptxBody.querySelector<HTMLElement>(`[data-slide-index="${page - 1}"]`);
  const wrapper = (page: number) => slide(page)?.firstElementChild;
  const slideWidth = (page: number) => wrapper(page)?.getBoundingClientRect().width ?? 0;
  const showSlide = async (page: number) => {
    slide(page)!.scrollIntoView({ block: "start" });
    const content = await waitFor(`PowerPoint content on slide ${page}`, () => {
      const content = wrapper(page)?.firstElementChild;
      return content?.textContent?.includes(`Remote PowerPoint fixture page ${page}`) ? content : undefined;
    });
    const width = content.getBoundingClientRect().width;
    if (Math.abs(width - slideWidth(page)) > 1) throw new Error(`PowerPoint slide ${page} scaled to ${width}px in a ${slideWidth(page)}px wrapper`);
    if (slide(page)?.lastElementChild?.textContent !== `Slide ${page}`) throw new Error(`Missing label on PowerPoint slide ${page}`);
  };
  const lastPage = 18;
  if (wrapper(lastPage)?.firstElementChild) throw new Error("Offscreen PowerPoint slide was mounted before scrolling");
  await showSlide(lastPage);
  await waitFor("first PowerPoint slide unmounting", () => !wrapper(1)?.firstElementChild);
  for (let page = 1; page <= 6; page++) {
    await showSlide(page);
  }
  const previewToolbar = container.querySelector(".doc-controls");
  const [zoomOut, resetZoom, zoomIn] = previewToolbar!.querySelectorAll("button");
  const fittedWidth = slideWidth(1);
  const frameWidth = pptxBody.clientWidth;
  if (frameWidth <= 0 || Math.abs(fittedWidth - frameWidth) > 1) throw new Error("PowerPoint slide did not fit the iframe width");
  zoomIn.click();
  await waitFor("PowerPoint zoom in", () => Math.abs(slideWidth(lastPage) - fittedWidth * 1.25) <= 1);
  await showSlide(lastPage);
  zoomOut.click();
  await waitFor("PowerPoint zoom out", () => Math.abs(slideWidth(lastPage) - fittedWidth) <= 1);
  zoomOut.click();
  await waitFor("PowerPoint zoom below fit", () => Math.abs(slideWidth(lastPage) - fittedWidth * 0.75) <= 1);
  resetZoom.click();
  await waitFor("PowerPoint fit width reset", () => Math.abs(slideWidth(lastPage) - fittedWidth) <= 1);
  pptxFrame.style.width = "520px";
  await waitFor("PowerPoint fit after resizing iframe", () => Math.abs(slideWidth(lastPage) - (fittedWidth - 120)) <= 1);
  await showSlide(lastPage);

  zoomIn.click();
  const resizedZoomWidth = (fittedWidth - 120) * 1.25;
  await waitFor("PowerPoint zoom before iframe reload", () => Math.abs(slideWidth(lastPage) - resizedZoomWidth) <= 1);
  const originalPptxBody = pptxBody;
  pptxFrame.srcdoc += "<!-- Reload the preview frame -->";
  pptxBody = await waitFor("reloaded PowerPoint iframe", () => {
    const body = pptxFrame.contentDocument?.body;
    return body !== originalPptxBody ? body : undefined;
  });
  await waitFor("PowerPoint zoom after iframe reload", () => Math.abs(slideWidth(lastPage) - resizedZoomWidth) <= 1);
  await showSlide(lastPage);
  if (originalPptxBody.childElementCount) throw new Error("PowerPoint slide elements survived the iframe reload");

  documentPreview("single-slide.pptx", "pptx");
  if (pptxBody.childElementCount) throw new Error("PowerPoint slide elements survived the file switch");
  await waitFor("single-slide PowerPoint content", () => frameText()?.includes("Remote PowerPoint fixture page 1"));
  if (iframe()?.contentDocument?.querySelectorAll("[data-slide-index]").length !== 1) throw new Error("Expected a single PowerPoint slide");
  documentPreview("sheet.xlsx", "xlsx");
  await waitFor("Excel cell", () => container.querySelector(".doc-sheet td")?.textContent === "Remote Excel fixture");
  documentPreview("legacy.xls", "xls");
  await waitFor("legacy Excel cell", () => container.querySelector(".doc-sheet td")?.textContent === "Remote Excel fixture");

  documentPreview("unreadable.docx", "docx");
  await waitFor("localized remote read error", () => container.querySelector('[role="alert"]')?.textContent ===
    i18n.t("errors:server.remotePreviewReadFailed"));

  for (const format of ["pdf", "docx"] as const) {
    await i18n.changeLanguage(format === "pdf" ? "en-US" : "zh-CN");
    documentPreview(`denied.${format}`, format);
    const message = i18n.t("errors:server.remoteFilesReadDesktopOnly");
    await waitFor(`403 message for ${format}`, () => container.querySelector('[role="alert"]')?.textContent === message);
    if (iframe()) throw new Error("Failed read was shown in an iframe");
  }
  await i18n.changeLanguage("en-US");
  documentPreview("broken.docx", "docx");
  await waitFor("Word parse error", () => container.querySelector('[role="alert"]')?.textContent?.includes("corrupted or encrypted"));

  documentPreview("slow.pdf", "pdf");
  await waitFor("pending PDF request", () => requested("slow.pdf"));
  documentPreview("local.pdf", "pdf", false);
  await waitFor("pending request cancellation", () => slowAborted);
  await waitFor("local PDF iframe served directly", () => iframe()?.src.startsWith(raw("local.pdf")));
  await waitFor("local PDF HTTP request", () => requested("local.pdf"));

  render(<FilePreviewThumbnail url={raw("models/pixel.png")} remote alt="Remote image" width={40} height={40} />);
  const imageSrc = await waitFor("lazy remote image", () => {
    const image = container.querySelector("img");
    return image && image.naturalWidth > 0 && image.src.startsWith("blob:") ? image.src : undefined;
  });
  render(<Model3DViewer url={raw("models/scene.gltf")} format="gltf" fileName="scene.gltf" remote />);
  await waitFor("image revocation on unmount", () => revoked.has(imageSrc));
  await waitFor("textured glTF model", () => container.textContent?.includes("1 meshes"));
  root.unmount();
}

void run().then(() => "ok", error => error instanceof Error ? error.message : String(error))
  .then(value => fetch(`/result?value=${encodeURIComponent(value)}`));
