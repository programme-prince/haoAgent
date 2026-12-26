export interface DispatchNotification {
  id: string;
  channelId: string;
  botId: string;
  title: string;
  status: "started" | "completed" | "error" | "timeout" | "cancelled";
  detail?: string;
  interrupted?: boolean;
}

export type DispatchResultNotification = DispatchNotification & {
  status: Exclude<DispatchNotification["status"], "started">;
};

export type DispatchStartedNotification = DispatchNotification & { status: "started" };
