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
