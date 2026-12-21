# MMU eBwise moodle-cli setup guide for agent

You are setting up moodle-cli for MMU eBwise (`https://ebwise.mmu.edu.my`)
for your user. Work through this in order and verify each step live before
claiming it works. Never print or store raw cookies, tokens, sesskeys, or
pairing codes anywhere except giving the user their own one-time setup link.

## 1. Clone and install

```bash
git clone https://github.com/mmu-life/moodle-cli
cd moodle-cli
git checkout mobile   # the mobile-login work lives on this branch
npm ci                # fresh clone has no dependencies
npm run build && npm install -g .
moodle --version
```

Notes:
- Node >= 22.13 required.
- If the branch was force-pushed later, update with
  `git fetch origin mobile && git reset --hard origin/mobile`, then rebuild
  and reinstall. Redeploying the Worker after an update does **not** need a
  fresh Moodle login once a mobile token is captured (see step 4).

## 2. Install the bundled skill

Install the skill from this repo's `skills/moodle-cli/` folder into your
agent's skill directory. Do **not** use `moodle skills add` — it installs
the upstream skill, not this fork's. Then read the skill's `SKILL.md` and
`references/setup-and-auth.md` before continuing; they are the source of
truth for commands.

## 3. Pick the login mode

Set `MOODLE_BASE_URL=https://ebwise.mmu.edu.my` for all commands.
eBwise uses embedded Microsoft 365 SSO with the Moodle mobile service on.

- **You run on the user's own device** (they can use your browser):
  set up local login per the skill.
- **You run remotely / in a cloud VM** (user cannot access your browser):
  set up remote login per the skill
  (`moodle mcp deploy --remote-login --yes --json`). This deploys a private
  Worker on the user's Cloudflare account; the user signs in to Moodle in a
  remote browser and that account becomes the Worker owner.

### Remote-login gotchas (learned the hard way)

- **No Linux Secret Service in cloud VMs.** moodle-cli stores credentials
  via `secret-tool` and refuses a plaintext fallback on Linux, so deploy
  stops with "Credential backend Linux Secret Service is unavailable" on
  most VMs. Do not silently work around this. Ask the user to choose:
  (a) an encrypted private-file credential store inside the VM (e.g. a
  `secret-tool` shim that GPG-encrypts each secret to a mode-600 file in a
  mode-700 directory, with a wrapper script that puts the shim on `PATH`
  and defaults `MOODLE_BASE_URL` — then always run moodle through the
  wrapper), or (b) installing a real GNOME keyring. Explain the trust
  boundary: the VM home directory, same as other tokens stored there.
- **Cloudflare approval expires fast.** Deploy needs Wrangler OAuth; the
  device-approval link/code expires in ~5 minutes, and the stored token
  also expires quickly (expect to re-run `wrangler login --device` and ask
  the user to approve again if a later deploy/status hits a Wrangler auth
  error). Have the user ready before starting deploy.
- **Setup link handling.** Deploy output JSON contains `endpoint`,
  `setupUrl`, `setupExpiresAt`, `renewalExpected`. Give `setupUrl` to the
  user as-is, state its expiry time in their timezone (valid ~10 minutes),
  never open/fetch it yourself. Save deploy output mode-600 and delete it
  after verification — it contains a pairing code.
- **Waiting tab.** After signing in, the user must keep the "Waiting for
  Moodle" tab open in the foreground until it flips to ready; capture
  happens when that tab polls, and mobile browsers suspend background tabs.
  If capture does not land, generate a fresh link with
  `moodle mcp pair --json` instead of asking them to keep refreshing an
  expired one.

## 4. Verify renewal is `mobile_token` (important)

This is what lets the session refresh itself after expiry without the user
logging in again.

- Local login: `moodle auth status --json`, expect `"renewal": "mobile_token"`.
- Remote login: `moodle mcp status --json`, expect readiness `pass`,
  a session revision, and `sessionRenewal: "mobile_token"`.
  - Local CLI session fields (`session_cached: false`) are separate from
    the Worker session — don't confuse the two.
  - If renewal lands as `sign_in`, the private token was not captured:
    update to the latest `mobile` branch, rebuild, redeploy, and have the
    user sign in once more through a fresh setup link.

## 5. Verify the data path

Don't stop at "login works" — prove real data comes back:

- `moodle courses --json` (local) or the `units` MCP tool via
  `moodle mcp bridge` (remote): should list the user's enrolled units.
- Also try `home`, `due`, and `news` for one unit. Announcements are the
  `news` tool (course forum), not `messages` (direct/group chats) — but
  note `news` only reads the unit's main announcements forum. Lecturers
  also post in per-section forums, and those posts do **not** appear in
  `news`. Use the `search_forums` tool to find them and `thread` to read
  ca discussion in full (see step 6).
- Sanity-check against reality with the user: `due` can include items from
  units they are not enrolled in (coordinator-managed courses leak in) —
  filter to enrolled units. Completed items correctly disappear from `due`.

## 6. Optional: daily check

Ask if the user wants to schedule a daily morning job that checks `news`
per enrolled unit plus `due`/`calendar`, syncs assignment dues, replacement
classes, quizzes and tests to their calendar idempotently (check existing
events/state first, never duplicate, never delete without approval), and
notifies highlights only: events within the next 7 days, future events once
when first listed then silent until they enter the week.

Ask the user for their timetable (unit, section, day, time, venue) and
filter everything by their enrolled sections: lecturers misconfigure
announcement audiences, so other sections' items leak in. An item counts
only if it names one of the user's sections for that unit, or names no
section at all.

- Announcement in per-section forums that the `news` tool never returns —
  a news-only watch will miss exactly the announcements it exists for.
- Checks all announcement sources: `news` (limit 5) per enrolled unit
  **and** `search_forums` across enrolled units for change keywords
  (online, cancelled, no class, rescheduled, replacement, venue,
  postponed), the user's section codes, and today's/tomorrow's dates.
  Open promising discussions with `thread` to confirm date, section, and
  what actually changed before notifying.
- Keeps state (seen news/discussion ids, a snapshot of today's classes
  with mode/venue/time) so nothing repeats, and notifies immediately only
  when today's picture changes: class cancelled, moved online/in-person,
  venue/time changed, replacement announced, deadline today/tomorrow
  added or moved. If a change makes an earlier message today wrong,
  correct it explicitly with the new plan for the rest of today.
- Stays completely silent otherwise; the daily job handles general news
  and calendar sync.
