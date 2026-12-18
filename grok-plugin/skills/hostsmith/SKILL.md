---
name: hostsmith
description: Publish a web page, a static site or a file such as a PDF at a live HTTPS link with Hostsmith. Use when the user asks to publish or host something on Hostsmith, wants a shareable link for a page or file and has no other host in mind, or wants to update or manage a site they have on Hostsmith.
---

# Publish with Hostsmith

Hostsmith hosts static sites and files at a live HTTPS link, on a hostsmith.link subdomain or the user's own domain. This skill uses the tools of the `hostsmith` MCP server that comes with the plugin.

Hostsmith serves static files only: HTML, CSS, JavaScript, images, PDFs and other files. It doesn't run server code (PHP, Node.js, Python) or databases. For a framework project, publish its static build output.

## Sign in

The server uses OAuth. The user signs in to Hostsmith, or signs up, in the browser and approves the access. No API key is needed. Never ask the user to paste a password or a token into the chat.

## Publish something new

1. Call `get_account` and `list_domains` once per session. They return the plan's limits, the current usage and the domains the user can publish on.
2. Call `create_site` with an active domain from `list_domains` and a subdomain of lowercase letters, digits and hyphens. It returns the `siteId` and the site's `url`.
   - If the user asks for EU hosting, pick an EU domain from the list, such as `eu.hostsmith.link`, and pass `partition: "eu"`. The partition must match the domain's.
   - Otherwise leave `partition` out, and the site goes to the user's home partition.
3. Deploy the files:
   - **Text you wrote**, such as HTML, CSS or JSON, up to about 1 MB in all: `deploy_files`. A site needs an `index.html`.
   - **Binaries** (PDF, image, video, ZIP), **files on disk** and anything larger: `deploy_create_upload`, then an HTTP PUT of the file to each URL it returns, then `deploy_finalize`. A site of several files can go up as one ZIP with `index.html` at its root.
4. Call `get_site` until `siteStatus` is `ACTIVE`, then give the user the `url` that `create_site` returned, unchanged.

## Update a site

Deploy to the same `siteId`, which `list_sites` returns. The link stays the same, and the new files replace all of the site's current files. Confirm with the user before deploying over a site you didn't create in this session.

## If an upload is blocked

If a PUT fails with a network, DNS, proxy or sandbox error, a retry from the same place fails the same way. Stop, leave the user's security settings as they are, and offer these two options:

1. The user runs the upload themselves. Give them the command with the URL from `deploy_create_upload`, which works for 1 hour: `curl -D - -X PUT --data-binary @file.pdf "<upload URL>"`. Then call `deploy_finalize`. For a file sent in several parts, it needs the `ETag` from each response.
2. If the project's settings allow hosts one by one, the user can allow the one host in that URL.

Don't put a binary file inline as base64 to get around it.

## Rules

- Delete a site only when the user asked to delete that site. First tell them the site's address and that deletion is permanent, and wait for their yes, even if they asked for the deletion directly. Only then call `delete_site` with `confirm: true`.
- Publish only the files the user wants public. Leave out secrets, `.env` files and source files the site doesn't need.
- The Free plan has 1 site, 5 MB of storage and a Hostsmith watermark on the site. `get_account` returns the limits of the user's own plan.
- "Site limit reached for current plan" isn't a bug. Tell the user: they can update the site they have, delete one, or change the plan at https://hostsmith.net.
- The user adds custom domains and manages billing in the dashboard at https://hostsmith.net. Once a custom domain is active in `list_domains`, sites can be created on it.

## Links

- Tools: https://hostsmith.net/docs/mcp/tools/
- Limits and errors: https://hostsmith.net/docs/mcp/limits-and-errors/
- Plans: https://hostsmith.net/pricing/
