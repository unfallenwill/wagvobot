import { describe, expect, it } from "vitest";
import { cn } from "./utils.js";

describe("cn", () => {
  it("merges class names", () => {
    expect(cn("flex", "items-center")).toBe("flex items-center");
  });

  it("drops a conflicting tailwind utility", () => {
    expect(cn("p-2", "p-4")).toBe("p-4");
  });

  it("ignores falsy class names", () => {
    // The value is read at runtime on purpose: a compile-time constant here
    // would be a constant binary expression.
    const falsy: boolean = Boolean(0);
    expect(cn("flex", falsy && "hidden", undefined)).toBe("flex");
  });
});
