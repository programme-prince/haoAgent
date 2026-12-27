import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { describe, expect, it } from "vitest";
import { BotActions } from "./SidebarActions.js";

describe("BotActions", () => {
  it("keeps Bot options and a direct create-Bot button without group chat creation", () => {
    const html = renderToStaticMarkup(
      <BotActions
        hidePaused={false}
        togglePaused={() => {}}
        sorted={false}
        toggleSort={() => {}}
        collapsed={false}
        toggleAll={() => {}}
        addBot={() => {}}
      />
    );
    const botOptions = i18n.t("sidebar.botOptions", { ns: "common" });
    const createBot = i18n.t("sidebar.createBot", { ns: "common" });
    const createGroup = i18n.t("sidebar.createGroup", { ns: "common" });

    expect(html).toContain(`title="${botOptions}"`);
    expect(html).toContain(`title="${createBot}"`);
    expect(html).toContain(`aria-label="${createBot}"`);
    expect(html).toContain("sec-add-btn");
    expect(html).not.toContain(createGroup);
  });
});
