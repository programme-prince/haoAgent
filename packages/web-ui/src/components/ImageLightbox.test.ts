import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ImageLightbox, isImageOversized } from "./ImageLightbox.js";

function render(overrides: Partial<React.ComponentProps<typeof ImageLightbox>> = {}) {
  return renderToStaticMarkup(React.createElement(ImageLightbox, {
    images: [{ src: "http://127.0.0.1:18790/a.png", name: "a.png" }],
    index: 0,
    onIndexChange: () => {},
    onClose: () => {},
    ...overrides,
  }));
}

describe("ImageLightbox", () => {
  it("starts fitted to the window", () => {
    const html = render();
    expect(html).toContain('class="image-lightbox-stage fit"');
  });

  it("only treats a picture as zoomable when it exceeds the stage", () => {
    expect(isImageOversized(745, 451, 1200, 800)).toBe(false);
    expect(isImageOversized(2400, 1600, 1200, 800)).toBe(true);
    expect(isImageOversized(1200, 800, 1200, 800)).toBe(false);
    // Unmeasured stage or a broken picture never offers the toggle.
    expect(isImageOversized(2400, 1600, 0, 0)).toBe(false);
    expect(isImageOversized(0, 0, 1200, 800)).toBe(false);
  });

  it("shows paging controls only when there is more than one image", () => {
    expect(render()).not.toContain("image-lightbox-nav");
    expect(render({ images: [{ src: "a" }, { src: "b" }] })).toContain("image-lightbox-nav");
  });

  it("renders the scrim without a card shell", () => {
    const html = render();
    expect(html).not.toContain("image-lightbox-shell");
    expect(html).toContain("image-lightbox-bar");
  });
});
