import { useTranslation } from "react-i18next";
import type { useReviewProgress } from "../review-progress.js";
import "./review.css";

export function ReviewRead({ path, progress, ready = true }: {
  path: string;
  progress: ReturnType<typeof useReviewProgress>;
  ready?: boolean;
}) {
  const { t } = useTranslation("editor");
  const read = progress.read(path);
  return <label className="review-read" title={ready ? path : t("reviewRead.expandToMark")}>
    <input type="checkbox" aria-label={t("reviewRead.checkboxAria", { path })} disabled={!ready} checked={read}
      onChange={() => progress.toggle(path)} />
    {read ? t("reviewRead.read") : ready && progress.has(path) ? t("reviewRead.reread") : t("reviewRead.unread")}
  </label>;
}
