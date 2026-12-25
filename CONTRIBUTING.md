# Contributing to Broam

## Reporting an issue

Use [GitHub Issues](https://github.com/wyrd-company/broam/issues) to report a bug or propose a change. Say what you expected, what happened, and the steps or inputs that reproduce it.

## Setting up

Open the repository in its Dev Container ([.devcontainer/devcontainer.json](.devcontainer/devcontainer.json)), which installs Node.js, [Task](https://taskfile.dev/), [uv](https://docs.astral.sh/uv/) and [Lefthook](https://lefthook.dev/), and activates the git hooks.

To set up without the Dev Container, install Task, uv, Lefthook and Node.js 26.14.0 or newer, then run:

```sh
lefthook install
```

## Making a change

Create a branch from `main` and write commit messages in [Conventional Commits](https://www.conventionalcommits.org/) format. Keep each paragraph, list item and YAML string on one line; `task format` joins wrapped lines. Open a pull request against `main` that says what changed, links any related issue and says how you checked it.

Design documents are in `docs/`, one YAML file each. A change that contradicts one changes that document in the same pull request.

## Checking a change

```sh
task check
```

This runs what CI runs on every pull request. `task lint` checks formatting alone. To run one test file, pass it to `node --test`.
