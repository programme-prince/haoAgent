import React, { useMemo, useRef, useState } from "react";
import type { MessageRecord } from "@haoagent/shared";

function extractPreview(content: string): string {
  const cleaned = content
    .replace(/^>[^\n]*\n+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || content.replace(/\s+/g, " ").trim() || "(附件消息)";
}

export const MessageJumpRail = React.memo(function MessageJumpRail(props: {
  userMessages: MessageRecord[];
  activeMessageId: string;
  onJump: (messageId: string) => void;
}) {
  const { userMessages, activeMessageId, onJump } = props;
  const railRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [hovered, setHovered] = useState<{
    id: string;
    index: number;
    preview: string;
    y: number;
  } | null>(null);

  const items = useMemo(
    () =>
      userMessages.map((msg, index) => ({
        id: msg.id,
        index,
        preview: extractPreview(msg.content),
      })),
    [userMessages]
  );

  if (items.length === 0) return null;

  const effectiveActiveId =
    activeMessageId || items[items.length - 1]?.id || "";
  const compact = items.length > 24;

  const updateHoverFromButton = (
    btn: HTMLButtonElement,
    item: { id: string; index: number; preview: string }
  ) => {
    const scrollTop = railRef.current?.scrollTop ?? 0;
    const y = btn.offsetTop - scrollTop + btn.offsetHeight / 2;
    setVisible(true);
    setHovered((prev) =>
      prev && prev.id === item.id && Math.abs(prev.y - y) < 0.5
        ? prev
        : { ...item, y }
    );
  };

  return (
    <div
      className="msg-jump-rail-wrap"
      onMouseLeave={() => setVisible(false)}
    >
      <div
        className={`msg-jump-tooltip ${visible && hovered ? "visible" : ""}`}
        style={{
          transform: `translate3d(0, ${hovered?.y ?? 0}px, 0) translateY(-50%)`,
        }}
        role="tooltip"
        aria-hidden={!visible || !hovered}
      >
        {hovered && (
          <>
            <span className="msg-jump-tooltip-index">#{hovered.index + 1}</span>
            <span className="msg-jump-tooltip-text">{hovered.preview}</span>
          </>
        )}
      </div>

      <div
        ref={railRef}
        className={`msg-jump-rail ${compact ? "compact" : ""}`}
        aria-label="对话消息定位条"
      >
        {items.map((item) => {
          const isActive = item.id === effectiveActiveId;
          const isHovered = visible && hovered?.id === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`msg-jump-tick ${isActive ? "active" : ""} ${isHovered ? "hovered" : ""}`}
              aria-label={`跳转到第 ${item.index + 1} 条消息`}
              onMouseEnter={(e) => updateHoverFromButton(e.currentTarget, item)}
              onFocus={(e) => updateHoverFromButton(e.currentTarget, item)}
              onBlur={() => setVisible(false)}
              onClick={() => onJump(item.id)}
            >
              <span className="msg-jump-tick-bar" />
            </button>
          );
        })}
      </div>
    </div>
  );
});
