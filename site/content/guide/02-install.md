---
title: Install the server
group: Getting started
summary: Shop running on your own machine with one Docker Compose file, in about ten minutes.
---

## You need

{lettered}
- Docker with the Compose plugin, and about 4 GB of memory to spare
- A computer that can stay switched on at home: Linux, a Mac or a NAS, Intel or ARM

No code to download and nothing to build.

## Steps

1. **Get the compose file.** Run this on the computer that will host Shop.
   ```bash
   mkdir shop && cd shop
   curl -fsSL https://raw.githubusercontent.com/sunday-studio/shop/main/deploy/docker-compose.install.yml -o docker-compose.yml
   ```
   Done when `docker-compose.yml` is in the folder.
2. **Start Shop.** The first start downloads the images, so give it a few minutes.
   ```bash
   docker compose up -d
   ```
   Done when `docker compose ps` shows `api` as healthy.
3. **Get the pairing password.** It is printed **once**. Copy it.
   ```bash
   docker compose exec api shop password generate
   ```
   Done when you have the password saved.
4. **Check that everything works.**
   ```bash
   curl localhost:8080/healthz
   ```
   Done when every check says `ok`. Next, [connect the iPhone app](connect).

> **Warning:** The server speaks plain HTTP. Do not expose it to the internet. Reach it over your home network or a VPN (see the next page).

## Update

```bash
docker compose pull && docker compose up -d
```

Your data stays in the `shop-data` volume, and nightly backups go to the `backups` folder next to the compose file.

## Build from source

With `git` and `make` installed, this builds the images on your machine instead. The commands in the other guide pages that use `-f deploy/docker-compose.yml` are for this way; with the compose file above, leave that part out.

```bash
git clone https://github.com/sunday-studio/shop shop && cd shop
make setup
```

## Settings

Put these in a `.env` file next to `docker-compose.yml` (`deploy/.env` if you built from source), then run `docker compose up -d` again.

| Setting | Default | Meaning |
|---|---|---|
| `SHOP_PORT` | 8080 | Port for the API and MCP |
| `SHOP_TAG` | latest | Version to run, such as `0.1.0` |
| `BACKUP_AT` | 03:30 | Daily backup time |
| `BACKUP_KEEP_DAYS` | 30 | How long snapshots are kept |
| `LOGO_DEV_TOKEN` | none | Shop logos |
| `AUTO_PRODUCTS` | on | Create products when you confirm a receipt |
