import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

export interface SyncToGroupResult {
  groupId: string;
  receiptMessageId: string;
  summary: string;
  wokeMaster: boolean;
  alreadySynced?: boolean;
  masterBusy?: boolean;
}

export function resolveSyncToGroupToast(
  result: Pick<SyncToGroupResult, "alreadySynced" | "masterBusy">,
  groupLabel: string,
  tc: TFunction<"chat">
): string {
  if (result.alreadySynced) {
    return tc("subsession.alreadySyncedToGroup", { name: groupLabel });
  }
  if (result.masterBusy) {
    return tc("subsession.syncedToGroupMasterBusy", { name: groupLabel });
  }
  return tc("subsession.syncedToGroup", { name: groupLabel });
}

export function SyncToGroupButton({
  sessionBusy,
  syncing,
  onSync,
}: {
  sessionBusy: boolean;
  syncing: boolean;
  onSync: () => void;
}) {
  const { t: tc } = useTranslation("chat");
  const disabled = syncing || sessionBusy;
  const title = sessionBusy ? tc("subsession.syncDisabledBusy") : undefined;
  const label = syncing ? tc("subsession.syncing") : tc("subsession.syncToGroup");

  return (
    <span className="subsession-sync-wrap" title={title}>
      <button
        type="button"
        className="btn xs"
        disabled={disabled}
        title={title}
        onClick={onSync}
      >
        {label}
      </button>
    </span>
  );
}
