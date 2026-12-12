import { useRef, useState, type SetStateAction } from "react";

export function useLiveList<T>() {
  const [list, setList] = useState<T[]>([]);
  const revision = useRef(0);
  const refreshId = useRef(0);

  function update(change: SetStateAction<T[]>) {
    revision.current++;
    setList(change);
  }

  async function refresh(load: () => Promise<T[]>) {
    const id = ++refreshId.current;
    while (id === refreshId.current) {
      const before = revision.current;
      const snapshot = await load();
      if (id !== refreshId.current) return;
      // A WebSocket event may have arrived after the server took the snapshot.
      if (before === revision.current) {
        setList(snapshot);
        return;
      }
    }
  }

  return { list, update, refresh };
}
