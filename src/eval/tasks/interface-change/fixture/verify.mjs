import assert from "node:assert/strict";
import { formatLabel } from "./src/label.mjs";
import {
  pageFooter,
  pageHeading,
  pageTitle,
} from "./src/pages.mjs";

assert.equal(formatLabel("welcome", "title"), "Welcome");
assert.equal(formatLabel("Settings", "upper"), "SETTINGS");
assert.equal(formatLabel("Goodbye", "lower"), "goodbye");

assert.equal(pageTitle, "Welcome");
assert.equal(pageHeading, "SETTINGS");
assert.equal(pageFooter, "goodbye");

console.log("ok");
