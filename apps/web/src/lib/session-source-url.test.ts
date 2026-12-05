import assert from "node:assert/strict";
import test from "node:test";
import { getSessionHref } from "./session-source-url.js";

void test("session source links support T3, including escaped delegated-thread identities", () => {
  assert.equal(getSessionHref(null), null);
  assert.equal(getSessionHref("https://example.com/session"), "https://example.com/session");
  assert.equal(getSessionHref("t3-thread://v2/env/thread"), "https://app.t3.codes/threads/env/thread");
  assert.equal(
    getSessionHref("t3-thread://v2/env/thread:delegated-task:command%3Amcp%3Aabc"),
    "https://app.t3.codes/threads/env/thread%3Adelegated-task%3Acommand%253Amcp%253Aabc"
  );
  for (const source of ["t3-thread://v2/", "t3-thread://v2/env", "t3-thread://v2//thread", "t3-thread://v2/env/"]) {
    assert.equal(getSessionHref(source), null);
  }
});
