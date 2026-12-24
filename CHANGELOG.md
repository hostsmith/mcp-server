# Changelog
All notable changes to this project will be documented in this file. See [conventional commits](https://www.conventionalcommits.org/) for commit guidelines.

- - -
## v1.8.10 - 2026-12-24
#### Bug Fixes
- make the tool descriptions neutral - (8de5e0f) - gp42-ops (GitHub)
#### Documentation
- ask for a yes before the Grok skill deletes a site - (ca20699) - gp42-ops (GitHub)
- correct how to install and test the Grok plugin - (69a0788) - gp42-ops (GitHub)
- add the Hostsmith plugin for Grok Build - (b4ffeea) - gp42-ops (GitHub)

- - -

## v1.8.9 - 2026-12-16
#### Bug Fixes
- show a bare-domain site's address without a leading dot - (32ca7a6) - gp42-ops (GitHub)
- match the other descriptions to what the API returns - (912a9e9) - gp42-ops (GitHub)
- describe what get_site and uploads really return - (eb11959) - gp42-ops (GitHub)

- - -

## v1.8.8 - 2026-12-15
#### Bug Fixes
- describe the upload steps as facts, not commands - (a77920e) - gp42-ops (GitHub)

- - -

## v1.8.7 - 2026-12-15
#### Bug Fixes
- keep the sandbox on in the blocked-upload guidance - (d4c1055) - gp42-ops (GitHub)
#### Miscellaneous Chores
- (**chatgpt-plugin**) list the plugin under Developer Tools - (d7053b4) - gp42-ops (GitHub)

- - -

## v1.8.6 - 2026-12-13
#### Bug Fixes
- point to hostsmith.net for the plan, not an upgrade - (1198220) - gp42-ops (GitHub)
#### Documentation
- say the plugin ZIP bytes depend on the Node version - (70108bf) - gp42-ops (GitHub)
- drop plan wording from the listing descriptions - (64a9d01) - gp42-ops (GitHub)
#### Continuous Integration
- publish the ChatGPT plugin ZIP as a GitHub release - (bd89c53) - gp42-ops (GitHub)
#### Miscellaneous Chores
- add the ChatGPT directory plugin package - (bbc29fa) - gp42-ops (GitHub)

- - -

## v1.8.5 - 2026-12-13
#### Bug Fixes
- say confirm means the user confirmed deleting the site - (c980908) - gp42-ops (GitHub)
- keep create_site destructive and say what confirm means - (06949d2) - gp42-ops (GitHub)
- state tool effects as facts and set every annotation - (15b2c11) - gp42-ops (GitHub)

- - -

## v1.8.4 - 2026-12-11
#### Bug Fixes
- say a new site is empty until something is deployed to it - (f3549bb) - gp42-ops (GitHub)
#### Documentation
- use the Glama server badge in the README - (0c3eb1c) - gp42-ops (GitHub)

- - -

## v1.8.3 - 2026-12-03
#### Bug Fixes
- keep the server instructions under 4000 characters - (263e560) - gp42-ops (GitHub)
- accept null for every optional tool argument - (bc4cdae) - gp42-ops (GitHub)

- - -

## v1.8.2 - 2026-12-03
#### Bug Fixes
- use the same description in the plugin manifest - (e3f4bb0) - gp42-ops (GitHub)
- describe the server by what it does for users - (ac95b2e) - gp42-ops (GitHub)

- - -

## v1.8.1 - 2026-11-23
#### Bug Fixes
- log every tool error with its status and code - (0d88615) - gp42-ops (GitHub)
#### Documentation
- send security reports to security@hostsmith.net - (1d88672) - gp42-ops (GitHub)
#### Continuous Integration
- read release credentials from the release environment - (60c7921) - gp42-ops (GitHub)

- - -

## v1.8.0 - 2026-11-12
#### Features
- shorten the redirect host instructions - (7a6d7d2) - gp42-ops (GitHub)
- create_site takes a kind for redirect hosts - (47c449d) - gp42-ops (GitHub)
#### Miscellaneous Chores
- (**deps**) require @hostsmith/sdk 1.6.0 for kind on sites.create - (97e91d1) - gp42-ops (GitHub)

- - -

## v1.7.0 - 2026-11-11
#### Features
- redirect tools - (9a23303) - gp42-ops (GitHub)
#### Miscellaneous Chores
- (**deps**) require @hostsmith/sdk 1.5.0 for the redirect calls - (55c9922) - gp42-ops (GitHub)

- - -

## v1.6.3 - 2026-11-09
#### Bug Fixes
- report the organization's site count once in get_account - (4721485) - gp42-ops (GitHub)

- - -

## v1.6.2 - 2026-11-08
#### Bug Fixes
- every plan creates sites in both partitions - (9d3d5b6) - gp42-ops (GitHub)
#### Continuous Integration
- wait for the npm version before publishing to the MCP registry - (dc2b1da) - gp42-ops (GitHub)

- - -

## v1.6.1 - 2026-10-22
#### Bug Fixes
- correct the plan and partition rule in server instructions - (3d43855) - gp42-ops (GitHub)
#### Documentation
- describe Claude custom connector setup for every Claude app - (4e6175a) - gp42-ops (GitHub)
- add mcprush badge - (5dc71d0) - gp42-ops (GitHub)
- update badges - (8279468) - gp42-ops
- create glama.json - (9f8f8cd) - gp42-ops

- - -

## v1.6.0 - 2026-10-11
#### Features
- (**http**) add onServer hook to createFetchHandler - (42b5984) - gp42-ops (GitHub)
- identify the server in the User-Agent of API calls - (cb7cf7e) - gp42-ops (GitHub)

- - -

## v1.5.2 - 2026-05-16
#### Bug Fixes
- (**prompts**) escalate to user before working around blocked upload egress - (d2ee542) - gp42-ops (GitHub)

- - -

## v1.5.1 - 2026-05-13
#### Bug Fixes
- (**deploy**) forbid deploy_files fallback and blind retry on upload PUT failure - (7cb0c97) - gp42-ops (GitHub)
#### Documentation
- document agent-sandbox egress requirements for uploads - (e6790b7) - gp42-ops (GitHub)

- - -

## v1.5.0 - 2026-05-12
#### Features
- (**deploy**) describe partition-host URL shape and add sandbox-aware failure-recovery flow - (7e9c93b) - gp42-ops (GitHub)
#### Documentation
- add smithery badge and fix cursor install link - (eef726c) - gp42-ops (GitHub)
#### Miscellaneous Chores
- switch logo to remote - (3549efc) - gp42-ops (GitHub)
- add mcp logo - (d74ddd4) - gp42-ops (GitHub)
- add Open Plugins manifest for cursor.directory submission - (74ebd8a) - gp42-ops (GitHub)

- - -

## v1.4.0 - 2026-05-07
#### Features
- publish server card at /.well-known/mcp/server-card.json - (5e21582) - gp42-ops (GitHub)

- - -

## v1.3.0 - 2026-05-06
#### Features
- add MCP tool annotations and update docs URL - (2b39d0a) - gp42-ops (GitHub)

- - -

## v1.2.1 - 2026-05-06
#### Bug Fixes
- update docs and official docs link - (c89e6c2) - gp42-ops (GitHub)

- - -

## v1.2.0 - 2026-05-06
#### Features
- add server instructions for cross-client agent guidance - (19ef591) - gp42-ops (GitHub)
#### Continuous Integration
- add MCP registry publishing and switch release to bump-on-main via GitHub App - (8fa1b73) - gp42-ops (GitHub)
#### Miscellaneous Chores
- bump server.json to 1.1.1 - (6b3179c) - gp42-ops (GitHub)

- - -

Changelog generated by [cocogitto](https://github.com/cocogitto/cocogitto).