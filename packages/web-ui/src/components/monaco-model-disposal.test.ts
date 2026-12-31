import { describe, expect, it, vi } from "vitest";

vi.mock("./monaco-setup.js", () => ({
  HAOAGENT_MONACO_THEME: "haoagent-vs-light",
  ensureMonacoConfigured: () => ({}),
}));

const { disposeMonacoModel, scheduleMonacoModelDisposal, cancelMonacoModelDisposal } =
  await import("./MonacoCodeEditor.js");

function createMockMonaco() {
  const models = new Map<string, { uri: string; disposed: boolean; isDisposed: () => boolean; dispose: () => void }>();
  const register = (path: string) => {
    const model = {
      uri: path,
      disposed: false,
      isDisposed() {
        return this.disposed;
      },
      dispose: vi.fn(() => {
        model.disposed = true;
        models.delete(path);
      }),
    };
    models.set(path, model);
    return model;
  };
  const instance = {
    Uri: { parse: (raw: string) => ({ toString: () => raw }) },
    editor: {
      getModel: (uri: { toString: () => string }) => models.get(uri.toString()) ?? null,
    },
  };
  return { models, register, instance: instance as never };
}

describe("disposeMonacoModel", () => {
  it("detaches an attached editor and disposes the matching named model", () => {
    const { models, register, instance } = createMockMonaco();
    const uri = "inmemory://haoagent/tab-1/index.ts";
    const model = register(uri);
    const attachedEditor = {
      getModel: vi.fn(() => model),
      setModel: vi.fn(),
    };

    expect(disposeMonacoModel(uri, instance, attachedEditor as never)).toBe(true);
    expect(attachedEditor.setModel).toHaveBeenCalledWith(null);
    expect(model.dispose).toHaveBeenCalledTimes(1);
    expect(models.size).toBe(0);
  });

  it("safely returns false when model does not exist or is already disposed", () => {
    const { register, instance } = createMockMonaco();
    const uri = "inmemory://haoagent/tab-2/app.ts";
    expect(disposeMonacoModel(uri, instance)).toBe(false);

    const model = register(uri);
    model.disposed = true;
    expect(disposeMonacoModel(uri, instance)).toBe(false);
    expect(model.dispose).not.toHaveBeenCalled();
  });

  it("defers disposal across StrictMode remounts and disposes on real unmount", () => {
    vi.useFakeTimers();
    try {
      const { models, register, instance } = createMockMonaco();
      const uri = "inmemory://haoagent/tab-3/strict.ts";
      const model = register(uri);
      const attachedEditor = {
        getModel: vi.fn(() => model),
        setModel: vi.fn(),
      };

      scheduleMonacoModelDisposal(uri, instance, attachedEditor as never);
      cancelMonacoModelDisposal(uri);
      vi.runAllTimers();
      expect(model.dispose).not.toHaveBeenCalled();
      expect(models.size).toBe(1);

      scheduleMonacoModelDisposal(uri, instance, attachedEditor as never);
      vi.runAllTimers();
      expect(model.dispose).toHaveBeenCalledTimes(1);
      expect(models.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
