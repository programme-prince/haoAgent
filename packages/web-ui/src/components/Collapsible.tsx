import React from "react";

export function Collapsible({
  open,
  className = "",
  children,
}: {
  open: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={`collapsible ${open ? "is-open" : ""} ${className}`.trim()}
      aria-hidden={!open}
    >
      <div className="collapsible-inner">{children}</div>
    </div>
  );
}
