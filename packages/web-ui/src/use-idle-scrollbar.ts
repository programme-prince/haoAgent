import { useCallback, type RefObject } from "react";

export function useIdleScrollbar(scrollRef?: RefObject<HTMLDivElement | null>) {
  return useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    if (scrollRef) scrollRef.current = element;
    let timer: number | undefined;
    const activity = () => {
      if (timer === undefined) element.dataset.scrollActive = "";
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        delete element.dataset.scrollActive;
        timer = undefined;
      }, 2000);
    };
    const events = ["pointermove", "pointerdown", "wheel", "scroll"];
    for (const event of events) element.addEventListener(event, activity, { passive: true });
    return () => {
      if (scrollRef) scrollRef.current = null;
      window.clearTimeout(timer);
      for (const event of events) element.removeEventListener(event, activity);
    };
  }, [scrollRef]);
}
