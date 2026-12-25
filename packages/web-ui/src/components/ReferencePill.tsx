import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ResolvedReferenceCard } from "@haoagent/shared";
import { api } from "../api.js";

const MAX_CACHE_ENTRIES = 200;
const resolvedCache = new Map<string, ResolvedReferenceCard>();

function setCachedCard(uri: string, card: ResolvedReferenceCard): void {
  if (resolvedCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = resolvedCache.keys().next().value;
    if (oldest !== undefined) resolvedCache.delete(oldest);
  }
  resolvedCache.set(uri, card);
}

export function ReferencePill(props: {
  uri: string;
  children: React.ReactNode;
  onOpenFile?: (filePath: string) => void;
}) {
  const { t } = useTranslation("common");
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [card, setCard] = useState<ResolvedReferenceCard | null>(() => resolvedCache.get(props.uri) ?? null);
  const [backlinks, setBacklinks] = useState<Array<{ sourceUri: string; linkType: string }>>([]);
  const [showBacklinks, setShowBacklinks] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    reqSeqRef.current++;
    setOpen(false);
    setShowBacklinks(false);
    setBacklinks([]);
    setCard(resolvedCache.get(props.uri) ?? null);
    setLoading(false);
  }, [props.uri]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onClickOutside = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onClickOutside);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onClickOutside);
    };
  }, [open]);

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (!next) return;
    const seq = ++reqSeqRef.current;
    if (!resolvedCache.has(props.uri)) {
      setLoading(true);
      try {
        const res = await api.resolveReference(props.uri, false);
        if (seq !== reqSeqRef.current) return;
        setCachedCard(props.uri, res.card);
        setCard(res.card);
      } catch {
        if (seq !== reqSeqRef.current) return;
        setCard({ uri: props.uri, kind: "file", id: props.uri, title: props.uri, summary: "", missing: true });
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    }
    try {
      const bl = await api.listReferenceBacklinks(props.uri);
      if (seq === reqSeqRef.current) setBacklinks(bl.backlinks);
    } catch {
      if (seq === reqSeqRef.current) setBacklinks([]);
    }
  };

  return (
    <span ref={rootRef} style={{ position: "relative", display: "inline-block" }}>
      <button
        type="button"
        className="hao-ref-pill"
        data-ref-uri={props.uri}
        title={props.uri}
        onClick={() => void toggle()}
      >
        {props.children}
      </button>
      {open && (
        <span
          role="dialog"
          aria-label={props.uri}
          style={{
            position: "absolute",
            left: 0,
            top: "calc(100% + 4px)",
            zIndex: 60,
            minWidth: 240,
            maxWidth: 340,
            padding: 10,
            borderRadius: 8,
            border: "1px solid var(--color-border-strong)",
            background: "var(--color-surface-elevated)",
            color: "var(--color-primary)",
            boxShadow: "0 8px 24px rgba(0,0,0,0.16)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            fontSize: 12,
            textAlign: "left",
          }}
        >
          {loading ? (
            <span style={{ color: "var(--color-secondary)" }}>{t("references.loading")}</span>
          ) : card?.missing ? (
            <>
              <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span className="status-pill error">{t("references.missing")}</span>
                <strong style={{ wordBreak: "break-all" }}>{card.title}</strong>
              </span>
              <span style={{ fontSize: 11, color: "var(--color-secondary)", wordBreak: "break-all" }}>{props.uri}</span>
            </>
          ) : card ? (
            <>
              <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span className="status-pill">{card.kind}</span>
                <strong style={{ wordBreak: "break-word" }}>{card.title}</strong>
              </span>
              {card.summary && (
                <span style={{ color: "var(--color-secondary)", lineHeight: 1.4 }}>{card.summary}</span>
              )}
              {card.kind === "file" && props.onOpenFile && (
                <span style={{ display: "block" }}>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      props.onOpenFile?.(card.id);
                      setOpen(false);
                    }}
                  >
                    {t("references.openFile")}
                  </button>
                </span>
              )}
              {backlinks.length > 0 && (
                <span style={{ display: "block" }}>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => setShowBacklinks((v) => !v)}
                  >
                    {t("references.backlinksCount", { count: backlinks.length })}
                  </button>
                  {showBacklinks && (
                    <span style={{ marginTop: 4, display: "flex", flexDirection: "column", gap: 2 }}>
                      {backlinks.slice(0, 8).map((bl, idx) => (
                        <code key={`${bl.sourceUri}-${idx}`} style={{ fontSize: 11, wordBreak: "break-all" }}>
                          {bl.sourceUri}
                        </code>
                      ))}
                    </span>
                  )}
                </span>
              )}
            </>
          ) : null}
        </span>
      )}
    </span>
  );
}
