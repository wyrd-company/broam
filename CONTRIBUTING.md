# Contributing to Broam

## Reporting an issue

Use [GitHub Issues](https://github.com/wyrd-company/broam/issues) to report a bug or propose a change. Say what you expected, what happened, and the steps or inputs that reproduce it.

## Setting up

Open the repository in its Dev Container ([.devcontainer/devcontainer.json](.devcontainer/devcontainer.json)), which installs Node.js, pnpm, [Task](https://taskfile.dev/), [uv](https://docs.astral.sh/uv/) and [Lefthook](https://lefthook.dev/), activates the git hooks and installs the locked packages.

To set up without the Dev Container, install Task, uv, Lefthook, Node.js 26.14.0 or newer and the pnpm version in [package.json](package.json), then run:

```sh
lefthook install
pnpm install --frozen-lockfile
```

## Making a change

Create a branch from `main` and write commit messages in [Conventional Commits](https://www.conventionalcommits.org/) format. Keep each paragraph, list item and YAML string on one line; `task format` joins wrapped lines. Open a pull request against `main` that says what changed, links any related issue and says how you checked it.

Design documents are in `docs/`, one YAML file each. A change that contradicts one changes that document in the same pull request.

The interfaces and the configuration are defined in `docs/specifications/`, in OpenAPI and JSON Schema. The types in `src/interface/` are generated from them. After you change a definition, run `task generate` and commit what it writes. `src/interface/v0-2/` holds what Broam 0.2 speaks, for the code that has not moved to 0.3 yet: build new code on `src/interface/` itself, and change nothing in that folder.

## Running it

```sh
node src/main.ts serve --config ./config.yml
```

`docs/user/examples/config-minimal.yml` has what Broam needs, and `node src/main.ts --help` every option. The hook that a coding agent runs is `node src/hook/main.ts`, with its settings in `~/.config/broam/hook.yml`.

## Taking the guides' pictures

```sh
node scripts/capture-docs.mjs --font ./inter.woff2
node scripts/record-docs.mjs --font ./inter.woff2
```

The first takes every picture of Broam's pages in `docs/user/assets/`, and the second the two recordings, which needs `ffmpeg`. Both are on a made-up week that Broam's own service measures. Run them after a change that shows there. The head of the first says what the pictures of T3 Code and Kiroshi need.

## Checking a change

```sh
task check
```

This runs what CI runs on every pull request, there as three jobs: `task check:core`, `task check:plugin` and `task check:release`. The last one goes through a release on a copy of your last commit, and needs `intentional` and `yq`. Without them it is skipped. `task lint` checks formatting alone. To run one test file, pass it to `node --import ./tests/guard.ts --test`. The guard fails a test that looks at the settings of the machine it runs on, such as `/etc/broam/hook.yml`.
