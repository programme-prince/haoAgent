import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
import type { BotConfig, ChannelRecord, MessageRecord, WorkItemRecord } from "@haoagent/shared";
import { isNearBottom } from "../channel-scroll.js";
import {
  buildCollaborationTimeline,
  formatTimelineDuration,
  type TimelineAvatar,
  type TimelineEdge,
  type TimelineFilter,
  type TimelineNode,
  type TimelineTone,
} from "../collaboration-timeline.js";
import { BotAvatar } from "./BotAvatar.js";
import {
  IconSubSession,
  IconTimeline,
  IconUser,
  RuntimeBrandIcon,
} from "../icons.js";

const SPINE_X = 16;
const LANE_STEP = 30;
const ANCHOR_OFFSET_Y = 15;

function toneStrokeVar(tone: TimelineTone): string {
  switch (tone) {
    case "accent":
      return "var(--color-accent)";
    case "success":
      return "var(--color-success)";
    case "error":
      return "var(--color-error)";
    case "warning":
      return "var(--color-warning)";
    case "muted":
      return "var(--color-muted)";
    default:
      return "var(--color-timeline-spine)";
  }
}

function renderAvatarBadge(avatar: TimelineAvatar, dimmed = false) {
  if (avatar.kind === "user") {
    return (
      <span
        className={`tl-badge tl-badge-user ${dimmed ? "dimmed" : ""}`}
        title={i18n.t("activity:timeline.userTitle")}
      >
        <IconUser size={12} />
      </span>
    );
  }
  if (avatar.kind === "runtime") {
    const cls =
      avatar.runtimeType === "claude-sdk"
        ? "claude"
        : avatar.runtimeType === "codex-app"
          ? "codex"
          : "generic";
    return (
      <span
        className={`tl-badge tl-badge-runtime ${cls} ${dimmed ? "dimmed" : ""}`}
        title={avatar.label}
      >
        <RuntimeBrandIcon type={avatar.runtimeType} size={13} />
      </span>
    );
  }
  if (avatar.kind === "bot") {
    return (
      <span
        className={`tl-badge tl-badge-bot ${dimmed ? "dimmed" : ""}`}
        title={avatar.name}
      >
        <BotAvatar value={avatar.avatar} size="xs" />
      </span>
    );
  }
  return (
    <span
      className={`tl-badge tl-badge-generic ${dimmed ? "dimmed" : ""}`}
      title={avatar.label}
    >
      <IconSubSession size={12} />
    </span>
  );
}

interface NodeGeometry {
  anchors: Record<string, number>;
  bottoms: Record<string, number>;
  height: number;
}

function RunningDuration({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <>{formatTimelineDuration(Math.max(0, now - startedAt))}</>;
}

export function CollaborationTimeline(props: {
  items?: WorkItemRecord[];
  attentionChannels?: ReadonlySet<string>;
  activeChannel: ChannelRecord | null;
  messages: MessageRecord[];
  channels: ChannelRecord[];
  bots: BotConfig[];
  activeMessageId?: string;
  onJumpToMessage?: (messageId: string) => void;
  onJumpToSession?: (sessionId: string) => void;
}) {
  const { t } = useTranslation("activity");
  const {
    activeChannel,
    messages,
    channels,
    bots,
    activeMessageId,
    onJumpToMessage,
    onJumpToSession,
  } = props;

  const [filter, setFilter] = useState<TimelineFilter>("all");
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [geom, setGeom] = useState<NodeGeometry>({ anchors: {}, bottoms: {}, height: 0 });

  const panelRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const programmaticScrollTop = useRef<number | null>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useLayoutEffect(() => {
    setFilter("all");
    setHoveredNodeId(null);
  }, [activeChannel?.id]);

  const data = useMemo(
    () =>
      buildCollaborationTimeline({
        activeChannel,
        messages,
        channels,
        bots,
        filter,
        taskView: { items: props.items, attentionChannels: props.attentionChannels },
      }),
    [activeChannel, messages, channels, bots, filter, props.items, props.attentionChannels]
  );
  const hasNodes = data.nodes.length > 0;

  useLayoutEffect(() => {
    followLatest.current = true;
    programmaticScrollTop.current = null;
    const scrollBody = panelRef.current?.closest<HTMLElement>(".ins-scroll-body");
    if (!scrollBody || !hasNodes) return;

    const pinBottom = () => {
      scrollBody.scrollTop = scrollBody.scrollHeight;
      programmaticScrollTop.current = scrollBody.scrollTop;
    };
    const trackScroll = () => {
      if (
        programmaticScrollTop.current !== null &&
        Math.abs(scrollBody.scrollTop - programmaticScrollTop.current) <= 1
      ) {
        return;
      }
      programmaticScrollTop.current = null;
      followLatest.current = isNearBottom(scrollBody.scrollHeight, scrollBody.scrollTop, scrollBody.clientHeight);
    };
    const ro = new ResizeObserver(() => {
      if (followLatest.current) pinBottom();
    });
    scrollBody.addEventListener("scroll", trackScroll, { passive: true });
    ro.observe(scrollBody);
    return () => {
      scrollBody.removeEventListener("scroll", trackScroll);
      ro.disconnect();
    };
  }, [activeChannel?.id, filter, hasNodes]);

  const railWidth =
    data.laneCount > 0
      ? Math.max(72, SPINE_X + data.laneCount * LANE_STEP + 26)
      : 30;

  // Measure DOM row anchor Y coordinates whenever nodes or container resize
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const rows = rowsRef.current;
    if (!stage || !rows) return;

    const measure = () => {
      const nextAnchors: Record<string, number> = {};
      const nextBottoms: Record<string, number> = {};
      for (const node of data.nodes) {
        const el = rowRefs.current.get(node.id);
        if (el) {
          nextAnchors[node.id] = el.offsetTop + ANCHOR_OFFSET_Y;
          nextBottoms[node.id] = el.offsetTop + el.offsetHeight;
        }
      }
      const nextHeight = stage.clientHeight;
      setGeom((prev) => {
        if (prev.height === nextHeight) {
          const prevKeys = Object.keys(prev.anchors);
          const nextKeys = Object.keys(nextAnchors);
          if (
            prevKeys.length === nextKeys.length &&
            nextKeys.every(
              (k) =>
                Math.abs((prev.anchors[k] ?? -1) - nextAnchors[k]) < 0.5 &&
                Math.abs((prev.bottoms[k] ?? -1) - nextBottoms[k]) < 0.5
            )
          ) {
            return prev;
          }
        }
        return { anchors: nextAnchors, bottoms: nextBottoms, height: nextHeight };
      });
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(stage);
    ro.observe(rows);
    for (const el of rowRefs.current.values()) {
      ro.observe(el);
    }
    return () => ro.disconnect();
  }, [data.nodes, railWidth]);

  // The measured rail and overlays can change the scroll height after the rows commit.
  useLayoutEffect(() => {
    const scrollBody = panelRef.current?.closest<HTMLElement>(".ins-scroll-body");
    if (scrollBody && followLatest.current) {
      if (hasNodes) {
        scrollBody.scrollTop = scrollBody.scrollHeight;
        programmaticScrollTop.current = scrollBody.scrollTop;
      } else {
        scrollBody.scrollTop = 0;
        programmaticScrollTop.current = null;
      }
    }
  }, [activeChannel?.id, filter, hasNodes, data.nodes, geom]);

  if (!activeChannel) {
    return <div className="ins-empty">{t("timeline.selectChannelEmpty")}</div>;
  }

  const firstAnchorY = data.nodes.length > 0 ? (geom.anchors[data.nodes[0].id] ?? ANCHOR_OFFSET_Y) : 0;
  const lastNode = data.nodes[data.nodes.length - 1];
  const lastAnchorY = lastNode ? (geom.anchors[lastNode.id] ?? geom.height - 16) : 0;
  const spineEndY = Math.max(lastAnchorY + 22, geom.height - 8);

  // A roundtrip whose reply row is folded into the dispatch row: close the loop
  // beside the row and return into the spine at its bottom.
  const foldedLoop = (edge: TimelineEdge) => {
    if (edge.kind !== "roundtrip" || !edge.foldedEnd || !edge.startNodeId) return undefined;
    const y1 = geom.anchors[edge.startNodeId];
    const bottom = geom.bottoms[edge.startNodeId];
    if (y1 === undefined || bottom === undefined) return undefined;
    return {
      xLane: SPINE_X + edge.lane * LANE_STEP,
      y1,
      y2: Math.max(y1 + 32, bottom - 3),
    };
  };

  const renderEdgeGraphics = (edge: TimelineEdge) => {
    const xLane = SPINE_X + edge.lane * LANE_STEP;
    const stroke = toneStrokeVar(edge.tone);

    if (edge.kind === "roundtrip") {
      const loop = foldedLoop(edge);
      if (loop) {
        const { xLane: lx, y1, y2 } = loop;
        const topTurn = y1 + 16;
        const botTurn = Math.max(topTurn + 4, y2 - 12);
        const pathD = [
          `M ${SPINE_X} ${y1}`,
          `C ${SPINE_X} ${y1 + 10}, ${lx} ${y1 + 5}, ${lx} ${topTurn}`,
          `L ${lx} ${botTurn}`,
          `C ${lx} ${y2}, ${SPINE_X + 11} ${y2}, ${SPINE_X} ${y2}`,
        ].join(" ");
        return (
          <g key={edge.id}>
            <path
              d={pathD}
              fill="none"
              stroke={stroke}
              strokeWidth={1.6}
              strokeLinecap="round"
            />
            <path
              d={`M ${SPINE_X + 5.2} ${y2 - 3.4} L ${SPINE_X + 0.5} ${y2} L ${SPINE_X + 5.2} ${y2 + 3.4}`}
              fill="none"
              stroke={stroke}
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        );
      }
      const y1 = edge.startNodeId ? geom.anchors[edge.startNodeId] : undefined;
      const y2 = edge.endNodeId ? geom.anchors[edge.endNodeId] : undefined;
      if (y1 === undefined || y2 === undefined) return null;
      const span = Math.max(24, y2 - y1);
      const curveH = Math.min(24, span * 0.34);
      const topTurn = y1 + curveH;
      const botTurn = y2 - curveH;
      const pathD = [
        `M ${SPINE_X} ${y1}`,
        `C ${SPINE_X} ${y1 + curveH * 0.6}, ${xLane} ${y1 + curveH * 0.28}, ${xLane} ${topTurn}`,
        `L ${xLane} ${botTurn}`,
        `C ${xLane} ${y2 - curveH * 0.28}, ${SPINE_X} ${y2 - curveH * 0.6}, ${SPINE_X} ${y2}`,
      ].join(" ");
      return (
        <path
          key={edge.id}
          d={pathD}
          fill="none"
          stroke={stroke}
          strokeWidth={1.6}
          strokeLinecap="round"
        />
      );
    }

    if (edge.kind === "running") {
      const y1 = geom.anchors[edge.anchorNodeId];
      if (y1 === undefined) return null;
      const yEnd = Math.min(y1 + 52, Math.max(y1 + 36, geom.height - 14));
      const curveH = 22;
      const pathD = [
        `M ${SPINE_X} ${y1}`,
        `C ${SPINE_X} ${y1 + 14}, ${xLane} ${y1 + 6}, ${xLane} ${y1 + curveH}`,
        `L ${xLane} ${yEnd}`,
      ].join(" ");
      return (
        <g key={edge.id}>
          <path
            d={pathD}
            fill="none"
            stroke={stroke}
            strokeWidth={1.6}
            strokeDasharray="4 3"
            strokeLinecap="round"
            className="tl-edge-running-path"
          />
          <circle cx={xLane} cy={yEnd} r={3} fill={stroke} className="tl-edge-pulse" />
        </g>
      );
    }

    if (edge.kind === "failed") {
      const y1 = geom.anchors[edge.anchorNodeId];
      if (y1 === undefined) return null;
      const failY = y1 + 26;
      const pathD = `M ${SPINE_X} ${y1} C ${SPINE_X} ${y1 + 16}, ${xLane} ${y1 + 8}, ${xLane} ${failY}`;
      return (
        <g key={edge.id}>
          <path
            d={pathD}
            fill="none"
            stroke={stroke}
            strokeWidth={1.6}
            strokeLinecap="round"
          />
          <circle cx={xLane} cy={failY} r={7.5} fill={stroke} />
          <path
            d={`M ${xLane - 2.6} ${failY - 2.6} L ${xLane + 2.6} ${failY + 2.6} M ${xLane + 2.6} ${failY - 2.6} L ${xLane - 2.6} ${failY + 2.6}`}
            stroke="var(--color-on-primary)"
            strokeWidth={1.6}
            strokeLinecap="round"
          />
        </g>
      );
    }

    if (edge.kind === "outgoing") {
      const y1 = geom.anchors[edge.anchorNodeId];
      if (y1 === undefined) return null;
      const tipY = y1 + 28;
      const pathD = `M ${SPINE_X} ${y1} C ${SPINE_X} ${y1 + 16}, ${xLane} ${y1 + 8}, ${xLane} ${tipY}`;
      return (
        <g key={edge.id}>
          <path
            d={pathD}
            fill="none"
            stroke={stroke}
            strokeWidth={1.6}
            strokeLinecap="round"
          />
          <path
            d={`M ${xLane - 3.2} ${tipY - 4.2} L ${xLane} ${tipY} L ${xLane + 3.2} ${tipY - 4.2}`}
            fill="none"
            stroke={stroke}
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      );
    }

    if (edge.kind === "incoming") {
      const y2 = geom.anchors[edge.anchorNodeId];
      if (y2 === undefined) return null;
      const topY = Math.max(12, y2 - 26);
      const arrowY = topY + 13;
      const pathD = `M ${xLane} ${topY} L ${xLane} ${arrowY} C ${xLane} ${y2 - 6}, ${SPINE_X} ${y2 - 14}, ${SPINE_X} ${y2}`;
      return (
        <g key={edge.id}>
          <path
            d={pathD}
            fill="none"
            stroke={stroke}
            strokeWidth={1.6}
            strokeLinecap="round"
          />
          <path
            d={`M ${xLane - 3.2} ${arrowY - 4.2} L ${xLane} ${arrowY} L ${xLane + 3.2} ${arrowY - 4.2}`}
            fill="none"
            stroke={stroke}
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      );
    }

    // fork
    const y1 = geom.anchors[edge.anchorNodeId];
    if (y1 === undefined) return null;
    const tailY = Math.min(y1 + 56, Math.max(y1 + 40, geom.height - 8));
    const pathD = `M ${SPINE_X} ${y1} C ${SPINE_X} ${y1 + 18}, ${xLane} ${y1 + 10}, ${xLane} ${y1 + 28} L ${xLane} ${tailY}`;
    return (
      <path
        key={edge.id}
        d={pathD}
        fill="none"
        stroke={stroke}
        strokeWidth={1.45}
        strokeLinecap="round"
        opacity={0.78}
      />
    );
  };

  const renderEdgeOverlay = (edge: TimelineEdge) => {
    const xLane = SPINE_X + edge.lane * LANE_STEP;
    const clickableSession = Boolean(edge.sessionId && onJumpToSession);
    const onBadgeClick = clickableSession
      ? (ev: React.MouseEvent) => {
          ev.stopPropagation();
          onJumpToSession!(edge.sessionId!);
        }
      : undefined;

    if (edge.kind === "roundtrip") {
      const loop = foldedLoop(edge);
      if (loop) {
        return (
          <div
            key={`ov-${edge.id}`}
            className={`tl-overlay-badge ${clickableSession ? "clickable" : ""}`}
            style={{ left: loop.xLane, top: loop.y1 + 30 }}
            onClick={onBadgeClick}
          >
            {renderAvatarBadge(edge.avatar)}
          </div>
        );
      }
      const y1 = edge.startNodeId ? geom.anchors[edge.startNodeId] : undefined;
      const y2 = edge.endNodeId ? geom.anchors[edge.endNodeId] : undefined;
      if (y1 === undefined || y2 === undefined) return null;
      const span = y2 - y1;
      const midY = (y1 + y2) / 2;
      const showPill = Boolean(edge.durationLabel && span >= 54);
      const badgeY = showPill ? midY - 11 : midY;
      const pillY = midY + 12;

      return (
        <React.Fragment key={`ov-${edge.id}`}>
          <div
            className={`tl-overlay-badge ${clickableSession ? "clickable" : ""}`}
            style={{ left: xLane, top: badgeY }}
            onClick={onBadgeClick}
          >
            {renderAvatarBadge(edge.avatar)}
          </div>
          {showPill && (
            <div
              className={`tl-duration-pill tone-${edge.tone}`}
              style={{ left: xLane, top: pillY }}
              title={t("timeline.durationTitle", { duration: edge.durationLabel })}
            >
              {edge.durationLabel}
            </div>
          )}
        </React.Fragment>
      );
    }

    if (edge.kind === "running") {
      const y1 = geom.anchors[edge.anchorNodeId];
      if (y1 === undefined) return null;
      const badgeY = y1 + 24;
      return (
        <React.Fragment key={`ov-${edge.id}`}>
          <div
            className={`tl-overlay-badge running ${clickableSession ? "clickable" : ""}`}
            style={{ left: xLane, top: badgeY }}
            onClick={onBadgeClick}
          >
            {renderAvatarBadge(edge.avatar)}
          </div>
          {edge.runningSince !== undefined && (
            <div
              className="tl-duration-pill tone-accent"
              style={{ left: xLane, top: badgeY + 21 }}
            >
              <RunningDuration startedAt={edge.runningSince} />
            </div>
          )}
        </React.Fragment>
      );
    }

    if (edge.kind === "failed") {
      const y1 = geom.anchors[edge.anchorNodeId];
      if (y1 === undefined) return null;
      return (
        <div
          key={`ov-${edge.id}`}
          className="tl-overlay-badge"
          style={{ left: xLane, top: y1 + 48 }}
        >
          {renderAvatarBadge(edge.avatar, true)}
        </div>
      );
    }

    if (edge.kind === "outgoing") {
      const y1 = geom.anchors[edge.anchorNodeId];
      if (y1 === undefined) return null;
      return (
        <div
          key={`ov-${edge.id}`}
          className={`tl-overlay-badge ${clickableSession ? "clickable" : ""}`}
          style={{ left: xLane, top: y1 + 42 }}
          onClick={onBadgeClick}
        >
          {renderAvatarBadge(edge.avatar)}
        </div>
      );
    }

    if (edge.kind === "incoming") {
      const y2 = geom.anchors[edge.anchorNodeId];
      if (y2 === undefined) return null;
      const topY = Math.max(12, y2 - 26);
      return (
        <div
          key={`ov-${edge.id}`}
          className={`tl-overlay-badge ${clickableSession ? "clickable" : ""}`}
          style={{ left: xLane, top: topY }}
          onClick={onBadgeClick}
        >
          {renderAvatarBadge(edge.avatar)}
        </div>
      );
    }

    // fork
    const y1 = geom.anchors[edge.anchorNodeId];
    if (y1 === undefined) return null;
    return (
      <div
        key={`ov-${edge.id}`}
        className={`tl-overlay-badge ${clickableSession ? "clickable" : ""}`}
        style={{ left: xLane, top: y1 + 32 }}
        onClick={onBadgeClick}
      >
        {renderAvatarBadge(edge.avatar)}
      </div>
    );
  };

  const renderSpineDot = (node: TimelineNode) => {
    const y = geom.anchors[node.id];
    if (y === undefined || node.dotStyle === "none") return null;
    const stroke = toneStrokeVar(node.tone);

    if (node.dotStyle === "hollow") {
      return (
        <circle
          key={`dot-${node.id}`}
          cx={SPINE_X}
          cy={y}
          r={4.2}
          fill="var(--color-surface-elevated)"
          stroke={stroke}
          strokeWidth={1.8}
        />
      );
    }
    if (node.dotStyle === "solid") {
      return (
        <g key={`dot-${node.id}`}>
          <circle cx={SPINE_X} cy={y} r={5.4} fill="var(--color-surface-elevated)" />
          <circle cx={SPINE_X} cy={y} r={3.8} fill={stroke} />
        </g>
      );
    }
    // subtle (ordinary Q&A node)
    const subtleFill =
      node.kind === "user_message"
        ? "var(--color-unread)"
        : node.tone === "error"
          ? "var(--color-error)"
          : "var(--color-timeline-spine)";
    return (
      <g key={`dot-${node.id}`}>
        <circle cx={SPINE_X} cy={y} r={4.5} fill="var(--color-surface-elevated)" />
        <circle cx={SPINE_X} cy={y} r={2.8} fill={subtleFill} />
      </g>
    );
  };

  return (
    <div className="tl-panel" ref={panelRef}>
      {/* Filter bar */}
      <div className="tl-filter-bar" role="toolbar" aria-label={t("timeline.filterAria")}>
        <button
          type="button"
          className={`tl-filter-chip ${filter === "all" ? "active" : ""}`}
          aria-pressed={filter === "all"}
          onClick={() => setFilter("all")}
        >
          <span>{t("timeline.filters.all")}</span>
          <span className="tl-filter-count">{data.counts.all}</span>
        </button>
        <button
          type="button"
          className={`tl-filter-chip ${filter === "collab" ? "active" : ""}`}
          aria-pressed={filter === "collab"}
          onClick={() => setFilter("collab")}
        >
          <span>{t("timeline.filters.collab")}</span>
          <span className="tl-filter-count">{data.counts.collab}</span>
        </button>
        <button
          type="button"
          className={`tl-filter-chip ${filter === "issues" ? "active" : ""} ${
            data.counts.issues > 0 ? "has-issues" : ""
          }`}
          aria-pressed={filter === "issues"}
          onClick={() => setFilter("issues")}
        >
          <span>{t("timeline.filters.issues")}</span>
          <span className="tl-filter-count">{data.counts.issues}</span>
        </button>
      </div>

      {/* Body */}
      {data.nodes.length === 0 ? (
        <div className="tl-empty">
          <div className="tl-empty-icon">
            <IconTimeline size={20} />
          </div>
          <div className="tl-empty-title">
            {filter === "collab"
              ? t("timeline.empty.collabTitle")
              : filter === "issues"
                ? t("timeline.empty.issuesTitle")
                : t("timeline.empty.allTitle")}
          </div>
          <div className="tl-empty-desc">
            {filter === "collab"
              ? t("timeline.empty.collabDesc")
              : filter === "issues"
                ? t("timeline.empty.issuesDesc")
                : t("timeline.empty.allDesc")}
          </div>
          {filter !== "all" && data.counts.all > 0 && (
            <button
              type="button"
              className="tl-empty-reset"
              onClick={() => setFilter("all")}
            >
              {t("timeline.empty.viewAll", { count: data.counts.all })}
            </button>
          )}
        </div>
      ) : (
        <div className="tl-stage" ref={stageRef}>
          {/* SVG Rail Layer */}
          <svg
            className="tl-svg-layer"
            width={railWidth}
            height={Math.max(geom.height, 40)}
            aria-hidden="true"
          >
            {data.nodes.length > 0 && (
              <line
                x1={SPINE_X}
                y1={firstAnchorY}
                x2={SPINE_X}
                y2={spineEndY}
                stroke="var(--color-timeline-spine)"
                strokeWidth={1.6}
                strokeLinecap="round"
              />
            )}
            {data.edges.map(renderEdgeGraphics)}
            {data.nodes.map(renderSpineDot)}
          </svg>

          {/* HTML Badge & Duration Pill Overlay Layer */}
          <div
            className="tl-rail-overlay"
            style={{ width: railWidth, height: Math.max(geom.height, 40) }}
          >
            {data.edges.map(renderEdgeOverlay)}
          </div>

          {/* Right-side Event Rows */}
          <div className="tl-rows" ref={rowsRef} style={{ paddingLeft: railWidth }}>
            {data.nodes.map((node) => {
              const sourceMessageId = node.findingMessageId ?? node.reportMessageId ?? node.messageId;
              const isActive = Boolean(activeMessageId &&
                [node.messageId, node.findingMessageId, node.reportMessageId].includes(activeMessageId));
              const isHovered = hoveredNodeId === node.id;
              const canJumpMsg = Boolean(sourceMessageId && onJumpToMessage);
              const canJumpSession = Boolean(node.sessionId && onJumpToSession);
              const showActions = isHovered || isActive;

              return (
                <div
                  key={node.id}
                  ref={(el) => {
                    if (el) rowRefs.current.set(node.id, el);
                    else rowRefs.current.delete(node.id);
                  }}
                  className={`tl-row ${node.isCollab ? "is-collab" : "is-plain"} ${
                    isActive ? "is-active" : ""
                  }`}
                  onMouseEnter={() => setHoveredNodeId(node.id)}
                  onMouseLeave={() =>
                    setHoveredNodeId((cur) => (cur === node.id ? null : cur))
                  }
                >
                  <div
                    className={`tl-card ${canJumpMsg || canJumpSession ? "clickable" : ""}`}
                    onClick={() => {
                      if (canJumpSession) onJumpToSession!(node.sessionId!);
                      else if (canJumpMsg) onJumpToMessage!(sourceMessageId!);
                    }}
                  >
                    {node.batchLabel && <div className="tl-batch-label">{node.batchLabel}</div>}
                    <div className="tl-card-head">
                      <span className="tl-card-title" title={node.title}>
                        {node.title}
                      </span>
                      {node.timeLabel && (
                        <span className="tl-card-time">{node.timeLabel}</span>
                      )}
                    </div>

                    {node.subtitle && (
                      <div className="tl-card-subtitle" title={node.subtitle}>
                        {node.subtitle}
                      </div>
                    )}

                    {node.summary && (
                      <div className="tl-card-summary" title={node.summary}>
                        {node.summary}
                      </div>
                    )}

                    {node.finding && (
                      <div className="tl-card-status tone-warning" title={node.finding}>
                        {t("timeline.blockerPrefix", { finding: node.finding })}
                      </div>
                    )}
                    {node.statusText && (
                      <div className={`tl-card-status tone-${node.statusTone ?? node.tone}`}>
                        {node.statusText}
                      </div>
                    )}
                  </div>

                  {(canJumpMsg || canJumpSession) && (
                    <div className={`tl-card-actions ${showActions ? "visible" : ""}`}>
                      {canJumpMsg && (
                        <button
                          type="button"
                          className="tl-action-link"
                          onClick={(e) => {
                            e.stopPropagation();
                            onJumpToMessage!(sourceMessageId!);
                          }}
                        >
                          {node.findingMessageId || node.kind === "subsession_blocker"
                            ? t("timeline.actions.viewBlocker")
                            : node.reportMessageId || (node.kind === "subsession_report" && node.isIssue)
                              ? t("timeline.actions.viewReport")
                              : t("timeline.actions.viewMessage")}
                        </button>
                      )}
                      {node.findingMessageId && node.reportMessageId && onJumpToMessage && (
                        <button type="button" className="tl-action-link" onClick={() => onJumpToMessage(node.reportMessageId!)}>
                          {t("timeline.actions.viewReport")}
                        </button>
                      )}
                      {canJumpSession && (
                        <button
                          type="button"
                          className="tl-action-link"
                          onClick={(e) => {
                            e.stopPropagation();
                            onJumpToSession!(node.sessionId!);
                          }}
                        >
                          {t("timeline.actions.enterSubsession")}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
