import { describe, expect, it } from "vitest";
import { answerStart, buildEdit, checkEdit, parseAnswerEdit, toAnswerBlock, toDraft, toRichText, type AnswerBlock, type DraftBlock } from "./answer";

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";
const C = "33333333-3333-3333-3333-333333333333";

const blk = (id: string, type: string, text: string, parentId: string | null = null, depth = 0): AnswerBlock => ({
  id,
  type,
  parentId,
  depth,
  text,
  rich: [{ text }],
  editable: type !== "image",
});

describe("answerStart", () => {
  it("starts after the Odpověď heading", () => {
    const top = [blk("f", "heading_2", "Fáze"), blk("o", "heading_2", "Odpověď"), blk(A, "paragraph", "x")];
    expect(answerStart(top)).toEqual({ start: 2, anchorId: "o" });
  });
  it("falls back to after the Fáze toggle, then the whole page", () => {
    expect(answerStart([blk("f", "heading_2", "Fáze"), blk(A, "paragraph", "x")])).toEqual({ start: 1, anchorId: "f" });
    expect(answerStart([blk(A, "paragraph", "x")])).toEqual({ start: 0, anchorId: null });
  });
});

describe("toAnswerBlock", () => {
  it("keeps formatting and links", () => {
    const b = toAnswerBlock(
      {
        id: A,
        type: "paragraph",
        paragraph: { rich_text: [{ plain_text: "Linux", annotations: { bold: true }, href: "https://kernel.org" }, { plain_text: " je OS" }] },
      },
      null,
      0,
    );
    expect(b.text).toBe("Linux je OS");
    expect(b.rich[0]).toEqual({ text: "Linux", bold: true, href: "https://kernel.org" });
    expect(b.editable).toBe(true);
    expect(toAnswerBlock({ id: B, type: "image", image: {} }, null, 0).editable).toBe(false);
  });
});

describe("buildEdit", () => {
  const original = [blk(A, "paragraph", "úvod"), blk(B, "bulleted_list_item", "bod 1"), blk(C, "bulleted_list_item", "pod", B, 1)];

  it("sends only changed text, deletes, and new blocks grouped after their sibling", () => {
    const d: DraftBlock[] = toDraft(original);
    d[0].text = "úvod nový";
    d.splice(3, 0, { key: "n1", type: "bulleted_list_item", parentId: null, depth: 0, text: "bod 2", editable: true });
    d.splice(4, 0, { key: "n2", type: "bulleted_list_item", parentId: null, depth: 0, text: "bod 3", editable: true });
    d.push({ key: "n3", type: "paragraph", parentId: null, depth: 0, text: "   ", editable: true });
    d[2].deleted = true;
    expect(buildEdit(d)).toEqual({
      updates: [{ id: A, text: "úvod nový", base: "úvod" }],
      deletes: [{ id: C, base: "pod" }],
      inserts: [
        {
          parentId: null,
          afterId: B,
          blocks: [
            { type: "bulleted_list_item", text: "bod 2" },
            { type: "bulleted_list_item", text: "bod 3" },
          ],
        },
      ],
    });
  });

  it("puts a first line of an empty answer at the anchor", () => {
    expect(buildEdit([{ key: "n", type: "paragraph", parentId: null, depth: 0, text: "x", editable: true }]).inserts).toEqual([
      { parentId: null, afterId: null, blocks: [{ type: "paragraph", text: "x" }] },
    ]);
  });
});

describe("parseAnswerEdit + checkEdit", () => {
  const current = [blk(A, "paragraph", "úvod"), blk(B, "image", "")];

  it("refuses bad bodies and unknown types", () => {
    expect(parseAnswerEdit(null)).toBeNull();
    expect(parseAnswerEdit({ updates: [{ id: "x", text: "a", base: "" }] })).toBeNull();
    expect(parseAnswerEdit({ inserts: [{ parentId: null, afterId: null, blocks: [{ type: "image", text: "" }] }] })).toBeNull();
    expect(parseAnswerEdit({ updates: [{ id: A, text: "a", base: "úvod" }] })).toEqual({
      updates: [{ id: A, text: "a", base: "úvod" }],
      deletes: [],
      inserts: [],
    });
  });

  it("refuses blocks outside the answer, non-text blocks and text changed in Notion", () => {
    expect(checkEdit({ updates: [{ id: A, text: "a", base: "úvod" }], deletes: [], inserts: [] }, current)).toBeNull();
    expect(checkEdit({ updates: [{ id: A, text: "a", base: "starý" }], deletes: [], inserts: [] }, current)?.status).toBe(409);
    expect(checkEdit({ updates: [], deletes: [{ id: B, base: "" }], inserts: [] }, current)?.status).toBe(404);
    expect(checkEdit({ updates: [], deletes: [{ id: C, base: "" }], inserts: [] }, current)?.status).toBe(404);
    expect(checkEdit({ updates: [], deletes: [], inserts: [{ parentId: null, afterId: C, blocks: [] }] }, current)?.status).toBe(404);
  });
});

it("toRichText splits long text under the 2000 limit", () => {
  const parts = toRichText("a".repeat(4500));
  expect(parts.map((p) => p.text.content.length)).toEqual([2000, 2000, 500]);
});
