import type { useReviewProgress } from "../review-progress.js";
import "./review.css";

export function ReviewRead({ path, progress, ready = true }: {
  path: string;
  progress: ReturnType<typeof useReviewProgress>;
  ready?: boolean;
}) {
  const read = progress.read(path);
  return <label className="review-read" title={ready ? path : "展开差异后可标记已读"}>
    <input type="checkbox" aria-label={`已读 ${path}`} disabled={!ready} checked={read}
      onChange={() => progress.toggle(path)} />
    {read ? "已读" : ready && progress.has(path) ? "需重读" : "未读"}
  </label>;
}
