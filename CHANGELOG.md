# Changelog

## 1.0.2 - 2026-12-26

Behavior changes:

- Rechecking the Portainer connection now requires the `operator` role. Viewers no longer see the **Retry** button
  of the Portainer banner, and `POST /api/portainer/status/recheck` answers 403 for them.
- `DEFAULT_LANGUAGE` now also sets the interface language, until a language is picked in Settings. A browser that
  opened ShipKeeper 1.0.1 or earlier already has a language stored (English, unless one was picked) and keeps it:
  pick the language once in Settings.

Changes:

- The ShipKeeper version is shown under the logo and in **Account**, to signed-in users only.
- The image contains no setuid or setgid file, and the compose file sets `security_opt: no-new-privileges:true`.
  Add those two lines to your stack (see the README) to apply it to an existing install.
- Security: on login, an account slowed down after failed attempts now takes as long to answer as a wrong password
  or an unknown user name, so the response time no longer reveals that a user name exists.
- Security: session cookies and tokens are redacted from the logs.
- Security: semver 7.8.6 (GHSA-rfgr-cjwv-66j6; not exploitable in ShipKeeper, see `docs/dev/security-rules.md`).
- The dashboard no longer scrolls a second time once its bottom is reached, and the Logs page no longer scrolls
  past its content.
- On narrow screens such as phones, the dashboard and the Logs page are no longer cut off on the right, and the
  **SCOUT** button stays on screen. Below 640 px, the sidebar starts collapsed and, when expanded, opens over the
  content; changing page, tapping outside it or pressing Escape closes it.
- Stacks not managed by Portainer are no longer rechecked against the registry in the background.
- README: updating ShipKeeper with its own **HOIST** button is documented (tested on a real host), and the previous
  digest kept in the hoist history (`image_before`, in **Logs**) is the rollback reference that survives an update.

## 1.0.1 - 2026-12-15

- The secondary text of the first-run screen is centered.
- The image carries the `org.opencontainers.image.source` label: its GitHub package page links to the repository.
- README: a stack left with `pull_policy: never` or `missing` makes the update fail with `No such image`; remove
  that line before updating.

## 1.0.0 - 2026-12-13

First public release.

- Scout Portainer stacks across environments and compare running image digests with the registry (Docker Hub,
  GHCR, GCR, Quay, other OCI registries).
- Hoist: redeploy a stack through Portainer's API with a fresh pull, keeping its environment variables and prune
  setting, then verify that the containers run the new image (Portainer 2.27 and later, synchronous and
  asynchronous redeploys).
- Rollback reference (`repository@sha256`) logged before each hoist.
- Honest labels: *Tag unchanged* for pinned tags, *Untracked* with its reason, images pinned by digest never
  hoisted.
- Local accounts with three roles, setup token on first start, optional authentication by a reverse proxy.
- ntfy notifications.
- English and French interface.
