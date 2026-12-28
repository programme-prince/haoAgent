import { useEffect, useState } from "react";
import { fetchPreviewBlobUrl, previewReadError } from "./file-preview.js";

export function useFilePreviewUrl(url: string | undefined, remote?: boolean, mime?: string) {
  const [result, setResult] = useState<{
    url: string; mime?: string; signal: AbortSignal; src?: string; error?: string;
  }>();
  useEffect(() => {
    if (!url || !remote) return;
    const controller = new AbortController();
    const { signal } = controller;
    let objectUrl: string | undefined;
    void fetchPreviewBlobUrl(url, signal, mime).then(
      (src) => {
        if (signal.aborted) {
          URL.revokeObjectURL(src);
          return;
        }
        objectUrl = src;
        setResult({ url, mime, signal, src });
      },
      (error) => {
        if (!signal.aborted) setResult({ url, mime, signal, error: previewReadError(error) });
      },
    );
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, remote, mime]);

  if (!remote) return { src: url };
  return result && !result.signal.aborted && result.url === url && result.mime === mime
    ? { src: result.src, error: result.error }
    : {};
}
