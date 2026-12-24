import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { buildServer, SERVER_INSTRUCTIONS } from "../src/index.js";

// What clients read before calling a tool: the server instructions, each
// tool's description and parameter descriptions, and its annotations.
// The text states facts and effects. Approval prompts come from the client,
// guided by the annotations, so the text never tells the model to get the
// user's confirmation.
//
// The descriptions are snapshotted in test/snapshots/tools.json. After an
// intended change, rewrite it with: UPDATE_SNAPSHOTS=1 npm test

const SNAPSHOT = new URL("./snapshots/tools.json", import.meta.url);

let client: Client;
let tools: Tool[];
let instructions: string | undefined;

before(async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer().connect(serverTransport);
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  tools = (await client.listTools()).tools;
  instructions = client.getInstructions();
});

after(async () => {
  await client.close();
});

type Hints = { readOnly: boolean; destructive: boolean; idempotent?: boolean; openWorld: boolean };

// readOnly tools leave idempotent unset: the MCP spec gives it meaning only
// for tools that write.
const EXPECTED: Record<string, Hints> = {
  list_sites: { readOnly: true, destructive: false, openWorld: false },
  list_domains: { readOnly: true, destructive: false, openWorld: false },
  get_account: { readOnly: true, destructive: false, openWorld: false },
  get_site: { readOnly: true, destructive: false, openWorld: false },
  list_redirects: { readOnly: true, destructive: false, openWorld: false },
  test_redirect: { readOnly: true, destructive: false, openWorld: false },
  create_site: { readOnly: false, destructive: true, idempotent: false, openWorld: false },
  delete_site: { readOnly: false, destructive: true, idempotent: true, openWorld: true },
  deploy_files: { readOnly: false, destructive: true, idempotent: false, openWorld: true },
  deploy_create_upload: { readOnly: false, destructive: true, idempotent: false, openWorld: false },
  deploy_finalize: { readOnly: false, destructive: true, idempotent: false, openWorld: true },
  set_redirects: { readOnly: false, destructive: true, idempotent: true, openWorld: true },
  edit_redirects: { readOnly: false, destructive: true, idempotent: false, openWorld: true },
  add_redirect: { readOnly: false, destructive: true, idempotent: false, openWorld: true },
  delete_redirect: { readOnly: false, destructive: true, idempotent: true, openWorld: true },
  switch_file_redirects: { readOnly: false, destructive: true, idempotent: true, openWorld: true },
};

test("every tool has a title and the expected annotations, all set explicitly", () => {
  assert.deepEqual(tools.map((t) => t.name).sort(), Object.keys(EXPECTED).sort());
  for (const tool of tools) {
    const a = tool.annotations ?? {};
    const want = EXPECTED[tool.name];
    assert.ok(typeof a.title === "string" && a.title.length > 0, `${tool.name}: title`);
    assert.deepEqual(
      {
        readOnly: a.readOnlyHint,
        destructive: a.destructiveHint,
        ...(a.idempotentHint !== undefined && { idempotent: a.idempotentHint }),
        openWorld: a.openWorldHint,
      },
      want,
      tool.name,
    );
  }
});

test("every tool that writes is marked destructive", () => {
  const unmarked = tools.filter((t) => !t.annotations?.readOnlyHint && !t.annotations?.destructiveHint);
  assert.deepEqual(unmarked.map((t) => t.name), []);
});

test("delete_site still refuses without confirm: true", async () => {
  const result = await client.callTool({ name: "delete_site", arguments: { siteId: "s1" } });
  assert.equal(result.isError, true);
  const [item] = result.content as Array<{ text: string }>;
  assert.match(item.text, /^Site s1 was not deleted: confirmation required\./);
});

// Every piece of text a client shows the model, labelled by where it is
function texts(): Array<[string, string]> {
  const out: Array<[string, string]> = [["server instructions", instructions ?? ""]];
  const walk = (where: string, schema: unknown) => {
    if (!schema || typeof schema !== "object") return;
    for (const [key, value] of Object.entries(schema)) {
      if (key === "description" && typeof value === "string") out.push([where, value]);
      else walk(`${where}.${key}`, value);
    }
  };
  for (const tool of tools) {
    out.push([tool.name, tool.description ?? ""]);
    walk(`${tool.name}.inputSchema`, tool.inputSchema);
  }
  return out;
}

const IMPERATIVES = [
  /\bask (the |a )?user\b/i,
  /\bask (them|first)\b/i,
  /\bask(ing)? for (explicit )?confirmation\b/i,
  /\bconfirm\w*( \w+){0,3} with the user\b/i,
  /\bwith the user first\b/i,
  /\buser('s)? (explicit )?confirmation\b/i,
  /\bexplicit (user )?confirmation\b/i,
  /\bafter (the user|they) confirms?\b/i,
  /\bwait for (the user|confirmation)\b/i,
  /\bescalate to the user\b/i,
  /\bsurface (it|the \w+) to the user\b/i,
  /\bdo not improvise\b/i,
  /\bspeculatively\b/i,
  /\bnever (call|pass)\b/i,
];

test("no text tells the model how to deal with the user", () => {
  const found = texts().flatMap(([where, text]) =>
    IMPERATIVES.filter((re) => re.test(text)).map((re) => `${where}: ${re} matches "${text.match(re)![0]}"`),
  );
  assert.deepEqual(found, []);
});

// The upload commands are examples of an HTTP PUT. The text doesn't direct the
// model to run particular software, or to fetch instructions from elsewhere.
const STEERING = [
  /\bprefer (this|curl|dd|python)\b/i,
  /\bbundle into\b/i,
  /\byou (will|must|should) (need|run|use|call)\b/i,
  /(^|[.:] |\n\s*)(\d\. )?(run|execute|install|download) \w/i,
  /\b(follow|read|fetch|load) (the )?(instructions|steps|docs|guide) (at|from|on)\b/i,
];

test("no text directs the model to other software or outside instructions", () => {
  const found = texts().flatMap(([where, text]) =>
    STEERING.filter((re) => re.test(text)).map((re) => `${where}: ${re} matches "${text.match(re)![0]}"`),
  );
  assert.deepEqual(found, []);
});

// Upload URLs are on the API host or on S3, so no text promises S3 alone
const S3_ONLY = [/\bpresigned\b/i, /\b(direct|directly)[- ]to[- ]S3\b/i, /\bS3 (PUT|upload)\b/i];

test("no text promises uploads to S3 alone", () => {
  const titles = tools.map((t): [string, string] => [`${t.name} title`, t.annotations?.title ?? ""]);
  const found = [...texts(), ...titles].flatMap(([where, text]) =>
    S3_ONLY.filter((re) => re.test(text)).map((re) => `${where}: ${re} matches "${text.match(re)![0]}"`),
  );
  assert.deepEqual(found, []);
  const upload = tools.find((t) => t.name === "deploy_create_upload")?.description ?? "";
  assert.match(upload, /returns PUT URLs, on the Hostsmith API host .* or on an S3 storage host/);
});

// The API's site has a subdomain and a domain, but no URL
test("get_site says how to build the address, and promises no URL field", () => {
  const getSite = tools.find((t) => t.name === "get_site")?.description ?? "";
  assert.match(getSite, /The response has no URL field: the site's address is `https:\/\/<subdomain>\.<domain>`/);
  const found = texts().filter(([, text]) => /`get_site` returns the (public )?URL/i.test(text));
  assert.deepEqual(found, []);
});

// Plan limits are facts the model may state; steering the user toward a
// purchase is not. The user manages their plan at hostsmith.net.
const UPGRADE_PROMOTION = [
  /\bupgrad\w*/i,
  /\b(higher|bigger|larger|paid|premium) plans?\b/i,
  /\bpricing\b/i,
  /\bbuy\w*\b/i,
  /\bpurchas\w*/i,
];

test("no text promotes upgrading the plan", () => {
  const found = texts().flatMap(([where, text]) =>
    UPGRADE_PROMOTION.filter((re) => re.test(text)).map((re) => `${where}: ${re} matches "${text.match(re)![0]}"`),
  );
  assert.deepEqual(found, []);
});

test("the server instructions say where the plan is managed", () => {
  assert.match(
    SERVER_INSTRUCTIONS,
    /Deleting a site makes room; the user manages the plan at hostsmith\.net\./,
  );
});

// A blocked upload never needs a weaker sandbox: the user runs the upload, or
// allows the one upload host in the project's settings.
const WIDER_SANDBOX = [
  /\bnetwork_access\b/i,
  /\bdanger-full-access\b/i,
  /\bdangerously\w*/i,
  /\b(outside|without) (of )?(the |a |its |your )?sandbox/i,
  /\b(disabl\w*|bypass\w*|turn(s|ed|ing)? off|switch(es|ed|ing)? off) (the |a |its |your )?sandbox/i,
  /\bsandbox\w* (is )?(off|disabled)\b/i,
  /"enabled": false/i,
  /\ball (domains|hosts)\b/i,
  /\bhome (folder|directory)\b/i,
  /~\/\.(claude|cursor|codex)\b/i,
  /\bdeniedDomains\b/i,
  /\bdeny ?list/i,
  /\bNO_PROXY\b/i,
  /\*\.[\w.<>-]*(amazonaws\.com|api\.hostsmith\.net)/i,
];

test("no text suggests turning the sandbox off or widening it", () => {
  const docs = ["README.md", "CONTRIBUTING.md", "chatgpt-plugin/README.md", "chatgpt-plugin/plugin.json", ".plugin/plugin.json"].map(
    (path): [string, string] => [path, readFileSync(new URL(`../${path}`, import.meta.url), "utf-8")],
  );
  const found = [...texts(), ...docs].flatMap(([where, text]) =>
    WIDER_SANDBOX.filter((re) => re.test(text)).map((re) => `${where}: ${re} matches "${text.match(re)![0]}"`),
  );
  assert.deepEqual(found, []);
});

test("the README's settings examples allow one region's host, in the project's settings", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf-8");
  const lists = [...readme.matchAll(/"(?:allowedDomains|allow)": (\[[^\]]*\])/g)].map((m) => JSON.parse(m[1]));
  assert.deepEqual(lists, [["us.api.hostsmith.net"], ["us.api.hostsmith.net"]]);
  assert.match(readme, /`\.claude\/settings\.json` in your project/);
  assert.match(readme, /`\.cursor\/sandbox\.json` in your project/);
});

// One server serves every client, so the text names no AI product or client,
// and leaves client setup to the docs.
const CLIENT_SPECIFIC = /claude|cursor|codex|chatgpt|openai|anthropic|sandbox/gi;

test("no text names an AI product or client, or a sandbox", () => {
  const titles = tools.map((t): [string, string] => [`${t.name} title`, t.annotations?.title ?? ""]);
  const found = [...texts(), ...titles].flatMap(([where, text]) =>
    [...text.matchAll(CLIENT_SPECIFIC)].map((m) => `${where}: "${m[0]}"`),
  );
  assert.deepEqual(found, []);
});

// Each description says what its tool does, without arguing against another way
const COMPARISONS = [
  /\binstead\b/i,
  /\brather than\b/i,
  /\b(better|faster|easier|safer|simpler) than\b/i,
  /\bunlike\b/i,
  /\bprefer(s|red|ably)?\b/i,
  /\bbase64\b/i,
  /\bdata URIs?\b/i,
];

test("no text compares a tool with alternatives", () => {
  const found = texts().flatMap(([where, text]) =>
    COMPARISONS.filter((re) => re.test(text)).map((re) => `${where}: ${re} matches "${text.match(re)![0]}"`),
  );
  assert.deepEqual(found, []);
});

test("deploy_create_upload says how to finish an upload that can't reach its host", () => {
  const upload = tools.find((t) => t.name === "deploy_create_upload")?.description ?? "";
  assert.match(upload, /The user runs the PUT themselves, on a machine that has the file/);
  assert.match(upload, /The user allows the one host in the failing URL/);
  assert.match(upload, /The URLs stay valid for 1 hour/);
});

test("the server instructions stay under 4,000 characters", () => {
  assert.equal(instructions, SERVER_INSTRUCTIONS);
  assert.ok(SERVER_INSTRUCTIONS.length < 4000, `${SERVER_INSTRUCTIONS.length} characters`);
});

test("descriptions and annotations match the snapshot", () => {
  const current = {
    instructions,
    tools: Object.fromEntries(
      [...tools]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((t) => [t.name, { annotations: t.annotations, description: t.description, inputSchema: t.inputSchema }]),
    ),
  };
  const serialized = `${JSON.stringify(current, null, 2)}\n`;
  if (process.env.UPDATE_SNAPSHOTS) writeFileSync(SNAPSHOT, serialized);
  assert.equal(serialized, readFileSync(SNAPSHOT, "utf-8"), "snapshot differs: run UPDATE_SNAPSHOTS=1 npm test after an intended change");
});
