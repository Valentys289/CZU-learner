// Odpověď: the answer text under the Fáze toggle of a topic page. Pure helpers
// shared by the server (read + checked writes) and the answer sheet (draft → edit).
import { normalizeText, type NotionBlock } from "./checklist";

/** One run of text with the formatting the sheet shows. */
export type RichSpan = { text: string; bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean; underline?: boolean; href?: string };

/** One answer block, flattened in document order (children right after their parent). */
export type AnswerBlock = {
  id: string;
  type: string;
  /** Parent block ID; null = the page itself. */
  parentId: string | null;
  depth: number;
  /** Plain text, as Notion has it. */
  text: string;
  rich: RichSpan[];
  /** Text blocks can be edited here; images, tables, etc. only in Notion. */
  editable: boolean;
  checked?: boolean;
};

export type AnswerResponse = {
  blocks: AnswerBlock[];
  /** The block right before the answer (Odpověď heading or the Fáze toggle); new top-level text goes after it. */
  anchorId: string | null;
};

/** Block types with a rich_text body that the sheet edits as plain text. */
export const EDITABLE_TYPES = new Set([
  "paragraph",
  "bulleted_list_item",
  "numbered_list_item",
  "heading_1",
  "heading_2",
  "heading_3",
  "heading_4",
  "quote",
  "to_do",
  "callout",
  "toggle",
]);
/** Types a new block can have. */
export const INSERT_TYPES = new Set(["paragraph", "bulleted_list_item", "numbered_list_item"]);
/** Whose children are read too. */
export const ANSWER_RECURSE = new Set(["bulleted_list_item", "numbered_list_item", "to_do", "toggle", "quote", "callout", "paragraph"]);

const HEADINGS = new Set(["heading_1", "heading_2", "heading_3", "heading_4"]);
export const MAX_TEXT = 10000;
const MAX_OPS = 300;
const RICH_CHUNK = 2000;

type RichText = {
  plain_text?: string;
  href?: string | null;
  annotations?: { bold?: boolean; italic?: boolean; code?: boolean; strikethrough?: boolean; underline?: boolean };
};

/** Notion API block → AnswerBlock. */
export function toAnswerBlock(block: NotionBlock, parentId: string | null, depth: number): AnswerBlock {
  const body = block[block.type] as { rich_text?: RichText[]; checked?: unknown } | undefined;
  const runs = Array.isArray(body?.rich_text) ? body.rich_text : [];
  const rich: RichSpan[] = runs.map((r) => {
    const a = r.annotations ?? {};
    return {
      text: r.plain_text ?? "",
      ...(a.bold ? { bold: true } : {}),
      ...(a.italic ? { italic: true } : {}),
      ...(a.code ? { code: true } : {}),
      ...(a.strikethrough ? { strike: true } : {}),
      ...(a.underline ? { underline: true } : {}),
      ...(r.href ? { href: r.href } : {}),
    };
  });
  return {
    id: block.id,
    type: block.type,
    parentId,
    depth,
    text: rich.map((r) => r.text).join(""),
    rich,
    editable: EDITABLE_TYPES.has(block.type),
    ...(block.type === "to_do" ? { checked: body?.checked === true } : {}),
  };
}

/**
 * Where the answer starts among the page's top-level blocks: right after a heading
 * "Odpověď"; without one, right after the "Fáze" heading/toggle; without both, the
 * whole page. Returns the start index and the block before it (the anchor).
 */
export function answerStart(top: Pick<AnswerBlock, "id" | "type" | "text">[]): { start: number; anchorId: string | null } {
  const isOdpoved = (b: Pick<AnswerBlock, "type" | "text">) =>
    (HEADINGS.has(b.type) || b.type === "paragraph") && /^odpoved\b/.test(normalizeText(b.text).replace(/:$/, ""));
  const odpoved = top.findIndex(isOdpoved);
  if (odpoved >= 0) return { start: odpoved + 1, anchorId: top[odpoved].id };
  const faze = top.findIndex((b) => normalizeText(b.text) === "faze");
  if (faze >= 0) return { start: faze + 1, anchorId: top[faze].id };
  return { start: 0, anchorId: null };
}

// ---------- Edits ----------

export type AnswerEdit = {
  updates: { id: string; text: string; base: string }[];
  deletes: { id: string; base: string }[];
  /** New blocks in order after `afterId` (null = at the anchor) under `parentId` (null = the page). */
  inserts: { parentId: string | null; afterId: string | null; blocks: { type: string; text: string }[] }[];
};

const ID = /^[0-9a-fA-F-]{32,36}$/;
const isId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_TEXT;

/** Validate the edit the sheet sends; null when anything is off. */
export function parseAnswerEdit(body: unknown): AnswerEdit | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const updates = Array.isArray(b.updates) ? b.updates : [];
  const deletes = Array.isArray(b.deletes) ? b.deletes : [];
  const inserts = Array.isArray(b.inserts) ? b.inserts : [];
  const blockCount = inserts.reduce<number>((n, g) => n + (Array.isArray((g as { blocks?: unknown })?.blocks) ? (g as { blocks: unknown[] }).blocks.length : 0), 0);
  if (updates.length + deletes.length + blockCount > MAX_OPS) return null;
  const out: AnswerEdit = { updates: [], deletes: [], inserts: [] };
  for (const u of updates as Record<string, unknown>[]) {
    if (!u || !isId(u.id) || !isText(u.text) || !isText(u.base)) return null;
    out.updates.push({ id: u.id, text: u.text, base: u.base });
  }
  for (const d of deletes as Record<string, unknown>[]) {
    if (!d || !isId(d.id) || !isText(d.base)) return null;
    out.deletes.push({ id: d.id, base: d.base });
  }
  for (const g of inserts as Record<string, unknown>[]) {
    if (!g || (g.parentId !== null && !isId(g.parentId)) || (g.afterId !== null && !isId(g.afterId)) || !Array.isArray(g.blocks)) return null;
    const blocks: { type: string; text: string }[] = [];
    for (const nb of g.blocks as Record<string, unknown>[]) {
      if (!nb || typeof nb.type !== "string" || !INSERT_TYPES.has(nb.type) || !isText(nb.text)) return null;
      blocks.push({ type: nb.type, text: nb.text });
    }
    if (blocks.length > 0) out.inserts.push({ parentId: g.parentId as string | null, afterId: g.afterId as string | null, blocks });
  }
  return out;
}

export const isEmptyEdit = (e: AnswerEdit) => e.updates.length + e.deletes.length + e.inserts.length === 0;

/** Plain text → Notion rich_text, in chunks under Notion's 2000-character limit. */
export function toRichText(text: string): { type: "text"; text: { content: string } }[] {
  const out: { type: "text"; text: { content: string } }[] = [];
  for (let i = 0; i < text.length; i += RICH_CHUNK) out.push({ type: "text", text: { content: text.slice(i, i + RICH_CHUNK) } });
  return out;
}

/** A new block for POST/PATCH children. */
export function newBlock(type: string, text: string): Record<string, unknown> {
  return { object: "block", type, [type]: { rich_text: toRichText(text) } };
}

const key = (id: string) => id.replace(/-/g, "").toLowerCase();
export const sameId = (a: string | null, b: string | null) => (a === null || b === null ? a === b : key(a) === key(b));

/**
 * Check an edit against the answer as Notion has it now. Returns an error message,
 * or null when every touched block is an editable answer block whose text still
 * matches what the sheet started from.
 */
export function checkEdit(edit: AnswerEdit, current: AnswerBlock[]): { status: number; message: string } | null {
  const find = (id: string) => current.find((b) => sameId(b.id, id));
  for (const t of [...edit.updates, ...edit.deletes]) {
    const block = find(t.id);
    if (!block || !block.editable) return { status: 404, message: "Blok nepatří do odpovědi tohoto tématu" };
    if (block.text !== t.base) return { status: 409, message: "Odpověď se mezitím změnila v Notionu, načti ji znovu" };
  }
  for (const g of edit.inserts) {
    if (g.parentId !== null && !find(g.parentId)) return { status: 404, message: "Blok nepatří do odpovědi tohoto tématu" };
    if (g.afterId !== null) {
      const after = find(g.afterId);
      if (!after || !sameId(after.parentId, g.parentId)) return { status: 404, message: "Blok nepatří do odpovědi tohoto tématu" };
    }
  }
  return null;
}

// ---------- Draft (the sheet's edit mode) ----------

export type DraftBlock = {
  key: string;
  /** Existing Notion block; absent for a new one. */
  id?: string;
  type: string;
  parentId: string | null;
  depth: number;
  text: string;
  /** Text when editing started (existing blocks). */
  base?: string;
  editable: boolean;
  deleted?: boolean;
  rich?: RichSpan[];
  checked?: boolean;
};

export function toDraft(blocks: AnswerBlock[]): DraftBlock[] {
  return blocks.map((b) => ({
    key: b.id,
    id: b.id,
    type: b.type,
    parentId: b.parentId,
    depth: b.depth,
    text: b.text,
    base: b.text,
    editable: b.editable,
    rich: b.rich,
    ...(b.checked !== undefined ? { checked: b.checked } : {}),
  }));
}

/** Type of the block that Enter makes after a block of this type. */
export function nextType(type: string): string {
  return INSERT_TYPES.has(type) ? type : "paragraph";
}

/** Index after the block at `i` and all its descendants (where a sibling goes). */
export function afterSubtree(drafts: DraftBlock[], i: number): number {
  let j = i + 1;
  while (j < drafts.length && drafts[j].depth > drafts[i].depth) j++;
  return j;
}

/** The edit that turns the original answer into this draft. Empty new blocks are dropped. */
export function buildEdit(drafts: DraftBlock[]): AnswerEdit {
  const edit: AnswerEdit = { updates: [], deletes: [], inserts: [] };
  // Per parent: the last existing block seen (insert after it) or the group being filled.
  const last = new Map<string | null, { id: string } | AnswerEdit["inserts"][number]>();
  for (const d of drafts) {
    if (d.id) {
      if (d.deleted) edit.deletes.push({ id: d.id, base: d.base ?? "" });
      else if (d.editable && d.text !== d.base) edit.updates.push({ id: d.id, text: d.text, base: d.base ?? "" });
      last.set(d.parentId, { id: d.id });
      continue;
    }
    if (d.deleted || d.text.trim() === "") continue;
    const prev = last.get(d.parentId);
    if (prev && "blocks" in prev) {
      prev.blocks.push({ type: d.type, text: d.text });
    } else {
      const group = { parentId: d.parentId, afterId: prev ? prev.id : null, blocks: [{ type: d.type, text: d.text }] };
      edit.inserts.push(group);
      last.set(d.parentId, group);
    }
  }
  return edit;
}
