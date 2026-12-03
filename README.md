# Kanban

A personal kanban board that runs in the browser on a laptop and a phone, sharing the same data. It is hosted free on GitHub Pages, and **all board data is encrypted in the browser before it leaves the device**.

Live app: https://mikes-kanban.github.io/kanban/

## How it works

- **No backend.** Everything runs in the browser. GitHub Pages only serves the code in this repo.
- **Two repos.** `kanban` (this one, public) holds the app code and no personal data. A separate **private** repo holds a single file, `board.enc.json`, which contains only ciphertext.
- **Encryption.** Your passphrase is turned into a key with PBKDF2 (SHA-256, 600,000 rounds, random 16-byte salt). The board is encrypted with AES-GCM (256-bit) and a fresh random 12-byte IV on every save. Only the browser's built-in Web Crypto API is used.
- **What is stored where:**

  | Where | What | Encrypted? |
  |---|---|---|
  | Private GitHub repo | `board.enc.json`: `{ version, salt, iv, ct }` | Yes |
  | Browser IndexedDB | The same encrypted file, its GitHub `sha`, and an "unsynced changes" flag | Yes |
  | Browser localStorage | Repo owner and name | No (not secret) |
  | Browser localStorage | GitHub token | Yes |
  | Memory only, while unlocked | Key, token, decrypted board | — |
  | Nowhere | Your passphrase | — |

- **Zero dependencies.** Vanilla JavaScript (ES modules), HTML and CSS. No npm, no CDNs, no framework, no build step.

## Run locally

```
python3 -m http.server 8000
```

Open http://localhost:8000. Web Crypto requires `localhost` or HTTPS.

While testing local changes, keep DevTools open with **Network → Disable cache** ticked, otherwise Chrome may serve a mix of old and new files.

The service worker is **off on localhost** so edits show up on reload. Add `?sw=1` to the URL to test it locally.

## Tests

```
node --test
```

Runs the unit tests in `tests/` with Node's built-in test runner (Node 20 or newer, no dependencies): the conflict merge, board changes, restore from backup, and encryption. They use fake data only. Run them after changing `merge.js`, `board.js` or `crypto.js`.

## Releasing an update

Whenever any app file changes, bump `VERSION` in `sw.js` (for example `v1` → `v2`) in the same commit. Installed copies only download new files when `sw.js` changes. The new version runs from the next launch.

## Project structure

```
index.html          screens and dialogs; strict Content-Security-Policy
manifest.webmanifest  PWA name, icons, standalone display
sw.js               service worker: offline app shell, versioned cache
icons/              app icons (192, 512, Apple touch, favicon)
css/styles.css      light, Jira-inspired, mobile-first styles
js/app.js           entry point: setup / unlock / lock, auto-lock, saving and sync flow
js/board.js         board data model and mutations (tombstone deletes)
js/ui.js            rendering and event handling (text only via textContent)
js/crypto.js        key derivation, encrypt / decrypt, base64 helpers
js/storage.js       localStorage and IndexedDB wrappers
js/sync.js          GitHub Contents API load / save
js/merge.js         pure conflict-merge function
tests/              unit tests (node --test)
CLAUDE.md           the full project brief and spec
```

## Milestones

### ✅ 1. Board UI (local only)
- Columns and cards: add, edit, delete, reorder, move between columns.
- Drag and drop on desktop; a "Move to…" menu (⋮) on touch devices.
- Mobile-first layout with swipeable columns.
- **Added on request:**
  - Card fields: Name, Description, Status (= column), Priority, Project, Start date, Due date, a computed Duration, and Tasks (checklist).
  - Clicking a card opens a read-only view. **Edit** opens the form; status, task ticks and comments can be changed straight from the view.
  - Comments on cards.
  - Search (names, descriptions, projects, tasks, comments), filters (priority, project, due date) and sort.
  - Archive: archive single cards or a whole column, browse and restore archived cards.
  - Light, Jira-inspired visual style.

### ✅ 2. Crypto
- `crypto.js`: PBKDF2 key derivation, AES-GCM encrypt / decrypt, chunked base64 helpers.
- Keys are non-extractable and kept in memory only.
- A wrong passphrase shows exactly "Wrong passphrase".
- An 18-check test page proved round-trips, wrong-passphrase failure, fresh IVs, tamper detection and large boards. It was removed in Milestone 3, as planned.

### ✅ 3. Setup, unlock, lock
- **Setup screen** (first run on a device): owner, repo, token and passphrase. The passphrase must be at least 12 characters and typed twice.
- **Unlock screen** on every later visit: passphrase only.
- The GitHub token is stored only in encrypted form.
- The board is cached in IndexedDB as encrypted data only.
- **Lock** button, plus auto-lock after 4 hours of inactivity. Locking wipes the board from the page and drops the key, token and board from memory.
- **Settings:** replace the GitHub token, or reset this device (with confirmation; never touches GitHub).

### ✅ 4. GitHub sync
- Setup creates `board.enc.json` in the private repo, or opens the existing one and checks the passphrase against it.
- Saves are debounced to 1.5 seconds after the last edit, and also happen when the app is hidden.
- Every request carries the three required GitHub headers. The commit message is always exactly `update`.
- Unlock shows the cached board instantly, then checks GitHub in the background. Changes from other devices appear when you return to the app.
- Sync status: **Saved / Saving… / Offline / Error**, with an explanatory banner. **Tap the status to sync right away.**
- Requests give up after 20 seconds (a stalled connection counts as offline). Offline retries come after 5, 10, 20 and 30 seconds, then once a minute.
- **Offline:** changes are kept on the device and uploaded when the connection returns. Unsynced changes survive a lock or a closed tab.
- **Rejected token:** shows "Token rejected or expired. Update it in settings." with a shortcut to settings.

### ✅ 5. Conflict merge
- `merge.js` is a pure function: union of columns and cards by id, and the newer `updatedAt` wins (deletions included).
- Comments added on two devices are all kept.
- Exact ties are resolved the same way on every device. A card added to a column that was deleted on the other device moves to the first column.
- On a save conflict, the app fetches the latest version, decrypts, merges, re-encrypts with a new IV and retries, up to 3 times with a short pause between attempts.
- Deletions older than 30 days are purged when saving.
- Tested with two browsers editing at once.

### ✅ 6. PWA
- `manifest.webmanifest` with name, icons (192 and 512, also maskable), standalone display, and `start_url` / `scope` of `./`.
- `sw.js` keeps the app's own files on the device, so the app opens offline and unlocks from the encrypted cache. It never intercepts or caches requests to `api.github.com`.
- Versioned cache (`kanban-shell-<VERSION>`): a new version downloads a complete fresh set of files and deletes the old cache, so old and new files are never mixed.
- Can be added to the phone's home screen and opens full screen like an app.

### ✅ 7. Backup
- **Settings → Download backup** saves the board as an encrypted file (`kanban-backup-YYYY-MM-DD.json`), in the same `{ version, salt, iv, ct }` format as GitHub, with a fresh IV. It is safe to store anywhere. The plaintext board is never written to disk.
- **Settings → Restore from backup…** opens a backup with the passphrase that was in use when it was made. It shows what's inside (columns, cards, last change) and asks for confirmation before replacing the board on this device and on GitHub.
- A restore sticks on every device: restored items get a fresh "last updated" time, and anything not in the backup becomes a deletion. Without this, other devices would merge newer cards back in. As a side effect, restored cards show the restore time as "Updated".
- Tested with a simulated second device holding the pre-restore board.

## After the milestones

### ✅ Improvements
- **Default columns** on a new board are To Do, **In Progress**, Done. (An existing board keeps its names; rename a column by tapping its name.)
- **Card limit:** tap a column's name to set an optional work-in-progress limit. The count shows "4/3" in amber when the column has more cards than the limit. It's a warning, never a block.
- **Tasks merge one by one.** Each task has its own "last updated" time, and ticking a task no longer counts as editing the whole card. Ticking tasks on the phone while editing the same card on the laptop now keeps both. Deleted tasks stay deleted.
- **Change passphrase** in Settings. It re-encrypts the board on GitHub (with a new salt) and the token on this device, in an order that never locks you out if it fails halfway. Other devices notice on their next sync and ask for the new passphrase, keeping any unsynced changes. On those devices, unlock with the old passphrase one last time. Old backups still need the old passphrase.
- **Comments no longer count as editing the card,** so a comment added on one device can't undo an edit made to the same card on another.
- **Duplicate a card:** open a card → **Duplicate**. The Create form opens pre-filled (name gets "(copy)"; description, priority, project, dates and tasks copied, tasks unticked; comments not copied). Nothing is added until you press Create. The copy goes right below the original.
- **Automatic dates:** the first time a card leaves the leftmost column (To Do), it gets today as its start date, unless it already has one or its due date has passed. Cards reaching the rightmost column get a **Completed** date (cleared if the card is moved back out, editable by hand), and the card view shows how long the card **took**. Dates the app fills in show the year and time, like Created and Updated; dates picked by hand show the year.
- **Auto-archive:** cards in the rightmost column are archived once they've been completed for a week and nothing on them (edit, task tick, comment) has changed for a week. A restored card therefore stays for another week. Cards in that column without a Completed date are left alone. Archived cards can be restored from **Archived** as before.
- **Tests** live in `tests/` and run with `node --test`.

## Open items and notes

- **Auto-lock is 4 hours** on every device (changed from the original 15 minutes). The Lock button locks immediately. The auto-lock mainly guards an unlocked device left unattended, so keep a screen lock on the laptop and phone.
- **"Move to…" arrow sizes:** the phone's native picker draws ← and → at different sizes. Deferred.
- **Merge granularity:** comments and tasks are merged one by one, and neither counts as an edit to the card. The other card fields (name, description, dates and so on) are merged as one unit: if two devices edit them on the same card, the later edit wins.
- **Deleted cards stay deleted:** ticking a task or commenting on a card that another device has deleted doesn't bring the card back.
- **iPhone Safari** deletes a website's stored data after 7 days without a visit. The board is safe on GitHub, but that device then needs setup again. Home-screen apps (Milestone 6) are exempt.
- **GitHub token** expires Nov 26, 2027. Replace it in Settings on each device before then.
- **Own web address:** browsers treat every GitHub Pages site under one `*.github.io` address as one website, with shared storage and access to each other's windows. The app therefore lives in its own GitHub organization, `mikes-kanban`, which holds nothing else. It moved there from `miketocoding.github.io/kanban/`, which it had shared with other sites. **Never add another Pages site to `mikes-kanban`.**
- **Framing:** the app refuses to run inside another page (clickjacking protection), because GitHub Pages can't send the header that normally blocks it.
- **The app is open to anyone,** but only with their own private repo and token. Nobody can reach your data without both your token and your passphrase.

## Security rules (summary)

- User text is rendered only with `textContent`. No `innerHTML`, inline scripts, inline handlers or `eval`.
- A strict CSP allows scripts and styles from this site only, and network requests only to `api.github.com`.
- No analytics, fonts or other third-party resources.
- The passphrase, token, keys and decrypted board are never logged, stored in plain text, or put in commit messages.

See [CLAUDE.md](CLAUDE.md) for the full specification.
