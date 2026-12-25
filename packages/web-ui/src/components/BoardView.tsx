import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BoardCardRecord, BoardColumn, BoardRecord } from "@haoagent/shared";
import { api } from "../api.js";
import { FormSelect } from "./InspectorSelect.js";

const COLUMNS: BoardColumn[] = ["todo", "doing", "review", "done"];

export interface BoardViewProps {
  workspaceRoot?: string;
  onOpenSession?: (channelId: string) => void;
  onNotify?: (message: string) => void;
}

export function BoardView({ workspaceRoot, onOpenSession, onNotify }: BoardViewProps) {
  const { t } = useTranslation("activity");
  const [boards, setBoards] = useState<BoardRecord[]>([]);
  const [activeBoardId, setActiveBoardId] = useState<string>("");
  const [cards, setCards] = useState<BoardCardRecord[]>([]);
  const [newBoardName, setNewBoardName] = useState("");
  const [newCardTitle, setNewCardTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const cardsReqRef = React.useRef(0);

  const reportError = useCallback(
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify?.(msg);
    },
    [onNotify]
  );

  const loadBoards = useCallback(async () => {
    try {
      const res = await api.listBoards();
      setBoards(res.boards);
      setActiveBoardId((cur) => cur || res.boards[0]?.id || "");
    } catch (err) {
      reportError(err);
    }
  }, [reportError]);

  const loadCards = useCallback(
    async (boardId: string) => {
      const gen = ++cardsReqRef.current;
      if (!boardId) {
        setCards([]);
        return;
      }
      try {
        const res = await api.listBoardCards(boardId);
        if (gen !== cardsReqRef.current) return;
        setCards(res.cards);
      } catch (err) {
        if (gen === cardsReqRef.current) reportError(err);
      }
    },
    [reportError]
  );

  useEffect(() => {
    void loadBoards();
  }, [loadBoards]);

  useEffect(() => {
    void loadCards(activeBoardId);
  }, [activeBoardId, loadCards]);

  const activeBoard = boards.find((b) => b.id === activeBoardId) ?? null;

  const handleCreateBoard = async () => {
    if (busy || !newBoardName.trim()) return;
    setBusy(true);
    try {
      const res = await api.createBoard({ name: newBoardName.trim(), workspaceRoot });
      setNewBoardName("");
      setBoards((prev) => [res.board, ...prev]);
      setActiveBoardId(res.board.id);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateCard = async () => {
    if (busy || !activeBoardId || !newCardTitle.trim()) return;
    setBusy(true);
    try {
      const res = await api.createBoardCard(activeBoardId, { title: newCardTitle.trim() });
      setNewCardTitle("");
      setCards((prev) => [...prev, res.card]);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleMove = async (cardId: string, column: BoardColumn) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.moveBoardCard(cardId, column);
      setCards((prev) => prev.map((c) => (c.id === cardId ? res.card : c)));
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleParallel = async (nextParallel: number) => {
    if (busy || !activeBoard) return;
    setBusy(true);
    try {
      const res = await api.updateBoard(activeBoard.id, { parallel: nextParallel });
      setBoards((prev) => prev.map((b) => (b.id === res.board.id ? res.board : b)));
      if (nextParallel > 0) {
        await api.triggerBoardAutoRun(activeBoard.id);
        await loadCards(activeBoard.id);
      }
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="board-view">
      <div className="board-toolbar">
        <FormSelect
          className="board-select"
          size="sm"
          value={activeBoardId}
          placeholder={t("board.empty")}
          options={boards.map((b) => ({ value: b.id, label: b.name }))}
          onChange={(nextId) => setActiveBoardId(nextId)}
        />

        <div className="board-create-inline">
          <input
            className="board-input"
            aria-label={t("board.newBoardPlaceholder")}
            value={newBoardName}
            placeholder={t("board.newBoardPlaceholder")}
            onChange={(e) => setNewBoardName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) void handleCreateBoard();
            }}
          />
          <button type="button" className="btn xs" disabled={busy} onClick={() => void handleCreateBoard()}>
            {t("board.createBoard")}
          </button>
        </div>

        {activeBoard && (
          <div className="board-autorun" role="group" aria-label={t("board.parallelLabel")}>
            <span>{t("board.parallelLabel")}</span>
            {[0, 1, 2, 3].map((n) => (
              <button
                key={n}
                type="button"
                disabled={busy}
                aria-pressed={activeBoard.parallel === n}
                className={`btn xs ${activeBoard.parallel === n ? "primary" : ""}`}
                onClick={() => void handleToggleParallel(n)}
              >
                {n === 0 ? t("board.off") : n}
              </button>
            ))}
          </div>
        )}
      </div>

      {activeBoard && (
        <>
          <div className="board-add-card">
            <input
              className="board-input"
              aria-label={t("board.newCardPlaceholder")}
              value={newCardTitle}
              placeholder={t("board.newCardPlaceholder")}
              onChange={(e) => setNewCardTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) void handleCreateCard();
              }}
            />
            <button type="button" className="btn xs primary" disabled={busy} onClick={() => void handleCreateCard()}>
              {t("board.addCard")}
            </button>
          </div>

          <div className="board-columns">
            {COLUMNS.map((col) => {
              const colCards = cards.filter((c) => c.column === col);
              return (
                <div key={col} className="board-column">
                  <div className="board-column-head">
                    <span>{t(`board.columns.${col}`)}</span>
                    <span className="board-col-count">{colCards.length}</span>
                  </div>
                  <div className="board-column-body">
                    {colCards.map((card) => (
                      <div key={card.id} className={`board-card ${card.needsYou ? "needs-you" : ""}`}>
                        <div className="board-card-title">{card.title}</div>
                        {card.needsYou && (
                          <span className="board-card-badge">{t("board.needsYouBadge")}</span>
                        )}
                        {card.error && <div className="board-card-error">{card.error}</div>}
                        {card.lastReply && col === "review" && (
                          <div className="board-card-reply">{card.lastReply}</div>
                        )}
                        <div className="board-card-actions">
                          {COLUMNS.filter((target) => target !== col).map((target) => (
                            <button
                              key={target}
                              type="button"
                              className="btn xs"
                              onClick={() => void handleMove(card.id, target)}
                            >
                              {t(`board.columns.${target}`)}
                            </button>
                          ))}
                          {card.channelId && onOpenSession && (
                            <button
                              type="button"
                              className="btn xs primary"
                              onClick={() => onOpenSession(card.channelId!)}
                            >
                              {t("board.openSession")}
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
