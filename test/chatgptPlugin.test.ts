import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
// @ts-ignore: a plain ES module with no type declarations
import * as plugin from "../chatgpt-plugin/build.mjs";

// The ChatGPT plugin package in chatgpt-plugin/: its checks, and the ZIP
// that chatgpt-plugin/build.mjs writes from it.

const ROOT: string = plugin.ROOT;
const REPO = path.resolve(ROOT, "..");

type Json = any;

const manifest = (): Json => plugin.load(ROOT, "plugin.json");
const pluginSchema = (): Json => plugin.load(ROOT, "schemas/plugin.schema.json");
const mcpConfig = (): Json => plugin.load(ROOT, "mcp.json");
const mcpSchema = (): Json => plugin.load(ROOT, "schemas/mcp.schema.json");
const iface = (m: Json): Json => m.extensions["com.openai"].interface;
const checkPlugin = (m: Json): string[] => plugin.checkPlugin(m, pluginSchema());
const checkMcp = (c: Json): string[] => plugin.checkMcp(c, mcpSchema());
const has = (errors: string[], text: string) => errors.some((e) => e.includes(text));

const tmpDirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatgpt-plugin-"));
  tmpDirs.push(dir);
  return dir;
}
after(() => tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

// The entries of a ZIP, read from its central directory
function readZip(file: string): Map<string, Buffer> {
  const buf = fs.readFileSync(file);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const entries = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    entries.set(name, method === 8 ? inflateRawSync(raw) : raw);
    at += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

test("the package passes its checks", () => {
  assert.deepEqual(checkPlugin(manifest()), []);
  assert.deepEqual(checkMcp(mcpConfig()), []);
});

test("a display name over 30 characters fails", () => {
  const m = manifest();
  iface(m).displayName = "Hostsmith publishing for everyone";
  assert.ok(has(checkPlugin(m), "displayName"));
});

test("Plugin in the display name fails", () => {
  const m = manifest();
  iface(m).displayName = "Hostsmith Plugin";
  assert.ok(has(checkPlugin(m), "MCP or Plugin"));
});

test("banned words, prices and plans in the listing fail", () => {
  const m = manifest();
  iface(m).shortDescription = "Free hosting from $5";
  const errors = checkPlugin(m);
  assert.ok(has(errors, "free"));
  assert.ok(has(errors, "prices"));

  const planned = manifest();
  iface(planned).capabilities.push("Works on every plan");
  assert.ok(has(checkPlugin(planned), "capabilities[5]: no prices, plans"));
});

test("an em dash anywhere in plugin.json fails", () => {
  const m = manifest();
  iface(m).longDescription += " \u2014 more";
  assert.ok(has(checkPlugin(m), "short dash"));
});

test("four positive test cases fail", () => {
  const m = manifest();
  m.extensions["com.openai"].review.test_cases.positive.pop();
  assert.ok(has(checkPlugin(m), "need 5 and 3"));
});

test("reviewer credentials in the manifest fail", () => {
  const m = manifest();
  m.extensions["com.openai"].review.test_credentials = { user: "x" };
  assert.ok(has(checkPlugin(m), "test_credentials"));
});

test("an icon missing from the package fails", () => {
  const m = manifest();
  iface(m).logo = "./assets/nope.png";
  assert.ok(has(checkPlugin(m), "isn't in the package"));
});

test("the icons are square and at least 48px", () => {
  for (const field of ["logo", "logoDark", "composerIcon", "composerIconDark"]) {
    const [width, height] = plugin.imageSize(path.join(ROOT, iface(manifest())[field]));
    assert.equal(width, height, field);
    assert.ok(width >= 48, field);
  }
});

test("headers and auth type none on the server fail", () => {
  const config = mcpConfig();
  const server = config.mcpServers.hostsmith;
  server.headers = { Authorization: "Bearer x" };
  server.extensions["com.openai"].auth.type = "none";
  const errors = checkMcp(config);
  assert.ok(has(errors, "headers"));
  assert.ok(has(errors, "auth.type"));
});

test("a second server fails", () => {
  const config = mcpConfig();
  config.mcpServers.other = structuredClone(config.mcpServers.hostsmith);
  assert.ok(has(checkMcp(config), "exactly one server"));
});

test("the plugin version is not stamped by the release", () => {
  // Each upload of the ZIP is reviewed, so plugin.json's version moves only
  // when a new ZIP is uploaded, never with the npm release.
  const stamping = [
    fs.readFileSync(path.join(REPO, "cog.toml"), "utf8"),
    fs.readFileSync(path.join(REPO, "scripts/stamp-server-json.mjs"), "utf8"),
  ].join("\n");
  assert.doesNotMatch(stamping, /chatgpt-plugin/);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  assert.ok(!pkg.files.some((f: string) => f.startsWith("chatgpt-plugin")), "not in the npm tarball");
});

test("the ZIP has the package at its root and nothing else", () => {
  const out = path.join(tmpDir(), "plugin.zip");
  plugin.buildZip(out);
  const names = [...readZip(out).keys()];
  assert.deepEqual(names.slice(0, 2), ["plugin.json", "mcp.json"]);
  assert.ok(names.every((n) => n === "plugin.json" || n === "mcp.json" || n.startsWith("assets/")), names.join(", "));
  for (const ref of ["logo", "logoDark", "composerIcon", "composerIconDark"]) {
    assert.ok(names.includes(iface(manifest())[ref].slice(2)), ref);
  }
  assert.ok(!names.includes("README.md"));
});

test("the ZIP is reproducible", () => {
  const dir = tmpDir();
  const a = path.join(dir, "a.zip");
  const b = path.join(dir, "b.zip");
  plugin.buildZip(a);
  plugin.buildZip(b);
  assert.ok(fs.readFileSync(a).equals(fs.readFileSync(b)));
});

test("the zipped files are the source files", () => {
  const out = path.join(tmpDir(), "plugin.zip");
  plugin.buildZip(out);
  const entries = readZip(out);
  assert.deepEqual(JSON.parse(entries.get("plugin.json")!.toString("utf8")), manifest());
  for (const [name, data] of entries) {
    assert.ok(data.equals(fs.readFileSync(path.join(ROOT, name))), name);
  }
});
