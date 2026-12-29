# @wyrd-company/broam-hook

Coding-agent hook and workspace setup command for [Broam](https://github.com/wyrd-company/broam).

## Prerequisites

- Node.js 26.14.0 or later
- A running T3 Code server with coding agents configured to send requests through Xolotl

## Usage

Join a workspace to Broam and install the hook for Claude Code, Codex and Antigravity:

```sh
npx @wyrd-company/broam-hook setup https://broam.example.com
```

Remove the installed hooks, settings and workspace token:

```sh
npx @wyrd-company/broam-hook remove
```

`setup` copies the bundled single-file hook into your local data directory so coding-agent turns never wait on npm.
