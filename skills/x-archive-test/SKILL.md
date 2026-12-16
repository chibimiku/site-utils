---
name: x-archive-test
description: Verify the X timeline archive's server, persistence, tray, userscript injection, and single-worker behavior while protecting the user's existing archive data.
---

# X archive verification

Use this skill when asked to test or diagnose this repository's X archive. Read its X archive section in `README.md` and current implementations in `scripts/x_archive_server.py`, `scripts/x_archive_tray.pyw`, and `scripts/X-时间线归档.user.js` before relying on version-specific details.

## Safe verification order

1. Start with non-mutating checks: confirm Python 3.9+, parse Python sources with `compile()` (avoid creating `__pycache__`), run `node --check` on the userscript if Node is available, verify configured dependency/model files, and inspect the tray log and HKCU startup entry.
2. Probe `http://127.0.0.1:8765/` and `http://127.0.0.1:8765/archive.user.js`. Confirm the report returns HTML and the served userscript version matches the repository. A failed request is a service issue; an occupied port alone does not prove the correct service is running.
3. Inspect the archive SQLite database using a read-only connection and `PRAGMA integrity_check`; record the current feed checkpoints and asset counts before any test that could write. Inspect saved posts and files for matching HTML/media references. Do not run schema resets, delete files, retry failed downloads, toggle global pause, or submit synthetic `/batch` requests against the user's live archive.
4. If browser control is available, inspect Tampermonkey's enabled state and installed script version, then inspect each open X page's status panel. Verify that exactly one page is the dedicated worker (`/home#site-utils-x-archive`) and other X pages are observers. Check the console's owner, feed, checkpoint, server status, and recent records. Do not scroll, refresh, open a new worker, or change pause state solely to test unless the user has asked for a live collection test.
5. For end-to-end collection behavior, use a separate disposable browser profile and isolated archive directory, if available. Start the service on its configured port only after confirming no live service owns it; never repoint the user's active collector or overwrite their data to make a test pass. If isolation is unavailable, stop at read-only checks and state which behaviors remain unverified.
6. Report each check as pass, fail, or not tested, with observed evidence (HTTP status/version, SQLite result, tray/autostart state, visible worker count). Distinguish server health from successful browser injection and actual media download.
