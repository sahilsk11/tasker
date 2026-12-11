import assert from "node:assert/strict";
import test from "node:test";
import { hasValidApiKey, isValidApiKey, readBearerToken } from "./api-key.js";

const key = "k".repeat(48);

function request(authorization?: string): Pick<Request, "headers"> {
  return new Request("https://tasker.test/api/tasks", {
    headers: authorization === undefined ? {} : { authorization }
  });
}

void test("readBearerToken accepts only the Bearer scheme", () => {
  assert.equal(readBearerToken(`Bearer ${key}`), key);
  assert.equal(readBearerToken(`bearer ${key}`), key);
  assert.equal(readBearerToken(`Basic ${key}`), null);
  assert.equal(readBearerToken(key), null);
  assert.equal(readBearerToken("Bearer"), null);
  assert.equal(readBearerToken("Bearer a b"), null);
  assert.equal(readBearerToken(null), null);
});

void test("hasValidApiKey accepts the configured key", async () => {
  assert.equal(await hasValidApiKey(request(`Bearer ${key}`), key), true);
});

void test("hasValidApiKey rejects wrong, prefix, and longer keys", async () => {
  assert.equal(await hasValidApiKey(request(`Bearer ${"x".repeat(48)}`), key), false);
  assert.equal(await hasValidApiKey(request(`Bearer ${key.slice(0, -1)}`), key), false);
  assert.equal(await hasValidApiKey(request(`Bearer ${key}k`), key), false);
});

void test("hasValidApiKey rejects a missing header and the wrong scheme", async () => {
  assert.equal(await hasValidApiKey(request(), key), false);
  assert.equal(await hasValidApiKey(request(`Basic ${key}`), key), false);
  assert.equal(await hasValidApiKey(request(key), key), false);
});

void test("an unset or empty configured key never authenticates", async () => {
  assert.equal(await isValidApiKey("anything", undefined), false);
  assert.equal(await isValidApiKey("", ""), false);
  assert.equal(await hasValidApiKey(request("Bearer "), ""), false);
});
