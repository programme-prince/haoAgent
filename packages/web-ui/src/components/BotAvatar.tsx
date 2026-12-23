import React, { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconGroup, IconUpload } from "../icons.js";

const animalDesigns = {
  cat: {
    bg: "#FFF3E0",
    art: (
      <>
        {/* Ears */}
        <path d="M7.5 13.5 6.5 5.8l6 3.5Z" fill="#F59E0B" />
        <path d="M24.5 13.5 25.5 5.8l-6 3.5Z" fill="#F59E0B" />
        <path d="M8.4 11.7 7.8 7.6l3.4 2.1Z" fill="#FDBA74" />
        <path d="M23.6 11.7 24.2 7.6l-3.4 2.1Z" fill="#FDBA74" />
        {/* Head */}
        <ellipse cx="16" cy="17.5" rx="10.2" ry="9" fill="#FB923C" />
        {/* Forehead stripes */}
        <path d="M16 9.2v2.4M13.5 9.8l.5 2M18.5 9.8l-.5 2" stroke="#C2410C" strokeWidth="1.2" strokeLinecap="round" />
        {/* White muzzle */}
        <ellipse cx="16" cy="20.4" rx="5.6" ry="3.8" fill="#FFF7ED" />
        {/* Eyes */}
        <circle cx="12.2" cy="16.2" r="1.45" fill="#1F2937" />
        <circle cx="19.8" cy="16.2" r="1.45" fill="#1F2937" />
        <circle cx="12.7" cy="15.7" r="0.45" fill="#FFFFFF" />
        <circle cx="20.3" cy="15.7" r="0.45" fill="#FFFFFF" />
        {/* Cheeks */}
        <ellipse cx="9.6" cy="18.7" rx="1.4" ry="0.85" fill="#FDA4AF" opacity="0.8" />
        <ellipse cx="22.4" cy="18.7" rx="1.4" ry="0.85" fill="#FDA4AF" opacity="0.8" />
        {/* Nose & mouth */}
        <polygon points="16,19.7 14.8,18.4 17.2,18.4" fill="#F43F5E" />
        <path d="M16 19.7c0 1.2-1.1 1.7-2 1.2M16 19.7c0 1.2 1.1 1.7 2 1.2" stroke="#7C2D12" strokeWidth="1.1" strokeLinecap="round" fill="none" />
        {/* Whiskers */}
        <path d="M6.8 18.2l2.6.3M6.8 20.1l2.6-.3M25.2 18.2l-2.6.3M25.2 20.1l-2.6-.3" stroke="#C2410C" strokeWidth="0.9" strokeLinecap="round" opacity="0.7" />
      </>
    ),
  },
  shiba: {
    bg: "#FEF3C7",
    art: (
      <>
        {/* Ears */}
        <path d="M7.2 14.5 6.8 6.2l6.4 3.4Z" fill="#D97706" />
        <path d="M24.8 14.5 25.2 6.2l-6.4 3.4Z" fill="#D97706" />
        <path d="M8.3 12.6 8.1 7.9l3.5 1.9Z" fill="#FDE68A" />
        <path d="M23.7 12.6 23.9 7.9l-3.5 1.9Z" fill="#FDE68A" />
        {/* Head */}
        <ellipse cx="16" cy="17.8" rx="10.4" ry="8.8" fill="#F59E0B" />
        {/* Cream lower face */}
        <path d="M7.3 18.2c0-2.5 2.7-3.4 4.5-2 1.1.8 2.6.8 4.2.8s3.1 0 4.2-.8c1.8-1.4 4.5-.5 4.5 2 0 4.8-3.8 8.3-8.7 8.3s-8.7-3.5-8.7-8.3Z" fill="#FFFBEB" />
        {/* Eyebrow dots */}
        <ellipse cx="12.5" cy="13.8" rx="1.15" ry="0.7" fill="#FEF3C7" />
        <ellipse cx="19.5" cy="13.8" rx="1.15" ry="0.7" fill="#FEF3C7" />
        {/* Eyes */}
        <circle cx="12.1" cy="16.7" r="1.4" fill="#1F2937" />
        <circle cx="19.9" cy="16.7" r="1.4" fill="#1F2937" />
        <circle cx="12.5" cy="16.2" r="0.45" fill="#FFFFFF" />
        <circle cx="20.3" cy="16.2" r="0.45" fill="#FFFFFF" />
        {/* Cheeks */}
        <ellipse cx="9.6" cy="19.4" rx="1.4" ry="0.8" fill="#FCA5A5" opacity="0.7" />
        <ellipse cx="22.4" cy="19.4" rx="1.4" ry="0.8" fill="#FCA5A5" opacity="0.7" />
        {/* Nose & smile */}
        <ellipse cx="16" cy="19.1" rx="1.7" ry="1.15" fill="#1F2937" />
        <path d="M16 20.2v1.2M13.8 21.4c.7.9 1.6 1 2.2 0 .6 1 1.5.9 2.2 0" stroke="#78350F" strokeWidth="1.1" strokeLinecap="round" fill="none" />
      </>
    ),
  },
  panda: {
    bg: "#ECFDF5",
    art: (
      <>
        {/* Ears */}
        <circle cx="8.6" cy="9.5" r="3.6" fill="#1F2937" />
        <circle cx="23.4" cy="9.5" r="3.6" fill="#1F2937" />
        {/* Head */}
        <ellipse cx="16" cy="17.5" rx="10.4" ry="9.1" fill="#FFFFFF" stroke="#E5E7EB" strokeWidth="0.9" />
        {/* Eye patches */}
        <ellipse cx="11.6" cy="16.8" rx="3.1" ry="2.5" transform="rotate(-18 11.6 16.8)" fill="#1F2937" />
        <ellipse cx="20.4" cy="16.8" rx="3.1" ry="2.5" transform="rotate(18 20.4 16.8)" fill="#1F2937" />
        {/* Eyes */}
        <circle cx="11.9" cy="16.6" r="1.15" fill="#FFFFFF" />
        <circle cx="20.1" cy="16.6" r="1.15" fill="#FFFFFF" />
        <circle cx="12.1" cy="16.7" r="0.65" fill="#111827" />
        <circle cx="19.9" cy="16.7" r="0.65" fill="#111827" />
        {/* Cheeks */}
        <ellipse cx="9.2" cy="20.1" rx="1.4" ry="0.8" fill="#FDA4AF" opacity="0.75" />
        <ellipse cx="22.8" cy="20.1" rx="1.4" ry="0.8" fill="#FDA4AF" opacity="0.75" />
        {/* Nose & mouth */}
        <ellipse cx="16" cy="19.7" rx="1.6" ry="1.05" fill="#1F2937" />
        <path d="M16 20.7c0 1.1-1 1.6-1.9 1.1M16 20.7c0 1.1 1 1.6 1.9 1.1" stroke="#374151" strokeWidth="1.1" strokeLinecap="round" fill="none" />
      </>
    ),
  },
  fox: {
    bg: "#FFEDD5",
    art: (
      <>
        {/* Big pointy ears */}
        <path d="M6.8 14.8 5.8 5.2l7.2 4.2Z" fill="#EA580C" />
        <path d="M25.2 14.8 26.2 5.2l-7.2 4.2Z" fill="#EA580C" />
        <path d="M8.1 12.6 7.5 7.4l4 2.4Z" fill="#FFEDD5" />
        <path d="M23.9 12.6 24.5 7.4l-4 2.4Z" fill="#FFEDD5" />
        {/* Head */}
        <path d="M5.8 16.5c0-4.8 4.4-7.8 10.2-7.8s10.2 3 10.2 7.8c0 4.5-4.8 9.2-10.2 9.2s-10.2-4.7-10.2-9.2Z" fill="#F97316" />
        {/* White cheeks */}
        <path d="M6.3 17.5c2.2-1.4 5.5-.8 7.5 2.1L16 25.7c-4.9-.2-8.7-4-9.7-8.2Z" fill="#FFF7ED" />
        <path d="M25.7 17.5c-2.2-1.4-5.5-.8-7.5 2.1L16 25.7c4.9-.2 8.7-4 9.7-8.2Z" fill="#FFF7ED" />
        {/* Eyes */}
        <circle cx="11.9" cy="16.5" r="1.4" fill="#1F2937" />
        <circle cx="20.1" cy="16.5" r="1.4" fill="#1F2937" />
        <circle cx="12.3" cy="16" r="0.45" fill="#FFFFFF" />
        <circle cx="20.5" cy="16" r="0.45" fill="#FFFFFF" />
        {/* Nose & smile */}
        <circle cx="16" cy="21" r="1.45" fill="#1F2937" />
        <path d="M14.4 22.8c.9.7 2.3.7 3.2 0" stroke="#9A3412" strokeWidth="1.05" strokeLinecap="round" fill="none" />
      </>
    ),
  },
  bear: {
    bg: "#F5EFE6",
    art: (
      <>
        {/* Round ears */}
        <circle cx="8.6" cy="9.6" r="3.6" fill="#92400E" />
        <circle cx="23.4" cy="9.6" r="3.6" fill="#92400E" />
        <circle cx="8.6" cy="9.6" r="1.9" fill="#D97706" opacity="0.65" />
        <circle cx="23.4" cy="9.6" r="1.9" fill="#D97706" opacity="0.65" />
        {/* Head */}
        <ellipse cx="16" cy="17.6" rx="10.2" ry="9" fill="#B45309" />
        {/* Muzzle */}
        <ellipse cx="16" cy="20.4" rx="4.9" ry="3.7" fill="#FDE68A" />
        {/* Eyes */}
        <circle cx="11.8" cy="15.8" r="1.4" fill="#1F2937" />
        <circle cx="20.2" cy="15.8" r="1.4" fill="#1F2937" />
        <circle cx="12.2" cy="15.3" r="0.45" fill="#FFFFFF" />
        <circle cx="20.6" cy="15.3" r="0.45" fill="#FFFFFF" />
        {/* Cheeks */}
        <ellipse cx="9.2" cy="18.6" rx="1.4" ry="0.8" fill="#FDA4AF" opacity="0.65" />
        <ellipse cx="22.8" cy="18.6" rx="1.4" ry="0.8" fill="#FDA4AF" opacity="0.65" />
        {/* Nose & smile */}
        <ellipse cx="16" cy="19.1" rx="1.8" ry="1.2" fill="#451A03" />
        <path d="M16 20.3v1.1M14 21.6c.7.8 1.4.8 2 0 .6.8 1.3.8 2 0" stroke="#451A03" strokeWidth="1.1" strokeLinecap="round" fill="none" />
      </>
    ),
  },
  bunny: {
    bg: "#FCE7F3",
    art: (
      <>
        {/* Tall bunny ears */}
        <ellipse cx="11.6" cy="9.4" rx="2.7" ry="6.2" transform="rotate(-8 11.6 9.4)" fill="#FFFFFF" stroke="#FBCFE8" strokeWidth="0.9" />
        <ellipse cx="20.4" cy="9.4" rx="2.7" ry="6.2" transform="rotate(8 20.4 9.4)" fill="#FFFFFF" stroke="#FBCFE8" strokeWidth="0.9" />
        <ellipse cx="11.7" cy="9.5" rx="1.35" ry="4.2" transform="rotate(-8 11.7 9.5)" fill="#F9A8D4" />
        <ellipse cx="20.3" cy="9.5" rx="1.35" ry="4.2" transform="rotate(8 20.3 9.5)" fill="#F9A8D4" />
        {/* Head */}
        <ellipse cx="16" cy="19.2" rx="9.5" ry="7.9" fill="#FFFFFF" stroke="#FBCFE8" strokeWidth="0.9" />
        {/* Eyes */}
        <circle cx="12.3" cy="18.2" r="1.4" fill="#374151" />
        <circle cx="19.7" cy="18.2" r="1.4" fill="#374151" />
        <circle cx="12.7" cy="17.7" r="0.45" fill="#FFFFFF" />
        <circle cx="20.1" cy="17.7" r="0.45" fill="#FFFFFF" />
        {/* Cheeks */}
        <ellipse cx="9.6" cy="20.5" rx="1.6" ry="0.9" fill="#F9A8D4" opacity="0.85" />
        <ellipse cx="22.4" cy="20.5" rx="1.6" ry="0.9" fill="#F9A8D4" opacity="0.85" />
        {/* Pink nose & mouth */}
        <polygon points="16,21.2 14.9,20 17.1,20" fill="#EC4899" />
        <path d="M16 21.2c0 1.1-1 1.5-1.8 1M16 21.2c0 1.1 1 1.5 1.8 1" stroke="#9D174D" strokeWidth="1" strokeLinecap="round" fill="none" />
      </>
    ),
  },
  owl: {
    bg: "#EDE9FE",
    art: (
      <>
        {/* Ear tufts */}
        <path d="M7.8 12.2 6.8 6.5l5.4 2.8Z" fill="#6D28D9" />
        <path d="M24.2 12.2 25.2 6.5l-5.4 2.8Z" fill="#6D28D9" />
        {/* Body/head */}
        <ellipse cx="16" cy="17.5" rx="10" ry="9.2" fill="#7C3AED" />
        {/* Belly feather patch */}
        <ellipse cx="16" cy="23.2" rx="6.2" ry="3.2" fill="#DDD6FE" />
        {/* Big eye discs */}
        <circle cx="11.8" cy="15.8" r="4.1" fill="#FFFFFF" />
        <circle cx="20.2" cy="15.8" r="4.1" fill="#FFFFFF" />
        {/* Pupils */}
        <circle cx="12.1" cy="15.8" r="2.1" fill="#1F2937" />
        <circle cx="19.9" cy="15.8" r="2.1" fill="#1F2937" />
        <circle cx="12.7" cy="15.1" r="0.65" fill="#FFFFFF" />
        <circle cx="20.5" cy="15.1" r="0.65" fill="#FFFFFF" />
        {/* Beak */}
        <polygon points="16,21.5 14.1,18.4 17.9,18.4" fill="#F59E0B" />
      </>
    ),
  },
  penguin: {
    bg: "#E0F2FE",
    art: (
      <>
        {/* Head */}
        <ellipse cx="16" cy="17.2" rx="10" ry="9.5" fill="#1E3A5F" />
        {/* Heart-shaped white face */}
        <path d="M16 12.8c-1.8-2-6.5-1.5-6.8 3.2-.2 4.6 2.8 8.8 6.8 8.8s7-4.2 6.8-8.8c-.3-4.7-5-5.2-6.8-3.2Z" fill="#FFFFFF" />
        {/* Eyes */}
        <circle cx="12.2" cy="16.4" r="1.45" fill="#111827" />
        <circle cx="19.8" cy="16.4" r="1.45" fill="#111827" />
        <circle cx="12.6" cy="15.9" r="0.45" fill="#FFFFFF" />
        <circle cx="20.2" cy="15.9" r="0.45" fill="#FFFFFF" />
        {/* Cheeks */}
        <ellipse cx="9.8" cy="18.8" rx="1.4" ry="0.85" fill="#FDA4AF" opacity="0.8" />
        <ellipse cx="22.2" cy="18.8" rx="1.4" ry="0.85" fill="#FDA4AF" opacity="0.8" />
        {/* Orange beak */}
        <path d="M13.5 18.8c1.4-.9 3.6-.9 5 0-.8 1.8-1.7 2.5-2.5 2.5s-1.7-.7-2.5-2.5Z" fill="#F97316" />
      </>
    ),
  },
  koala: {
    bg: "#F1F5F9",
    art: (
      <>
        {/* Fluffy big ears */}
        <circle cx="7.4" cy="13.2" r="4.6" fill="#94A3B8" />
        <circle cx="24.6" cy="13.2" r="4.6" fill="#94A3B8" />
        <circle cx="7.6" cy="13.4" r="2.7" fill="#E2E8F0" />
        <circle cx="24.4" cy="13.4" r="2.7" fill="#E2E8F0" />
        {/* Head */}
        <ellipse cx="16" cy="17.6" rx="9.2" ry="8.8" fill="#94A3B8" />
        {/* Eyes */}
        <circle cx="11.6" cy="16.6" r="1.35" fill="#1E293B" />
        <circle cx="20.4" cy="16.6" r="1.35" fill="#1E293B" />
        <circle cx="12" cy="16.1" r="0.42" fill="#FFFFFF" />
        <circle cx="20.8" cy="16.1" r="0.42" fill="#FFFFFF" />
        {/* Cheeks */}
        <ellipse cx="9.8" cy="19.4" rx="1.3" ry="0.8" fill="#FDA4AF" opacity="0.7" />
        <ellipse cx="22.2" cy="19.4" rx="1.3" ry="0.8" fill="#FDA4AF" opacity="0.7" />
        {/* Big oval koala nose */}
        <ellipse cx="16" cy="18.5" rx="2.1" ry="2.8" fill="#334155" />
        <ellipse cx="15.4" cy="17.5" rx="0.55" ry="0.8" fill="#64748B" />
        {/* Gentle smile */}
        <path d="M14.2 22.3c1 .8 2.6.8 3.6 0" stroke="#334155" strokeWidth="1.1" strokeLinecap="round" fill="none" />
      </>
    ),
  },
  frog: {
    bg: "#DCFCE7",
    art: (
      <>
        {/* Top eyes bumps */}
        <circle cx="10.2" cy="10.6" r="3.9" fill="#4ADE80" />
        <circle cx="21.8" cy="10.6" r="3.9" fill="#4ADE80" />
        <circle cx="10.2" cy="10.6" r="2.4" fill="#FFFFFF" />
        <circle cx="21.8" cy="10.6" r="2.4" fill="#FFFFFF" />
        <circle cx="10.5" cy="10.6" r="1.35" fill="#14532D" />
        <circle cx="21.5" cy="10.6" r="1.35" fill="#14532D" />
        <circle cx="10.9" cy="10.1" r="0.45" fill="#FFFFFF" />
        <circle cx="21.9" cy="10.1" r="0.45" fill="#FFFFFF" />
        {/* Wide head */}
        <ellipse cx="16" cy="18.4" rx="10.8" ry="7.8" fill="#4ADE80" />
        {/* Lighter belly chin */}
        <ellipse cx="16" cy="21.4" rx="7.2" ry="3.8" fill="#BBF7D0" />
        {/* Cheeks */}
        <ellipse cx="8.6" cy="18.6" rx="1.6" ry="0.95" fill="#FB7185" opacity="0.65" />
        <ellipse cx="23.4" cy="18.6" rx="1.6" ry="0.95" fill="#FB7185" opacity="0.65" />
        {/* Happy wide smile */}
        <path d="M11.6 18.8c1.4 2.4 7.4 2.4 8.8 0" stroke="#166534" strokeWidth="1.3" strokeLinecap="round" fill="none" />
      </>
    ),
  },
} as const;

export type AvatarId = keyof typeof animalDesigns;

const legacyMap: Record<string, AvatarId> = {
  relay: "cat",
  compass: "fox",
  bloom: "bunny",
  orbit: "owl",
  beacon: "shiba",
  prism: "penguin",
  "🧭": "fox",
  "🎨": "bunny",
  "⚙️": "cat",
};

export function isCustomAvatarUrl(value?: string): boolean {
  if (!value) return false;
  return value.startsWith("data:image/") || value.startsWith("http://") || value.startsWith("https://");
}

function resolveAnimalId(value?: string): AvatarId {
  if (value && Object.hasOwn(animalDesigns, value)) return value as AvatarId;
  if (value && legacyMap[value]) return legacyMap[value];
  return "cat";
}

export function BotAvatar({
  value,
  size = "md",
}: {
  value?: string;
  size?: "xs" | "sm" | "md" | "lg";
}) {
  if (isCustomAvatarUrl(value)) {
    return (
      <span className={`avatar bot-avatar custom-img ${size}`} aria-hidden="true">
        <img src={value} alt="" draggable={false} />
      </span>
    );
  }
  const design = animalDesigns[resolveAnimalId(value)];
  return (
    <span
      className={`avatar bot-avatar ${size}`}
      style={{ background: design.bg }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 32 32" fill="none">
        {design.art}
      </svg>
    </span>
  );
}

export interface GroupAvatarMember {
  id?: string;
  avatar?: string;
  name?: string;
}

function splitGroupAvatarRows<T>(items: T[]): { cols: number; rows: T[][] } {
  const count = items.length;
  if (count <= 2) return { cols: Math.max(count, 1), rows: [items] };
  if (count === 3) return { cols: 2, rows: [items.slice(0, 1), items.slice(1, 3)] };
  if (count === 4) return { cols: 2, rows: [items.slice(0, 2), items.slice(2, 4)] };
  const topCount = count % 3 === 0 ? 3 : count % 3;
  const rows: T[][] = [items.slice(0, topCount)];
  for (let i = topCount; i < count; i += 3) {
    rows.push(items.slice(i, i + 3));
  }
  return { cols: 3, rows };
}

export function GroupAvatar({
  members,
  size = "md",
}: {
  members: GroupAvatarMember[];
  size?: "xs" | "sm" | "md" | "lg";
}) {
  const maxTiles = size === "xs" ? 4 : 9;
  const visible = members.slice(0, maxTiles);

  if (visible.length === 0) {
    const iconSize = size === "lg" ? 24 : size === "sm" ? 13 : size === "xs" ? 11 : 15;
    return (
      <span className={`avatar group group-avatar-empty ${size}`} aria-hidden="true">
        <IconGroup size={iconSize} />
      </span>
    );
  }

  if (visible.length === 1) {
    return <BotAvatar value={visible[0].avatar} size={size} />;
  }

  const { cols, rows } = splitGroupAvatarRows(visible);

  return (
    <span
      className={`avatar group-avatar ${size} cols-${cols}`}
      style={{ "--ga-cols": cols } as React.CSSProperties}
      aria-hidden="true"
    >
      {rows.map((row, rowIdx) => (
        <span className="group-avatar-row" key={rowIdx}>
          {row.map((member, tileIdx) => {
            const key = member.id ? `${member.id}-${rowIdx}-${tileIdx}` : `${rowIdx}-${tileIdx}`;
            if (isCustomAvatarUrl(member.avatar)) {
              return (
                <span className="group-avatar-tile custom-img" key={key}>
                  <img src={member.avatar} alt="" draggable={false} />
                </span>
              );
            }
            const design = animalDesigns[resolveAnimalId(member.avatar)];
            return (
              <span
                className="group-avatar-tile"
                key={key}
                style={{ background: design.bg }}
              >
                <svg viewBox="0 0 32 32" fill="none">
                  {design.art}
                </svg>
              </span>
            );
          })}
        </span>
      ))}
    </span>
  );
}

async function compressAvatarFile(file: File, readErrorMsg: string): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(readErrorMsg));
    reader.readAsDataURL(file);
  });

  if (file.type === "image/svg+xml") {
    return dataUrl;
  }

  return await new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const targetSize = 160;
      const canvas = document.createElement("canvas");
      canvas.width = targetSize;
      canvas.height = targetSize;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(dataUrl);
        return;
      }
      const side = Math.min(img.width, img.height);
      const sx = (img.width - side) / 2;
      const sy = (img.height - side) / 2;
      ctx.drawImage(img, sx, sy, side, side, 0, 0, targetSize, targetSize);
      const out = canvas.toDataURL("image/webp", 0.88);
      resolve(out.startsWith("data:image/webp") ? out : canvas.toDataURL("image/png"));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

export function AvatarPicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation("misc");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploadError, setUploadError] = useState("");
  const isCustom = isCustomAvatarUrl(value);
  const selectedAnimal = isCustom ? null : resolveAnimalId(value);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setUploadError(t("botAvatar.invalidImageType"));
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setUploadError(t("botAvatar.imageTooLarge"));
      return;
    }
    setUploadError("");
    try {
      const compressed = await compressAvatarFile(file, t("botAvatar.readImageFailed"));
      onChange(compressed);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : t("botAvatar.processFailed"));
    }
  };

  return (
    <fieldset className="avatar-picker">
      <div className="avatar-picker-head">
        <legend>{t("botAvatar.legend")}</legend>
        <button
          type="button"
          className="avatar-upload-link"
          onClick={() => fileInputRef.current?.click()}
        >
          <IconUpload size={12} /> {isCustom ? t("botAvatar.replaceCustom") : t("botAvatar.uploadCustom")}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
          style={{ display: "none" }}
          onChange={(e) => void handleFileChange(e)}
        />
      </div>

      {isCustom && (
        <div className="avatar-custom-preview">
          <BotAvatar value={value} size="lg" />
          <div className="avatar-custom-meta">
            <strong>{t("botAvatar.customActiveTitle")}</strong>
            <span>{t("botAvatar.customActiveHint")}</span>
          </div>
        </div>
      )}

      {uploadError && <div className="avatar-upload-error">{uploadError}</div>}

      <div className="avatar-options">
        {(Object.keys(animalDesigns) as AvatarId[]).map((id) => (
          <label className="avatar-choice" key={id}>
            <input
              type="radio"
              name="bot-avatar"
              value={id}
              checked={selectedAnimal === id}
              onChange={() => {
                setUploadError("");
                onChange(id);
              }}
            />
            <BotAvatar value={id} />
            <span>{t(`botAvatar.animals.${id}`)}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
