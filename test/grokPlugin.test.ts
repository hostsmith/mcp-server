import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The Grok Build plugin in grok-plugin/: what it contains, and what its text
// may and may not say.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.join(REPO, "grok-plugin");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

const manifest = JSON.parse(read(".grok-plugin/plugin.json"));
const skill = read("skills/hostsmith/SKILL.md");
const readme = read("README.md");
const texts = { "plugin.json": JSON.stringify(manifest), "SKILL.md": skill, "README.md": readme };

test("the plugin holds only its manifest, MCP config, skill, logo and README", () => {
  const files = fs
    .readdirSync(ROOT, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)))
    .sort();
  assert.deepEqual(files, [
    ".grok-plugin/plugin.json",
    ".mcp.json",
    "README.md",
    "assets/logo.png",
    "skills/hostsmith/SKILL.md",
  ]);
});

test("the manifest names the plugin, a version, the license and a logo that exists", () => {
  assert.equal(manifest.name, "hostsmith");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.license, "MIT");
  assert.ok(fs.existsSync(path.join(ROOT, manifest.logo)));
});

test("the MCP config is the hosted server only, with no headers or secrets", () => {
  assert.deepEqual(JSON.parse(read(".mcp.json")), {
    mcpServers: { hostsmith: { type: "http", url: "https://mcp.hostsmith.net/mcp" } },
  });
});

test("the skill has a name and a description", () => {
  const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
  assert.match(frontmatter, /^name: hostsmith$/m);
  assert.match(frontmatter, /^description: \S.+$/m);
});

test("every tool the skill names exists on the server", () => {
  const snapshot = JSON.parse(fs.readFileSync(path.join(REPO, "test/snapshots/tools.json"), "utf8"));
  const tools = new Set(Object.keys(snapshot.tools));
  const named = [...skill.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]);
  assert.ok(named.length > 0);
  assert.deepEqual(named.filter((name) => !tools.has(name)), []);
});

test("the skill asks for a yes before it deletes a site", () => {
  assert.match(skill, /wait for their yes.*Only then call `delete_site` with `confirm: true`/);
});

test("the text never suggests loosening a sandbox or allowing hosts broadly", () => {
  const banned = [
    /\b(disable|turn(ing)? off|switch(ing)? off|bypass|widen|outside) (of )?(the |your |a )?sandbox/i,
    /sandbox (off|disabled)/i,
    /\*\.[a-z0-9-]+\.[a-z]+/i,
    /\ball (hosts|domains)\b/i,
    /--(yolo|always-approve|dangerously)/i,
    /~\//,
  ];
  for (const [file, text] of Object.entries(texts)) {
    for (const pattern of banned) assert.doesNotMatch(text, pattern, file);
  }
});
