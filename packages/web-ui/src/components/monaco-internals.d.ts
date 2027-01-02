declare module "monaco-editor/editor/standalone/browser/standaloneServices.js" {
  export const StandaloneServices: {
    get<T>(serviceId: unknown): T;
    withServices(callback: () => { dispose(): void }): { dispose(): void };
  };
}

declare module "monaco-editor/platform/hover/browser/hover.js" {
  export const IHoverService: unknown;
}
