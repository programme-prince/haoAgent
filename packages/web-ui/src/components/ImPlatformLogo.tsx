import React, { useId } from "react";
import type { ImPlatform } from "@haoagent/shared";

/**
 * Offline inline SVG brand marks for supported IM gateway platforms.
 * Trademarks belong to their respective owners.
 * Outer plate styling relies on DESIGN.md surface/border tokens so the marks
 * stay legible in both light and dark themes.
 */
export function ImPlatformLogo(props: {
  platform: ImPlatform;
  size?: number;
  className?: string;
}) {
  const { platform, size = 36, className } = props;
  const uid = useId().replace(/:/g, "");
  const iconSize = Math.round(size * (platform === "telegram" ? 0.68 : 0.7));

  return (
    <span
      className={`im-platform-logo im-platform-logo--${platform}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      data-platform={platform}
      aria-hidden="true"
    >
      {platform === "telegram" ? (
        <svg
          width={iconSize}
          height={iconSize}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={`im-tg-bg-${uid}`} x1="12" y1="0" x2="12" y2="24" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#2AABEE" />
              <stop offset="100%" stopColor="#229ED9" />
            </linearGradient>
          </defs>
          <circle cx="12" cy="12" r="12" fill={`url(#im-tg-bg-${uid})`} />
          <path
            transform="translate(0 -0.35)"
            d="M5.49 11.74 16.91 7.34c.53-.19.99.13.82.93l-1.95 9.16c-.14.65-.53.81-1.08.5l-2.98-2.2-1.44 1.38c-.16.16-.29.29-.6.29l.21-3.03 5.52-4.98c.24-.21-.05-.33-.37-.12l-6.82 4.29-2.94-.92c-.64-.2-.65-.64.13-.95Z"
            fill="#FFFFFF"
          />
        </svg>
      ) : (
        <svg
          width={iconSize}
          height={iconSize}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={`im-fs-mint-${uid}`} x1="4" y1="4" x2="15" y2="14" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#00E2C4" />
              <stop offset="100%" stopColor="#00B8A9" />
            </linearGradient>
            <linearGradient id={`im-fs-blue-${uid}`} x1="5" y1="12" x2="20" y2="19" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#1456F0" />
              <stop offset="100%" stopColor="#3370FF" />
            </linearGradient>
            <linearGradient id={`im-fs-fold-${uid}`} x1="8" y1="10" x2="17" y2="16" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#0095D9" />
              <stop offset="100%" stopColor="#133C9A" stopOpacity="0.82" />
            </linearGradient>
          </defs>
          {/* Upper-left sweeping teal wing */}
          <path
            d="M4.2 3.8c3.6 1.5 7.4 4.2 10.4 7.6-1.9.7-4 2-5.8 3.6l-.5.5C6.1 12.1 4.6 8 4.2 3.8Z"
            fill={`url(#im-fs-mint-${uid})`}
          />
          {/* Main soaring royal-blue body / wing */}
          <path
            d="M3.2 11.4c3.4 4.8 8.3 8.1 13.7 8.1 1.6 0 3.1-.3 4.4-.9-1.9-1.6-3.2-3.8-3.6-6.2 1.2-1.1 2.4-2.1 3.7-2.8-2.9-.3-6.1.3-9 1.6-2.4 1.1-4.8 2.8-6.7 4.7-1-1.3-1.9-2.8-2.5-4.5Z"
            fill={`url(#im-fs-blue-${uid})`}
          />
          {/* Origami overlap shadow creating the signature Feishu/Lark fold */}
          <path
            d="M8.3 15.5c2.2-1.8 4.7-3.2 7.5-4.1-1.1-.8-2.2-1.5-3.3-2.1-1.8 1.2-3.5 2.7-4.8 4.5.2.6.4 1.1.6 1.7Z"
            fill={`url(#im-fs-fold-${uid})`}
            fillOpacity="0.55"
          />
        </svg>
      )}
    </span>
  );
}
