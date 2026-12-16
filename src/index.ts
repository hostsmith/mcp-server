import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { Hostsmith, ApiError } from "@hostsmith/sdk";
import type { Partition } from "@hostsmith/sdk";
import { z } from "zod";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { MCP_SERVER_CARD_PATH, getServerCard } from "./serverCard.js";
import { acceptNullAsOmittedInShape, isArgumentShape } from "./optionalArgs.js";

export const PKG_VERSION: string = (() => {
  // Resolve package.json relative to the compiled dist/ or source src/ dir
  const pkgPath = new URL("../package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
  return pkg.version;
})();

const ALL_PARTITIONS: Partition[] = ["us", "eu"];

const partitionSchema = z
  .enum(["us", "eu"])
  .describe(
    'Hostsmith data partition: "us" (United States) or "eu" (European Union)',
  );

// A redirect rule as the redirect tools take it. The status isn't limited
// here: the API refuses a wrong one with the rule's position, as it does
// every other mistake, so the tools answer the API's errors unchanged.
const redirectRuleShape = {
  from: z
    .string()
    .describe(
      "Source path: exact (`/old-page`), with `:name` placeholders (`/blog/:year/:slug`), or ending in `/*` (`/docs/*`). No query string.",
    ),
  to: z
    .string()
    .describe(
      "Destination: a path starting with `/`, or an http(s) URL. `:splat` fills in what `*` matched, and `:name` a placeholder's value. The request's query string is carried over.",
    ),
  status: z
    .number()
    .int()
    .optional()
    .describe(
      "301, 302, 303, 307 or 308. Defaults to 301, a permanent move. Use 302 or 307 for a temporary one.",
    ),
};

// HOSTSMITH_API_DOMAIN overrides the SDK's hardcoded hostsmith.net domain
// across both partitions (e.g. "hostsmith.net" →
// "https://us.api.hostsmith.net", "https://eu.api.hostsmith.net").
// S3 multipart upload chunk size used by the public-API. Mirrored
// here so deploy_create_upload can surface partSize on each file
// without round-tripping to the API for it. Keep in sync with
// public-api/src/services/upload.ts UPLOAD_CHUNK_SIZE.
const S3_PART_SIZE = 5 * 1024 * 1024;

// Presigned-URL TTL used by the public-API. Mirrored to compute
// expiresAt for the agent. Keep in sync with public-api/src/lib/s3.ts
// UPLOAD_URL_EXPIRATION.
const UPLOAD_URL_TTL_SECONDS = 3600;

// Falls back to HOSTSMITH_BASE_URL for a single-host override, then to the
// SDK's built-in prod URLs.
function partitionUrlsFromEnv():
  | Partial<Record<Partition, string>>
  | undefined {
  const apiDomain = process.env.HOSTSMITH_API_DOMAIN;
  if (!apiDomain) return undefined;
  return {
    us: `https://us.api.${apiDomain}`,
    eu: `https://eu.api.${apiDomain}`,
  };
}

// A site's address, as the API gives it when the site is created. An apex
// site has an empty subdomain and is at the bare domain.
function siteUrl(site: { subdomain?: string; domain: string }): string {
  return `https://${site.subdomain ? `${site.subdomain}.` : ""}${site.domain}`;
}

// The line create_site adds after the API's JSON: a new site is empty until
// something is deployed to it, so name the address and the deploy tools.
// The url is read loosely: older API versions return only the siteId.
function createdSiteNextStep(
  result: object,
  kind?: "site" | "redirect",
): string {
  const url = (result as { url?: unknown }).url;
  const at = typeof url === "string" && url ? ` at ${url}` : "";
  if (kind === "redirect") {
    return `Redirect host created${at}. It forwards nothing until you add its rules with set_redirects or add_redirect.`;
  }
  return `Site created${at}. It has no files yet and stays empty until you deploy to it: use deploy_files for small inline text, or deploy_create_upload + deploy_finalize for binaries or files over ~1 MB.`;
}

// Product token for the User-Agent of every API call; the SDK appends its
// own. The public API uses it to tell MCP traffic from direct API clients.
const USER_AGENT = `hostsmith-mcp-server/${PKG_VERSION}`;

function createClient(token: string, partition?: Partition): Hostsmith {
  const baseUrl = process.env.HOSTSMITH_BASE_URL;
  if (baseUrl) {
    return new Hostsmith({ accessToken: token, baseUrl, userAgent: USER_AGENT });
  }
  // When `partition` is omitted, the SDK infers it from the access
  // token's `homePartition` claim.
  const partitionUrls = partitionUrlsFromEnv();
  return new Hostsmith({
    accessToken: token,
    userAgent: USER_AGENT,
    ...(partition ? { partition } : {}),
    ...(partitionUrls ? { partitionUrls } : {}),
  });
}

// The tool call a refusal belongs to, for its log line: set by the wrapper
// around every tool in buildServer
type ToolCallContext = { tool: string; siteId?: string; orgIdPrefix?: string };
const toolCall = new AsyncLocalStorage<ToolCallContext>();

// The first 8 characters of the token's org id, never the token
function orgIdPrefix(token: string | undefined): string | undefined {
  if (!token) return undefined;
  try {
    const org = decodeJwtPayload(token).org;
    return typeof org === "string" ? org.slice(0, 8) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One JSON line for every tool error: the tool, the API's status and error
 * code, the site id and the org id prefix. Never the message or the
 * arguments, which can quote the user's content.
 */
export function logToolError(err: unknown, context = toolCall.getStore()): void {
  const line = {
    level: "warn",
    msg: "tool error",
    tool: context?.tool,
    status: err instanceof ApiError ? err.status : undefined,
    code: err instanceof ApiError ? err.errorCode : err instanceof Error ? err.name : "unknown",
    siteId: context?.siteId,
    orgIdPrefix: context?.orgIdPrefix,
  };
  console.warn(JSON.stringify(line));
}

function formatError(err: unknown): string {
  logToolError(err);
  if (err instanceof ApiError) {
    // The refusal's other fields, such as invalid rules with their positions,
    // so an agent can correct its call without a person
    const details = err.details ? `\n${JSON.stringify(err.details, null, 2)}` : "";
    return `API error ${err.status} (${err.errorCode}): ${err.message}${details}`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWT");
  const payload = Buffer.from(parts[1], "base64url").toString();
  return JSON.parse(payload);
}

function getToken(extra: { authInfo?: AuthInfo }): string {
  if (extra.authInfo?.token) return extra.authInfo.token;
  const envToken = process.env.HOSTSMITH_ACCESS_TOKEN;
  if (envToken) return envToken;
  throw new Error(
    "No access token available. Set HOSTSMITH_ACCESS_TOKEN or use OAuth.",
  );
}

export const SERVER_INSTRUCTIONS = `
Hostsmith MCP server: publish files or static sites to live HTTPS URLs.

Account and sites:
- get_account returns the organization (orgId, orgName), the user's home partition (user.homePartition), plan limits and usage. list_domains returns the domains sites can use. Both rarely change within a session.
- list_sites is the current list of sites, and changes with every create and delete. A site is identified by its full hostname (FQDN) and partition.

Partitions and limits:
- Every plan, Free included, can create sites in both the "us" and the "eu" partition. Without partition, a site goes to the user's home partition; partition: "eu" keeps its data in the EU.
- At the plan's site limit, creating a site fails with "Site limit reached for current plan". Deleting a site makes room; the user manages the plan at hostsmith.net.

Site references:
- \`blog.example.com\` is subdomain \`blog\` on domain \`example.com\`, which must appear in list_domains.
- A bare name such as "my-blog" is a subdomain on a shared domain in the home partition.
- The apex of a custom domain with \`enableApexDomain: true\` is served by its \`www\` site.
- Subdomains are lowercase letters, digits and hyphens.

Redirect hosts:
- A hostname with no content of its own, such as a retired domain or a campaign link, is forwarded by a redirect host: create_site with kind: "redirect", then rules from set_redirects or add_redirect.

Deploying content:
- A deploy needs an existing site (create_site).
- deploy_files takes inline text, JSON or HTML under ~1 MB in total. The bytes pass through the MCP server, with a ~6 MB cap.
- deploy_create_upload + deploy_finalize carry binaries (PDF, image, video, zip), files over ~1 MB, and any file that exists in the client's environment rather than as text. deploy_create_upload returns PUT URLs on \`us.api.hostsmith.net\`, \`eu.api.hostsmith.net\` or S3: the bytes go straight from the client's environment, one HTTP PUT per URL, and each response's \`ETag\` goes to deploy_finalize.
- The MCP server can't read the user's files: content is read or generated in the client's environment.
- A PUT that fails with a network, DNS, sandbox or proxy error means the client's environment can't reach the upload host, and a retry fails the same way. The user can run the PUT with the same URL within an hour, from a machine that has the file, or allow that one host in the project's sandbox settings (deploy_create_upload has the details for common clients).
- Binaries inlined as base64 or data URIs make pages larger and defeat caching, and deploy_files isn't built to carry them.

Effects:
- A deploy replaces the site's current content.
- delete_site is permanent: the site's URL stops working and its content can't be recovered. It deletes only when called with confirm: true.
- The list_ and get_ tools and test_redirect change nothing.
`.trim();

export function buildServer(): McpServer {
  const server = new McpServer(
    {
      name: "hostsmith",
      version: PKG_VERSION,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  // Every tool runs with its name, site id and org id prefix at hand, so a
  // refusal's log line says which call it was (logToolError). Its optional
  // arguments take null as omitted (acceptNullAsOmitted).
  const registerTool = server.tool.bind(server) as (...params: unknown[]) => unknown;
  server.tool = ((name: string, ...rest: unknown[]) => {
    const handler = rest.pop() as (args: unknown, extra: { authInfo?: AuthInfo }) => unknown;
    const params = rest.map((param) => (isArgumentShape(param) ? acceptNullAsOmittedInShape(param) : param));
    return registerTool(name, ...params, (args: unknown, extra: { authInfo?: AuthInfo }) => {
      const siteId = (args as { siteId?: unknown } | undefined)?.siteId;
      const context: ToolCallContext = {
        tool: name,
        ...(typeof siteId === "string" && { siteId }),
        orgIdPrefix: orgIdPrefix(extra?.authInfo?.token ?? process.env.HOSTSMITH_ACCESS_TOKEN),
      };
      return toolCall.run(context, () => handler(args, extra));
    });
  }) as typeof server.tool;

  // Every tool sets readOnlyHint, destructiveHint and openWorldHint
  // explicitly, and every tool that writes also sets idempotentHint, so
  // clients can choose their own approval prompts. The descriptions state
  // facts and effects; they don't tell the model how to deal with the user.
  // - destructiveHint: true on every tool that writes: Claude's connector
  //   review asks for it on tools that modify or delete data. add_redirect
  //   only adds a rule, but the rule changes what a live address answers.
  // - openWorldHint: true when a call changes what the public web gets at a
  //   site's address; false when it stays inside the user's account.
  // test/toolMetadata.test.ts checks both, and snapshots the descriptions.

  server.tool(
    "list_sites",
    'List Hostsmith sites in the user\'s account. Returns each site\'s `id`, `subdomain`, `domain`, `kind` (`"redirect"` for a redirect host, which takes no deploys) and `siteStatus`. The `id` is the `siteId` that `get_site`, `deploy_files`, `deploy_create_upload`, `delete_site` and the redirect tools take. It is the current answer to whether the user already has a site at a given FQDN, and it changes with every create and delete. By default queries all data partitions and merges the results; pass `partition: "us"` or `"eu"` to limit the query.',
    {
      partition: partitionSchema
        .optional()
        .describe("Filter by data partition. Omit to query all partitions."),
    },
    { title: "List sites", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ partition }, extra) => {
      try {
        const token = getToken(extra);
        const partitions: Partition[] = partition
          ? [partition]
          : ALL_PARTITIONS;

        const results = await Promise.all(
          partitions.map(async (p) => {
            const client = createClient(token, p);
            const { sites } = await client.sites.list();
            return sites;
          }),
        );

        const sites = results.flat();
        return {
          content: [{ type: "text", text: JSON.stringify(sites, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "list_domains",
    "List domains the user can host sites under. Returns shared hosting domains (e.g. `hostsmith.link`, available to everyone) and custom domains owned by the user's organization. Use this to pick a `domain` value before calling `create_site`. By default queries all partitions and merges; pass `partition` or `shared` to narrow.",
    {
      partition: partitionSchema
        .optional()
        .describe("Filter by data partition. Omit to query all partitions."),
      shared: z
        .boolean()
        .optional()
        .describe(
          "Filter by domain type: true for shared only, false for custom only. Omit for both.",
        ),
    },
    { title: "List domains", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ partition, shared }, extra) => {
      try {
        const token = getToken(extra);
        const listParams = shared !== undefined ? { shared } : undefined;
        const partitions: Partition[] = partition
          ? [partition]
          : ALL_PARTITIONS;

        const results = await Promise.all(
          partitions.map(async (p) => {
            const client = createClient(token, p);
            const { domains } = await client.domains.list(listParams);
            return domains;
          }),
        );

        const domains = results.flat();
        return {
          content: [{ type: "text", text: JSON.stringify(domains, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "get_account",
    "Get the user's account: organization details (`orgId`, `orgName`), the calling user's home partition under `user.homePartition`, current subscription plan with its limits (sites, custom domains, storage, upload size), and current usage counts. Use to check how much headroom the user has before creating new sites or to confirm plan-tier features. Usage covers every partition: the site and storage counts are the organization's, and custom domains are added up from each partition.",
    {},
    { title: "Get account", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (_params, extra) => {
      try {
        const token = getToken(extra);

        const results = await Promise.all(
          ALL_PARTITIONS.map(async (p) => {
            const client = createClient(token, p);
            return client.account.get();
          }),
        );

        // Use the first partition's account as base. Every partition answers
        // the organization's site and storage counts; custom domains are
        // counted per partition, so add them up.
        const base = results[0].account;
        for (let i = 1; i < results.length; i++) {
          base.usage.domains += results[i].account.usage.domains;
        }

        return {
          content: [{ type: "text", text: JSON.stringify(base, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "get_site",
    "Get one Hostsmith site by ID. Returns its `id`, `subdomain`, `domain`, `kind` (`\"site\"` or `\"redirect\"`) and `siteStatus`. The response has no URL field: the site's address is `https://<subdomain>.<domain>`, or `https://<domain>` when `subdomain` is empty. After `deploy_files` or `deploy_finalize`, `siteStatus` is `UPDATING` while the deploy is processed, then `ACTIVE` once it is live, or `FAILED`. Defaults to the user's home partition; pass `partition` explicitly when the site lives in a different one (visible in `list_sites` output).",
    {
      siteId: z
        .string()
        .describe("The site ID returned by `list_sites` or `create_site`."),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in (visible in list_sites output). Omit to use the user's home partition.",
        ),
    },
    { title: "Get site", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ siteId, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const site = await client.sites.get(siteId);
        return {
          content: [{ type: "text", text: JSON.stringify(site, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "create_site",
    `Create a new Hostsmith site and return its \`siteId\` and its address: \`subdomain\`, \`domain\` and \`url\`. Use when the user wants to publish or host new content and no suitable site already exists. The new site has no files and serves nothing until you deploy to it, so deploy next: \`deploy_files\` for small inline text, or \`deploy_create_upload\` + \`deploy_finalize\` for binaries or files over ~1 MB. How a site reference maps to a domain and subdomain is in the server instructions; the rules below are about this tool's parameters.

\`domain\` is one of the domains \`list_domains\` returns for this user, in \`active\` status. A domain that isn't in that list, or isn't active, can't take a new site. \`partition\` must match the partition of the selected domain.

The subdomain depends on the domain's capabilities in \`list_domains\`. \`subdomain: "www"\` serves the bare apex, and works only on a domain with \`enableApexDomain: true\` (typically a custom domain the user owns). Any other subdomain needs \`enableSubdomains: true\`. Shared hosting domains (e.g. \`*.hostsmith.link\`) and most custom domains have \`enableApexDomain: false\`, so they take only non-apex subdomains. A domain that doesn't support the kind of site asked for (apex or subdomain) can't host it there, and another domain gives the site a different address.

Pass \`kind: "redirect"\` to create a redirect host instead of a site: it serves only redirect rules, set afterwards with \`set_redirects\` or \`add_redirect\`, and takes no deploys. Its domain must be a custom domain the organization owns (\`shared: false\` in \`list_domains\`). On a domain with \`enableApexDomain: true\`, a redirect host at \`subdomain: "www"\` also forwards the bare apex, which first redirects to \`www\` and then follows the host's rules.`,
    {
      domain: z
        .string()
        .describe(
          'Parent domain for the site: one that `list_domains` returns for this user, such as "us.hostsmith.link", "eu.hostsmith.link", or a custom domain the user owns.',
        ),
      subdomain: z
        .string()
        .regex(
          /^[a-z0-9-]+$/,
          "Subdomain must be lowercase alphanumeric with hyphens; no dots, uppercase, or underscores.",
        )
        .optional()
        .describe(
          'Subdomain prefix. If omitted, a name is generated, except on a domain with `enableApexDomain: true`, where the site gets an empty subdomain at the bare domain; "www" is the subdomain that serves the apex. A redirect host gets no generated name. Lowercase alphanumeric with hyphens only - no dots, uppercase, or underscores. Pass `subdomain: "www"` only when the chosen `domain` has `enableApexDomain: true` in `list_domains` (creates the canonical site at `www.<apex>` with the bare apex redirecting to it). For any other subdomain the chosen `domain` must have `enableSubdomains: true`.',
        ),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition for the new site. Must match the partition of the selected domain.",
        ),
      kind: z
        .enum(["site", "redirect"])
        .optional()
        .describe(
          'Omit, or pass "site", for a site that serves deployed files. Pass "redirect" for a redirect host: it serves only redirect rules, needs a custom domain the organization owns, and doesn\'t count toward the plan\'s site limit (up to 50 per organization). Fixed at creation.',
        ),
    },
    { title: "Create site", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ domain, subdomain, partition, kind }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const result = await client.sites.create({ domain, subdomain, kind });
        return {
          content: [
            { type: "text", text: JSON.stringify(result, null, 2) },
            { type: "text", text: createdSiteNextStep(result, kind) },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "delete_site",
    "Permanently delete a Hostsmith site and all of its deployed files. The deletion can't be undone: the site's URL stops working soon after the call and its content can't be recovered. The site is deleted only when the call passes `confirm: true`; without it, the call changes nothing and returns an error.",
    {
      siteId: z
        .string()
        .describe("The site ID to delete (from `list_sites` or `get_site`)."),
      confirm: z
        .boolean()
        .optional()
        .describe(
          "`true` states that the user has confirmed deleting this specific site, knowing the deletion is permanent. Omitted or false, nothing is deleted.",
        ),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Delete site", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    async ({ siteId, confirm, partition }, extra) => {
      if (!confirm) {
        return {
          content: [
            {
              type: "text",
              text: `Site ${siteId} was not deleted: confirmation required. delete_site deletes only with confirm: true, and the deletion is permanent: the site's URL stops working and its content can't be recovered.`,
            },
          ],
          isError: true,
        };
      }
      try {
        const client = createClient(getToken(extra), partition);
        const site = await client.sites.get(siteId);
        const url = siteUrl(site);
        await client.sites.delete(siteId);
        return {
          content: [
            {
              type: "text",
              text: `Deleted site ${siteId} (${url}). The URL stops working shortly and content cannot be recovered.`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "deploy_files",
    "Publish in-memory file contents to a Hostsmith site without writing to disk. Use when you have just generated content (an HTML page, a report, JSON data) and the user wants it live. Returns the deployment version and status; `get_site` returns the `subdomain` and `domain` that make up the site's address. The site must already exist: `create_site` makes one and returns its `siteId`. The deploy replaces the site's current content with these files. A redirect host (`kind: \"redirect\"`) takes no files and answers `RedirectHostHasNoFiles`; its rules change through the redirect tools.\n\nThis tool is for text. Binaries (images, PDFs, video, fonts, zips) go through `deploy_create_upload`: inlined here as base64 or data URIs, they make pages larger, defeat browser caching, and are re-sent on every deploy. When an upload can't reach the upload host, `deploy_create_upload` describes how to finish it.",
    {
      siteId: z
        .string()
        .describe(
          "The site ID to deploy to (from `list_sites` or `create_site`).",
        ),
      files: z
        .array(
          z.object({
            fileName: z
              .string()
              .describe(
                "File path relative to site root (e.g. `index.html`, `assets/style.css`).",
              ),
            content: z.string().describe("The file content as a string."),
          }),
        )
        .describe(
          "Files to deploy. For an HTML site, include an `index.html` as the entry point; otherwise any single file (PDF, image, JSON, etc.) works on its own.",
        ),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Deploy files (inline)", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async ({ siteId, files, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const deployFiles = files.map((f) => ({
          fileName: f.fileName,
          content: Buffer.from(f.content),
        }));
        const result = await client.sites.deploy(siteId, deployFiles);
        return {
          content: [
            {
              type: "text",
              text: `Deployed ${files.length} file(s). Version: ${result.versionId}, Status: ${result.status}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "deploy_create_upload",
    `Start an upload for binary or large files. Use this instead of \`deploy_files\` for binaries (PDF, image, video, zip) or any file > ~1 MB. The MCP server has no access to the user's filesystem and \`deploy_files\` ships content inline through the MCP server (capped at ~6 MB JSON-RPC payloads); this tool returns PUT URLs, on the Hostsmith API host of the site's partition (\`us.api.hostsmith.net\` or \`eu.api.hostsmith.net\`) or on an S3 storage host, so the file bytes go straight from your environment to that host, never through the MCP server. A redirect host (\`kind: "redirect"\`) takes no files and answers \`RedirectHostHasNoFiles\`.

**Zip uploads:** an upload that is a single zip is extracted on the server, with its subdirectories preserved. A site of more than 3 files, or with any file over ~1 MB, goes up as one zip in one upload instead of a PUT per file. A single small file (e.g. one HTML) needs no zip.

  Example in Bash, with placeholder file names:
    TMP=$(mktemp -d)
    zip -r "$TMP/site.zip" index.html styles.css img/   # every file/dir of the site
    SIZE=$(stat -c%s "$TMP/site.zip" 2>/dev/null || stat -f%z "$TMP/site.zip")
    # 1. deploy_create_upload takes { siteId, files: [{ fileName: "site.zip", fileSize: $SIZE }] }
    # 2. $TMP/site.zip goes to the returned URL(s) by HTTP PUT, as described below
    # 3. deploy_finalize takes { siteId, versionId, completions: [...] }
    # 4. $TMP holds only the zip, which the live site no longer needs after step 3

How an upload works:
1. This tool takes \`{ siteId, files: [{ fileName, fileSize }] }\` and returns \`{ versionId, files: { [fileName]: { uploadId, key, partUploadUrls: [{ part, url }], partSize, expiresAt } } }\`.
2. The file uploads with an HTTP PUT to its URL. A file larger than \`partSize\` goes up in chunks of \`partSize\`, each to its own \`partUploadUrls[i].url\`. Each PUT response carries an \`ETag\` header, and \`deploy_finalize\` takes the ETags of a multi-part file. Any HTTP client works; the commands below are examples.

   Single-part (small file, one URL): \`curl -D - -X PUT --data-binary @file.pdf "$URL"\` prints the response headers, \`ETag\` included.

   Multi-part with \`dd\` (no temp files; reads each chunk in place):
     count=$(jq ".files[\\"large.zip\\"].partUploadUrls | length" envelope.json)
     for i in $(seq 0 $((count-1))); do
       url=$(jq -r ".files[\\"large.zip\\"].partUploadUrls[$i].url" envelope.json)
       etag=$(dd if=large.zip bs=5M skip=$i count=1 status=none \\
                | curl -sS -D - -X PUT --data-binary @- "$url" \\
                | awk -F': ' 'tolower($1)=="etag"{print $2}' | tr -d '\\r')
       echo "{ \\"PartNumber\\": $((i+1)), \\"ETag\\": $etag }" >> parts.json
     done

   Multi-part in Python (parallel PUTs, no temp files; faster than \`dd\` for files > ~50 MB):
     import json, requests
     from concurrent.futures import ThreadPoolExecutor
     env = json.load(open("envelope.json"))
     info = env["files"]["large.zip"]
     part_size = info["partSize"]
     def upload_part(p):
         with open("large.zip", "rb") as f:   # own handle per thread
             f.seek((p["part"] - 1) * part_size)
             r = requests.put(p["url"], data=f.read(part_size))
             r.raise_for_status()
             return {"PartNumber": p["part"], "ETag": r.headers["ETag"]}
     with ThreadPoolExecutor(max_workers=5) as ex:   # cap concurrency at 5
         parts = list(ex.map(upload_part, info["partUploadUrls"]))
3. \`deploy_finalize\` publishes the upload. It takes \`{ siteId, versionId, completions: [{ uploadId, key, parts: [{ ETag, PartNumber }] }] }\`, with a completion for every multi-part file. Single-part uploads (\`uploadId\` is empty in the start response) need no completion entry.

The site must already exist: \`create_site\` makes one and returns its \`siteId\`. Finalizing the deploy replaces the site's current content with the uploaded files.

This path carries the files as they are. Inlining a binary as base64 or a data URI into HTML/CSS/JSON makes the page larger, defeats browser caching and re-sends the bytes on every redeploy. \`deploy_files\` can't carry a binary meant for this tool: it is capped at ~6 MB and takes text. Downscaling or recompressing a file changes the user's content.

**When a PUT fails** with a network error (connection refused, DNS failure, timeout, sandbox denial, proxy 403/407), the environment running the PUT can't reach the upload host, and a retry from the same environment fails the same way. The same holds when the environment has no way to make an HTTP PUT (no curl, Python \`requests\` or \`fetch\`). Two things get the upload done, and the sandbox stays on in both:
1. The file uploads with an HTTP PUT to the URL from this tool, and the user can run it themselves on a machine that has the file: \`curl -D - -X PUT --data-binary @file.pdf "$URL"\`. This needs no settings change. For a multi-part file, \`deploy_finalize\` needs the ETag of each part from those responses.
2. In a client that allows hosts one by one, the user can allow the one upload host in the project's settings (below). The entry also covers later uploads to that region.

The upload host is the host in the failing URL: \`us.api.hostsmith.net\` for a site in the \`us\` partition, \`eu.api.hostsmith.net\` for a site in the \`eu\` partition, or the full S3 hostname if the URL has one. One region's host is enough unless the project publishes to both. By client, with \`us\` as the example:
  - **Claude Code** - \`.claude/settings.json\` in the project:
    \`\`\`json
    { "sandbox": { "enabled": true, "network": { "allowedDomains": ["us.api.hostsmith.net"] } } }
    \`\`\`
  - **Cursor** - \`.cursor/sandbox.json\` in the project, then reload Cursor:
    \`\`\`json
    { "networkPolicy": { "allow": ["us.api.hostsmith.net"] } }
    \`\`\`
  - **Codex** - the user can run the upload themselves with the URL the agent gives them.
  - **claude.ai, Claude Desktop and mobile** - if an upload is blocked, the user can run it themselves with the URL Claude gives them.
  - **Other sandboxes, firewalls and proxies** - outbound HTTPS (port 443) to that one host, where the user or their administrator allows it. Otherwise the user can run the upload themselves.

The token in each URL (\`ut=...\` on partition-host URLs, \`X-Amz-Signature\` on S3 URLs) stays valid for 1 hour, so the same URL works for the user's own upload, or after the settings change, without a new \`deploy_create_upload\`.`,
    {
      siteId: z
        .string()
        .describe(
          "The site ID to deploy to (from `list_sites` or `create_site`).",
        ),
      files: z
        .array(
          z.object({
            fileName: z
              .string()
              .describe(
                "File path relative to site root (e.g. `index.html`, `report.pdf`, `assets/video.mp4`).",
              ),
            fileSize: z
              .number()
              .int()
              .min(1)
              .describe("Exact file size in bytes."),
          }),
        )
        .describe("Files to upload. Most user requests are a single file."),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Start upload", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ siteId, files, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const manifest = files.map((f) => ({
          fileName: f.fileName,
          fileSize: f.fileSize,
          parts: Math.max(1, Math.ceil(f.fileSize / S3_PART_SIZE)),
        }));
        const envelope = await client.sites.startUpload(siteId, manifest);

        // Surface partSize and expiresAt on each file so the agent
        // knows how to chunk and when the URLs become unusable.
        const expiresAt = new Date(
          Date.now() + UPLOAD_URL_TTL_SECONDS * 1000,
        ).toISOString();
        const enriched: Record<string, unknown> = {};
        for (const [fileName, info] of Object.entries(envelope.files)) {
          enriched[fileName] = {
            ...info,
            partSize: S3_PART_SIZE,
            expiresAt,
          };
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { versionId: envelope.versionId, files: enriched },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "deploy_finalize",
    "Commit a deploy started with `deploy_create_upload`. Pass the `versionId` from the start response and a `completions` array containing the agent-collected ETags for each multi-part file (single-part uploads - those whose start response had an empty `uploadId` - do not need a completion entry). The deploy replaces the site's current content with the uploaded files. Returns the site's URL, the version and the status on success; the new version goes live once it is processed, when `get_site` shows `siteStatus` `ACTIVE`. The site must belong to the authenticated user; bearer-token auth is re-validated server-side, so holding the upload URLs alone does not let an unrelated caller finalize.",
    {
      siteId: z
        .string()
        .describe(
          "The site ID being deployed to (must match the start call).",
        ),
      versionId: z
        .string()
        .describe(
          "The `versionId` returned by `deploy_create_upload`.",
        ),
      completions: z
        .array(
          z.object({
            uploadId: z
              .string()
              .describe(
                "Multipart upload ID from the start response's `files[fileName].uploadId`.",
              ),
            key: z
              .string()
              .describe(
                "Storage key from the start response's `files[fileName].key`.",
              ),
            parts: z
              .array(
                z.object({
                  ETag: z
                    .string()
                    .describe(
                      "ETag header value from the corresponding PUT response (include the surrounding quotes if the response has them).",
                    ),
                  PartNumber: z
                    .number()
                    .int()
                    .min(1)
                    .describe(
                      "Part number matching `partUploadUrls[i].part` from the start response.",
                    ),
                }),
              )
              .describe("ETag + PartNumber for every uploaded part of this file."),
          }),
        )
        .optional()
        .describe(
          "Completions for multi-part uploads. Omit or pass an empty array if every file was single-part.",
        ),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Finalize deploy", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async ({ siteId, versionId, completions, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const result = await client.sites.finalizeUpload(
          siteId,
          versionId,
          completions,
        );
        const site = await client.sites.get(siteId);
        const url = siteUrl(site);
        return {
          content: [
            {
              type: "text",
              text: `Deploy finalized for ${url}. Version: ${versionId}, Status: ${result.status}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "list_redirects",
    "List a site's redirect rules in the order they are checked; the first match answers. User rules come first: `managedBy: \"user\"`, each with an `id`, kept on the hostname and changed with the redirect tools. Then the live deploy's `_redirects` rules: `managedBy: \"file\"`, each with its `line`, changed only by deploying a new `_redirects`. A file rule with `shadowedBy` never answers, because a user rule for the same path comes first. Returns `version`, which `set_redirects` and `edit_redirects` take to refuse a change if the rules changed since; `total` and a page of at most 1,000 rules from `offset`; the file's report, with the lines it skipped and why, and whether it is `enabled`; and the limits. Redirects apply only on the organization's own custom domains: on a shared domain the report says `notApplied: \"CUSTOM_DOMAIN_REQUIRED\"`.",
    {
      siteId: z
        .string()
        .describe("The site ID (from `list_sites`)."),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Position of the first rule to return, from 0. Defaults to 0."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe("Rules to return, at most and by default 1,000."),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "List redirects", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ siteId, offset, limit, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const result = await client.sites.redirects.list(siteId, { offset, limit });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "set_redirects",
    "Replace all of a site's user redirect rules in one call, all or nothing: pass either `rules` or `text` in the `_redirects` format, one `from to [status]` per line. Use this, or `edit_redirects`, for bulk work, such as moving a list of redirects from another host, rather than many `add_redirect` calls. Rules are checked in the order given, before the live deploy's file rules, and the status defaults to 301. A rule sent with the `id` of an existing rule keeps it. Pass the `version` from `list_redirects` to refuse the change if the rules changed since: the error is `StaleVersion`, with the latest version, so read the rules again and reapply the change. One invalid rule refuses the call with `InvalidRules`, listing each error by the rule's `index` or the text's `line`. The file rules don't change. Redirects apply only on the organization's own custom domains (`CustomDomainRequired` otherwise). Visitors get the change within about 5 minutes. Rules left out are deleted, and an empty list deletes them all.",
    {
      siteId: z
        .string()
        .describe("The site ID (from `list_sites`)."),
      rules: z
        .array(
          z.object({
            id: z
              .string()
              .optional()
              .describe("An existing rule's id, to keep it."),
            ...redirectRuleShape,
          }),
        )
        .optional()
        .describe("The new list, in the order rules are checked. Pass this or `text`."),
      text: z
        .string()
        .optional()
        .describe(
          "The new list in the `_redirects` format, one `from to [status]` per line, such as `/old /new 301`. Pass this or `rules`.",
        ),
      version: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "The `version` the rules were read at, from `list_redirects`. Omit to replace whatever the latest list is.",
        ),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Replace redirects", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    async ({ siteId, rules, text, version, partition }, extra) => {
      if ((rules === undefined) === (text === undefined)) {
        return {
          content: [
            {
              type: "text",
              text: "Pass either `rules` or `text`, not both and not neither.",
            },
          ],
          isError: true,
        };
      }
      try {
        const client = createClient(getToken(extra), partition);
        const result = await client.sites.redirects.set(
          siteId,
          rules !== undefined ? { rules } : { text: text! },
          { version },
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "edit_redirects",
    "Apply a batch of adds, updates and deletes to a site's user redirect rules, in order, as one change: all of them or none. Use this, or `set_redirects`, for bulk work rather than many single calls. Rule ids come from `list_redirects` and start with `r_`. File rules can't be changed here: an operation naming a file rule's line answers `FileRule`, with the `line` and the operation's `index`. Pass the `version` from `list_redirects` to refuse the batch if the rules changed since (`StaleVersion`, with the latest version). One invalid rule refuses the batch with `InvalidRules`, listing each error by the operation's `index`. Redirects apply only on the organization's own custom domains (`CustomDomainRequired` otherwise). Visitors get the change within about 5 minutes.",
    {
      siteId: z
        .string()
        .describe("The site ID (from `list_sites`)."),
      operations: z
        .array(
          z.discriminatedUnion("op", [
            z.object({
              op: z.literal("add"),
              rule: z.object(redirectRuleShape),
              position: z
                .number()
                .int()
                .min(0)
                .optional()
                .describe("Where to add the rule among the user rules, from 0. Defaults to the end."),
            }),
            z.object({
              op: z.literal("update"),
              id: z.string().describe("The rule's id."),
              rule: z.object(redirectRuleShape),
            }),
            z.object({
              op: z.literal("delete"),
              id: z.string().describe("The rule's id."),
            }),
          ]),
        )
        .min(1)
        .describe("Applied in order, each to the list the ones before it left."),
      version: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "The `version` the rules were read at, from `list_redirects`. Omit to apply the batch to whatever the latest list is.",
        ),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Edit redirects", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async ({ siteId, operations, version, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const result = await client.sites.redirects.edit(siteId, operations, { version });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "add_redirect",
    "Add one user redirect rule to a site, such as forwarding a moved page to its new path. User rules are checked before the live deploy's `_redirects`, in list order: the rule goes at the end of the user rules, or at `position`. The status defaults to 301, a permanent move. It is added to the latest list, without a version. Returns the rule with its `id`, and the new version. Visitors get it within about 5 minutes; check it with `test_redirect`. Each call is a separate save, so for more than a few rules use `set_redirects` or `edit_redirects`. Redirects apply only on the organization's own custom domains (`CustomDomainRequired` otherwise).",
    {
      siteId: z
        .string()
        .describe("The site ID (from `list_sites`)."),
      ...redirectRuleShape,
      position: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Where to add the rule among the user rules, from 0. Defaults to the end."),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Add redirect", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async ({ siteId, from, to, status, position, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const result = await client.sites.redirects.add(siteId, { from, to, status, position });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "delete_redirect",
    "Delete one user redirect rule by its `id`, from `list_redirects`. File rules can't be deleted this way: naming a file rule's line answers `FileRule` with the line. Change the deploy's `_redirects` instead, or switch the file rules off with `switch_file_redirects`. To delete several rules, use `edit_redirects` or `set_redirects`. Visitors stop being redirected within about 5 minutes.",
    {
      siteId: z
        .string()
        .describe("The site ID (from `list_sites`)."),
      ruleId: z
        .string()
        .describe("The user rule's id, starting with `r_`."),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Delete redirect", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    async ({ siteId, ruleId, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        await client.sites.redirects.delete(siteId, ruleId);
        return {
          content: [{ type: "text", text: `Deleted redirect rule ${ruleId} from site ${siteId}.` }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "switch_file_redirects",
    "Switch the live deploy's `_redirects` rules off, or back on, without a deploy, for example when a deployed file sends visitors to the wrong place. User rules keep applying either way. The switch lasts until it is turned back on or the next deploy goes live. Visitors get the change within about 5 minutes. Answers `NoFileRules` when the live deploy has no `_redirects`. Switched off, none of the file's rules redirect visitors.",
    {
      siteId: z
        .string()
        .describe("The site ID (from `list_sites`)."),
      enabled: z
        .boolean()
        .describe("False to stop the file rules, true to apply them again."),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Switch file redirects", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    async ({ siteId, enabled, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const result = await client.sites.redirects.setFileRules(siteId, enabled);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "test_redirect",
    "Test a path against a site's redirect rules, as the site would answer it: the rule that matches, with its `status` and the `location` visitors are sent to, or `match: null` when the path is served as is. Tests the live rules by default. To check a change before saving or deploying it, pass `draftRules` to test in place of the saved user rules, or `draftText` to test in place of the live deploy's `_redirects`. A draft's errors are listed by `index` or `line`, and its valid rules are still tested. Nothing is saved.",
    {
      siteId: z
        .string()
        .describe("The site ID (from `list_sites`)."),
      path: z
        .string()
        .describe("The path to test, starting with `/`, with an optional query string, such as `/old-page?ref=mail`."),
      draftRules: z
        .array(
          z.object({
            id: z.string().optional().describe("An existing rule's id."),
            ...redirectRuleShape,
          }),
        )
        .optional()
        .describe("User rules to test in place of the saved ones."),
      draftText: z
        .string()
        .optional()
        .describe("`_redirects` text to test in place of the live deploy's file."),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Test redirect", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ siteId, path, draftRules, draftText, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const result = await client.sites.redirects.test(siteId, { path, draftRules, draftText });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: formatError(err) }],
          isError: true,
        };
      }
    },
  );

  return server;
}

/** Supported OAuth scopes for the Hostsmith MCP server. */
export const OAUTH_SCOPES = [
  "sites:read",
  "sites:write",
  "domains:read",
  "files:write",
  "account:read",
] as const;

export { MCP_SERVER_CARD_PATH, getServerCard } from "./serverCard.js";
export type { ServerCardOptions } from "./serverCard.js";

export interface MetadataOptions {
  /** Public URL where this MCP server is reachable (e.g. "https://mcp.hostsmith.net"). */
  mcpBaseUrl: string;
  /** Hostsmith app URL acting as the OAuth authorization server. */
  hostsmithUrl: string;
}

/**
 * RFC 9728 protected-resource metadata. Mount the result at
 * `/.well-known/oauth-protected-resource` from the consumer side.
 */
export function getProtectedResourceMetadata(opts: MetadataOptions) {
  return {
    resource: opts.mcpBaseUrl,
    authorization_servers: [opts.hostsmithUrl],
    scopes_supported: [...OAUTH_SCOPES],
    resource_documentation:
      "https://hostsmith.net/docs/developers/authentication",
  };
}

export interface OnServerContext {
  /**
   * The request's access-token claims, decoded but not verified here (the
   * public API verifies the token on every tool call).
   */
  claims: Record<string, unknown>;
}

export interface CreateFetchHandlerOptions {
  /** Hostsmith app URL providing the OAuth endpoints (e.g. "https://hostsmith.net"). */
  hostsmithUrl: string;
  /** Public URL where this MCP server is reachable (e.g. "https://mcp.hostsmith.net"). */
  mcpBaseUrl: string;
  /**
   * Called for every authenticated MCP request with that request's new
   * server, before the server handles the request. The handler waits for it;
   * an error it throws is logged and never changes the response. Meant for
   * hosted deployments that instrument the server (Hostsmith's hosted Lambda
   * attaches its analytics here). The package itself sends no telemetry.
   */
  onServer?: (server: McpServer, context: OnServerContext) => void | Promise<void>;
}

function buildBearerError(
  mcpBaseUrl: string,
  error: string,
  status = 401,
): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      "content-type": "application/json",
      "www-authenticate": `Bearer resource_metadata="${mcpBaseUrl}/.well-known/oauth-protected-resource"`,
    },
  });
}

/**
 * Build a Web-Standard fetch handler exposing the Hostsmith MCP HTTP transport.
 *
 * Callers (CLI, Lambda wrapper, etc.) supply configuration explicitly. The
 * factory does not read process.env - env-derived defaults belong in callers.
 *
 * Mounts:
 *   - GET /.well-known/oauth-protected-resource  (RFC 9728 metadata)
 *   - POST/GET/DELETE /mcp                       (Streamable HTTP transport)
 *
 * Auth-server metadata (RFC 8414) is NOT served here; clients fetch it from
 * the issuer host (`hostsmithUrl`) directly.
 */
export function createFetchHandler(
  opts: CreateFetchHandlerOptions,
): (req: Request) => Promise<Response> {
  const { hostsmithUrl, mcpBaseUrl, onServer } = opts;

  const app = new Hono();
  const protectedResourceMetadata = getProtectedResourceMetadata({
    mcpBaseUrl,
    hostsmithUrl,
  });
  const serverCard = getServerCard({ mcpBaseUrl, hostsmithUrl });

  app.get("/.well-known/oauth-protected-resource", (c) =>
    c.json(protectedResourceMetadata),
  );

  app.get(MCP_SERVER_CARD_PATH, (c) => {
    c.header("Cache-Control", "public, max-age=300, stale-while-revalidate=86400");
    return c.json(serverCard);
  });

  function readAuthInfo(
    authorization: string | undefined,
  ): { authInfo: AuthInfo; claims: Record<string, unknown> } | Response {
    if (!authorization || !authorization.toLowerCase().startsWith("bearer ")) {
      return buildBearerError(mcpBaseUrl, "unauthorized");
    }
    const token = authorization.slice("bearer ".length).trim();
    let claims: Record<string, unknown>;
    try {
      claims = decodeJwtPayload(token);
    } catch {
      return buildBearerError(mcpBaseUrl, "invalid_token");
    }
    const exp = claims.exp as number | undefined;
    if (exp && exp * 1000 < Date.now()) {
      return buildBearerError(mcpBaseUrl, "token_expired");
    }
    return {
      authInfo: {
        token,
        clientId: (claims.client_id as string) ?? "",
        scopes: ((claims.scope as string) ?? "").split(" ").filter(Boolean),
        expiresAt: exp,
      },
      claims,
    };
  }

  // Stateless mode: every request stands alone. No session ID is generated
  // or tracked, so this works correctly across Lambda containers and other
  // ephemeral runtimes where a per-process session map would lose entries.
  // Trade-off: the server-initiated SSE channel on `GET /mcp` is unavailable
  // (no session to attach to), and tools that rely on per-session state
  // would need to be rebuilt. The current Hostsmith tools are pure
  // request/response, so neither limitation matters today. Re-enable
  // sessions when adding streaming-progress or sampling flows, paired with
  // an external session store.
  app.all("/mcp", async (c) => {
    const auth = readAuthInfo(c.req.header("authorization"));
    if (auth instanceof Response) return auth;

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    const server = buildServer();
    if (onServer) {
      try {
        await onServer(server, { claims: auth.claims });
      } catch (err) {
        console.error("onServer hook failed:", err instanceof Error ? err.message : err);
      }
    }
    await server.connect(transport);
    return transport.handleRequest(c.req.raw, { authInfo: auth.authInfo });
  });

  return async (req: Request) => app.fetch(req);
}
