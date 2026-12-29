---
title: Set up Broam
description: Step-by-step guide to deploying Broam, adding its Kiroshi plugin, joining a T3 Code workspace, creating your first budget, seeing a thread wait, and troubleshooting.
product: broam
---

# Set up Broam

In this guide we deploy Broam, connect it to Xolotl and Kiroshi, join a T3 Code workspace, create our first budget, watch a thread wait at a closed gate, and grant an override so it continues. At the end we also cover updating Broam, handling common mistakes, and taking a workspace or all of Broam back out.

## Before you start

Make sure these parts are running and reachable over the network:

- **Xolotl `0.9.4` or later** (with your provider accounts added and your workspace's coding agents already routed through it). Once Broam sends hold timestamps on Xolotl's clock, Xolotl `0.9.5` or later is required.
- **Kiroshi `0.6.0` or later** running outside the workspaces as a Kiroshi Controller with sign-in enabled, reachable over HTTPS (or localhost HTTP on the same host).
- **A T3 Code workspace** running a T3 Code server reachable from Broam (`t3 serve --lan` or `t3 up`), with Node.js `26.14.0` or later installed so `npx` can run `@wyrd-company/broam-hook`.
- **Docker with Docker Compose** on the machine that will run Broam.

Broam does not hold provider credentials or sign users in. Xolotl keeps provider accounts and measures usage, and Kiroshi signs every change a person makes on the Budget page.

## 1. Give Broam a Xolotl key

Broam needs a Xolotl client key whose policy grants only the `budget` scope. That key can read usage intervals and hold conversations, and cannot call LLM models or manage other keys.

Write a policy file named `budget-policy.toml`:

```toml
name = "budget"
description = "Reads usage and holds conversations"
scopes = ["budget"]
```

Create the policy and issue a key named `broam`:

```sh
xolotl policies put budget-policy.toml
xolotl keys issue --policy budget --name broam
```

You can also do this in the Xolotl web UI: open **Policies** → **New policy**, enter the name `budget`, uncheck **proxy**, check **budget (read usage, hold conversations)**, create the policy, and issue a key under **Client keys**.

Xolotl stores the key in OpenBao at `secret/xolotl/keys/budget/broam` under the field `api_key`. Copy that key into a file next to your Broam configuration on the machine that will run Broam. Because the Broam container runs as non-root UID `10001` (`broam`), make the file readable only by UID `10001`:

```sh
mkdir -p broam && cd broam
(umask 077 && printf '%s' '<xolotl-budget-key>' > xolotl-key)
sudo chown 10001:10001 xolotl-key
sudo chmod 400 xolotl-key
```

Replace `<xolotl-budget-key>` with the `api_key` value from OpenBao (with no trailing newline or spaces). If Broam can reach your OpenBao server directly, you can read the key from OpenBao instead of a file; see the [Configuration reference](configuration.md#openbao-sign-in-modes).

## 2. Start Broam

In the same `broam/` folder, create `config.yml` (mode `0644`, readable by UID `10001`) from [config-minimal.yml](examples/config-minimal.yml):

```yaml
xolotl:
  url: https://xolotl.example.com
  key:
    file: /run/secrets/xolotl-key
kiroshi:
  url: https://kiroshi.example.com
```

Replace `https://xolotl.example.com` with your Xolotl address and `https://kiroshi.example.com` with the HTTPS address of your Kiroshi Controller. If any service uses a private certificate authority, mount the root CA file into the container and set `ca-file` in `config.yml` (see [config.yml](examples/config.yml) and the [Configuration reference](configuration.md)).

Create `compose.yml` from [compose.yml](examples/compose.yml):

```yaml
services:
  broam:
    image: ghcr.io/wyrd-company/broam:0.1.0
    restart: unless-stopped
    ports:
      - "8420:8420"
    volumes:
      - ./config.yml:/etc/broam/config.yml:ro
      - broam-data:/data
    secrets:
      - xolotl-key

secrets:
  xolotl-key:
    file: ./xolotl-key

volumes:
  broam-data:
```

Using a Docker secret mounts `./xolotl-key` at `/run/secrets/xolotl-key` and makes Docker fail immediately if the file is missing rather than creating an empty directory.

Start Broam and check its logs:

```sh
docker compose up -d
docker compose logs broam
```

You should see Broam start listening and confirm Kiroshi, Xolotl, and your provider limits:

```text
broam 0.1.0
- Workspaces  none has joined. In each one, run:
              npx @wyrd-company/broam-hook setup <Broam's address>
- Events      off, because nats is not set
Ready on 0.0.0.0:8420. Nothing waits until someone sets a share or a limit.
✓ Kiroshi     https://kiroshi.example.com
✓ Xolotl      https://xolotl.example.com, with the key budget/broam
✓ Limits      Claude: week 0%
              Codex: week 0%
```

Check that the health endpoint responds from the host (or through your reverse proxy):

```sh
curl -fsS http://127.0.0.1:8420/healthz
```

Expected output:

```text
ok
```

Put Broam behind HTTPS if workspaces or Kiroshi reach it over a shared network. Keep the address that workspaces and Kiroshi will use handy (for example `https://broam.example.com`).

## 3. Add the Broam plugin in Kiroshi

Broam's user interface runs inside T3 Code as a Kiroshi plugin (`@wyrd-company/kiroshi-plugin-broam`).

1. Open your Kiroshi Controller web interface at `https://<kiroshi-host>/controller` and go to **Plugins**.
2. Choose **Add plugin**, select `@wyrd-company/kiroshi-plugin-broam` (from npm or a GitHub organization you added; note that a plugin installed from one source cannot later be updated from a different source), choose **View**, pick where it runs and who uses it, and press **Add**.
3. Open the **Broam** plugin's **Settings** → **Connections** → **Broam**, enter Broam's address in **Address** (for example `https://broam.example.com`), and press **Save connection**.
4. Open T3 Code connected to your Kiroshi Controller. If you added the plugin yourself, its permission is already approved for you; every other user opens **Settings** → **Plugins** in T3 Code and presses **Allow** beside **Broam**.

A **Budget** entry now appears in T3 Code's sidebar. Open it: you should see your provider limits from Xolotl and an empty **Environments** section with the setup command to run in each workspace.

## 4. Join a workspace

Inside a workspace where T3 Code is running, run the setup command with Broam's address:

```sh
npx @wyrd-company/broam-hook setup https://broam.example.com
```

Replace `https://broam.example.com` with your Broam address. If Broam uses a private certificate authority that Node.js does not already trust, pass `--ca-file <path-to-ca.pem>` (or set `NODE_EXTRA_CA_CERTS`). Pass `--user` if you do not have administrator rights or want to install only in your own home folders.

What `setup` does:

1. Checks Broam's `/healthz` endpoint and finds the local running T3 Code server, its installed Claude Code, Codex, and Antigravity provider instances, and their Xolotl client keys.
2. Pairs the T3 Code server with Broam and receives a per-workspace bearer token.
3. Installs a single self-contained hook file and registers hook entries for every provider instance T3 Code has:
   - **Claude Code:** writes `/etc/claude-code/managed-settings.d/broam.json` when running with administrator rights, or updates each instance's `settings.json` with `--user` or when `/etc/claude-code/managed-settings.d/broam.json` already exists with other contents.
   - **Codex:** writes `/etc/codex/hooks.json` when running with administrator rights and that file does not already exist. If `/etc/codex/hooks.json` already exists with other contents, or if you pass `--user` or have no administrator rights, `setup` leaves `/etc/codex/hooks.json` untouched, installs Codex's hook in each instance's `hooks.json` instead, and prints the exact entries someone who manages `/etc/codex/hooks.json` can add.
   - **Antigravity:** adds a `Broam` hook group in each T3 Code Antigravity profile's `config/hooks.json`.
   - Any other hooks already in your user files are preserved byte for byte. Running `setup` twice changes nothing the second time.
4. Writes `broam-url` and `token` into `~/.config/broam/hook.yml` with mode `0600` (readable only by you), keeping any other settings and comments you already have there (see [hook.yml](examples/hook.yml)).
5. Runs a live trial question through the exact hook command it wrote and prints the round-trip time.

Expected output:

```text
✓ Broam 0.1.0 at https://broam.example.com
✓ T3 Code 0.1.18, server "my-workspace"
✓ Xolotl key of Claude Code and Codex: devcontainer/my-workspace
✓ Broam reaches this server at http://192.0.2.10:3773
✓ Claude Code        hook installed for the whole machine
✓ Codex              hook installed for the whole machine
✓ Antigravity        hook installed in T3 Code's profile for it
✓ Trial question answered by Broam in 42 ms

my-workspace has joined. The budget page shows each agent as "holds threads" once its hook has asked, at its next turn.
There are no budgets yet, so nothing waits now.
```

### One-time Codex approval when not installed machine-wide

If Codex's hook was written into your home folder (because you passed `--user`, had no administrator rights, or `/etc/codex/hooks.json` belonged to someone else), `setup` warns you that Codex skips user-home hooks until you approve them once:

```text
! Codex              its hook is in ~/.codex/hooks.json, and Codex skips it until you approve it: start codex, type /hooks, and trust "broam-hook".
```

Start `codex`, type `/hooks`, and choose to trust `broam-hook`. Once approved, Codex calls the hook on every turn.

Open the **Budget** page in T3 Code and check **Environments**: your workspace is listed with each coding agent showing **No message yet**. Send one short message in a thread of that workspace; the agent's status changes to **Asks before each turn** (or **Held to budgets** once you have a budget).

## 5. Make your first budget

1. Open the **Budget** page in T3 Code.
2. Press **Add budget**.
3. Enter the **Name** of a project from your workspace, set its **Share** (for example `40%`), and leave **Reserve** at the suggested `10%` (or adjust it as needed).
4. Press **Add budget** to save.

Broam divides the weekly limit across your budgets, **Reserve**, and **Everything else** (unassigned work). Existing usage from this week counts immediately against the matching project's budget.

## 6. See a thread wait and override it

Now let us confirm end-to-end that Broam holds a thread when its budget runs out and lets it continue when you grant an override:

1. In a thread belonging to the project you just budgeted, send one short message so the thread is active and has recorded usage.
2. On the **Budget** page, lower that project's share below what it has already used (for example `0%`) and press **Save**.
3. Notice the project's gate changes to **Closed** until the pool resets.
4. Send another message in that thread. The hook asks Broam before the turn starts; Broam refuses the turn and holds the conversation in Xolotl.
5. Open the **Budget** page: the thread appears under **Held threads**. Click it (or open the thread directly) and check the **Budget** panel in the thread details sidebar, which shows why it is waiting and when the gate reopens.
6. In the thread's **Budget** details panel, press an **Override** amount (for example a small percentage, or enter a custom amount and press **Override**) to let this thread continue past the closed gate—or raise the project's share back on the **Budget** page and press **Save**.
7. Send the message again: the thread continues immediately.

You now have Broam measuring usage, enforcing budgets across your workspace's coding agents, and letting operators override individual threads when needed. For all configuration options, environment variables, OpenBao authentication modes, and CLI flags, see the [Configuration reference](configuration.md).

## When something is wrong

Look up the message printed by Broam, `broam-hook`, or the Budget page below:

| Symptom or message | Cause and fix |
| --- | --- |
| `<file>, xolotl.key:` followed by `is not there.`, `cannot be read (EACCES)`, or `Xolotl keeps this key in OpenBao, at .../keys/<policy>/<name>, field api_key.` | `xolotl.key` is missing, empty, or not readable by container UID `10001` (`broam`). Verify `./xolotl-key` exists, is non-empty, matches `xolotl.key.file` in `config.yml`, and is owned by UID `10001` (`sudo chown 10001:10001 xolotl-key && sudo chmod 400 xolotl-key`). |
| `Cannot install machine-wide: ... Run again with --user to install in each provider's home folder instead.` | A system destination such as `/usr/local` or `/etc` is not owned by the administrator (`uid 0`) or is writable by other users, so `broam-hook setup` refuses to write machine-wide hooks there. Re-run with `--user` (and approve `broam-hook` in Codex via `/hooks` if you use Codex). |
| `<xolotl-url> does not know this key. Copy it again from OpenBao, where Xolotl keeps it. If it is not there, make it: xolotl keys issue` | Xolotl rejected `xolotl.key` with `401`. Re-copy `api_key` from OpenBao (with no trailing newline or spaces) or issue a fresh key under the `budget` policy, then restart Broam. |
| `... Broam needs a key whose policy has the scope "budget".` | Xolotl returned `403` because the key's policy lacks the `budget` scope. Create a policy with `scopes = ["budget"]`, issue a key under it, update `xolotl-key`, and restart Broam. |
| `<url> does not answer.` | Broam or `broam-hook` could not connect to Xolotl, Kiroshi, or Broam. Check the URL, port, firewall, and container networking (`docker compose ps` and `curl -fsS <url>/healthz`). |
| `<url> has a certificate that Broam does not trust. Set ca-file to the root certificate behind it.` | Xolotl, Kiroshi, or OpenBao uses a private CA certificate. Mount the root CA PEM into the Broam container and set `ca-file` in `config.yml`. |
| `<url> has a certificate that Node.js does not trust. Pass --ca-file <file> or set NODE_EXTRA_CA_CERTS.` | `broam-hook setup` connected to a Broam endpoint using a private CA. Re-run `npx @wyrd-company/broam-hook setup <url> --ca-file <path-to-ca.pem>`. |
| `<kiroshi-url> gives no signing key (status ...). It has to be a Kiroshi Controller that signs its calls.` | `kiroshi.url` points to a server that does not publish a Kiroshi Controller signing key. Point `kiroshi.url` at your Kiroshi `0.6.0+` Controller with sign-in enabled. |
| `Broam does not take changes from this Kiroshi. It expects the one at <url>. If this is the right one, change kiroshi.url in Broam's file and restart it.` | Requests came from a different Kiroshi Controller than `kiroshi.url` in `config.yml`. Update `kiroshi.url` to match the Controller you use and restart Broam. |
| `Broam is not connected. Set Broam’s address in Settings → Plugins.` | The Broam plugin in Kiroshi has no **Address** configured yet (or permission was not granted). Set Broam's address in Kiroshi `/controller` → **Plugins** → **Broam** → **Settings** → **Connections** → **Broam** and press **Save connection**. |
| `Broam can’t be reached. Budgets may not be applied.` | Kiroshi cannot reach Broam at the configured address. Check that Broam is running and reachable from the Kiroshi Controller. |
| `No running T3 Code server was found here. Start it with t3 serve --lan or t3 up and run this again.` | No live T3 Code server was discovered in the workspace. Start T3 Code with `t3 serve --lan` or `t3 up` (or pass `--t3-base-dir <dir>` if you use a custom `T3CODE_HOME`) and run `setup` again. |
| `Broam cannot reach this T3 Code server. It tried ...` | Broam could not connect back to the workspace's T3 Code server. Start T3 Code with `t3 serve --lan` so it listens beyond loopback, or pass `--t3-code-url <address>` with an address reachable from the Broam container. |
| `<agent> here does not go through Xolotl, so Broam cannot see what it uses.` | The coding agent in this workspace is not pointed at Xolotl yet. Configure the agent's client key and base URL for Xolotl first, then re-run `setup`. |
| `The Xolotl key <client-id> already belongs to the server "<name>". If that one is gone, remove it on the budget page and run this again.` | Another joined workspace already owns that Xolotl client key. Either issue a separate Xolotl key for this workspace, or press **Remove** beside the old workspace on the **Budget** page and re-run `setup`. |
| `<N> turns since <time> without asking` (on the Budget page under **Environments**) | A coding agent ran turns without calling `broam-hook`. Re-run `npx @wyrd-company/broam-hook setup <Broam's address>` in that workspace. For Codex with a user-home hook, start `codex`, run `/hooks`, and approve `broam-hook`. For Antigravity, make sure the `Broam` hook group is enabled in its `config/hooks.json`. |
| `state-dir: another Broam uses /data.` | Two Broam processes tried to open the same SQLite database in `state-dir`. Stop the existing container before starting a new one. |
| A model appears under the wrong limit or no limit | Broam discovers models from Xolotl automatically, but you can override a limit's model glob list with `pools` in `config.yml` and restart Broam. See [Service settings](configuration.md#service-settings). |

## Updating Broam

Broam keeps an exclusive lock on its SQLite database in `/data` and refuses to start a second container on the same state folder (`state-dir: another Broam uses /data.`). Always stop the running container before starting the updated image:

```sh
docker compose pull broam
docker compose stop broam
docker compose up -d broam
```

Check `docker compose logs broam` and `curl -fsS http://127.0.0.1:8420/healthz` after the restart. Workspaces keep working automatically; if you also want the latest workspace hook bundle, re-run `npx @wyrd-company/broam-hook setup <Broam's address>` in each workspace.

## Taking a workspace out and removing Broam

### Remove one workspace

1. Inside the workspace, remove Broam's hook entries, installed hook file, and `hook.yml` settings:

   ```sh
   npx @wyrd-company/broam-hook remove
   ```

   `remove` takes out only the exact files and entries that `setup` wrote. Any other hooks in your files stay untouched, and any file you edited by hand is kept and named in the output.

2. Open the **Budget** page in T3 Code, find the workspace under **Environments**, and press **Remove**. Broam stops following the workspace and deletes its bearer key.
3. End Broam's old session in T3 Code if you do not want to wait for it to expire. After removal, Broam has already deleted its key so nobody can use that session, but T3 Code keeps listing it until expiry. Inside the workspace, list active sessions and revoke Broam's session ID:

   ```sh
   t3 auth session list
   t3 auth session revoke <session-id>
   ```

   Replace `<session-id>` with the UUID shown for the entry whose `client:` line starts with `Broam`.

### Remove all of Broam

1. Remove each joined workspace as above.
2. On the machine running Broam, stop and remove the container (add `-v` if you also want to delete the `broam-data` database volume):

   ```sh
   docker compose down
   ```

3. Remove the **Broam** plugin from Kiroshi `/controller` → **Plugins**, and optionally revoke Broam's `budget/broam` client key in Xolotl.
