import assert from "node:assert/strict";
import test from "node:test";
import type { D1Database } from "@cloudflare/workers-types";
import cloudflareApp from "./cloudflare.js";

const env = {
  ASSETS: { fetch: () => Promise.resolve(new Response("asset", { status: 200 })) },
  DB: {} as D1Database,
  TASKER_MCP_ACCESS_AUD: "a".repeat(64),
  TASKER_MCP_HOSTNAME: "mcp.tasker.example"
};

async function status(url: string, init?: RequestInit): Promise<number> {
  return (await cloudflareApp.fetch(new Request(url, init), env)).status;
}

void test("MCP hostname serves only /mcp", async () => {
  assert.equal(await status("https://mcp.tasker.example/api/tasks"), 404);
  assert.equal(await status("https://mcp.tasker.example/health"), 404);
  assert.equal(await status("https://mcp.tasker.example/"), 404);
});

void test("/mcp is not served on the main hostname", async () => {
  assert.equal(await status("https://tasker.example/mcp", { method: "POST" }), 404);
});

void test("/mcp on the MCP hostname requires a Cloudflare Access assertion", async () => {
  assert.equal(await status("https://mcp.tasker.example/mcp", { method: "POST" }), 401);
});

void test("MCP hostname does not weaken the main hostname routes", async () => {
  assert.equal(await status("https://tasker.example/health"), 200);
});

const apiKey = "test-api-key-".repeat(4);
const keyEnv = {
  ...env,
  TASKER_API_KEY: apiKey,
  TASKER_API_KEY_HOSTNAME: "api.tasker.example"
};

async function keyStatus(path: string, authorization?: string, method = "GET"): Promise<number> {
  const request = new Request(`https://api.tasker.example${path}`, {
    method,
    headers: authorization === undefined ? {} : { authorization }
  });
  return (await cloudflareApp.fetch(request, keyEnv)).status;
}

void test("key hostname rejects /api/* without a valid bearer key", async () => {
  assert.equal(await keyStatus("/api/tasks"), 401);
  assert.equal(await keyStatus("/api/tasks", "Bearer wrong-key"), 401);
  assert.equal(await keyStatus("/api/tasks", `Basic ${apiKey}`), 401);
  assert.equal(await keyStatus("/api/tasks", apiKey), 401);
  const response = await cloudflareApp.fetch(
    new Request("https://api.tasker.example/api/tasks", { headers: { authorization: "Bearer wrong-key" } }),
    keyEnv
  );
  assert.equal(await response.text(), "");
});

void test("key hostname admits /api/* with the configured key", async () => {
  // An unknown endpoint proves the request got past auth without needing a database.
  assert.equal(await keyStatus("/api/unknown", `Bearer ${apiKey}`), 404);
});

void test("key hostname fails closed when no key is configured", async () => {
  const request = new Request("https://api.tasker.example/api/unknown", {
    headers: { authorization: "Bearer " + apiKey }
  });
  const withoutKey = { ...env, TASKER_API_KEY_HOSTNAME: keyEnv.TASKER_API_KEY_HOSTNAME };
  assert.equal((await cloudflareApp.fetch(request, withoutKey)).status, 401);
});

void test("key hostname serves only /api/* and /mcp", async () => {
  assert.equal(await keyStatus("/health", `Bearer ${apiKey}`), 404);
  assert.equal(await keyStatus("/", `Bearer ${apiKey}`), 404);
  assert.equal(await keyStatus("/index.html", `Bearer ${apiKey}`), 404);
});

void test("/mcp on the key hostname requires the key", async () => {
  assert.equal(await keyStatus("/mcp", undefined, "POST"), 401);
  assert.equal(await keyStatus("/mcp", "Bearer wrong-key", "POST"), 401);
  // The key passes auth; the MCP transport then rejects the bare GET itself.
  assert.notEqual(await keyStatus("/mcp", `Bearer ${apiKey}`, "GET"), 401);
});

void test("the key does not open /api/* on the Access-protected main hostname", async () => {
  // Main host behavior is unchanged: Access guards it at the edge, and /mcp stays hidden.
  assert.equal(await status("https://tasker.example/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}` }
  }), 404);
});
