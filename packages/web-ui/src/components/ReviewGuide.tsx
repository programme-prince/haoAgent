import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../api.js";
import { type Annotate, type DiffAnchor, diffLabel } from "../code-references.js";
import { anchorKey, type GuideFile, guideAllowed, guideExcerpts } from "../review-guide.js";

type Step = { anchor: DiffAnchor; question: string };

export function revealAnchor(container: HTMLElement | null, anchor: DiffAnchor) {
  requestAnimationFrame(() => {
    const button = Array.from(container?.querySelectorAll<HTMLButtonElement>("[data-anchor]") ?? [])
      .find(el => el.dataset.anchor === anchorKey(anchor));
    button?.scrollIntoView({ block: "center" });
    button?.focus({ preventScroll: true });
  });
}

export function ReviewGuide({ channelId, files, defaultOpen, onJump, onAnnotate }: {
  channelId: string;
  files: GuideFile[];
  defaultOpen?: boolean;
  onJump: (anchor: DiffAnchor) => void;
  onAnnotate?: Annotate;
}) {
  const { t } = useTranslation("editor");
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const [paths, setPaths] = useState<string[]>([]);
  const [result, setResult] = useState<{ version: string; steps: Step[] }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const chosen = useMemo(() => files.filter(f => paths.includes(f.path) && f.anchors.length && guideAllowed(f.path)),
    [files, paths]);
  const version = JSON.stringify([channelId, ...chosen.map(f => [f.path, f.version])]);
  const excerpts = useMemo(() => guideExcerpts(chosen), [chosen]);
  const size = JSON.stringify(excerpts).length;
  const missing = paths.filter(path => !files.some(file => file.path === path));
  const stale = result && result.version !== version;
  const ready = paths.length && paths.length === chosen.length && size <= 12000;
  useEffect(() => {
    setPending(false);
    setError("");
    return () => { active.current?.abort(); };
  }, [version]);

  async function generate() {
    if (!ready || pending) return;
    const request = new AbortController();
    active.current = request;
    setPending(true);
    setError("");
    try {
      const { steps } = await api.reviewGuide(channelId, excerpts, request.signal);
      if (request.signal.aborted || active.current !== request) return;
      setResult({ version, steps: steps.map(({ file, row, question }) => ({ anchor: chosen[file].anchors[row], question })) });
    } catch (err) {
      if (!request.signal.aborted) setError(err instanceof Error ? err.message : t("reviewGuide.generateFailed"));
    } finally {
      if (active.current === request) setPending(false);
    }
  }

  return <div className="review-guide">
    <button type="button" className="btn xs" aria-expanded={open} onClick={() => setOpen(!open)}>{t("reviewGuide.toggle")}</button>
    {stale && <span className="review-warning" role="status">{t("reviewGuide.stale")}</span>}
    {pending && <button type="button" className="btn xs" onClick={() => {
      active.current?.abort();
      setPending(false);
      setError(t("reviewGuide.cancelled"));
    }}>{t("reviewGuide.cancel")}</button>}
    {open && <>
      <p>{t("reviewGuide.description")}</p>
      {missing.length > 0 && <button className="btn xs" type="button"
        onClick={() => setPaths(prev => prev.filter(path => !missing.includes(path)))}>{t("reviewGuide.removeMissing")}</button>}
      <div className="review-options">
        {files.map(file => {
          const checked = paths.includes(file.path);
          const blocked = !guideAllowed(file.path);
          return <label key={file.path}>
            <input type="checkbox" checked={checked} disabled={pending || blocked || (!checked && (!file.anchors.length || paths.length >= 6))}
              onChange={() => setPaths(prev => checked ? prev.filter(p => p !== file.path) : [...prev, file.path])} />
            {file.path}{blocked ? t("reviewGuide.restrictedPath") : !file.anchors.length ? t("reviewGuide.expandDiffHint") : ""}
          </label>;
        })}
      </div>
      {paths.length > 0 && <details>
        <summary>{t("reviewGuide.previewSummary", { size })}</summary>
        <pre>{excerpts.map(f => [f.path, ...f.lines].join("\n")).join("\n\n")}</pre>
      </details>}
      {size > 12000 && <p className="review-warning">{t("reviewGuide.tooLarge")}</p>}
      {error && <p role="status" className="review-warning">{error}</p>}
      {!pending && <button type="button" className="btn xs" disabled={!ready} onClick={generate}>
        {error ? t("reviewGuide.retry") : result ? t("reviewGuide.regenerate") : t("reviewGuide.generate")}
      </button>}
      {result && !stale && <ol>
        {result.steps.map(({ anchor, question }) => <li key={anchor.path}>
          <button type="button" className="btn-link" onClick={() => onJump(anchor)}>{diffLabel(anchor)}</button>
          {onAnnotate && <button type="button" className="btn xs" onClick={() => onAnnotate(anchor)}>{t("reviewGuide.annotate")}</button>}
          <div>{question}</div>
        </li>)}
      </ol>}
    </>}
  </div>;
}
