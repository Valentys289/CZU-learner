import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { Topic } from "../types";
import {
  afterSubtree,
  buildEdit,
  isEmptyEdit,
  nextType,
  toDraft,
  type AnswerBlock,
  type AnswerResponse,
  type DraftBlock,
  type RichSpan,
} from "../lib/answer";
import { canFinishTopic } from "../lib/hotovo";
import { SubjectBadge } from "./SubjectBadge";

type Load = { status: "loading" } | { status: "ready"; data: AnswerResponse } | { status: "error"; message: string };

async function request(url: string, init?: RequestInit): Promise<AnswerResponse> {
  const res = await fetch(url, init);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json as AnswerResponse;
}

const LIST_MARK: Record<string, string> = { bulleted_list_item: "•", to_do: "☐" };

/** "1." for a numbered item: its position among the numbered siblings right before it. */
function numberOf(blocks: { type: string; depth: number; deleted?: boolean }[], i: number): number {
  let n = 1;
  for (let j = i - 1; j >= 0; j--) {
    const b = blocks[j];
    if (b.deleted || b.depth > blocks[i].depth) continue;
    if (b.depth < blocks[i].depth || b.type !== "numbered_list_item") break;
    n++;
  }
  return n;
}

function marker(blocks: { type: string; depth: number; checked?: boolean; deleted?: boolean }[], i: number): string | null {
  const b = blocks[i];
  if (b.type === "numbered_list_item") return `${numberOf(blocks, i)}.`;
  if (b.type === "to_do") return b.checked ? "☑" : "☐";
  return LIST_MARK[b.type] ?? null;
}

function Rich({ spans }: { spans: RichSpan[] }) {
  return (
    <>
      {spans.map((s, i) => {
        let node: ReactNode = s.text;
        if (s.code) node = <code>{node}</code>;
        if (s.bold) node = <strong>{node}</strong>;
        if (s.italic) node = <em>{node}</em>;
        if (s.strike) node = <s>{node}</s>;
        if (s.underline) node = <u>{node}</u>;
        if (s.href) {
          node = (
            <a href={s.href} target="_blank" rel="noreferrer">
              {node}
            </a>
          );
        }
        return <span key={i}>{node}</span>;
      })}
    </>
  );
}

const blockClass = (type: string) => `answer-block answer-${type.startsWith("heading") ? "heading" : type}`;

function ReadView({ blocks }: { blocks: AnswerBlock[] }) {
  return (
    <div className="answer">
      {blocks.map((b, i) => {
        const mark = marker(blocks, i);
        return (
          <div key={b.id} className={blockClass(b.type)} style={{ marginLeft: `${b.depth * 1.4}em` }}>
            {mark && <span className="answer-mark">{mark}</span>}
            <span className="answer-text">{b.editable ? <Rich spans={b.rich} /> : <em className="sheet-hint">({b.type}, jen v Notionu)</em>}</span>
          </div>
        );
      })}
    </div>
  );
}

let newKey = 0;

/**
 * Odpověď: the answer text from the topic's Notion page (everything under the
 * Fáze toggle), readable in the app and editable as plain text. Enter makes a new
 * line block, Backspace on an empty one removes it. Saving checks each changed
 * block against Notion's current text, so nothing changed elsewhere is overwritten.
 */
/** `onFinish`: Ukončit téma (test is over); the sheet closes and the app shows Zpět for 5 s. */
export function AnswerSheet({ topic, onClose, onFinish }: { topic: Topic; onClose: () => void; onFinish?: () => void }) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [draft, setDraft] = useState<DraftBlock[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const areas = useRef(new Map<string, HTMLTextAreaElement>());
  const focusNext = useRef<{ key: string; at: "start" | "end" } | null>(null);
  const editing = draft !== null;

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !editing && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, editing]);

  useEffect(() => {
    let live = true;
    request(`/api/topics/${topic.id}/answer`)
      .then((data) => live && setLoad({ status: "ready", data }))
      .catch((err: unknown) => live && setLoad({ status: "error", message: err instanceof Error ? err.message : String(err) }));
    return () => {
      live = false;
    };
  }, [topic.id]);

  // Grow every textarea to its content, and move the caret where Enter / Backspace asked.
  useLayoutEffect(() => {
    for (const el of areas.current.values()) {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    }
    const target = focusNext.current;
    if (target) {
      focusNext.current = null;
      const el = areas.current.get(target.key);
      if (el) {
        el.focus();
        const pos = target.at === "start" ? 0 : el.value.length;
        el.setSelectionRange(pos, pos);
      }
    }
  });

  function startEdit() {
    if (load.status !== "ready") return;
    const d = toDraft(load.data.blocks);
    // An empty answer starts with one empty line to type into.
    if (!d.some((b) => b.editable)) d.push({ key: `new-${++newKey}`, type: "paragraph", parentId: null, depth: 0, text: "", editable: true });
    const first = d.find((b) => b.editable);
    if (first) focusNext.current = { key: first.key, at: "end" };
    setError(null);
    setDraft(d);
  }

  function setText(key: string, text: string) {
    setDraft((d) => d && d.map((b) => (b.key === key ? { ...b, text } : b)));
  }

  function onKeyDown(e: ReactKeyboardEvent<HTMLTextAreaElement>, i: number) {
    if (!draft) return;
    const block = draft[i];
    const el = e.currentTarget;
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const caret = el.selectionStart;
      const fresh: DraftBlock = {
        key: `new-${++newKey}`,
        type: nextType(block.type),
        parentId: block.parentId,
        depth: block.depth,
        text: block.text.slice(el.selectionEnd),
        editable: true,
      };
      const at = afterSubtree(draft, i);
      const next = draft.map((b) => (b.key === block.key ? { ...b, text: b.text.slice(0, caret) } : b));
      next.splice(at, 0, fresh);
      focusNext.current = { key: fresh.key, at: "start" };
      setDraft(next);
      return;
    }
    // Backspace in an empty line without sub-items removes it.
    if (e.key === "Backspace" && block.text === "" && afterSubtree(draft, i) === i + 1) {
      const prev = draft.slice(0, i).reverse().find((b) => b.editable && !b.deleted);
      if (!prev) return;
      e.preventDefault();
      focusNext.current = { key: prev.key, at: "end" };
      setDraft(block.id ? draft.map((b) => (b.key === block.key ? { ...b, deleted: true } : b)) : draft.filter((b) => b.key !== block.key));
    }
  }

  function addLine() {
    if (!draft) return;
    const fresh: DraftBlock = { key: `new-${++newKey}`, type: "paragraph", parentId: null, depth: 0, text: "", editable: true };
    focusNext.current = { key: fresh.key, at: "start" };
    setDraft([...draft, fresh]);
  }

  async function save() {
    if (!draft) return;
    const edit = buildEdit(draft);
    if (isEmptyEdit(edit)) {
      setDraft(null);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const data = await request(`/api/topics/${topic.id}/answer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(edit),
      });
      setLoad({ status: "ready", data });
      setDraft(null);
    } catch (err) {
      setError(`Nepodařilo se uložit odpověď. ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  }

  async function reload() {
    setDraft(null);
    setError(null);
    setLoad({ status: "loading" });
    try {
      setLoad({ status: "ready", data: await request(`/api/topics/${topic.id}/answer`) });
    } catch (err) {
      setLoad({ status: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }

  const visible = draft?.filter((b) => !b.deleted) ?? [];

  return (
    <div className="sheet-backdrop" onClick={() => !editing && onClose()}>
      <div className="sheet sheet-answer" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <header className="sheet-head">
          <SubjectBadge code={topic.subject} />
          <h2 id={titleId} className="sheet-title">
            {topic.title}
          </h2>
          {!editing && (
            <button ref={closeRef} type="button" className="sheet-close" onClick={onClose} aria-label="Zavřít">
              ×
            </button>
          )}
        </header>

        {load.status === "loading" && <p className="sheet-hint">Načítám odpověď…</p>}
        {load.status === "error" && (
          <p className="sheet-error" role="alert">
            {load.message}
          </p>
        )}

        {load.status === "ready" && !editing && (
          <>
            {load.data.blocks.length === 0 ? (
              <p className="sheet-hint">Pod Fázemi zatím není žádná odpověď.</p>
            ) : (
              <ReadView blocks={load.data.blocks} />
            )}
            <div className="answer-actions">
              <button type="button" className="sheet-secondary" onClick={startEdit}>
                {load.data.blocks.length === 0 ? "Napsat odpověď" : "Upravit"}
              </button>
              <a className="sheet-link" href={topic.url} target="_blank" rel="noreferrer">
                Otevřít v Notionu
              </a>
            </div>
          </>
        )}

        {!editing && onFinish && canFinishTopic(topic) && (
          <div className="answer-finish">
            <button type="button" className="sheet-secondary" onClick={onFinish}>
              Ukončit téma
            </button>
            <span className="sheet-hint">Test mám za sebou, už ho nebudu opakovat.</span>
          </div>
        )}

        {editing && (
          <>
            <div className="answer answer-editing">
              {visible.map((b, i) => {
                const mark = marker(visible, i);
                const index = draft.indexOf(b);
                return (
                  <div key={b.key} className={blockClass(b.type)} style={{ marginLeft: `${b.depth * 1.4}em` }}>
                    {mark && <span className="answer-mark">{mark}</span>}
                    {b.editable ? (
                      <textarea
                        ref={(el) => {
                          if (el) areas.current.set(b.key, el);
                          else areas.current.delete(b.key);
                        }}
                        className="answer-input"
                        rows={1}
                        value={b.text}
                        disabled={saving}
                        onChange={(e) => setText(b.key, e.target.value)}
                        onKeyDown={(e) => onKeyDown(e, index)}
                      />
                    ) : (
                      <em className="sheet-hint">({b.type}, jen v Notionu)</em>
                    )}
                  </div>
                );
              })}
              <button type="button" className="link-button answer-add" onClick={addLine} disabled={saving}>
                + Přidat řádek
              </button>
            </div>
            <p className="sheet-hint">Enter = nový řádek, Shift+Enter = zalomení. Tučné písmo a odkazy zůstanou jen u řádků, které nezměníš.</p>
            {error && (
              <p className="sheet-error" role="alert">
                {error}{" "}
                {/změnila/.test(error) && (
                  <button type="button" className="link-button" onClick={() => void reload()}>
                    Načíst znovu
                  </button>
                )}
              </p>
            )}
            <div className="answer-actions">
              <button type="button" className="sheet-primary" onClick={() => void save()} disabled={saving}>
                {saving ? "Ukládám…" : "Uložit"}
              </button>
              <button type="button" className="sheet-secondary" onClick={() => setDraft(null)} disabled={saving}>
                Zrušit
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
