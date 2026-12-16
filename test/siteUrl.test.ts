import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/index.js";

// delete_site and deploy_finalize name the site's address, built from its
// subdomain and domain. An apex site has an empty subdomain.

const SITES: Record<string, { subdomain: string; domain: string }> = {
  named: { subdomain: "blog", domain: "example.com" },
  apex: { subdomain: "", domain: "example.com" },
};

const api = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const id = req.url!.split("/")[3];
    const body = req.method === "GET" ? { id, ...SITES[id] } : { status: req.method === "DELETE" ? "deleting" : "processing" };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
});

let client: Client;
const saved = { url: process.env.HOSTSMITH_BASE_URL, token: process.env.HOSTSMITH_ACCESS_TOKEN };

before(async () => {
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  process.env.HOSTSMITH_BASE_URL = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  process.env.HOSTSMITH_ACCESS_TOKEN = "test-token";
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer().connect(serverTransport);
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
});

after(async () => {
  await client.close();
  if (saved.url === undefined) delete process.env.HOSTSMITH_BASE_URL;
  else process.env.HOSTSMITH_BASE_URL = saved.url;
  if (saved.token === undefined) delete process.env.HOSTSMITH_ACCESS_TOKEN;
  else process.env.HOSTSMITH_ACCESS_TOKEN = saved.token;
  api.closeAllConnections();
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

async function callText(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  const [item] = result.content as Array<{ text: string }>;
  assert.ok(!result.isError, item.text);
  return item.text;
}

for (const [siteId, url] of [["named", "https://blog.example.com"], ["apex", "https://example.com"]]) {
  test(`delete_site names the ${siteId} site's address`, async () => {
    const text = await callText("delete_site", { siteId, confirm: true });
    assert.equal(text, `Deleted site ${siteId} (${url}). The URL stops working shortly and content cannot be recovered.`);
  });

  test(`deploy_finalize names the ${siteId} site's address`, async () => {
    const text = await callText("deploy_finalize", { siteId, versionId: "v1" });
    assert.equal(text, `Deploy finalized for ${url}. Version: v1, Status: processing`);
  });
}
