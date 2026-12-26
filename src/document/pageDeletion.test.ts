import { describe, expect, it } from "vitest";
import { blankAnnotation } from "../annotations/model";
import { serializeChanges } from "../annotations/serialize";
import { planDeletion, type DeletionState } from "./pageDeletion";

const initial = (page: number): DeletionState => ({
  deleted: [], page, model: { items: {}, pristine: {} },
});

describe("deferred page deletion", () => {
  it("maps repeated and overlapping logical indices to unique original indices", () => {
    const first = planDeletion(9, initial(5), [4, 1, 4, 5]);
    expect(first.deleted).toEqual([1, 4, 5]);
    expect(first.page).toBe(4); // original page 7
    const second = planDeletion(6, first, [3, 5, 4]);
    expect(second.deleted).toEqual([1, 4, 5, 6, 7, 8]);
    expect(second.page).toBe(3);
    expect(first.deleted).toEqual([1, 4, 5]);
  });

  it("continues at the first selected slot when deleting elsewhere", () => {
    expect(planDeletion(8, initial(1), [4, 2, 3]).page).toBe(3);
    expect(planDeletion(8, initial(7), [0, 2]).page).toBe(1);
    expect(planDeletion(8, initial(8), [7]).page).toBe(7);
  });

  it("rejects invalid selections and never removes the entire document", () => {
    for (const pages of [[0, 1, 2], [-1], [3], [1.5], []]) {
      expect(() => planDeletion(3, initial(1), pages)).toThrow(RangeError);
    }
  });

  it("preserves only the real annotation diff, in the new page coordinates", () => {
    const a = { ...blankAnnotation("note", 2, [0, 0, 20, 20]), ref: "7R" };
    const b = { ...a, id: "b", page: 1, ref: "8R" };
    const added = blankAnnotation("note", 3, [0, 0, 20, 20]);
    const before = initial(2);
    before.model = { pristine: { [a.id]: a, b }, items: { [a.id]: { ...a, contents: "edited" }, b, [added.id]: added } };
    const { model } = planDeletion(4, before, [1]);
    const diff = serializeChanges(model, null, null).changes.annotations;
    expect(diff.delete).toEqual([]);
    expect(diff.add.map(x => x.pageIndex)).toEqual([2]);
    expect(diff.modify.map(x => [x.ref, x.annotation.pageIndex, x.annotation.contents])).toEqual([["7R", 1, "edited"]]);
    expect(model.items.b).toBeUndefined();
    expect(before.model.items.b.page).toBe(1);
    expect(before.model.items[a.id].page).toBe(2);
  });
});
