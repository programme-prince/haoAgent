import { useEffect, useRef, useState } from "react";
import { sideChatEngine, type RuntimeType, type SideChat, type SideChatTurn } from "@haoagent/shared";
import { api } from "../api.js";
import { IconChat, IconClose } from "../icons.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { serializeRangeWithMath } from "./revision-highlight.js";
import "./side-chat.css";

export type SideSource = { parent: string; selectedId?: string; messageId?: string; selection?: string };

function Answer({ turn, onReturn }: { turn: SideChatTurn; onReturn: (value: string) => void }) {
  const body = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState("");
  const [returned, setReturned] = useState("");
  const capture = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelection("");
      return;
    }
    const range = sel.getRangeAt(0);
    if (!body.current?.contains(range.startContainer) || !body.current.contains(range.endContainer)) {
      setSelection("");
      return;
    }
    setSelection(serializeRangeWithMath(range, body.current));
  };
  const text = selection || turn.answer || "";
  return <article>
    <p className="side-question">{turn.question}</p>
    {turn.status === "running" && <p role="status">正在回答…</p>}
    {turn.status === "cancelled" && <p>已停止，问题已恢复到旁聊草稿。</p>}
    {turn.error && <p className="side-error" role="alert">{turn.error}</p>}
    {turn.answer && <>
      <div className="side-answer" ref={body} onMouseUp={capture} onKeyUp={capture}>
        <MarkdownContent content={turn.answer} className="side-answer-md" />
      </div>
      <button type="button" className="btn xs" disabled={returned === text}
        onClick={() => { onReturn(text); setReturned(text); }}>
        {returned === text ? "已加入主线草稿" : selection ? "带回选中段落" : "带回主线"}
      </button>
    </>}
  </article>;
}

interface RuntimeInfo {
  runtime?: RuntimeType;
  runtimeLabels: Record<string, string>;
}

function Conversation({ initial, onReturn, onLocate, runtime, runtimeLabels }: RuntimeInfo & {
  initial: SideChat; onReturn: (value: string) => void; onLocate: (id: string) => void;
}) {
  const [chat, setChat] = useState(initial);
  const [draft, setDraft] = useState(initial.draft);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const latest = useRef(initial);
  const pending = useRef(Promise.resolve());
  const parent = initial.parentSessionId;
  const id = initial.id;
  const last = chat.turns.at(-1);
  const running = last?.status === "running";
  const engine = running && last.runtimeType ? last.runtimeType : runtime && sideChatEngine(runtime);

  function accept(next: SideChat) {
    if (next.revision <= latest.current.revision) return;
    latest.current = next;
    setChat(next);
    setDraft(next.draft);
    setError("");
  }

  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    if (!running) return;
    const wait = new AbortController();
    void api.sideChat(parent, { action: "wait", id }, wait.signal).then(({ chat }) => {
      if (!wait.signal.aborted) accept(chat);
    }).catch(() => { if (!wait.signal.aborted) setError("连接中断，请重新打开旁聊查看结果"); });
    return () => wait.abort();
  }, [id, parent, running, last?.id]);

  // Serialize saves so a delayed response never replaces newer input. Flush
  // on unmount or send without tying the model request to the panel lifetime.
  const unsaved = useRef<string | null>(null);
  const saveError = useRef<unknown>(null);
  const flush = () => {
    const text = unsaved.current;
    unsaved.current = null;
    if (text === null) return pending.current;
    pending.current = pending.current.then(async () => {
      const { chat } = await api.sideChat(parent, { action: "draft", id, draft: text, revision: latest.current.revision });
      latest.current = chat;
      saveError.current = null;
    }).catch(err => { saveError.current = err; setError(String(err)); });
    return pending.current;
  };
  useEffect(() => {
    const save = (event: Event) => {
      const saves = (event as CustomEvent<Promise<void>[]>).detail;
      saves.push(flush().then(() => { if (saveError.current) throw saveError.current; }));
    };
    window.addEventListener("haoagent:flush-side", save);
    return () => { window.removeEventListener("haoagent:flush-side", save); void flush(); };
  }, []);
  useEffect(() => {
    if (unsaved.current === null) return;
    const timer = window.setTimeout(flush, 350);
    return () => window.clearTimeout(timer);
  }, [draft]);

  async function send() {
    if (sending || running || !draft.trim()) return;
    setSending(true);
    try {
      await flush();
      const { chat } = await api.sideChat(parent, { action: "ask", id, question: draft, revision: latest.current.revision });
      accept(chat);
    } catch (err) { setError(String(err)); }
    finally { setSending(false); }
  }

  return <>
    <div className="side-source">
      <button type="button" className="btn-link" onClick={() => onLocate(chat.sourceMessageId)}>
        分支点 · {new Date(chat.sourceTime).toLocaleString()}
      </button>
      <div title={chat.workspaceRoot}>{chat.worktreeBranch || chat.workspaceRoot}</div>
      <blockquote>
        <MarkdownContent content={chat.quote} preserveLineBreaks className="side-quote-md" />
      </blockquote>
      {chat.quote.length === 12000 && <small>仅引用前 12000 字符</small>}
    </div>
    <div className="side-history" ref={scroll}>
      {!last && <p>可以追问这段内容。答案只保存在旁聊，带回后由你决定是否发送。</p>}
      {chat.turns.map(turn => <Answer key={turn.id} turn={turn} onReturn={onReturn} />)}
    </div>
    <div className="side-compose">
      {error && <p role="alert" className="side-error">{error}</p>}
      <textarea aria-label="旁聊问题" placeholder="针对引用提问…" value={draft}
        disabled={sending || running} maxLength={4000} rows={3}
        onChange={e => { unsaved.current = e.target.value; setDraft(e.target.value); }}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }} />
      <footer>
        <span title={`仅发送引用、最近 4 次旁聊问答和本次问题。${engine === "claude-sdk" ? "单轮预算 0.25 美元。" : ""}`}>
          {engine ? runtimeLabels[engine] || engine : "跟随来源 Bot"}{runtime && runtime !== engine ? "（备用）" : ""} · 无工具
        </span>
        {running ? <button type="button" className="btn sm danger" onClick={() => {
          void api.sideChat(parent, { action: "stop", id, turnId: last.id })
            .then(({ chat }) => accept(chat)).catch(err => setError(String(err)));
        }}>停止旁聊</button> : <button type="button" className="btn sm primary"
          disabled={sending || !draft.trim()} onClick={send}>发送旁聊</button>}
      </footer>
    </div>
  </>;
}

export function SideChatPanel({ source, name, onClose, onReturn, onLocate, ...runtimeInfo }: RuntimeInfo & {
  source: SideSource; name: string; onClose: () => void; onReturn: (text: string) => void; onLocate: (id: string) => void;
}) {
  const [chats, setChats] = useState<SideChat[]>([]);
  const [current, setCurrent] = useState<SideChat>();
  const [status, setStatus] = useState("正在打开旁聊…");
  const sequence = useRef(0);

  async function load(id?: string) {
    const seq = ++sequence.current;
    setCurrent(undefined);
    setStatus("正在打开旁聊…");
    try {
      const { parent, messageId, selection } = source;
      const opened = !id && messageId ? (await api.sideChat(parent, { action: "open", messageId, selection })).chat : undefined;
      const { chats } = await api.sideChats(parent);
      if (seq !== sequence.current) return;
      setChats(chats);
      setCurrent(chats.find(c => c.id === (id ?? opened?.id)) ?? chats[0]);
      setStatus("选中消息文字，或点击历史消息下方的旁聊按钮即可开始。");
    } catch (err) { if (seq === sequence.current) setStatus(String(err)); }
  }
  useEffect(() => {
    void load(source.selectedId);
    return () => { sequence.current++; };
  }, [source]);

  return <aside data-chat-id={current?.id} className="side-chat" aria-label="只读旁聊">
    <header>
      <IconChat /><strong>只读旁聊</strong><span title={name}>主线 · {name}</span>
      <button className="icon-btn" type="button" aria-label="关闭旁聊" title="关闭旁聊，回答会继续" onClick={onClose}><IconClose /></button>
    </header>
    {chats.length > 1 && <select aria-label="切换旁聊" value={current?.id} onChange={event => void load(event.target.value)}>
      {chats.map(chat => <option key={chat.id} value={chat.id}>{chat.quote.slice(0, 48)}</option>)}
    </select>}
    {current ? <Conversation key={current.id} initial={current} onReturn={onReturn} onLocate={onLocate} {...runtimeInfo} /> :
      <div className="side-history">{status}</div>}
  </aside>;
}
