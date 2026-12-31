import React, { useId } from "react";
import { DEEPSEEK_HARNESS_LOGO_COLOR, DEEPSEEK_LOGO_PATH } from "./brand-logos.js";

interface IconProps {
  size?: number;
  className?: string;
}

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.75,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
});

export const IconSidebarLeft = ({ size = 16, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <line x1="9" y1="3" x2="9" y2="21" />
  </svg>
);

export const IconSidebarRight = ({ size = 16, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <line x1="15" y1="3" x2="15" y2="21" />
  </svg>
);

export const IconSearch = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="11" cy="11" r="7" />
    <line x1="21" y1="21" x2="16.65" y2="16.65" />
  </svg>
);

export const IconPlus = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

export const IconClose = ({ size = 13, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

export const IconChevronDown = ({ size = 13, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

export const IconChevronUp = ({ size = 13, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="6 15 12 9 18 15" />
  </svg>
);

export const IconChevronRight = ({ size = 13, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="9 18 15 12 9 6" />
  </svg>
);

/** Bot：圆润瓷面头型 + 实心胶囊双眼与传感器圆点，小尺寸下仍清晰克制 */
export const IconBot = ({ size = 16, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <rect x="4" y="8.3" width="16" height="11.4" rx="4.6" />
    <path d="M12 8.3V5.9" />
    <circle cx="12" cy="4.3" r="1.25" fill="currentColor" stroke="none" />
    <rect x="8.35" y="12.1" width="1.9" height="3.2" rx="0.95" fill="currentColor" stroke="none" />
    <rect x="13.75" y="12.1" width="1.9" height="3.2" rx="0.95" fill="currentColor" stroke="none" />
  </svg>
);

export const IconGroup = ({ size = 16, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
);

export const IconChat = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </svg>
);

export const IconPrimarySession = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M20.5 13.8a3 3 0 0 1-3 3H8.2L4 20V6.5a3 3 0 0 1 3-3h10.5a3 3 0 0 1 3 3z" />
    <line x1="8.5" y1="8.8" x2="15.5" y2="8.8" />
    <line x1="8.5" y1="12.2" x2="13" y2="12.2" />
  </svg>
);

export const IconSubSession = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="6.5" cy="5.5" r="2" />
    <path d="M6.5 7.5v4.8a4 4 0 0 0 4 4H18" />
    <polyline points="15 13.3 18 16.3 15 19.3" />
  </svg>
);

export const IconHome = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M3 10.5 12 3l9 7.5" />
    <path d="M5 9.5V20h14V9.5" />
  </svg>
);

export const IconPlug = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M12 22v-5" />
    <path d="M9 8V2" />
    <path d="M15 8V2" />
    <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z" />
  </svg>
);

export const IconBrain = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-1.54" />
    <path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-1.54" />
  </svg>
);

export const IconFolder = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
  </svg>
);

export const IconFile = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2 14 8 20 8" />
  </svg>
);

export const IconArrowUp = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="12" y1="19" x2="12" y2="5" />
    <polyline points="5 12 12 5 19 12" />
  </svg>
);

export const IconArrowDown = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="12" y1="5" x2="12" y2="19" />
    <polyline points="19 12 12 19 5 12" />
  </svg>
);

export const IconArrowLeft = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="19" y1="12" x2="5" y2="12" />
    <polyline points="12 19 5 12 12 5" />
  </svg>
);

export const IconClaude = ({ size = 15, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <path
      d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"
      fill="#D97757"
      fillRule="nonzero"
    />
  </svg>
);

export const IconCodex = ({ size = 15, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="#18181b" fillRule="evenodd" className={className} aria-hidden="true">
    <path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />
  </svg>
);

export const IconAntigravity = ({ size = 15, className }: IconProps) => {
  const uid = useId();
  const gGreen = `${uid}-ag-green`;
  const gYellow = `${uid}-ag-yellow`;
  const gRed = `${uid}-ag-red`;
  const d =
    "M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z";
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d={d} fill="#3186FF" />
      <path d={d} fill={`url(#${gGreen})`} />
      <path d={d} fill={`url(#${gYellow})`} />
      <path d={d} fill={`url(#${gRed})`} />
      <defs>
        <radialGradient id={gGreen} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(4.5 14.5) rotate(-25) scale(10.5 9)">
          <stop stopColor="#00B95C" />
          <stop offset="1" stopColor="#00B95C" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={gYellow} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(8.5 5) rotate(25) scale(8.5 7.5)">
          <stop stopColor="#FBBC04" />
          <stop offset="1" stopColor="#FBBC04" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={gRed} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(17 6.5) rotate(30) scale(9 8)">
          <stop stopColor="#FC413D" />
          <stop offset="1" stopColor="#FC413D" stopOpacity="0" />
        </radialGradient>
      </defs>
    </svg>
  );
};

export const IconOpenCode = ({ size = 15, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <path d="M16.8 19.2H7.2V9.6H16.8V19.2Z" fill="#B5B3B1" />
    <path fillRule="evenodd" clipRule="evenodd" d="M21.6 24H2.4V0H21.6V24ZM16.8 4.8H7.2V19.2H16.8V4.8Z" fill="#211E1E" />
  </svg>
);

export const IconPi = ({ size = 15, className }: IconProps) => (
  <svg width={size} height={size} viewBox="120 120 560 560" fill="none" className={className} aria-hidden="true">
    <path fill="#F09082" d="M165.29 165.29H517.36V400H400V282.65H165.29Z" />
    <path fill="#4D9ABF" d="M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z" />
    <path fill="#F1BE58" d="M517.36 400H634.72V634.72H517.36Z" />
  </svg>
);

export const IconDsh = ({ size = 15, className }: IconProps) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill={DEEPSEEK_HARNESS_LOGO_COLOR}
    fillRule="evenodd"
    className={className}
    aria-hidden="true"
  >
    <path d={DEEPSEEK_LOGO_PATH} />
  </svg>
);

export const RuntimeBrandIcon = ({
  type,
  size = 16,
  className,
}: {
  type?: string;
  size?: number;
  className?: string;
}) => {
  switch (type) {
    case "claude-sdk":
      return <IconClaude size={size} className={className} />;
    case "codex-app":
      return <IconCodex size={size} className={className} />;
    case "antigravity":
      return <IconAntigravity size={size} className={className} />;
    case "opencode":
      return <IconOpenCode size={size} className={className} />;
    case "pi":
      return <IconPi size={size} className={className} />;
    case "dsh":
      return <IconDsh size={size} className={className} />;
    case "acp":
      return <IconPlug size={size} className={className} />;
    default:
      return <IconBot size={size} className={className} />;
  }
};

export const IconStop = ({ size = 13, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className}>
    <rect x="5" y="5" width="14" height="14" rx="2" />
  </svg>
);

export const IconBell = ({ size = 16, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
    <path d="M13.73 21a2 2 0 0 1-3.46 0" />
  </svg>
);

export const IconSettings = ({ size = 16, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
);

export const IconRefresh = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="23 4 23 10 17 10" />
    <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
  </svg>
);

export const IconTrash = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    <path d="M10 11v6" />
    <path d="M14 11v6" />
  </svg>
);

export const IconHash = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="4" y1="9" x2="20" y2="9" />
    <line x1="4" y1="15" x2="20" y2="15" />
    <line x1="10" y1="3" x2="8" y2="21" />
    <line x1="16" y1="3" x2="14" y2="21" />
  </svg>
);

export const IconAt = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="4" />
    <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94" />
  </svg>
);

export const IconCheck = ({ size = 13, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="20 6 9 17 4 12" />
  </svg>
);

export const IconWrench = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
  </svg>
);

export const IconLink = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
  </svg>
);

export const IconMaximize = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="9 4 4 4 4 9" />
    <polyline points="15 4 20 4 20 9" />
    <polyline points="20 15 20 20 15 20" />
    <polyline points="4 15 4 20 9 20" />
  </svg>
);

export const IconMinimize = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="4 9 9 9 9 4" />
    <polyline points="20 9 15 9 15 4" />
    <polyline points="15 20 15 15 20 15" />
    <polyline points="9 20 9 15 4 15" />
  </svg>
);

export const IconMoreHorizontal = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="5" cy="12" r="1" fill="currentColor" />
    <circle cx="12" cy="12" r="1" fill="currentColor" />
    <circle cx="19" cy="12" r="1" fill="currentColor" />
  </svg>
);

export const IconTerminal = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="4 17 10 11 4 5" />
    <line x1="12" y1="19" x2="20" y2="19" />
  </svg>
);

/** PowerShell：深海军蓝底 + 白色提示符 */
export const IconPowerShell = ({ size = 15, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <rect width="24" height="24" rx="5" fill="#012456" />
    <path d="M6.6 7.9 10.6 12l-4 4.1" stroke="#F4F8FF" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M12.6 16.1h4.8" stroke="#F4F8FF" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/** CMD：经典黑底 + 白色提示符 */
export const IconCmd = ({ size = 15, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <rect width="24" height="24" rx="5" fill="#1B1B1B" />
    <path d="M6.6 7.9 10.6 12l-4 4.1" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M12.6 16.1h4.8" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/** WSL：企鹅 Tux */
export const IconWsl = ({ size = 15, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <ellipse cx="12" cy="13.2" rx="6.6" ry="7.6" fill="#16181D" />
    <ellipse cx="12" cy="15.4" rx="4.1" ry="4.7" fill="#FFFFFF" />
    <circle cx="9.9" cy="10.1" r="2.1" fill="#FFFFFF" />
    <circle cx="14.1" cy="10.1" r="2.1" fill="#FFFFFF" />
    <circle cx="10.2" cy="10.2" r="0.95" fill="#16181D" />
    <circle cx="13.8" cy="10.2" r="0.95" fill="#16181D" />
    <path d="M10.4 12.1h3.2l-1.6 2.2Z" fill="#F4A93C" />
    <ellipse cx="9.2" cy="21.1" rx="2.5" ry="1.3" fill="#F4A93C" />
    <ellipse cx="14.8" cy="21.1" rx="2.5" ry="1.3" fill="#F4A93C" />
  </svg>
);

/** Git Bash：橙色 Git 菱形标 */
export const IconGitBash = ({ size = 15, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <rect x="5.1" y="5.1" width="13.8" height="13.8" rx="2.6" transform="rotate(45 12 12)" fill="#F05032" />
    <path d="M8.9 8.2v7.6" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
    <circle cx="8.9" cy="8.2" r="1.9" fill="#FFFFFF" />
    <circle cx="8.9" cy="15.8" r="1.9" fill="#FFFFFF" />
    <circle cx="15.1" cy="10.2" r="1.9" fill="#FFFFFF" />
    <path d="M8.9 11.2c0 1.6 6.2 0 6.2-1" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
);

export const ShellBrandIcon = ({
  shell,
  size = 15,
  className,
}: {
  shell: string;
  size?: number;
  className?: string;
}) => {
  switch (shell) {
    case "powershell":
      return <IconPowerShell size={size} className={className} />;
    case "cmd":
      return <IconCmd size={size} className={className} />;
    case "wsl":
      return <IconWsl size={size} className={className} />;
    case "git-bash":
      return <IconGitBash size={size} className={className} />;
    default:
      return <IconTerminal size={size} className={className} />;
  }
};

export const IconSparkles = ({ size = 16, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
    <path d="M19 3v3" />
    <path d="M17.5 4.5h3" />
    <path d="M5 18v3" />
    <path d="M3.5 19.5h3" />
  </svg>
);

export const IconCheckSquare = ({ size = 16, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="3" width="18" height="18" rx="3" />
    <polyline points="8.5 12.2 11 14.7 16 9.5" />
  </svg>
);

export const IconZap = ({ size = 16, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
  </svg>
);

export const IconPaperclip = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  </svg>
);

export const IconUpload = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="17 8 12 3 7 8" />
    <line x1="12" y1="3" x2="12" y2="15" />
  </svg>
);

export const IconDownload = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

export const IconExternalLink = ({ size = 13, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    <polyline points="15 3 21 3 21 9" />
    <line x1="10" y1="14" x2="21" y2="3" />
  </svg>
);

export const IconGithub = ({ size = 15, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className}>
    <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z" />
  </svg>
);

export const IconGitee = ({ size = 15, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 1024 1024" fill="currentColor" className={className}>
    <path d="M911.556 467.314 509.156 871.967c-6.129 6.185-16.2 6.239-22.394 0.12a15.87 15.87 0 0 1-3.433-5.237L273.29 269.792a15.787 15.787 0 0 1 9.007-20.276l271.000-99.552a15.787 15.787 0 0 1 20.262 9.264l0.024 0.062 0.023-0.01 102.474 278.304-143.479-49.936a15.787 15.787 0 0 0-20.25 9.44l0.043 0.114 102.352 278.53c2.96 8.05-0.805 16.99-8.65 20.494a15.87 15.87 0 0 1-6.44 1.433 15.857 15.857 0 0 1-13.837-8.144L115.61 224.492a15.787 15.787 0 0 1 6.888-21.239l0.056-0.028L475.352 15.79a15.787 15.787 0 0 1 21.244 6.926l0.01 0.022c0.366 0.744 0.677 1.504 0.934 2.277l0.043 0.14 0.118 0.387 413.883 413.863c6.187 6.128 6.24 16.2 0.121 22.394a15.87 15.87 0 0 1-0.149 0.116z" />
  </svg>
);

export const IconXSocial = ({ size = 14, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className}>
    <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
  </svg>
);

export const IconShieldAsk = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M12 2.5 4.5 5.7v5.5c0 4.8 3.2 8.9 7.5 10.3 4.3-1.4 7.5-5.5 7.5-10.3V5.7L12 2.5z" />
    <path d="M9.8 9.6a2.3 2.3 0 0 1 4.4.8c0 1.5-2.2 1.8-2.2 3.1" />
    <circle cx="12" cy="16.5" r="0.6" fill="currentColor" stroke="none" />
  </svg>
);

export const IconShieldSafe = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M12 2.5 4.5 5.7v5.5c0 4.8 3.2 8.9 7.5 10.3 4.3-1.4 7.5-5.5 7.5-10.3V5.7L12 2.5z" />
    <polyline points="8.8 12.2 11 14.4 15.6 9.8" />
  </svg>
);

export const IconShieldZap = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M12 2.5 4.5 5.7v5.5c0 4.8 3.2 8.9 7.5 10.3 4.3-1.4 7.5-5.5 7.5-10.3V5.7L12 2.5z" />
    <path d="M12.8 7.5 9.6 12.4h2.5l-.9 4.1 3.2-4.9h-2.5l.9-4.1z" fill="currentColor" stroke="none" />
  </svg>
);

export const IconEdit = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
  </svg>
);

export const IconPause = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <rect x="6" y="4" width="4" height="16" rx="1" />
    <rect x="14" y="4" width="4" height="16" rx="1" />
  </svg>
);

export const IconPlay = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polygon points="6 4 20 12 6 20 6 4" />
  </svg>
);

export const IconCopy = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <rect x="9" y="9" width="13" height="13" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);

export const IconReply = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="9 14 4 9 9 4" />
    <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
  </svg>
);

export const IconGitFork = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="7" cy="6" r="2.2" />
    <circle cx="17" cy="6" r="2.2" />
    <circle cx="12" cy="18" r="2.2" />
    <path d="M7 8.2v1.6a3 3 0 0 0 3 3h4a3 3 0 0 0 3-3V8.2" />
    <line x1="12" y1="12.8" x2="12" y2="15.8" />
  </svg>
);

export const IconChevronLeft = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="15 18 9 12 15 6" />
  </svg>
);

export const IconFilter = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="4" y1="6" x2="20" y2="6" />
    <line x1="7" y1="12" x2="17" y2="12" />
    <line x1="10" y1="18" x2="14" y2="18" />
  </svg>
);

export const IconCheckCircle = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="9" />
    <polyline points="8.5 12.2 10.8 14.5 15.8 9.5" />
  </svg>
);

export const IconClock = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="9" />
    <polyline points="12 7 12 12 15.5 14" />
  </svg>
);

export const IconAlertCircle = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="9" />
    <line x1="12" y1="8" x2="12" y2="12.5" />
    <circle cx="12" cy="16" r="0.7" fill="currentColor" stroke="none" />
  </svg>
);

export const IconSmile = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="9" />
    <path d="M8.5 14.5s1.4 2 3.5 2 3.5-2 3.5-2" />
    <line x1="9" y1="9.5" x2="9.01" y2="9.5" strokeWidth="2.2" />
    <line x1="15" y1="9.5" x2="15.01" y2="9.5" strokeWidth="2.2" />
  </svg>
);

export const IconListTree = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="9" y1="6" x2="20" y2="6" />
    <line x1="9" y1="12" x2="20" y2="12" />
    <line x1="9" y1="18" x2="20" y2="18" />
    <circle cx="5" cy="6" r="1" fill="currentColor" stroke="none" />
    <circle cx="5" cy="12" r="1" fill="currentColor" stroke="none" />
    <circle cx="5" cy="18" r="1" fill="currentColor" stroke="none" />
  </svg>
);

export const IconPulse = ({ size = 15, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="22 12 18 12 15 20 9 4 6 12 2 12" />
  </svg>
);

export const IconEye = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z" />
    <circle cx="12" cy="12" r="2.7" />
  </svg>
);

export const IconPin = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M12 17v5" />
    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
  </svg>
);

export const IconRotateCcw = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="1 4 1 10 7 10" />
    <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
  </svg>
);

export const IconCrosshair = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="7" />
    <line x1="12" y1="2" x2="12" y2="5" />
    <line x1="12" y1="19" x2="12" y2="22" />
    <line x1="2" y1="12" x2="5" y2="12" />
    <line x1="19" y1="12" x2="22" y2="12" />
  </svg>
);

export const IconXCircle = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="9" />
    <line x1="15" y1="9" x2="9" y2="15" />
    <line x1="9" y1="9" x2="15" y2="15" />
  </svg>
);

export const IconArrowRight = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="5" y1="12" x2="19" y2="12" />
    <polyline points="12 5 19 12 12 19" />
  </svg>
);

export const IconBellOff = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    <path d="M18.63 13A17.89 17.89 0 0 1 18 8" />
    <path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14" />
    <path d="M18 8a6 6 0 0 0-9.33-5" />
    <line x1="1" y1="1" x2="23" y2="23" />
  </svg>
);

export const IconThoughtNode = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.65} className={className}>
    <circle cx="8.5" cy="8.5" r="3" />
    <circle cx="15.5" cy="8.5" r="3" />
    <circle cx="8.5" cy="15.5" r="3" />
    <circle cx="15.5" cy="15.5" r="3" />
  </svg>
);

export const IconToolSpark = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.65} className={className}>
    <path d="M12 3.5l1.6 4.9L18.5 10l-4.9 1.6L12 16.5l-1.6-4.9L5.5 10l4.9-1.6L12 3.5z" />
    <circle cx="18.5" cy="17.5" r="1.1" fill="currentColor" stroke="none" />
  </svg>
);

export const IconDeliverFile = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.65} className={className}>
    <path d="M14 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2.5 14 8 19.5 8" />
    <polyline points="9.5 14.5 11.2 16.2 14.8 12.6" />
  </svg>
);

export const IconTimeline = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.7} className={className}>
    <circle cx="7" cy="5.5" r="2.2" />
    <circle cx="7" cy="18.5" r="2.2" />
    <circle cx="17" cy="12" r="2.2" />
    <line x1="7" y1="7.7" x2="7" y2="16.3" />
    <path d="M9 6.6C13.2 7.4 14.8 9.2 15.8 10.4" />
    <path d="M15.8 13.6C14.8 14.8 13.2 16.6 9 17.4" />
  </svg>
);

export const IconUser = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.8} className={className}>
    <circle cx="12" cy="8.5" r="3.2" />
    <path d="M5.5 19.5a6.5 6.5 0 0 1 13 0" />
  </svg>
);

export const IconMinus = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

export const IconUndo = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polyline points="9 14 4 9 9 4" />
    <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
  </svg>
);

export const IconFolderTree = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="4" y1="6" x2="20" y2="6" />
    <line x1="9" y1="12" x2="20" y2="12" />
    <line x1="9" y1="18" x2="20" y2="18" />
    <path d="M5 6v12h3" />
    <line x1="5" y1="12" x2="8" y2="12" />
  </svg>
);

export const IconGitGraph = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="6" cy="6" r="2.2" />
    <circle cx="6" cy="18" r="2.2" />
    <circle cx="18" cy="9" r="2.2" />
    <line x1="6" y1="8.2" x2="6" y2="15.8" />
    <path d="M18 11.2v1.3a3.5 3.5 0 0 1-3.5 3.5H8.2" />
  </svg>
);

export const IconSliders = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="4" y1="7" x2="10" y2="7" />
    <line x1="14" y1="7" x2="20" y2="7" />
    <circle cx="12" cy="7" r="2" />
    <line x1="4" y1="17" x2="14" y2="17" />
    <line x1="18" y1="17" x2="20" y2="17" />
    <circle cx="16" cy="17" r="2" />
  </svg>
);

export const IconColumns = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <line x1="12" y1="4" x2="12" y2="20" />
  </svg>
);

export const IconWrapText = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <line x1="3" y1="6" x2="21" y2="6" />
    <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
    <polyline points="16 16 14 18 16 20" />
    <line x1="3" y1="18" x2="9" y2="18" />
  </svg>
);

export const IconLock = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <rect x="4" y="11" width="16" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
  </svg>
);

export const IconUnlock = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <rect x="4" y="11" width="16" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 7.6-1.7" />
  </svg>
);

export const IconEyeOff = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-6.5 0-10-7-10-7a19.7 19.7 0 0 1 5.06-5.94" />
    <path d="M9.9 4.24A10.9 10.9 0 0 1 12 4c6.5 0 10 8 10 8a19.8 19.8 0 0 1-2.16 3.19" />
    <line x1="2" y1="2" x2="22" y2="22" />
  </svg>
);

export const IconShield = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z" />
  </svg>
);

export const IconBook = ({ size = 16, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5v-13A2.5 2.5 0 0 1 6.5 3z" />
    <path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20" />
    <line x1="8" y1="7.5" x2="15" y2="7.5" />
  </svg>
);

export const IconBookmark = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M6 4h12v17l-6-4-6 4z" />
  </svg>
);

export const IconGlobe = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="9" />
    <ellipse cx="12" cy="12" rx="4" ry="9" />
    <line x1="3.5" y1="9" x2="20.5" y2="9" />
    <line x1="3.5" y1="15" x2="20.5" y2="15" />
  </svg>
);

export const IconKey = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <circle cx="8" cy="15" r="4" />
    <path d="M10.8 12.2L20 3" />
    <path d="M16 7l2 2" />
    <path d="M18.5 4.5l2 2" />
  </svg>
);

export const IconCookie = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M20 12a8 8 0 1 1-8-8 3 3 0 0 0 3 3 3 3 0 0 0 3 3 3 3 0 0 0 2 2z" />
    <circle cx="9.5" cy="10.5" r="0.8" fill="currentColor" stroke="none" />
    <circle cx="13.5" cy="14.5" r="0.8" fill="currentColor" stroke="none" />
    <circle cx="9" cy="15" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

export const IconPuzzle = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M19 10h-2V7a1 1 0 0 0-1-1h-3V4.5a2 2 0 1 0-4 0V6H6a1 1 0 0 0-1 1v3h1.5a2 2 0 1 1 0 4H5v3a1 1 0 0 0 1 1h3v-1.5a2 2 0 1 1 4 0V18h3a1 1 0 0 0 1-1v-3h2a2 2 0 1 0 0-4z" />
  </svg>
);

export const IconImport = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <path d="M12 3v12" />
    <polyline points="7 10 12 15 17 10" />
    <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
  </svg>
);

export const IconCalendar = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="5" width="18" height="16" rx="2" />
    <line x1="3" y1="10" x2="21" y2="10" />
    <line x1="8" y1="3" x2="8" y2="7" />
    <line x1="16" y1="3" x2="16" y2="7" />
  </svg>
);

export const IconLayers = ({ size = 14, className }: IconProps) => (
  <svg {...base(size)} className={className}>
    <polygon points="12 2 2 7 12 12 22 7 12 2" />
    <polyline points="2 12 12 17 22 12" />
    <polyline points="2 17 12 22 22 17" />
  </svg>
);
