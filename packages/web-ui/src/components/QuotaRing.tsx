import React from "react";
import "./quota-ring.css";

export interface QuotaRingProps {
  /** Remaining percentage (0–100). */
  percent: number;
  tone: "ok" | "warn" | "err";
  /** Rendered pixel diameter of the ring. */
  size?: number;
  /** Stroke thickness in 18x18 viewBox units. */
  strokeWidth?: number;
  ariaLabel?: string;
  className?: string;
}

const VIEW_SIZE = 18;
const CENTER = VIEW_SIZE / 2;

export const QuotaRing: React.FC<QuotaRingProps> = ({
  percent,
  tone,
  size = 16,
  strokeWidth = 2.5,
  ariaLabel,
  className,
}) => {
  const clamped = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
  const radius = (VIEW_SIZE - strokeWidth) / 2;
  const circ = 2 * Math.PI * radius;
  const dashOffset = circ * (1 - clamped / 100);

  return (
    <svg
      className={className ? `quota-ring ${className}` : "quota-ring"}
      width={size}
      height={size}
      viewBox={`0 0 ${VIEW_SIZE} ${VIEW_SIZE}`}
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
      data-percent={String(clamped)}
    >
      <circle
        className="quota-ring-track"
        cx={CENTER}
        cy={CENTER}
        r={radius}
        strokeWidth={strokeWidth}
      />
      {clamped > 0 && (
        <circle
          className={`quota-ring-fill ${tone}`}
          cx={CENTER}
          cy={CENTER}
          r={radius}
          strokeWidth={strokeWidth}
          strokeLinecap="butt"
          strokeDasharray={circ}
          strokeDashoffset={dashOffset}
          transform={`rotate(-90 ${CENTER} ${CENTER})`}
        />
      )}
    </svg>
  );
};
