# @wyrd-company/broam-hook

Coding-agent hook and workspace setup command for [Broam](https://github.com/wyrd-company/broam).

## Prerequisites

- Node.js 26.14.0 or later
- A running T3 Code server with coding agents configured to send requests through Xolotl

## Usage

Join a workspace to Broam, install the hook for Claude Code, Codex and Antigravity, and give them Broam's tools through T3 Code:

```sh
npx @wyrd-company/broam-hook setup https://broam.example.com
```

Remove the installed hooks, tools, settings and workspace token:

```sh
npx @wyrd-company/broam-hook remove
```

`broam-hook mcp` serves the tools over the Model Context Protocol. T3 Code starts it for each thread, so you do not run it yourself.

Both commands end with `0` when all is done, `1` when they could not finish, `2` when the command is wrong, and `3` when all is done but T3 Code did not take the tools or let go of them: run the command again.

`dist/cli.mjs` runs by itself, without the rest of the package. You may keep a copy of it to run `remove` when the package is gone: `node cli.mjs remove`.

`setup` copies the bundled single-file hook into your local data directory so coding-agent turns never wait on npm.
