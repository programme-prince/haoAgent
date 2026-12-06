import type { WsServerEnvelope, WsServerEvent } from "@haoagent/shared";

type Listener = (envelope: WsServerEnvelope) => void;

export class DaemonEventBus {
  private seq = 1;
  private readonly listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(channelId: string, traceId: string, event: WsServerEvent): WsServerEnvelope {
    const envelope: WsServerEnvelope = {
      seq: this.seq++,
      timestamp: new Date().toISOString(),
      channelId,
      traceId,
      event,
    };
    for (const listener of this.listeners) {
      try {
        listener(envelope);
      } catch {
        // 单个客户端异常不影响其他订阅者
      }
    }
    return envelope;
  }
}
