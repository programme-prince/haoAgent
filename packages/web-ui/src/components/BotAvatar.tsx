const designs = {
  relay: { label: "接力", color: "#52667b", bg: "#e7eef5", art: <><rect x="10" y="10" width="12" height="12" rx="4"/><path d="M16 10V6m0 20v-4M6 16h4m12 0h4"/><circle cx="16" cy="5" r="1.4"/><circle cx="16" cy="16" r="2"/></> },
  compass: { label: "罗盘", color: "#426f68", bg: "#e3efea", art: <><circle cx="16" cy="16" r="10"/><path d="m20.5 11-2.4 7.1-6.6 2.9 2.4-7.1Z" fill="currentColor" strokeLinejoin="round"/></> },
  bloom: { label: "花瓣", color: "#986079", bg: "#f5e7ee", art: <><path d="M16 16c-10-2-10-10-5-10 3 0 5 5 5 10Zm0 0c2-10 10-10 10-5 0 3-5 5-10 5Zm0 0c10 2 10 10 5 10-3 0-5-5-5-10Zm0 0c-2 10-10 10-10 5 0-3 5-5 10-5Z" fill="currentColor"/></> },
  orbit: { label: "轨道", color: "#6d5b98", bg: "#eee9f7", art: <><ellipse cx="16" cy="16" rx="12" ry="5.3" transform="rotate(-35 16 16)"/><circle cx="16" cy="16" r="3.5" fill="currentColor"/><circle cx="24" cy="9" r="1.8" fill="currentColor"/></> },
  beacon: { label: "灯塔", color: "#895f37", bg: "#f4ecde", art: <><path d="M13 14h6l2 11H11Zm0 5h6M9 25h14M16 7v3m-8 1 3 2m13-2-3 2"/><path d="m13 14 1-4h4l1 4" fill="currentColor"/></> },
  prism: { label: "棱镜", color: "#3d6f8a", bg: "#e1eff5", art: <><path d="m16 5 10 6v10l-10 6-10-6V11Z"/><path d="m6 11 10 6 10-6M16 17v10M11 8l10 6v5"/></> },
} as const;

type AvatarId = keyof typeof designs;
const legacy: Record<string, AvatarId> = { "🧭": "compass", "🎨": "bloom", "⚙️": "relay" };
const getId = (value?: string): AvatarId => value && Object.hasOwn(designs, value)
  ? value as AvatarId : (value && legacy[value]) || "relay";

export function BotAvatar({ value, size = "md" }: { value?: string; size?: "xs" | "sm" | "md" | "lg" }) {
  const design = designs[getId(value)];
  return <span className={`avatar bot-avatar ${size}`} style={{ color: design.color, background: design.bg }} aria-hidden="true">
    <svg viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {design.art}
    </svg>
  </span>;
}

export function AvatarPicker({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <fieldset className="avatar-picker">
    <legend>Bot 头像</legend>
    <div className="avatar-options">
      {(Object.keys(designs) as AvatarId[]).map((id) => <label className="avatar-choice" key={id}>
        <input type="radio" name="bot-avatar" value={id} checked={getId(value) === id} onChange={() => onChange(id)} />
        <BotAvatar value={id} />
        <span>{designs[id].label}</span>
      </label>)}
    </div>
  </fieldset>;
}
