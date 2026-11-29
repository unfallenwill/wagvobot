import test from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slug.mjs";

test("slugify joins words with a dash", () => {
  assert.equal(slugify(" Hello World "), "hello-world");
});

test("slugify keeps one word", () => {
  assert.equal(slugify("Hello"), "hello");
});
