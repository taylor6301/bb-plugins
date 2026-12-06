import { describe, expect, it, vi } from "vitest";
import { AddressPicker, pinnedLookup } from "./endpoints";

describe("front-end address choice", () => {
  const A = "150.171.27.10";
  const B = "150.171.28.10";

  it("moves to another address after a refusal and sticks with the one that works", () => {
    let now = 0;
    const picker = new AddressPicker(1000, () => now);
    expect(picker.pick([A, B])).toBe(A);
    picker.refused(A);
    expect(picker.pick([A, B])).toBe(B);
    picker.worked(B);
    now = 5000;
    // A is allowed again, but B is still preferred because it worked last.
    expect(picker.pick([A, B])).toBe(B);
    picker.refused(B);
    expect(picker.pick([A, B])).toBe(A);
  });

  it("falls back to the longest-ago refusal when every address refused", () => {
    let now = 0;
    const picker = new AddressPicker(1000, () => now);
    picker.refused(A);
    now = 10;
    picker.refused(B);
    expect(picker.pick([A, B])).toBe(A);
    expect(picker.pick([])).toBeNull();
  });

  it("answers a lookup with the pinned address in both callback shapes", () => {
    const lookup = pinnedLookup(B);
    const one = vi.fn();
    lookup("speech.platform.bing.com", {}, one);
    expect(one).toHaveBeenCalledWith(null, B, 4);
    const all = vi.fn();
    lookup("speech.platform.bing.com", { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [{ address: B, family: 4 }]);
  });
});
