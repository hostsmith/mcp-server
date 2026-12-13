#!/usr/bin/env node
// Check the Hostsmith ChatGPT plugin package and build its ZIP.
//
// The ZIP is what gets uploaded at platform.openai.com/plugins for the
// ChatGPT directory (developers.openai.com/plugins/build/plugins, "Package
// your plugin"; developers.openai.com/plugins/deploy/submission). It holds,
// at its root: plugin.json, mcp.json and assets/. README.md, schemas/, this
// script and its tests stay out.
//
// Before it writes anything, the script checks the package:
//   - plugin.json and mcp.json against the Agent Plugins 1.0.0 schemas, kept
//     in schemas/ so the check works offline. The OAuth block on the server
//     entry, extensions["com.openai"].auth, is OpenAI's extension, which the
//     portable mcp schema doesn't list, so it's checked by the rules below;
//   - the listing limits from the submission docs: displayName and
//     shortDescription up to 30 characters, longDescription up to 4000, HTTPS
//     URLs, square icons from 48x48, five positive and three negative test
//     cases, one remote MCP server with OAuth and no headers;
//   - the copy rules: no "free", "unlimited" or "sovereign", no prices,
//     plans, trials or upgrades, no "MCP" or "Plugin" in the name, no em or
//     en dashes.
//
// Node's standard library only: no dependencies.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";

const USAGE = `Usage:
  node chatgpt-plugin/build.mjs              check and build
  node chatgpt-plugin/build.mjs --check      check only
  node chatgpt-plugin/build.mjs --out x.zip  build to another path

The ZIP lands in chatgpt-plugin/dist/ (gitignored) as
hostsmith-chatgpt-plugin-<version>.zip, unless --out says otherwise. The
same inputs give the same bytes on the same Node version.`;

export const ROOT = path.dirname(fileURLToPath(import.meta.url));

// What goes in the ZIP: these files and everything under assets/
const ZIP_FILES = ["plugin.json", "mcp.json"];
const ZIP_DIRS = ["assets"];

const MAX_ICON_BYTES = 5 * 1024 * 1024;
const MIN_ICON_PX = 48;
const MAX_ICON_PX = 4096;

// Keys the submission rejects or the public directory can't take
const FORBIDDEN_KEYS = new Set(["test_credentials", "reviewer_instructions", "apps", "hooks"]);

const BANNED_LISTING_WORDS = /\b(free|unlimited|sovereign)\b/i;
const PRICE_WORDS =
  /([$€£]\s?\d|\b(price|prices|pricing|plan|plans|trial|discount|promotion|subscription|subscribe|upgrade)\b)/i;
const NAME_WORDS = /\b(mcp|plugin)\b/i;
const LONG_DASHES = /[\u2013\u2014]/;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

/** The package breaks a rule; the message lists every problem. */
export class PackageError extends Error {}

// Length in code points, as the listing counts characters
const len = (s) => [...s].length;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const repr = (v) => JSON.stringify(v);

// --- JSON Schema, the subset the two Agent Plugins schemas use ------------

function typeOk(value, expected) {
  switch (expected) {
    case "object":
      return isObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number";
    default:
      return true;
  }
}

/**
 * The ways `value` breaks `schema`. Covers $ref, oneOf, type, const,
 * required, properties, additionalProperties, propertyNames, items,
 * minLength, maxLength, pattern, not and enum: all the two schemas use.
 */
export function schemaErrors(value, schema, root = schema, where = "$") {
  if ("$ref" in schema) {
    const ref = schema.$ref;
    if (!ref.startsWith("#/")) return [`${where}: unsupported $ref ${ref}`];
    let target = root;
    for (const part of ref.slice(2).split("/")) target = target[part];
    return schemaErrors(value, target, root, where);
  }

  if ("oneOf" in schema) {
    const matches = schema.oneOf.filter((s) => schemaErrors(value, s, root, where).length === 0);
    if (matches.length !== 1) return [`${where}: matches ${matches.length} of the oneOf choices, not exactly one`];
  }

  const errors = [];
  if ("type" in schema && !typeOk(value, schema.type)) return [`${where}: should be ${schema.type}`];
  if ("const" in schema && !isDeepStrictEqual(value, schema.const)) errors.push(`${where}: should be ${repr(schema.const)}`);

  if (typeof value === "string") {
    if ("minLength" in schema && len(value) < schema.minLength) errors.push(`${where}: shorter than ${schema.minLength}`);
    if ("maxLength" in schema && len(value) > schema.maxLength) errors.push(`${where}: longer than ${schema.maxLength}`);
    if ("pattern" in schema && !new RegExp(schema.pattern, "u").test(value)) {
      errors.push(`${where}: doesn't match ${schema.pattern}`);
    }
  }

  if (Array.isArray(value) && "items" in schema) {
    value.forEach((item, i) => errors.push(...schemaErrors(item, schema.items, root, `${where}[${i}]`)));
  }

  if (isObject(value)) {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${where}: missing ${key}`);
    }
    const props = schema.properties ?? {};
    const extra = schema.additionalProperties ?? true;
    const names = schema.propertyNames;
    for (const [key, item] of Object.entries(value)) {
      if (names !== undefined) errors.push(...schemaErrors(key, names, root, `${where} key ${repr(key)}`));
      if (Object.hasOwn(props, key)) errors.push(...schemaErrors(item, props[key], root, `${where}.${key}`));
      else if (extra === false) errors.push(`${where}: ${key} isn't allowed`);
      else if (isObject(extra)) errors.push(...schemaErrors(item, extra, root, `${where}.${key}`));
    }
  }

  if ("not" in schema && schemaErrors(value, schema.not, root, where).length === 0) {
    errors.push(`${where}: matches a value it must not`);
  }
  if ("enum" in schema && !schema.enum.some((v) => isDeepStrictEqual(v, value))) {
    errors.push(`${where}: not one of ${repr(schema.enum)}`);
  }
  return errors;
}

// --- Package rules ---------------------------------------------------------

/** Every string in a JSON value, with its path */
function* strings(value, where = "$") {
  if (typeof value === "string") yield [where, value];
  else if (Array.isArray(value)) for (const [i, item] of value.entries()) yield* strings(item, `${where}[${i}]`);
  else if (isObject(value)) for (const [key, item] of Object.entries(value)) yield* strings(item, `${where}.${key}`);
}

function* keys(value) {
  if (Array.isArray(value)) for (const item of value) yield* keys(item);
  else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      yield key;
      yield* keys(item);
    }
  }
}

function httpsUrl(url) {
  return (
    typeof url === "string" &&
    url.startsWith("https://") &&
    len(url) <= 1024 &&
    !(url.split("/")[2] ?? "").includes("@") &&
    !url.includes("#")
  );
}

/** Width and height of a PNG, read from its IHDR chunk */
export function imageSize(file) {
  const fd = fs.openSync(file, "r");
  const head = Buffer.alloc(24);
  try {
    fs.readSync(fd, head, 0, 24, 0);
  } finally {
    fs.closeSync(fd);
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!head.subarray(0, 8).equals(signature) || head.toString("latin1", 12, 16) !== "IHDR") {
    throw new PackageError(`${path.basename(file)}: not a PNG`);
  }
  return [head.readUInt32BE(16), head.readUInt32BE(20)];
}

function checkIcon(root, ref, field) {
  if (typeof ref !== "string" || !ref.startsWith("./assets/")) return [`interface.${field}: should be a ./assets/ path`];
  const base = path.resolve(root);
  const file = path.resolve(base, ref);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = undefined;
  }
  if (!file.startsWith(base + path.sep) || !stat?.isFile()) return [`interface.${field}: ${ref} isn't in the package`];
  if (stat.size > MAX_ICON_BYTES) return [`interface.${field}: ${ref} is over 5 MiB`];
  if (path.extname(file).toLowerCase() !== ".png") return [`interface.${field}: ${ref}: the check reads PNGs only`];
  const [width, height] = imageSize(file);
  if (width !== height) return [`interface.${field}: ${ref} is ${width}x${height}, not square`];
  if (width < MIN_ICON_PX || width > MAX_ICON_PX) {
    return [`interface.${field}: ${ref} is ${width}px, outside ${MIN_ICON_PX} to ${MAX_ICON_PX}`];
  }
  return [];
}

export function checkPlugin(manifest, schema, root = ROOT) {
  const errors = schemaErrors(manifest, schema);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name ?? "")) {
    errors.push("name: use lowercase letters, numbers and single hyphens");
  }
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version ?? "")) errors.push("version: use a semantic version, such as 1.0.0");
  if (len(manifest.description ?? "") > 4000) errors.push("description: longer than 4000");

  const openai = manifest.extensions?.["com.openai"] ?? {};
  const ui = openai.interface ?? {};
  const limits = { displayName: 30, shortDescription: 30, longDescription: 4000, developerName: 80 };
  for (const [field, limit] of Object.entries(limits)) {
    const value = ui[field];
    if (typeof value !== "string" || !value.trim()) errors.push(`interface.${field}: required`);
    else if (len(value) > limit) errors.push(`interface.${field}: ${len(value)} characters, over ${limit}`);
  }
  if (!ui.category) errors.push("interface.category: required");
  if (NAME_WORDS.test(ui.displayName ?? "")) errors.push("interface.displayName: no MCP or Plugin in the name");

  for (const field of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) {
    if (!httpsUrl(ui[field])) errors.push(`interface.${field}: required, an HTTPS URL up to 1024 characters`);
  }

  let prompts = ui.defaultPrompt ?? [];
  prompts = typeof prompts === "string" ? [prompts] : prompts;
  if (prompts.length > 3 || prompts.some((p) => len(p) > 128 || p.includes("@"))) {
    errors.push("interface.defaultPrompt: up to 3 prompts of 128 characters, no @mentions");
  }
  const caps = ui.capabilities ?? [];
  if (caps.length > 20 || caps.some((c) => len(c) > 120)) {
    errors.push("interface.capabilities: up to 20 items of 120 characters");
  }
  for (const field of ["brandColor", "brandColorDark"]) {
    if (field in ui && !HEX_COLOR.test(ui[field])) errors.push(`interface.${field}: use #RRGGBB`);
  }

  errors.push(...checkIcon(root, ui.logo, "logo"));
  for (const field of ["logoDark", "composerIcon", "composerIconDark"]) {
    if (field in ui) errors.push(...checkIcon(root, ui[field], field));
  }

  // The listing: what the directory shows
  const listing = { description: manifest.description ?? "" };
  for (const [key, value] of Object.entries(ui)) if (typeof value === "string") listing[key] = value;
  caps.forEach((c, i) => (listing[`capabilities[${i}]`] = c));
  prompts.forEach((p, i) => (listing[`defaultPrompt[${i}]`] = p));
  for (const [field, text] of Object.entries(listing)) {
    if (BANNED_LISTING_WORDS.test(text)) errors.push(`${field}: no "free", "unlimited" or "sovereign"`);
    if (PRICE_WORDS.test(text)) errors.push(`${field}: no prices, plans, trials, subscriptions or upgrades in the listing`);
  }

  for (const [where, text] of strings(manifest)) {
    if (LONG_DASHES.test(text)) errors.push(`${where}: use a short dash (-), never an em or en dash`);
  }

  const found = [...new Set(keys(openai))].filter((k) => FORBIDDEN_KEYS.has(k)).sort();
  if (found.length) errors.push(`com.openai: remove ${found.join(", ")}`);

  const review = openai.review ?? {};
  const cases = review.test_cases ?? {};
  const positive = cases.positive ?? [];
  const negative = cases.negative ?? [];
  if (positive.length !== 5 || negative.length !== 3) {
    errors.push(`review.test_cases: ${positive.length} positive and ${negative.length} negative, need 5 and 3`);
  }
  const required = (list, kind, fields) =>
    list.forEach((testCase, i) => {
      for (const field of fields) {
        if (typeof testCase[field] !== "string" || !testCase[field].trim()) {
          errors.push(`review.test_cases.${kind}[${i}].${field}: required, a string`);
        }
      }
    });
  required(positive, "positive", ["description", "prompt", "tools_triggered", "expected_behavior"]);
  required(negative, "negative", ["description", "prompt"]);
  if ("demo_recording_url" in review && !httpsUrl(review.demo_recording_url)) {
    errors.push("review.demo_recording_url: an HTTPS URL");
  }
  return errors;
}

export function checkMcp(config, schema) {
  const servers = config.mcpServers ?? {};
  // The portable schema has no place for OpenAI's extensions on a server
  // entry; check the rest against it, and the auth block below
  const portable = {
    ...config,
    mcpServers: Object.fromEntries(
      Object.entries(servers).map(([name, server]) => [
        name,
        Object.fromEntries(Object.entries(server).filter(([k]) => k !== "extensions")),
      ]),
    ),
  };
  const errors = schemaErrors(portable, schema);
  const entries = Object.entries(servers);
  if (entries.length !== 1) return [...errors, `mcpServers: exactly one server, found ${entries.length}`];

  const [[name, server]] = entries;
  const where = `mcpServers.${name}`;
  if (server.type !== "streamable-http") errors.push(`${where}.type: should be streamable-http`);
  if (!httpsUrl(server.url)) errors.push(`${where}.url: an HTTPS URL`);
  if (server.headers && Object.keys(server.headers).length) errors.push(`${where}.headers: public submissions take no headers`);
  const extensions = server.extensions ?? {};
  if (Object.keys(extensions).some((k) => k !== "com.openai")) errors.push(`${where}.extensions: only com.openai`);

  const auth = extensions["com.openai"]?.auth ?? {};
  if (auth.type !== "oauth") errors.push(`${where} auth.type: should be oauth`);
  for (const field of ["authorizationUrl", "tokenUrl"]) {
    if (!httpsUrl(auth[field])) errors.push(`${where} auth.${field}: required, an HTTPS URL`);
  }
  const mode = auth.client?.mode;
  if (!["dcr", "cimd", "provided"].includes(mode)) errors.push(`${where} auth.client.mode: dcr, cimd or provided`);
  if (mode === "dcr" && !httpsUrl(auth.registrationUrl)) {
    errors.push(`${where} auth.registrationUrl: required for dcr, an HTTPS URL`);
  }
  if ("resource" in auth && !httpsUrl(auth.resource)) errors.push(`${where} auth.resource: an HTTPS URL`);
  for (const [at, text] of strings(config)) {
    if (/(secret|token|key)\s*[:=]/i.test(text)) errors.push(`${at}: looks like a secret; keep secrets out of the ZIP`);
  }
  return errors;
}

export function load(root, name) {
  return JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
}

/** Check the package and return plugin.json; throw PackageError if broken */
export function checkPackage(root = ROOT) {
  const manifest = load(root, "plugin.json");
  const errors = [
    ...checkPlugin(manifest, load(root, "schemas/plugin.schema.json"), root),
    ...checkMcp(load(root, "mcp.json"), load(root, "schemas/mcp.schema.json")),
  ];
  if (errors.length) throw new PackageError(errors.map((e) => `- ${e}`).join("\n"));
  return manifest;
}

/** The files that go in the ZIP, as ZIP names in a fixed order */
export function packageFiles(root = ROOT) {
  const walk = (dir) =>
    fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) => {
      const name = `${dir}/${d.name}`;
      if (d.isDirectory()) return walk(name);
      return d.isFile() && d.name !== ".DS_Store" ? [name] : [];
    });
  const names = [...ZIP_FILES];
  for (const folder of ZIP_DIRS) names.push(...walk(folder).sort());
  return names;
}

// --- ZIP writer: stored names, deflated data, fixed dates ------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const DOS_TIME = 0; // 00:00:00
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
const VERSION_NEEDED = 20; // deflate
const VERSION_MADE_BY = (3 << 8) | 20; // Unix, 2.0
const EXTERNAL_ATTR = 0o644 * 0x10000; // rw-r--r--, as the high 16 bits

/**
 * Write the ZIP, contents at its root, with fixed dates and modes so the
 * same inputs give the same bytes. Returns the names written.
 */
export function buildZip(out, root = ROOT) {
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  const names = packageFiles(root);
  const parts = [];
  const central = [];
  let offset = 0;
  for (const name of names) {
    const data = fs.readFileSync(path.join(root, ...name.split("/")));
    const packed = deflateRawSync(data);
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION_NEEDED, 4);
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra
    parts.push(local, nameBytes, packed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(VERSION_MADE_BY, 4);
    entry.writeUInt16LE(VERSION_NEEDED, 6);
    entry.writeUInt16LE(0, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    // extra, comment, disk, internal attributes: 0
    entry.writeUInt32LE(EXTERNAL_ATTR, 38);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);

    offset += local.length + nameBytes.length + packed.length;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(out, Buffer.concat([...parts, ...central, end]));
  return names;
}

// --- CLI -------------------------------------------------------------------

export function main(argv = process.argv.slice(2)) {
  let check = false;
  let out;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") check = true;
    else if (arg === "--out" && argv[i + 1]) out = argv[++i];
    else if (arg.startsWith("--out=")) out = arg.slice(6);
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      return 0;
    } else {
      console.error(`Unknown argument: ${arg}\n\n${USAGE}`);
      return 2;
    }
  }

  let manifest;
  try {
    manifest = checkPackage();
  } catch (e) {
    if (!(e instanceof PackageError)) throw e;
    console.error(`The package has problems:\n${e.message}`);
    return 1;
  }
  console.log("Package checks passed.");
  if (check) return 0;

  out ??= path.join(ROOT, "dist", `hostsmith-chatgpt-plugin-${manifest.version}.zip`);
  const names = buildZip(out);
  console.log(`Wrote ${path.relative(process.cwd(), out) || out} with ${names.length} files:`);
  for (const name of names) console.log(`  ${name}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
