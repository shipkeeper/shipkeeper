# Changelog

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
