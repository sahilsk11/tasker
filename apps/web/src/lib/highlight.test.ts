import assert from "node:assert/strict";
import test from "node:test";
import { highlightQueryTerms } from "./highlight.js";

void test("highlights query terms without treating them as patterns", () => {
  assert.deepEqual(highlightQueryTerms("Fix the Deploy (now)", "deploy (now)"), [
    { match: false, text: "Fix the " },
    { match: true, text: "Deploy" },
    { match: false, text: " (" },
    { match: true, text: "now" },
    { match: false, text: ")" }
  ]);
});
