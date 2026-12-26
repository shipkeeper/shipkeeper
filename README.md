# ShipKeeper

ShipKeeper watches the images of your Portainer stacks and tells you when a newer image has been published under
the tag you run. When you decide to update, it redeploys the stack **through Portainer's API**, then checks that the
containers really run the new image.

- No Docker socket: ShipKeeper only talks to Portainer's API and to image registries.
- Stacks stay regular Portainer stacks: an update is a stack redeploy done by Portainer itself (never a "Limited"
  stack), and the stack's environment variables and prune setting are kept as they are.
- Nothing is updated automatically: you press **HOIST** on a stack.

![ShipKeeper dashboard with fictitious stacks](docs/images/dashboard.png)

## Contents

- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Security notes](#security-notes)
- [Deploy as a Portainer stack](#deploy-as-a-portainer-stack)
- [Alternative: Docker Compose on the host](#alternative-docker-compose-on-the-host)
- [Connecting to Portainer](#connecting-to-portainer)
- [First account](#first-account)
- [Portainer API key: which user](#portainer-api-key-which-user)
- [Reverse proxy and HTTPS](#reverse-proxy-and-https)
- [Notifications (ntfy)](#notifications-ntfy)
- [Back up the data volume before an update](#back-up-the-data-volume-before-an-update)
- [Updating ShipKeeper](#updating-shipkeeper)
- [Rolling back an update](#rolling-back-an-update)
- [Tested versions](#tested-versions)
- [Limitations](#limitations)
- [License](#license)

## How it works

1. **Scout** (scheduled, or on demand): ShipKeeper lists the stacks and containers of each Portainer environment,
   then compares the digest of each running image with the digest the registry currently serves for the same tag.
   Docker Hub, GHCR, GCR, Quay and other OCI registries are read anonymously.
2. **Dashboard**: each stack shows *Update available*, *Up to date*, *Tag unchanged* (a pinned tag such as `7.2.4`
   whose digest did not move: a newer version may exist under another tag), *Untracked* (with the reason), or
   *Error*.
3. **Hoist**: ShipKeeper asks Portainer to redeploy the stack with a fresh pull. It follows the deployment until the
   containers run the expected image, and reports success, failure or an unproven result. Before sending the
   redeploy, it logs a reference to the image each service was running, for a manual rollback, and it keeps the
   previous digest in the hoist history.

Three roles: `admin`, `operator` (scout and hoist), `viewer` (read only).

## Requirements

- Portainer CE **2.27.0 or later** (ShipKeeper refuses to hoist with an older version). Tested versions are listed
  [below](#tested-versions).
- ShipKeeper runs on the **same Docker host as the Portainer container**: the two share a Docker network.
- A Portainer API key from an **administrator** account (see [which user](#portainer-api-key-which-user)).
- A shell on that host, only to [back up the data volume](#back-up-the-data-volume-before-an-update).

## Security notes

- A Portainer **administrator** API key gives full control of every environment that Portainer manages, and
  therefore of their hosts. Treat it like a root password.
- The key and `AUTH_SECRET` are stored as environment variables of the ShipKeeper stack: any Portainer user who can
  open that stack can read them. With the [Docker Compose alternative](#alternative-docker-compose-on-the-host), they
  are in the `.env` file: protect it (`chmod 600`) and the host.
- Do not expose ShipKeeper directly on the Internet. Put it behind a reverse proxy with HTTPS, or keep it on your
  local network.
- Over plain HTTP, your password and session cookie travel unencrypted.
- If you have any doubt about the key, revoke it in Portainer (My account > Access tokens) and create a new one.
- The image contains no setuid or setgid file, and the compose file sets `no-new-privileges`: no process in the
  container can gain privileges. The entrypoint starts as root only to apply `PUID` and `PGID` (user, group and
  owner of the data directory), then runs ShipKeeper as that unprivileged user.

## Deploy as a Portainer stack

Everything happens in Portainer's web interface. This procedure was tested with Portainer CE 2.45.5, whose labels it
uses. It assumes Portainer runs in a container named `portainer`, on the environment where you deploy ShipKeeper.

### 1. Create a dedicated Portainer administrator and its API key

In Portainer: **Users > Add user**, give it a name (for example `shipkeeper`) and turn on **Administrator**. Sign
out, sign in as that user, then go to **My account > Access tokens > Add access token**. Copy the key (it starts
with `ptr_`); Portainer shows it only once. See [which user](#portainer-api-key-which-user) for why an
administrator is needed.

### 2. Create a network shared with Portainer

ShipKeeper reaches Portainer over this network (see [Connecting to Portainer](#connecting-to-portainer)).

**Networks > Add network**. Name: `shipkeeper-portainer`. Leave the other fields as they are, then **Create the
network**.

### 3. Connect the Portainer container to that network

**Do not skip this step.** Creating the network does not connect Portainer to it: without this step, ShipKeeper
shows *"Portainer is unreachable"*.

**Containers > portainer**. In the **Connected Networks** section, pick `shipkeeper-portainer` in **Join a network**,
then **Join Network**. `shipkeeper-portainer` now appears in the list of connected networks.

### 4. Create the stack

**Stacks > Add stack**. Name: `shipkeeper`. Build method: **Web editor**. Paste this compose file as is:

```yaml
services:
  shipkeeper:
    image: ghcr.io/shipkeeper/shipkeeper:latest
    container_name: shipkeeper
    restart: unless-stopped
    # No process in the container can gain privileges (setuid, setgid, file capabilities)
    security_opt:
      - no-new-privileges:true
    ports:
      - "3456:3000"
    volumes:
      - shipkeeper_data:/app/data
    networks:
      - default
      - portainer
    environment:
      - PORTAINER_URL=${PORTAINER_URL}
      - PORTAINER_API_KEY=${PORTAINER_API_KEY}
      - SHIPKEEPER_STACK_NAME=${SHIPKEEPER_STACK_NAME}
      - EXCLUDED_STACKS=${EXCLUDED_STACKS}
      - AUTH_SECRET=${AUTH_SECRET}
      - EXTERNAL_TLS_ENABLED=${EXTERNAL_TLS_ENABLED:-false}
      - DOCKERHUB_USERNAME=${DOCKERHUB_USERNAME:-}
      - DOCKERHUB_TOKEN=${DOCKERHUB_TOKEN:-}
      - NTFY_URL=${NTFY_URL:-}
      - NTFY_TOPIC=${NTFY_TOPIC:-}
      # Optional - write access to NTFY_TOPIC is enough
      - NTFY_TOKEN=${NTFY_TOKEN:-}
      - AUTH_PROXY_ENABLED=${AUTH_PROXY_ENABLED:-false}
      - AUTH_PROXY_HEADER=${AUTH_PROXY_HEADER:-Remote-User}
      # Required once AUTH_PROXY_ENABLED=true (openssl rand -hex 32)
      - AUTH_PROXY_SECRET=${AUTH_PROXY_SECRET:-}
      - AUTH_PROXY_TRUSTED_IPS=${AUTH_PROXY_TRUSTED_IPS:-}
      # Empty: 900 seconds
      - SETUP_TOKEN_TTL_SECONDS=${SETUP_TOKEN_TTL_SECONDS:-}
      - AUTH_ACCESS_TOKEN_TTL=${AUTH_ACCESS_TOKEN_TTL:-900}
      - AUTH_REFRESH_TOKEN_TTL=${AUTH_REFRESH_TOKEN_TTL:-28800}
      - CRON_SCHEDULE=${CRON_SCHEDULE:-0 23 * * 0}
      - DEPLOY_TIMEOUT_SECONDS=${DEPLOY_TIMEOUT_SECONDS:-180}
      - MAX_CONCURRENT_DEPLOYS_PER_ENV=${MAX_CONCURRENT_DEPLOYS_PER_ENV:-2}
      # Empty: en (fr or en)
      - DEFAULT_LANGUAGE=${DEFAULT_LANGUAGE:-}
      - LOG_LEVEL=${LOG_LEVEL:-info}
      - DB_PATH=/app/data/shipkeeper.db
      - DB_BACKUP_BEFORE_MIGRATE=${DB_BACKUP_BEFORE_MIGRATE:-true}
      - DB_BACKUP_RETENTION=${DB_BACKUP_RETENTION:-10}
      - LOG_RETENTION_DAYS=${LOG_RETENTION_DAYS:-90}
      - LOG_PURGE_TIME=${LOG_PURGE_TIME:-03:00}
      - ALLOWED_ORIGINS=${ALLOWED_ORIGINS:-}
      - PUID=${PUID:-}
      - PGID=${PGID:-}
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:3000/health"]
      interval: 30s
      timeout: 10s
      retries: 3

volumes:
  shipkeeper_data:

networks:
  portainer:
    external: true
    name: shipkeeper-portainer
```

### 5. Environment variables

Still on the same page, in the **Environment variables** section, click **Advanced mode** and paste these five
lines, then replace the two placeholders:

```text
PORTAINER_URL=http://portainer:9000
PORTAINER_API_KEY=<the ptr_ key from step 1>
SHIPKEEPER_STACK_NAME=shipkeeper
EXCLUDED_STACKS=portainer
AUTH_SECRET=<the output of openssl rand -hex 32>
```

For `AUTH_SECRET`, run this on any machine that has OpenSSL (Linux, macOS, or Git Bash on Windows) and paste the
64 characters it prints:

```bash
openssl rand -hex 32
```

`AUTH_SECRET` signs the sessions: anyone who knows or guesses it can sign in to ShipKeeper as any user, admin
included, and hoist your stacks with Portainer's administrator key. Never use a password, a word or an example
value.

| Variable | Meaning |
|---|---|
| `PORTAINER_URL` | Portainer address as seen from the ShipKeeper container. |
| `PORTAINER_API_KEY` | API key of the dedicated Portainer administrator (step 1). |
| `SHIPKEEPER_STACK_NAME` | Name of ShipKeeper's own stack (the stack name of step 4), marked "This stack" on the dashboard. |
| `EXCLUDED_STACKS` | Comma-separated stacks that ShipKeeper never hoists. They stay on the dashboard with an *Excluded* badge. Must not contain `SHIPKEEPER_STACK_NAME`. |
| `AUTH_SECRET` | At least 64 characters (`openssl rand -hex 32`); a shorter value stops ShipKeeper at startup with an explicit message. |

All other settings are optional (add them the same way) and documented in
[docs/configuration.md](docs/configuration.md) (in French) and [.env.example](.env.example).

### 6. Deploy and create the first account

1. **Deploy the stack**.
2. **Containers > shipkeeper > Logs**. Type `Open /setup` in the **Search** field. The line that remains contains
   `Open /setup?token=<token>`.
3. Open `http://<host>:3456/setup?token=<token>` in your browser, where `<host>` is the address of the machine that
   runs Portainer and ShipKeeper, and create the administrator account (see [First account](#first-account)).

If the container keeps restarting, read the same **Logs**: a missing or invalid setting is reported there, starting
with `[FATAL]`. Fix the variable in **Stacks > shipkeeper > Editor**, then **Update the stack**.

The dashboard marks the `shipkeeper` stack as "This stack". Update it with its own **HOIST** button or from
Portainer: see [Updating ShipKeeper](#updating-shipkeeper).

## Alternative: Docker Compose on the host

ShipKeeper then runs as a Docker Compose project outside Portainer: the dashboard shows it as *Untracked* ("Not
managed by Portainer"). On the host that runs the Portainer container, after
[step 1](#1-create-a-dedicated-portainer-administrator-and-its-api-key) above:

```bash
docker network create shipkeeper-portainer
docker network connect shipkeeper-portainer portainer
mkdir shipkeeper && cd shipkeeper
# Save the compose file of step 4 above as docker-compose.yml in this directory, then:
cat > .env <<EOF
PORTAINER_URL=http://portainer:9000
PORTAINER_API_KEY=CHANGE_ME
SHIPKEEPER_STACK_NAME=shipkeeper
EXCLUDED_STACKS=portainer
AUTH_SECRET=$(openssl rand -hex 32)
EOF
chmod 600 .env
```

Replace `CHANGE_ME` in `.env` with the key from step 1 (otherwise ShipKeeper refuses to start, error E007). The
variables are described in [step 5](#5-environment-variables). Then:

```bash
docker compose up -d
docker logs shipkeeper 2>&1 | grep -o 'Open /setup?token=[0-9a-f]*'
```

Open `http://<host>:3456/setup?token=<token>` and create the administrator account. If the container keeps
restarting, `docker logs shipkeeper` gives the cause, starting with `[FATAL]`.

## Connecting to Portainer

Portainer's official install publishes only port 9443, with a **self-signed certificate**. With
`PORTAINER_URL=https://<host>:9443`, ShipKeeper refuses the certificate (it never disables TLS verification):

- the dashboard shows *"Portainer is unreachable. Hoisting is disabled; ShipKeeper rechecks the connection
  automatically."* and no environment;
- the log gives the cause: `self-signed certificate` (`DEPTH_ZERO_SELF_SIGNED_CERT`).

Use Portainer's internal HTTP port over a Docker network shared by both containers, as in the
[installation](#2-create-a-network-shared-with-portainer) (steps 2 and 3): `PORTAINER_URL=http://portainer:9000`. This port is not
published on the host; the traffic stays on the Docker network.

- **Banner *"Portainer is unreachable"* and `getaddrinfo ENOTFOUND portainer` in ShipKeeper's logs**: the Portainer
  container is not on the shared network. Do [step 3](#3-connect-the-portainer-container-to-that-network) again;
  ShipKeeper reconnects by itself within about a minute.
- The setup survives a restart of the Docker daemon (both containers come back on the shared network).
- If you **recreate** the Portainer container (for example to update it), it loses the shared network, with the
  symptoms above. Do [step 3](#3-connect-the-portainer-container-to-that-network) again (or run
  `docker network connect shipkeeper-portainer portainer` on the host).

## First account

On first start, ShipKeeper writes a one-time setup token to its log (a JSON line whose message starts with
`Setup required`). In Portainer, search for `Open /setup` in **Containers > shipkeeper > Logs**; on the host:

```bash
docker logs shipkeeper 2>&1 | grep -o 'Open /setup?token=[0-9a-f]*'
```

The token expires after 15 minutes (`SETUP_TOKEN_TTL_SECONDS`) or once the account is created. If it has expired,
restart the container (**Containers > shipkeeper > Restart**) and read the log again. The password you choose never
appears in the log.

## Portainer API key: which user

Tested with Portainer CE 2.45.4, on stacks created by Portainer's administrator:

| API key of | Result |
|---|---|
| A standard user, even with access to the environment | ShipKeeper connects, but sees no stack and no container; hoisting is refused (E018). |
| A dedicated **administrator** user | Scout, dashboard and hoist work. |

Create a dedicated administrator in Portainer (Users > Add user, administrator), sign in as that user, then
create the API key under My account > Access tokens.

## Reverse proxy and HTTPS

- Behind a reverse proxy that terminates HTTPS, set `EXTERNAL_TLS_ENABLED=true`: cookies are marked `Secure` and
  the HSTS and `upgrade-insecure-requests` headers are sent. Leave it `false` (the default) for plain HTTP.
- The `X-Forwarded-For` header is only trusted from loopback, link-local and private addresses, so login rate
  limiting counts each client separately behind a reverse proxy on your network. A peer on your local network can
  still forge that header; the per-account login slowdown applies in all cases.
- Authentication by a reverse proxy (Authelia, Authentik, Traefik ForwardAuth): `AUTH_PROXY_ENABLED=true`, a shared
  secret in `AUTH_PROXY_SECRET` (`openssl rand -hex 32`) sent by the proxy in `X-Proxy-Auth-Secret`, the user name
  in `AUTH_PROXY_HEADER` (default `Remote-User`), and optionally `AUTH_PROXY_TRUSTED_IPS` (CIDR list, checked against
  the TCP peer). The user must already exist in ShipKeeper. Details: [docs/authentication.md](docs/authentication.md)
  (in French).

## Notifications (ntfy)

Set `NTFY_URL` and `NTFY_TOPIC` (and `NTFY_TOKEN` if your server requires one; it only needs write access to the
topic), then enable notifications in Settings > Notifications. ShipKeeper notifies scout results and hoist
outcomes. Notifications are written in `DEFAULT_LANGUAGE` (`en` by default, or `fr`).

## Back up the data volume before an update

All of ShipKeeper's data (accounts, settings, history) lives in a SQLite database in the data volume. Back it up
before updating ShipKeeper or a stack that matters.

Docker Compose prefixes the volume with the project name, which is the stack name in Portainer: with the stack
`shipkeeper`, the volume is **`shipkeeper_shipkeeper_data`** (the same with the Docker Compose alternative, run from
a directory named `shipkeeper`). To check it, look in Portainer's **Volumes** list, or run on the host:

```bash
docker volume ls --filter label=com.docker.compose.project=shipkeeper
```

On the host, from the directory where you want the archive:

```bash
docker stop shipkeeper
docker run --rm -v shipkeeper_shipkeeper_data:/app/data -v "$PWD":/backup busybox \
  tar czf /backup/shipkeeper-data-$(date +%F).tgz -C /app/data .
docker start shipkeeper
```

To restore a backup:

```bash
docker stop shipkeeper
docker run --rm -v shipkeeper_shipkeeper_data:/app/data -v "$PWD":/backup busybox \
  sh -c 'rm -rf /app/data/* && tar xzf /backup/shipkeeper-data-YYYY-MM-DD.tgz -C /app/data'
docker start shipkeeper
```

ShipKeeper also copies its database before applying a schema migration, but into the same volume: it does not
replace a backup kept elsewhere.

## Updating ShipKeeper

Update ShipKeeper with ShipKeeper itself or from Portainer. In both cases, the data volume is kept, and the
`Rollback reference before hoist` lines of the old container's log are lost; the hoist history keeps the previous
digests (see [Rolling back an update](#rolling-back-an-update)).

### With ShipKeeper

ShipKeeper can hoist its own stack, the card marked "This stack". In our test, on a real arm64 host, the hoist to
1.0.1 finished as a success in about 36 seconds, and the stack stayed manageable in Portainer.

1. [Back up the data volume](#back-up-the-data-volume-before-an-update).
2. Click **HOIST** on the ShipKeeper card. The interface is unavailable while the container restarts. Reload the
   page once it answers again.
3. On startup, ShipKeeper resumes the hoist it was running and finishes its verification by itself. Check the
   result in **Logs**.

If the hoist does not finish, update ShipKeeper from Portainer as described below, and restore the backup if
needed.

### From Portainer

1. [Back up the data volume](#back-up-the-data-volume-before-an-update).
2. In Portainer: **Stacks > shipkeeper > Editor**, then **Update the stack**. In the confirmation, turn on
   **Re-pull image and redeploy**, then **Update**.

If the stack contains `pull_policy: never` or `pull_policy: missing` (for example left over from a test with a
locally built image), **Re-pull image** downloads nothing and the update fails with `No such image`. Remove that
line from the editor, then update again.

### With the Docker Compose alternative

After the backup, run `docker compose pull` then `docker compose up -d` from its directory.

## Rolling back an update

ShipKeeper does not roll back by itself. Before each hoist, it logs for every service to update the image it was
running, as `repository@sha256:…`. Search for `Rollback reference before hoist` in **Containers > shipkeeper >
Logs**, or on the host:

```bash
docker logs shipkeeper 2>&1 | grep 'Rollback reference before hoist'
```

These log lines disappear when the ShipKeeper container is recreated (for example by an update). The hoist history
keeps the previous digest: in **Logs**, click a hoist entry to expand its details. `image_before` is the digest
(`sha256:…`) that the stack's first service was running before the hoist; put the image repository in front of it
to get the reference, for example `ghcr.io/acme/app@sha256:…`. It is `null` when Docker does not report the manifest
digest of running containers (hosts without the containerd image store), and the history is purged after the
period set in **Settings > Log retention** (90 days by default).

This reference only works **if the registry still serves that digest**, which depends on the registry and on the
image publisher; nothing guarantees it. Check it first with `docker manifest inspect <previousImage>`. If it no
longer exists, use the previous version tag published by the image's maintainer. Then, in Portainer, replace the
service's `image:` with that reference in the stack editor and update the stack. A rollback does not restore data:
back up your volumes before an important update. Full procedure: [docs/rollback.md](docs/rollback.md) (in French).

## Tested versions

| Component | Versions |
|---|---|
| Portainer CE | 2.39.4 (synchronous redeploy) and 2.45.4 (asynchronous redeploy) |
| Docker Engine | 29.10.1, with the containerd image store and with overlay2 |
| Platform | linux/amd64 (test bench), linux/arm64 (in real use on a Debian host) |

Portainer versions from 2.27.0 are accepted but were not tested on a real host for this release.

## Limitations

- **No detection of newer versions for a pinned tag.** ShipKeeper compares the digest of the tag you run. For
  `redis:7.2.4` it shows *Tag unchanged*, never `7.2.5`; moving tags (`latest`, `16`, `16-alpine`…) are compared as
  they move.
- **Git stacks cannot be hoisted** (stacks deployed from a Git repository, or with auto-update in Portainer).
- **Manual scout and the one-hour cache**: a scout reuses registry answers cached for one hour, so an image pushed
  less than an hour ago may not show up until the cache expires.
- **Hoisting ShipKeeper's own stack restarts it**: the interface is unavailable during the restart. If that hoist
  does not finish, update ShipKeeper from Portainer (see [Updating ShipKeeper](#updating-shipkeeper)).
- **The interface language is chosen per browser.** `DEFAULT_LANGUAGE` sets the language of notifications and of the
  interface until you pick a language in Settings; that choice is kept in the browser and is not shared between devices.
  A browser that opened ShipKeeper 1.0.1 or earlier already has a language stored (English, unless you picked one):
  `DEFAULT_LANGUAGE` does not apply there until you pick a language in Settings once.
- **A container restarting in a fast loop is sometimes reported as a successful hoist**, when it is seen running
  during the verification.
- **Private registries are not supported.** Registries are read anonymously; only Docker Hub accepts optional
  credentials (`DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN`).

## License

ShipKeeper is **source-available** under the Sustainable Use License. You may use, copy and modify it for your own
internal business purposes or for non-commercial or personal use, and distribute it only free of charge for
non-commercial purposes, keeping its licensing notices. [LICENSE.md](LICENSE.md) is the authoritative text.

Security issues: see [SECURITY.md](SECURITY.md).
