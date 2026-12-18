# Hostsmith plugin for Grok Build

Publish what Grok makes at a live HTTPS link with [Hostsmith](https://hostsmith.net): a web page, a static site, or a file such as a PDF. Update it later at the same link. Each site is hosted in the EU or the US, your choice.

This folder is the plugin: a connection to Hostsmith's hosted MCP server and one publishing skill. It has no hooks, scripts or local server.

## Install

```shell
grok plugin install hostsmith/mcp-server#grok-plugin
```

Grok asks you to confirm that you trust the plugin: run the same command again with `--trust`.

## Use it

Try prompts such as:

- "Make a one-page invitation to our team lunch and publish it on Hostsmith."
- "Publish the `dist` folder on Hostsmith, hosted in the EU."
- "Put `report.pdf` online with Hostsmith and give me the link."
- "Update my bakery site on Hostsmith with the new opening hours."

The first time, Hostsmith's sign-in opens in your browser. Sign in or sign up there and approve the access. You can also start the sign-in from `/mcps`.

MCP access comes with every plan, Free included. The Free plan has 1 site, 5 MB of storage and a Hostsmith watermark on the site. See [pricing](https://hostsmith.net/pricing/) for the other plans.

## What's inside

| File | What it is |
| --- | --- |
| `.grok-plugin/plugin.json` | The plugin manifest |
| `.mcp.json` | One remote MCP server, `https://mcp.hostsmith.net/mcp` (Streamable HTTP, OAuth) |
| `skills/hostsmith/SKILL.md` | How to publish and update a site with the server's tools |
| `assets/logo.png` | The Hostsmith logo |

The server's tools are listed in the [repository README](../README.md#tools).

## Network and credentials

| Endpoint | Used for |
| --- | --- |
| `https://mcp.hostsmith.net` | The MCP server and its OAuth resource metadata |
| `https://hostsmith.net` | OAuth: discovery, client registration, sign-in and tokens |
| `https://us.api.hostsmith.net`, `https://eu.api.hostsmith.net`, or an Amazon S3 host | Uploads of binary and larger files, sent by HTTP PUT to the short-lived URLs the server returns |

- **Credentials:** a Hostsmith account, through OAuth 2.0 with PKCE. The plugin has no API key and stores no secret.
- **Access:** the tools act only on the Hostsmith organization you sign in to. The server can't read your files. It receives only what Grok sends it.
- **Telemetry:** the plugin contains none. Hostsmith's hosted server records usage analytics, as the [repository README](../README.md#embedding-the-http-handler) says. See the [privacy policy](https://hostsmith.net/privacy-policy/).

## Test a change

From a clone of this repository:

```shell
grok plugin validate ./grok-plugin
grok plugin install ./grok-plugin
```

Grok shows what the plugin needs and asks you to confirm with `--trust`. Then start `grok` and sign in to `hostsmith` from `/mcps`. `grok --plugin-dir` isn't enough for this plugin: it loads only hooks, not skills or MCP servers.

`npm test` checks the plugin's files (`test/grokPlugin.test.ts`).

## The plugin version

`.grok-plugin/plugin.json` has its own `version`, separate from the npm package's. Bump it when the plugin's files change. A server release needs no new plugin version, because the plugin names the hosted server's URL.

## License

[MIT](../LICENSE). Use of the hosted service is under Hostsmith's [terms of service](https://hostsmith.net/terms-of-service/).
