import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createFetchHandler } from "../src/index.js";

// create_site answers the API's JSON unchanged, then a line saying the new
// site is empty until something is deployed to it.

let reply: { status: number; body: unknown } = { status: 201, body: {} };

const api = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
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
  reply = { status: 201, body: {} };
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

async function createSite(args: Record<string, unknown>): Promise<{ texts: string[]; isError?: boolean }> {
  const result = await rpc("tools/call", { name: "create_site", arguments: args });
  return { texts: result.content.map((item: { text: string }) => item.text), isError: result.isError };
}

test("create_site names the new site's address and says it is empty until a deploy", async () => {
  const body = { siteId: "s1", subdomain: "quiet-fox", domain: "us.hostsmith.link", url: "https://quiet-fox.us.hostsmith.link" };
  reply = { status: 201, body };
  const { texts, isError } = await createSite({ domain: "us.hostsmith.link" });

  assert.equal(isError, undefined, texts.join("\n"));
  assert.deepEqual(JSON.parse(texts[0]), body);
  assert.equal(
    texts[1],
    "Site created at https://quiet-fox.us.hostsmith.link. It has no files yet and stays empty until you deploy to it: use deploy_files for small inline text, or deploy_create_upload + deploy_finalize for binaries or files over ~1 MB.",
  );
});

test("create_site leaves out the address when the API returns no url", async () => {
  reply = { status: 201, body: { siteId: "s1" } };
  const { texts } = await createSite({ domain: "example.com", subdomain: "docs" });

  assert.deepEqual(JSON.parse(texts[0]), { siteId: "s1" });
  assert.equal(
    texts[1],
    "Site created. It has no files yet and stays empty until you deploy to it: use deploy_files for small inline text, or deploy_create_upload + deploy_finalize for binaries or files over ~1 MB.",
  );
});

test("create_site points a new redirect host at the redirect tools, not the deploy tools", async () => {
  reply = { status: 201, body: { siteId: "h1", url: "https://go.example.com" } };
  const { texts } = await createSite({ domain: "example.com", subdomain: "go", kind: "redirect" });

  assert.equal(
    texts[1],
    "Redirect host created at https://go.example.com. It forwards nothing until you add its rules with set_redirects or add_redirect.",
  );
});

test("create_site's description says the new site serves nothing until a deploy", async () => {
  const { tools } = await rpc("tools/list", {});
  const description: string = tools.find((tool: { name: string }) => tool.name === "create_site").description;
  assert.match(description, /has no files and serves nothing until you deploy to it/);
});
