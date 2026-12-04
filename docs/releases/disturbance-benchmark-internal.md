# Internal forest disturbance benchmark (DT-1410, DT-1411)

## What it is

`/releases/disturbance-benchmark` (optional `?site=<site-id>`) shows the forest
disturbance benchmark: 114 drone reference sites, saved satellite-product
predictions, Sentinel and Planet time series, and Planet, Google and Esri context
imagery. It is for the **core team and invited reviewers** (with the reviewer
password) and is not listed in the public releases catalogue, sitemap or
announcements; the page is `noindex`.

The context imagery belongs to Planet, Google and Esri and may not be
redistributed. A public launch needs a separate imagery-rights review.

## Access

- The page opens for signed-in users with the `can_audit` privilege, using the same
  check as the other core-team features (`canUseCoreTeamAppFeature`). Everyone else,
  signed in or not, is asked for the shared **reviewer password**; without a correct
  one they see nothing of the benchmark.
- `POST /api/v1/disturbance-benchmark/access` returns a one-hour signed link prefix
  (`/disturbance-benchmark/files/<ticket>`) to `can_audit` users only (401 without
  a session, 403 outside the core team). The page refreshes it before it expires.
- `GET /api/v1/disturbance-benchmark/files/<ticket>/<path>` rechecks the ticket and
  `can_audit` for every file (the privilege is cached for 30 seconds per user) and hands it to nginx (`X-Accel-Redirect` to
  `/_protected_cacheable/`). Every failure is the same 404. Browsers may keep a file
  for the life of its link (`Cache-Control: private, max-age=3600`), so a user
  removed from the core team can still see already-loaded images for up to an hour.
- Grant or revoke core-team access by changing `privileged_users.can_audit`.

### Reviewer password

Reviewers outside the core team (for example a paper's reviewers) use one shared
password instead of an account.

- `POST /api/v1/disturbance-benchmark/reviewer-access` with `{"password": ...}` needs
  no login. A correct password returns the same one-hour signed link prefix; a wrong
  one is 401. Each client IP gets 10 attempts per 10 minutes (429 after that).
- The publisher creates the password and stores only its scrypt hash, at
  `/data/releases/disturbance-benchmark-access/reviewer.json`
  (`DISTURBANCE_BENCHMARK_REVIEWER_FILE`), outside the served run folder. No file
  means no reviewer access.
- A reviewer link names that hash's id. Every file request checks that the id is
  still the stored one, so `set` (a new password) or `revoke` ends all reviewer
  links at once; files a browser already cached stay visible for up to an hour.
- The page keeps the password in memory only, to renew the hourly link; a reload
  asks for it again. Nothing is stored in the browser.

```bash
PY=~/.local/share/deadtrees/benchmark-venv/bin/python
$PY scripts/disturbance_benchmark_publish.py reviewer-password set     # new password in ~/.config/deadtrees/benchmark-reviewer-password
$PY scripts/disturbance_benchmark_publish.py reviewer-password revoke  # reviewers lose access
$PY scripts/disturbance_benchmark_publish.py status                    # shows "reviewer password: set"
```

`set` writes the new password only to `~/.config/deadtrees/benchmark-reviewer-password`
(mode 600) on the processing server, never to the terminal, so it stays out of
scrollback, logs and agent transcripts; read it from there yourself. Setting or
revoking the password is a production write, like publishing. Share the
password with reviewers directly (not in public channels) and revoke it when the
review ends. The context imagery terms above still apply to everyone who gets it.

## Data on the storage server

Each published run is a folder next to a `current` symlink, outside every static
nginx location:

```text
/data/releases/disturbance-benchmark/<run-id>/   one folder per published run
/data/releases/disturbance-benchmark/current     symlink to the active run
```

`DISTURBANCE_BENCHMARK_DIR` (default `releases/disturbance-benchmark/current`,
relative to `BASE_DIR`) names the served folder. The viewer requests
`catalog.json` and the `/data/<site>/...` paths written in it, relative to that
folder.

### Production nginx

Production nginx is the host config on data2
(`/apps/deadtrees/nginx/conf/storage-server.conf`), not this repository, so it
changes by hand like the [dataset access rollout](../playbooks/dataset-access-rollout.md):
keep a copy, edit, `nginx -t`, `systemctl reload nginx`. Copy from
`nginx/api-conf/storage-server.conf`:

1. Add `disturbance-benchmark/files/` to the ticket regex location
   `^/api/v1/(datasets/[0-9]+/files/|exports/|disturbance-benchmark/files/)`, so
   signed links stay out of the access log.
2. Add the internal `location ^~ /_protected_cacheable/` block (private one-hour
   caching, gzipped JSON). Without it every benchmark file returns 404.

## Publishing a new run

Claudia's conversion runs land on the lab NAS, which the processing server mounts
read-only at `/mnt/gsdata` (Kerberos keytab, renewed by the `nas-kinit` user
timer):

```text
/mnt/gsdata/projects/deadtrees/disturbances/11-Webviewer_visuals/runs/<run-id>/export
```

Conversion code: https://github.com/Deadwood-ai/disturbance_benchmark_visuals.
`scripts/disturbance_benchmark_publish.py` turns a run into the web build and
publishes it. Run it on the processing server with a Python that has Pillow:

```bash
python3 -m venv ~/.local/share/deadtrees/benchmark-venv
~/.local/share/deadtrees/benchmark-venv/bin/pip install pillow
```

```bash
PY=~/.local/share/deadtrees/benchmark-venv/bin/python
$PY scripts/disturbance_benchmark_publish.py build            # newest clean run
$PY scripts/disturbance_benchmark_publish.py publish --dry-run
$PY scripts/disturbance_benchmark_publish.py publish          # production write
$PY scripts/disturbance_benchmark_publish.py switch <run-id>  # rollback
$PY scripts/disturbance_benchmark_publish.py status
```

- **build** picks the newest run whose `handoff-audit.json` lists no missing
  references (or the run folder given), converts JPEGs to WebP (quality 80) and
  PNG masks to lossless WebP, writes a 640 px `.preview.webp` for images over
  100 KB (drone, Google, Esri) and adds it as `preview` / `dronePreview` in the
  JSON, rounds reference-polygon display coordinates to 5 decimals, rewrites the
  paths and fails if any referenced file is missing. Builds go to
  `~/data/disturbance-benchmark/builds/<run-id>`. Run `pylos-2026-10-15`:
  929 MB to 504 MB, about two minutes on 16 cores.
- **publish** uploads the build over SFTP to
  `/data/releases/disturbance-benchmark/<run-id>` next to the earlier runs. Files
  identical to the current run's local build (byte for byte, and the same size on
  the server) are hard-linked there, so a new run only costs its changed files; if
  that build is no longer in `~/data/disturbance-benchmark/builds/`, everything is
  uploaded. Files already on the server with the right size are skipped, so an
  interrupted publish can simply be run again. It then switches `current` in one
  rename and prints the rollback command. Old runs are not deleted.
- **publish --dry-run** only reads the server: it prints how many files it would
  upload (and their size), link and skip, and which run `current` points at now.
- **status** lists the published runs and the run `current` points at.
- Publishing is a production write: run it only with approval for that run, then
  check the page as a core-team user (site switching, overlays, galleries, all
  context sources, time series).

### Upload access

The script uses batch SFTP as `dendro@data2.deadtrees.earth` (owner of `/data`)
with the processing server's existing storage key, `~/.ssh/processing-to-storage`
(the one the processors upload with). That key allows SFTP only (DT-1589), so the
script needs no shell or rsync on data2. Hard links and the atomic switch use the
OpenSSH `hardlink@openssh.com` and `posix-rename@openssh.com` extensions, which
data2 supports. `BENCHMARK_REMOTE` and `BENCHMARK_SSH_KEY` override the destination
and key.

## Data limitations to keep visible

For the current payload, settings, metrics and ingestion commands, use
[the v8 / v11 handoff](disturbance-benchmark-v8.md). The earlier
[v7 handoff](disturbance-benchmark-v7.md) remains available for provenance. The
active run is identified by its catalogue and site provenance.


- The original `pylos-2026-10-15` snapshot had 233 saved b+y overlays across 41
  sites and 73 sites without a saved prediction. Coverage changes by release;
  keep unavailable sites and warnings, and never show missing scores as zero.
- Predictions are the saved `*_by_pred_res.tif` (preceding year b or flight year
  y). Current DTE uses `dtbil10_fc_dw_comb_by` and TCD uses `tcbil10_by`, both
  bilinear 10%. The frontend does not rethreshold anything.
- Scores use verified original-grid confusion counts; missing coverage and
  undefined denominators remain NA. Flight IDs and dates follow Claudia's site sheet;
  keep source warnings such as the Brazil3 flight/prediction mismatch.
- Binary masks stay lossless (PNG in the export, lossless WebP on the web). RGB images are display imagery. Planet GCC is an RGB
  greenness proxy, not NDVI. Smoothing is display only.
- Keep the Planet, Google and Esri credits and the dataset licence links.
