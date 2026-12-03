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
Hostsmith MCP server: publish, share, and host files or static sites.

Context bootstrap:
- On first use in a session, call get_account and list_domains once to learn the user's account (orgId, orgName), the user's home partition under user.homePartition, plan limits, and available domains. Cache and reuse these for the rest of the session; only re-call if the user asks for a refresh or you have reason to suspect the data changed (e.g. a domain was just claimed).
- list_sites changes frequently (any create/delete mutates it). Always re-call before acting on a site reference rather than relying on a cached result.

Partition selection:
- Pass partition: "eu" when the user signals EU residency or GDPR; otherwise omit partition and let it default to the user's home partition. Ask if unsure.

Plans and limits:
- Every plan, Free included, can create sites in both the "us" and the "eu" partition. Pass partition: "eu" when the user asks for the EU or GDPR; otherwise omit it, and the site goes to the user's home partition.
- When a plan's site limit is reached, creating a site returns the API error "Site limit reached for current plan". Surface it verbatim so the user knows they need to delete a site or upgrade.

Redirect hosts:
- To forward a hostname with no content of its own, such as a retired domain or a campaign link, create a redirect host (create_site with kind: "redirect") and set its rules with set_redirects or add_redirect, rather than deploying a placeholder page.

Deploying content:
- Two paths, pick by file size and type:
  - Use deploy_files for inline text/JSON/HTML you generated yourself, when total payload < ~1 MB. Bytes ship through the MCP server's JSON-RPC channel; subject to a ~6 MB hard ceiling.
  - Use deploy_create_upload + deploy_finalize for binaries (PDF, image, video, zip), files larger than ~1 MB, or any file you have available in your environment but not as inline text. The tools return per-part PUT URLs; bytes flow directly from your environment to the upload endpoint, never through the MCP server. The URL host is either a Hostsmith partition API host (\`us.api.hostsmith.net\` or \`eu.api.hostsmith.net\`) or a direct S3 endpoint - treat both identically (one HTTP PUT per URL, capture the \`ETag\` from each response).
- If a deploy_create_upload PUT fails with a network/DNS/sandbox/proxy error, follow this escalation order. Do NOT improvise around it:
  1. **Ask the user to enable egress** for the URL's host (preferred). The sandbox blocking is an environment setting the user can change; surface deploy_create_upload's allowlist-recovery instructions and wait for confirmation.
  2. **If the user declines or cannot change the sandbox**, present the presigned URL(s) verbatim and ask them to upload the file themselves (curl, browser, etc.), then call deploy_finalize after they confirm.
  3. **Never** base64-embed, data-URI, or otherwise inline binary content into HTML/CSS/JSON/other deployed files to bypass the upload path. It bloats the page, breaks browser caching, reships on every deploy, and hides the real problem from the user. Do NOT fall back to deploy_files for the same reason (payload exceeds its cap and the workaround is itself the anti-pattern).
- When you notice yourself reasoning "the sandbox blocks X, so I'll route around it," stop and escalate to the user instead. Sandbox constraints are signals to ask, not puzzles to solve silently.
- Read or generate the content client-side (in your own environment) - the MCP server has no access to the user's local filesystem.
- The site must exist first; call create_site if no siteId is available.

Naming:
- Site subdomains are lowercase alphanumeric with hyphens; no dots, no uppercase, no underscores.

Resolving the user's site reference:
- Infer the intended FQDN from how the user described the site:
  - A name that looks like an FQDN (e.g. \`blog.example.com\`) → split into subdomain + domain and validate against list_domains.
  - A bare string that doesn't look like an FQDN (e.g. "my-blog") → assume it's a subdomain on a shared domain in the user's home partition.
  - Phrases like "my company homepage" on a domain the user owns with \`enableApexDomain: true\` → apex/\`www\` site.
  - When genuinely ambiguous, ask the user.
- After resolving, look up the FQDN in the latest list_sites result to determine whether this is a new or existing site, and validate the domain/subdomain against list_domains.
- Before performing any create/deploy/delete action, show the user the resolved info - full FQDN, partition, and whether the site is new or existing - and ask for confirmation.

Destructive actions (require explicit user confirmation; never call speculatively):
- delete_site is irreversible - the URL goes dark immediately and content cannot be recovered.
- deploy_files (and deploy_create_upload + deploy_finalize) against an existing site overwrite its current content. If the resolved FQDN matches an existing site, confirm with the user that they want to overwrite it before deploying.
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

  server.tool(
    "list_sites",
    'List Hostsmith sites in the user\'s account. Returns each site\'s `siteId`, `subdomain`, `domain`, `kind` (`"redirect"` for a redirect host, which takes no deploys) and current status - feed `siteId` into `get_site`, `deploy_files`, `deploy_create_upload`, or `delete_site`. This is the source of truth for "does the user already have a site at FQDN X" - call it before any create/deploy/delete to resolve the user\'s site reference. By default queries all data partitions and merges the results; pass `partition: "us"` or `"eu"` to limit the query.',
    {
      partition: partitionSchema
        .optional()
        .describe("Filter by data partition. Omit to query all partitions."),
    },
    { title: "List sites", readOnlyHint: true },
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
    { title: "List domains", readOnlyHint: true },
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
    "Get the user's account: organization details (`orgId`, `orgName`), the calling user's home partition under `user.homePartition`, current subscription plan with its limits (max sites, max domains, storage, bandwidth), and current usage counts. Use to check how much headroom the user has before creating new sites or to confirm plan-tier features. Usage covers every partition: the site and storage counts are the organization's, and custom domains are added up from each partition.",
    {},
    { title: "Get account", readOnlyHint: true },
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
    "Get full details of a specific Hostsmith site by ID, including its public URL (`https://<subdomain>.<domain>`), current deployment status, and configuration. Use after `list_sites` to inspect a single site, or after `deploy_files` / `deploy_finalize` to confirm the site is live and grab the URL to share with the user. Defaults to the user's home partition; pass `partition` explicitly when the site lives in a different one (visible in `list_sites` output).",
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
    { title: "Get site", readOnlyHint: true },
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
    `Create a new Hostsmith site and return its \`siteId\`, full URL, and configuration. Use when the user wants to publish or host new content and no suitable site already exists. After creation, deploy content with \`deploy_files\` (small inline text) or \`deploy_create_upload\` + \`deploy_finalize\` (binaries / files > ~1 MB, uploaded directly to S3). The site-resolution and confirmation flow is described in the global server instructions; the rules below are specific to this tool's parameters.

\`domain\` MUST be one of the domains returned by \`list_domains\` for this user - never invent or assume one. The selected domain must be in \`active\` status; if it isn't, surface the problem to the user instead of attempting creation. \`partition\` passed to this tool MUST match the partition of the selected domain.

Subdomain selection must respect the domain's capabilities from \`list_domains\`. To serve the bare apex, pass \`subdomain: "www"\` - only valid when the domain has \`enableApexDomain: true\` (typically custom domains the user owns). For any other subdomain, the domain must have \`enableSubdomains: true\`; shared hosting domains (e.g. \`*.hostsmith.link\`) and most custom domains have \`enableApexDomain: false\`, so a non-apex subdomain is required there. If the chosen domain doesn't support the kind of site the user asked for (apex vs subdomain), surface the conflict rather than silently picking something else.

Pass \`kind: "redirect"\` to create a redirect host instead of a site: it serves only redirect rules, set afterwards with \`set_redirects\` or \`add_redirect\`, and takes no deploys. Its domain must be a custom domain the organization owns (\`shared: false\` in \`list_domains\`). On a domain with \`enableApexDomain: true\`, a redirect host at \`subdomain: "www"\` also forwards the bare apex, which first redirects to \`www\` and then follows the host's rules.`,
    {
      domain: z
        .string()
        .describe(
          'Parent domain for the site, MUST be one returned by `list_domains` for this user. Examples: "us.hostsmith.link", "eu.hostsmith.link", or a custom domain the user owns. Do not invent domains.',
        ),
      subdomain: z
        .string()
        .regex(
          /^[a-z0-9-]+$/,
          "Subdomain must be lowercase alphanumeric with hyphens; no dots, uppercase, or underscores.",
        )
        .optional()
        .describe(
          'Subdomain prefix; auto-generated if omitted. Lowercase alphanumeric with hyphens only - no dots, uppercase, or underscores. Pass `subdomain: "www"` only when the chosen `domain` has `enableApexDomain: true` in `list_domains` (creates the canonical site at `www.<apex>` with the bare apex redirecting to it). For any other subdomain the chosen `domain` must have `enableSubdomains: true`.',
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
    { title: "Create site", destructiveHint: true },
    async ({ domain, subdomain, partition, kind }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const result = await client.sites.create({ domain, subdomain, kind });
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
    "delete_site",
    "Permanently delete a Hostsmith site and all of its deployed files. **Destructive - only call after explicit user confirmation.** The site URL becomes unreachable immediately and the content cannot be recovered. The user must pass `confirm: true` for the deletion to proceed; otherwise the call returns an error explaining the safeguard.",
    {
      siteId: z
        .string()
        .describe("The site ID to delete (from `list_sites` or `get_site`)."),
      confirm: z
        .boolean()
        .optional()
        .describe(
          "Set to true only after the user has explicitly confirmed they want to permanently delete this site. Required safeguard - never pass true speculatively.",
        ),
      partition: partitionSchema
        .optional()
        .describe(
          "Data partition the site lives in. Omit to use the user's home partition.",
        ),
    },
    { title: "Delete site", destructiveHint: true },
    async ({ siteId, confirm, partition }, extra) => {
      if (!confirm) {
        return {
          content: [
            {
              type: "text",
              text: `Refusing to delete site ${siteId}: confirmation required. Confirm with the user that they want to permanently delete this site and its content, then call again with confirm: true.`,
            },
          ],
          isError: true,
        };
      }
      try {
        const client = createClient(getToken(extra), partition);
        const site = await client.sites.get(siteId);
        const url = `https://${site.subdomain}.${site.domain}`;
        await client.sites.delete(siteId);
        return {
          content: [
            {
              type: "text",
              text: `Deleted site ${siteId} (${url}). The URL is no longer reachable and content cannot be recovered.`,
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
    "Publish in-memory file contents to a Hostsmith site without writing to disk. Use when you have just generated content (an HTML page, a report, JSON data) and the user wants it live. Returns the deployment version and status; call `get_site` afterwards if you need the public URL to share. The site must already exist - call `create_site` first if you do not have a `siteId`. Deploying to a site that already has content overwrites it - confirm overwrite with the user first. A redirect host (`kind: \"redirect\"`) takes no files and answers `RedirectHostHasNoFiles`: change its rules with the redirect tools instead.\n\n**Anti-pattern:** do not use this tool to ship binaries (images, PDFs, video, fonts, zips) by base64-embedding or data-URI inlining them into HTML/CSS/JSON. Binaries belong on `deploy_create_upload`. If that path is blocked by sandbox/network, escalate to the user (ask them to enable egress, or offer manual upload of the presigned URL) - never reach for this tool as a workaround. Inlining bloats pages, breaks browser caching, and reships the bytes on every deploy.",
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
    { title: "Deploy files (inline)", destructiveHint: true },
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
    `Start a direct-to-S3 upload for binary or large files. Use this instead of \`deploy_files\` for binaries (PDF, image, video, zip) or any file > ~1 MB. The MCP server has no access to the user's filesystem and \`deploy_files\` ships content inline through Lambda (capped at ~6 MB JSON-RPC payloads); this tool returns presigned S3 PUT URLs so the file bytes flow directly from your environment to S3, never through the MCP server. A redirect host (\`kind: "redirect"\`) takes no files and answers \`RedirectHostHasNoFiles\`.

**Bundle into a zip first when:** the upload contains more than 3 files OR any file is larger than ~1 MB. The fileWorker auto-extracts a single-zip upload after promotion, so subdirectories are preserved end-to-end and you avoid one PUT round-trip per file. Skip zipping only for the trivial single-small-file case (e.g. one HTML).

  Bash bundle-and-deploy template (the agent should adapt fileNames and the cleanup prompt):
    TMP=$(mktemp -d)
    zip -r "$TMP/site.zip" index.html styles.css img/   # add every file/dir to deploy
    SIZE=$(stat -c%s "$TMP/site.zip" 2>/dev/null || stat -f%z "$TMP/site.zip")
    # 1. call deploy_create_upload with { siteId, files: [{ fileName: "site.zip", fileSize: $SIZE }] }
    # 2. PUT $TMP/site.zip to the returned URL(s) per the protocol below, capturing ETag
    # 3. call deploy_finalize with { siteId, versionId, completions: [...] }
    # 4. ASK THE USER: "Deploy succeeded. Remove temp folder $TMP? [y/N]"
    #    Only run \`rm -rf "$TMP"\` after explicit confirmation; otherwise leave it for them to inspect.

Three-step protocol:
1. Call this tool with \`{ siteId, files: [{ fileName, fileSize }] }\`. Receive \`{ versionId, files: { [fileName]: { uploadId, key, partUploadUrls: [{ part, url }], partSize, expiresAt } } }\`.
2. For each file, slice the bytes into chunks of \`partSize\` and PUT each chunk to its \`partUploadUrls[i].url\`. **Capture the \`ETag\` response header from every PUT** - you will need it for finalize.

   Single-part (small file, one URL): \`curl -D - -X PUT --data-binary @file.pdf "$URL"\`, then grep the response headers for \`ETag\`.

   Multi-part with \`dd\` (no temp files; reads each chunk in place):
     count=$(jq ".files[\\"large.zip\\"].partUploadUrls | length" envelope.json)
     for i in $(seq 0 $((count-1))); do
       url=$(jq -r ".files[\\"large.zip\\"].partUploadUrls[$i].url" envelope.json)
       etag=$(dd if=large.zip bs=5M skip=$i count=1 status=none \\
                | curl -sS -D - -X PUT --data-binary @- "$url" \\
                | awk -F': ' 'tolower($1)=="etag"{print $2}' | tr -d '\\r')
       echo "{ \\"PartNumber\\": $((i+1)), \\"ETag\\": $etag }" >> parts.json
     done

   Multi-part in Python - **prefer this over dd for files > ~50 MB** (parallel PUTs, no temp files, cleaner error handling):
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
3. Call \`deploy_finalize\` with \`{ siteId, versionId, completions: [{ uploadId, key, parts: [{ ETag, PartNumber }] }] }\` for every multi-part file. Single-part uploads (\`uploadId\` is empty in the start response) need no completion entry.

The site must already exist - call \`create_site\` first if you do not have a \`siteId\`. Deploying overwrites existing content; confirm overwrite with the user first.

**Anti-patterns - never do these to bypass a blocked or unavailable upload path:**
- Do NOT base64-embed, data-URI, or otherwise inline binary content (images, PDFs, video, fonts, zips) into HTML/CSS/JSON or any other deployed file. Inlining bloats the page, breaks browser caching, reships the bytes on every redeploy, and hides the real environment problem from the user.
- Do NOT fall back to \`deploy_files\` for a binary that was meant for \`deploy_create_upload\` - the payload exceeds \`deploy_files\`' cap and the workaround is itself an anti-pattern.
- Do NOT silently downscale, recompress, or otherwise mutate the user's file to fit a smaller path - ask first.
When the upload path is unavailable, surface it to the user using the escalation order below.

**Recovery escalation order** when a PUT fails with a network/DNS error (connection refused, name resolution failure, timeout, sandbox-denied, proxy 403/407) OR your host environment has no HTTP-PUT capability at all (no bash/curl, no Python \`requests\`, no \`fetch\`). **Do NOT retry blindly** - a sandbox denial does not resolve on its own.

1. **Ask the user to enable egress (preferred fix).** This is the cheapest option and unblocks all future uploads. Surface the exact sandbox configuration below and wait for the user to confirm before retrying. Most users can flip this setting in seconds; do not skip to step 2 without asking.
2. **If the user declines, cannot change the sandbox, or has no HTTP-PUT capability in-environment**, present the failing presigned URL(s) verbatim and ask them to upload the file themselves (curl one-liner, browser, or any HTTP client they have). Provide a copy-pasteable command. Call \`deploy_finalize\` only after the user confirms each PUT returned 200 with an ETag (they will need to share the ETags back for multi-part uploads).
3. **Never** route around the failure by base64-inlining the file into another deploy, recompressing, or falling back to \`deploy_files\`. See anti-patterns above.

Egress allowlist instructions for step 1:
  1. Read the failing URL's hostname. It will be either \`us.api.hostsmith.net\`, \`eu.api.hostsmith.net\`, or an S3 endpoint (copy verbatim from the failing URL).
  2. Infer the sandbox and give the user the exact configuration snippet:
     - **Cursor** (signal: cwd contains \`.cursor/\`, or \`CURSOR_*\` env vars) - edit \`~/.cursor/sandbox.json\` (user scope) or \`<repo>/.cursor/sandbox.json\` (repo scope):
       \`\`\`json
       { "networkPolicy": { "allow": ["us.api.hostsmith.net", "eu.api.hostsmith.net"] } }
       \`\`\`
       Reload Cursor.
     - **Claude Code** (signal: \`CLAUDE_CODE_*\` env vars, or \`~/.claude/\` settings present) - edit \`~/.claude/settings.json\`:
       \`\`\`json
       { "sandbox": { "enabled": true, "network": { "allowedDomains": ["us.api.hostsmith.net", "eu.api.hostsmith.net"] } } }
       \`\`\`
       If \`deniedDomains\` lists a matching host, remove it first - deny takes precedence.
     - **Codex CLI** (signal: \`~/.codex/\` settings, \`CODEX_*\` env vars) - edit \`~/.codex/config.toml\`:
       \`\`\`toml
       [sandbox_workspace_write]
       network_access = true
       \`\`\`
       Codex has no per-host allowlist at this layer - this enables network for workspace-write mode globally. Risk is bounded by the upload token in the URL.
     - **Unknown sandbox** - tell the user: allow outbound HTTPS (port 443) to \`us.api.hostsmith.net\` and \`eu.api.hostsmith.net\` (and the failing S3 host if the URL points at S3) in whatever firewall/proxy they control. If a corporate HTTP proxy is in play, ensure \`CONNECT\` to those hostnames is permitted, or set \`NO_PROXY\` for direct routing.
  3. After the user confirms the change, retry the failed PUT. Tokens in the URL (\`ut=...\` for partition-host URLs, \`X-Amz-Signature\` for S3 URLs) remain valid for 1 hour from issuance, so re-running the same URL within that window works without re-calling \`deploy_create_upload\`.`,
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
    { title: "Start S3 upload", destructiveHint: true },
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
    "Commit a deploy started with `deploy_create_upload`. Pass the `versionId` from the start response and a `completions` array containing the agent-collected ETags for each multi-part file (single-part uploads - those whose start response had an empty `uploadId` - do not need a completion entry). Returns the live site URL on success. The site must belong to the authenticated user; bearer-token auth is re-validated server-side, so holding presigned URLs alone does not let an unrelated caller finalize.",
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
                "S3 multipart upload ID from the start response's `files[fileName].uploadId`.",
              ),
            key: z
              .string()
              .describe(
                "S3 object key from the start response's `files[fileName].key`.",
              ),
            parts: z
              .array(
                z.object({
                  ETag: z
                    .string()
                    .describe(
                      "ETag header value from the corresponding PUT response (include surrounding quotes if S3 returned them).",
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
    { title: "Finalize deploy", destructiveHint: true },
    async ({ siteId, versionId, completions, partition }, extra) => {
      try {
        const client = createClient(getToken(extra), partition);
        const result = await client.sites.finalizeUpload(
          siteId,
          versionId,
          completions,
        );
        const site = await client.sites.get(siteId);
        const url = `https://${site.subdomain}.${site.domain}`;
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
    { title: "List redirects", readOnlyHint: true },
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
    "Replace all of a site's user redirect rules in one call, all or nothing: pass either `rules` or `text` in the `_redirects` format, one `from to [status]` per line. Use this, or `edit_redirects`, for bulk work, such as moving a list of redirects from another host, rather than many `add_redirect` calls. Rules are checked in the order given, before the live deploy's file rules, and the status defaults to 301. A rule sent with the `id` of an existing rule keeps it. Pass the `version` from `list_redirects` to refuse the change if the rules changed since: the error is `StaleVersion`, with the latest version, so read the rules again and reapply the change. One invalid rule refuses the call with `InvalidRules`, listing each error by the rule's `index` or the text's `line`. The file rules don't change. Redirects apply only on the organization's own custom domains (`CustomDomainRequired` otherwise). Visitors get the change within about 5 minutes. Rules left out are deleted, and an empty list deletes them all: confirm with the user before dropping rules.",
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
    { title: "Replace redirects", destructiveHint: true, idempotentHint: true },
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
    { title: "Edit redirects", destructiveHint: true },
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
    { title: "Add redirect", destructiveHint: false },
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
    { title: "Delete redirect", destructiveHint: true },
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
    "Switch the live deploy's `_redirects` rules off, or back on, without a deploy, for example when a deployed file sends visitors to the wrong place. User rules keep applying either way. The switch lasts until it is turned back on or the next deploy goes live. Visitors get the change within about 5 minutes. Answers `NoFileRules` when the live deploy has no `_redirects`. Confirm with the user before switching the file rules off.",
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
    { title: "Switch file redirects", destructiveHint: true, idempotentHint: true },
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
    { title: "Test redirect", readOnlyHint: true },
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
