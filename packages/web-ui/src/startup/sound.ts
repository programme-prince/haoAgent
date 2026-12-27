/**
 * Pure local WebAudio chime synthesis for the startup screen.
 * Silently degrades when WebAudio is unavailable or autoplay-suspended.
 */

type ChimeKind = "start" | "ready";

function getAudioContextCtor(): (new () => AudioContext) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

export async function playStartupChime(kind: ChimeKind): Promise<void> {
  const Ctor = getAudioContextCtor();
  if (!Ctor) return;
  let ctx: AudioContext | null = null;
  try {
    ctx = new Ctor();
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        // Autoplay policy blocked resume; degrade silently.
      }
      if ((ctx.state as AudioContextState) !== "running") {
        void ctx.close().catch(() => {});
        return;
      }
    }

    const now = ctx.currentTime;
    const notes = kind === "start" ? [392.0, 523.25] : [523.25, 659.25, 783.99];
    const spacing = kind === "start" ? 0.08 : 0.065;
    const duration = kind === "start" ? 0.24 : 0.32;

    notes.forEach((freq, idx) => {
      if (!ctx) return;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * spacing);

      const startAt = now + idx * spacing;
      gain.gain.setValueAtTime(0.0001, startAt);
      gain.gain.exponentialRampToValueAtTime(0.032, startAt + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(startAt);
      osc.stop(startAt + duration + 0.02);
    });

    const closeAfterMs = Math.ceil((notes.length * spacing + duration + 0.08) * 1000);
    const activeCtx = ctx;
    window.setTimeout(() => {
      void activeCtx.close().catch(() => {});
    }, closeAfterMs);
  } catch {
    if (ctx) {
      void ctx.close().catch(() => {});
    }
  }
}
