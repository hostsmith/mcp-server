import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { createFetchHandler } from "../src/index.js";

// Some MCP clients send null for an optional argument they don't set. Every
// optional argument, at any depth, takes null exactly as if it were omitted:
// the call passes validation and the API request leaves the argument out.

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

let seen: Seen[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

const api = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined });
    res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
  });
});

before(async () => {
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  process.env.HOSTSMITH_BASE_URL = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

after(async () => {
  delete process.env.HOSTSMITH_BASE_URL;
  api.closeAllConnections();
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

beforeEach(() => {
  seen = [];
  reply = { status: 200, body: {} };
});

function makeToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.sig`;
}

async function rpc(method: string, params: unknown) {
  const handler = createFetchHandler({ hostsmithUrl: "https://hostsmith.net", mcpBaseUrl: "http://localhost:3100" });
  const token = makeToken({ sub: "user-1", scope: "sites:read sites:write", homePartition: "us", exp: Math.floor(Date.now() / 1000) + 3600 });
  const res = await handler(
    new Request("http://localhost:3100/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  const data = (await res.text()).split("\n").find((line) => line.startsWith("data: "));
  assert.ok(data, "expected an SSE data line");
  return JSON.parse(data.slice("data: ".length)).result;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const result = await rpc("tools/call", { name, arguments: args });
  return { text: result.content[0].text, isError: result.isError };
}

test("create_site takes null for kind, subdomain and partition, and sends none of them", async () => {
  reply = { status: 201, body: { siteId: "s1" } };
  const result = await callTool("create_site", { domain: "example.com", subdomain: null, partition: null, kind: null });

  assert.equal(result.isError, undefined, result.text);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "/v1/sites");
  assert.deepEqual(seen[0].body, { domain: "example.com" });
});

test("list_sites with a null partition queries every partition", async () => {
  reply = { status: 200, body: { sites: [] } };
  const result = await callTool("list_sites", { partition: null });

  assert.equal(result.isError, undefined, result.text);
  assert.equal(seen.length, 2);
});

test("list_redirects with null offset and limit sends no query", async () => {
  reply = { status: 200, body: { rules: [] } };
  const result = await callTool("list_redirects", { siteId: "s1", offset: null, limit: null, partition: null });

  assert.equal(result.isError, undefined, result.text);
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].url, "/v1/sites/s1/redirects");
});

test("delete_site with a null confirm refuses, as when it's omitted", async () => {
  const result = await callTool("delete_site", { siteId: "s1", confirm: null });

  assert.equal(result.isError, true);
  assert.match(result.text, /confirmation required/);
  assert.equal(seen.length, 0);
});

test("set_redirects takes null for text, version and a rule's id and status", async () => {
  const result = await callTool("set_redirects", {
    siteId: "s1",
    rules: [{ id: null, from: "/a", to: "/b", status: null }],
    text: null,
    version: null,
    partition: null,
  });

  assert.equal(result.isError, undefined, result.text);
  assert.equal(seen[0].method, "PUT");
  assert.equal(seen[0].headers["if-match"], undefined);
  assert.deepEqual(seen[0].body, { rules: [{ from: "/a", to: "/b" }] });
});

test("edit_redirects takes null for an operation's position and a rule's status", async () => {
  const result = await callTool("edit_redirects", {
    siteId: "s1",
    operations: [{ op: "add", rule: { from: "/a", to: "/b", status: null }, position: null }],
    version: null,
  });

  assert.equal(result.isError, undefined, result.text);
  assert.deepEqual(seen[0].body, { operations: [{ op: "add", rule: { from: "/a", to: "/b" } }] });
});

// The smallest value a JSON schema accepts, with null for every optional
// property, at any depth
type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  minItems?: number;
  anyOf?: JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
};

function sample(schema: JsonSchema): unknown {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf) return sample(schema.anyOf[0]);
  switch (schema.type) {
    case "object":
      return Object.fromEntries(
        Object.entries(schema.properties ?? {}).map(([key, property]) => [
          key,
          schema.required?.includes(key) ? sample(property) : null,
        ]),
      );
    case "array":
      return schema.minItems ? [sample(schema.items ?? {})] : [];
    case "string":
      return "/x";
    case "number":
    case "integer":
      return Math.max(1, schema.minimum ?? 1);
    case "boolean":
      return true;
    default:
      return "x";
  }
}

test("every tool takes null for every optional argument", async () => {
  const { tools } = await rpc("tools/list", {});
  assert.ok(tools.length > 0);
  for (const tool of tools as { name: string; inputSchema: JsonSchema }[]) {
    const result = await callTool(tool.name, sample(tool.inputSchema) as Record<string, unknown>);
    assert.doesNotMatch(result.text, /Input validation error/, `${tool.name}: ${result.text}`);
  }
});
