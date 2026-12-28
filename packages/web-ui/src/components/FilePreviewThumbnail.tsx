import { useEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { useFilePreviewUrl } from "../use-file-preview-url.js";

export function FilePreviewThumbnail({ url, remote, ...props }: ComponentPropsWithoutRef<"img"> & {
  url: string; remote?: boolean;
}) {
  const image = useRef<HTMLImageElement>(null);
  const [visible, setVisible] = useState(false);
  const { src, error } = useFilePreviewUrl(!remote || visible ? url : undefined, remote);
  useEffect(() => {
    if (!remote || visible || !image.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setVisible(true);
    });
    observer.observe(image.current);
    return () => observer.disconnect();
  }, [remote, visible]);
  return <img {...props} ref={image} src={src} loading="lazy" title={error ?? props.title} />;
}
