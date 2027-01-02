import type enUSAccounts from "../locales/en-US/accounts.json";
import type enUSActivity from "../locales/en-US/activity.json";
import type enUSBrowser from "../locales/en-US/browser.json";
import type enUSChat from "../locales/en-US/chat.json";
import type enUSCommon from "../locales/en-US/common.json";
import type enUSDefaults from "../locales/en-US/defaults.json";
import type enUSEditor from "../locales/en-US/editor.json";
import type enUSErrors from "../locales/en-US/errors.json";
import type enUSGit from "../locales/en-US/git.json";
import type enUSInspector from "../locales/en-US/inspector.json";
import type enUSMemory from "../locales/en-US/memory.json";
import type enUSMenu from "../locales/en-US/menu.json";
import type enUSMisc from "../locales/en-US/misc.json";
import type enUSModals from "../locales/en-US/modals.json";
import type enUSOnboarding from "../locales/en-US/onboarding.json";
import type enUSProjects from "../locales/en-US/projects.json";
import type enUSResourceManager from "../locales/en-US/resourceManager.json";
import type enUSSettings from "../locales/en-US/settings.json";
import type enUSTerminal from "../locales/en-US/terminal.json";

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "common";
    returnNull: false;
    resources: {
      common: typeof enUSCommon;
      errors: typeof enUSErrors;
      defaults: typeof enUSDefaults;
      menu: typeof enUSMenu;
      modals: typeof enUSModals;
      chat: typeof enUSChat;
      settings: typeof enUSSettings;
      activity: typeof enUSActivity;
      git: typeof enUSGit;
      terminal: typeof enUSTerminal;
      memory: typeof enUSMemory;
      inspector: typeof enUSInspector;
      browser: typeof enUSBrowser;
      accounts: typeof enUSAccounts;
      projects: typeof enUSProjects;
      editor: typeof enUSEditor;
      misc: typeof enUSMisc;
      onboarding: typeof enUSOnboarding;
      resourceManager: typeof enUSResourceManager;
    };
  }
}
