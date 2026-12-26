export interface DispatchNotification {
  id: string;
  channelId: string;
  botId: string;
  title: string;
  status: "started" | "completed" | "error" | "timeout" | "cancelled";
  detail?: string;
  interrupted?: boolean;
}
