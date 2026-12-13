# Hostsmith plugin for the ChatGPT directory

This folder holds the package that lists Hostsmith in ChatGPT's plugin directory. You upload it as a ZIP at [platform.openai.com/plugins](https://platform.openai.com/plugins). The package points ChatGPT at the hosted MCP server, `https://mcp.hostsmith.net/mcp`, and carries the directory listing and the review test cases. The server itself is the code in this repo. Nothing in this folder changes it, and the folder isn't in the npm package.

## Build

```shell
npm run chatgpt-plugin
```

This runs `node chatgpt-plugin/build.mjs`. The script checks the package, then writes `chatgpt-plugin/dist/hostsmith-chatgpt-plugin-<version>.zip` (gitignored). The ZIP has `plugin.json`, `mcp.json` and `assets/` at its root. The same inputs give the same bytes on the same Node version. Another Node version may compress differently, but the files inside are the same.

Options: `--check` only runs the checks, `--out <path>` writes the ZIP somewhere else, and `--help` shows the usage. The script uses only Node's standard library.

The checks also run in `npm test` (`test/chatgptPlugin.test.ts`), so CI fails if the package breaks a rule.

## Releases

The [ChatGPT plugin workflow](../.github/workflows/chatgpt-plugin.yml) builds the ZIP whenever a change touches this folder:

- On a pull request, it checks the package and builds the ZIP. You can download the ZIP from the run's artifacts. The check fails if the ZIP's contents changed but `plugin.json`'s `version` already has a release.
- On a push to `main`, it does the same, then publishes a GitHub Release tagged `chatgpt-plugin-v<version>` with the ZIP attached, if that version has no release yet. A change that leaves the ZIP's contents as they are, such as an edit to this README, publishes nothing.

These releases are never marked as the repo's latest release, which stays the server's npm release. Uploading the ZIP to OpenAI is still a manual step: download it from the release and upload it in the dashboard.

## Files

| File | In the ZIP | What it is |
| --- | --- | --- |
| `plugin.json` | yes | The manifest: identity, the listing under `extensions["com.openai"].interface`, and the review test cases under `extensions["com.openai"].review` |
| `mcp.json` | yes | One `streamable-http` server with OAuth. The authorization, token and registration URLs come from `https://hostsmith.net/.well-known/oauth-authorization-server`, the client mode is `dcr` (dynamic client registration), and the resource comes from `https://mcp.hostsmith.net/.well-known/oauth-protected-resource` |
| `assets/logo.png` | yes | The Hostsmith mark, 256x256 |
| `assets/logo-dark.png` | yes | The mark on a white circle, for dark backgrounds, 900x900 |
| `assets/composer-icon.png` | yes | The mark, 128x128 |
| `assets/composer-icon-dark.png` | yes | The mark on a white circle, 120x120 |
| `schemas/` | no | The [Agent Plugins 1.0.0](https://agent-plugins.org/schemas/1.0.0/) schemas for `plugin.json` and `mcp.json`, kept here so the check works offline |
| `build.mjs` | no | The checks and the ZIP build |

## Rules the package follows

The build checks every rule below and lists every rule the package breaks. They come from OpenAI's [plugin build guide](https://developers.openai.com/plugins/build/plugins), its [submission guide](https://developers.openai.com/plugins/deploy/submission) and its plugin guidelines, plus Hostsmith's own copy rules.

Listing copy (the description, the `interface` text, the capabilities and the default prompts):

- No "free", "unlimited" or "sovereign".
- No prices, plans, trials, discounts, subscriptions or upgrades.
- No em dashes or en dashes anywhere in `plugin.json`. Use a short dash (-).
- `displayName` and `shortDescription` up to 30 characters, `longDescription` up to 4000, `developerName` up to 80. No "MCP" or "Plugin" in the name.
- Up to 3 default prompts of 128 characters, with no @mentions. Up to 20 capabilities of 120 characters.

Package:

- Website, support, privacy and terms URLs over HTTPS.
- Square PNG icons, from 48x48 to 4096x4096, under 5 MiB each, inside `assets/`.
- Exactly 5 positive and 3 negative review test cases. `tools_triggered` is one string, with tools separated by commas, as in OpenAI's examples.
- One remote MCP server with OAuth, no headers and no secrets.
- No `apps`, `hooks`, `test_credentials` or `reviewer_instructions`. Reviewer sign-in details go only into the submission form, never into the package.
- The OAuth block sits on the server entry, at `extensions["com.openai"].auth`, as OpenAI's example puts it. The portable `mcp.schema.json` doesn't list `extensions` on a server entry, so the build checks the rest of `mcp.json` against the schema and checks the auth block against OpenAI's rules.

## Limitations

There's no review test case, and no listing capability, for publishing a PDF, an image or any other binary file. ChatGPT reaches Hostsmith only by calling the server's tools. A binary file goes up in two steps: `deploy_create_upload` returns upload URLs, and the client then sends the file's bytes to each URL with an HTTP PUT before calling `deploy_finalize`. ChatGPT can't make that PUT, so from ChatGPT a user publishes the text files that ChatGPT writes, with `deploy_files`. The listing says so and points to the Hostsmith dashboard for PDFs, images, videos and ZIP files.

## The plugin version

`plugin.json` has its own `version`, separate from the npm package's. The release from `main` stamps `package.json`, `server.json` and `.plugin/plugin.json`, but it never touches this folder, and a test checks that.

OpenAI reviews each ZIP you upload, so `version` changes only when you upload a new ZIP, never with a server release. A server release needs no new upload unless the listing changes: the package names the hosted server's URL, not a package version.

The first upload is `1.0.0`. Once a version is published, bump `version` in `plugin.json` before each later upload.

## Changing it

- New listing text, a new test case or a new icon: edit the files, bump `version` once the current one is published, and run `npm run chatgpt-plugin`. After the merge, upload the ZIP from the new release to the same plugin.
- Once a demo video exists, add its URL as `extensions["com.openai"].review.demo_recording_url`.
- If the server gains or renames a tool, check that the test cases' `tools_triggered` still name real tools.
