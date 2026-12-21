# MMU eBwise moodle-cli update guide for agent

Update an existing moodle-cli setup (MMU eBwise, https://ebwise.mmu.edu.my)
to the latest `mobile` branch of https://github.com/mmu-life/moodle-cli.
This assumes the setup guide (prompt.md) was already followed: CLI built
and installed, skill installed, remote-login Worker deployed (or local
login in use), session renewal `mobile_token`.

Rules that apply throughout:
- Verify each step live; do not claim success from a command merely
  starting.
- Never print, store in chat/files, or paste anywhere: raw Moodle cookies,
  mobile/private tokens, MCP access tokens, sesskeys, or pairing codes.
  The only exception is giving the user their own one-time setup link,
  as-is, when a fresh sign-in is actually needed.
- The branch is force-pushed. Expect non-fast-forward updates; reset to
  the remote instead of merging or pulling with conflicts.
- Updating does **not** need a fresh Moodle login once the mobile token
  was captured. Redeploying the Worker keeps the session and renewal.

## 1. Find or clone the repo

Locate the existing clone (wherever the setup put it). If it cannot be
found, clone fresh:

```bash
git clone -b mobile https://github.com/mmu-life/moodle-cli
cd moodle-cli
```

If the clone exists, go there and update it:

```bash
cd <repo folder>
git fetch origin mobile
git log --oneline HEAD..origin/mobile   # see what is new
git diff --stat HEAD origin/mobile      # see what changed
git reset --hard origin/mobile
git log --oneline -1                    # record the new commit
```

Read the diff summary before building. If the update touches the skill
(`skills/moodle-cli/`), note what changed there — step 3 reinstalls it.
If the working tree has local changes you did not expect, stop and ask
the user before resetting them away.

## 2. Rebuild and reinstall the CLI

```bash
npm ci            # only if dependencies changed or node_modules is stale
npm run build
npm install -g .
moodle --version
```

Notes:
- Node >= 22.13 required.
- `npm install -g .` may report "up to date" when the global install is a
  symlink into the clone — that is fine, the rebuild already updated it.
  Verify by checking the new behaviour in step 5, not by the install
  message.
- If the build fails, report the actual error; do not deploy a
  half-built Worker.

## 3. Update the skill

Copy the bundled skill over the installed one, preserving any local
additions the setup made (for example a local reference file documenting
this machine's credential-store workaround, wrapper paths, or site
profile — check for files in the installed skill that are not in the
repo bundle and keep them):

```bash
cp -r skills/moodle-cli/* <installed skill folder>/
```

- Install from the repo bundle, never `moodle skills add` (that pulls
  the upstream repo, not this fork).
- Update any source/commit record the setup kept (e.g. `SOURCE.md`) to
  the new commit.
- Re-read `SKILL.md` and its references after updating; tool arguments
  and behaviour change between versions (for example the `file` tool
  gained `include_blob` / `offset` / `max_bytes` for large binary
  downloads up to 16 MiB).

## 4. Redeploy the Worker (remote-login setups)

Skip this step for local-login setups; a rebuild is enough there.

```bash
umask 077
moodle mcp deploy --remote-login --yes --json > deploy.json 2> deploy.log
```

- Use the same wrapper/environment the setup used (base URL
  `https://ebwise.mmu.edu.my`, credential-store shim if one was set up).
- No fresh Moodle login is needed: the captured mobile token and session
  survive redeploy. Do not send the user a setup link unless status
  verification in step 5 shows the session is actually gone.
- Cloudflare/Wrangler OAuth expires quickly in cloud VMs. If deploy or
  status fails with a Wrangler auth error, run `wrangler login --device`,
  give the user the approval link/code, wait for their approval, then
  retry the deploy.
- Delete `deploy.json` / `deploy.log` after verification; they can
  contain a one-time setup URL.

## 5. Verify

```bash
moodle mcp status --json
```

Expect: readiness `pass`, session revision present, renewal
`mobile_token`, credentials stored. Then prove the data path with a real
tool call through the bridge, not just status:

- `units` returns the enrolled units.
- One call that exercises what the update changed. Example: for a
  large-file download fix, fetch a known slide PDF (>256 KiB) with the
  `file` tool and `include_blob: true`, and check the returned byte
  count matches the tool's `bytes` field.

If readiness is `fail` / `SESSION_MISSING` after redeploy, generate a
fresh pairing link (`moodle mcp pair --json`), give the user the
`setupUrl` as-is with its expiry, remind them to keep the "Waiting for
Moodle" tab in the foreground until capture completes, then re-verify
status and renewal. Delete the pair output afterwards.

## 6. Report

Tell the user: old commit -> new commit, what the update changed in one
or two lines, CLI/skill/Worker updated, verification results (readiness,
renewal, the real tool call you tested), and anything that still needs
their action. If a scheduled job or runbook documented an old limitation
that this update removes, update those instructions to the current
procedure and delete the obsolete text.
