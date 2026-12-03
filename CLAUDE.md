# Kanban Board — Project Brief

Personal kanban board for one user (M). Runs on a laptop and a phone with the same data. Hosted free on GitHub Pages. All board data is encrypted in the browser before it leaves the device.

Read this whole file before writing code. Build one milestone at a time and stop after each so M can test.

## Architecture

Two GitHub repos.

1. **`kanban`** (public, this repo), owned by the GitHub organization `mikes-kanban`. The app code. Served by GitHub Pages at `https://mikes-kanban.github.io/kanban/`. Contains no personal data, no tokens, no secrets.
   - **The `mikes-kanban` organization holds only this repo.** Browsers treat everything under one `*.github.io` address as one website (shared storage and window access), so any other Pages site there could read or tamper with this app. Never add another Pages site, or a `mikes-kanban.github.io` repo, to it.
2. **`kanban-data`** (private), owned by the personal account `miketocoding`. Holds one file, `board.enc.json`, containing only ciphertext. Never cloned or edited by hand. The app reads and writes it through the GitHub REST API.

There is no backend. Everything runs in the browser.

## Tech constraints

- Vanilla JavaScript (ES modules), HTML, CSS. No TypeScript.
- **Zero dependencies.** No npm packages, no CDNs, no frameworks, no build step.
- Must work well on a phone screen (mobile-first layout, touch-friendly). Drag and drop on desktop; on touch devices also provide a "Move to…" control, since touch drag is unreliable.
- Local dev: `python3 -m http.server 8000`, then open `http://localhost:8000`. (Web Crypto and service workers require localhost or HTTPS.)
- Paths must work under the `/kanban/` subpath on GitHub Pages. Use relative paths everywhere.

## File structure

```
index.html
manifest.webmanifest
sw.js
css/styles.css
js/app.js        # entry point, wiring, screens (setup / unlock / board)
js/board.js      # state shape and mutations (add, edit, move, delete)
js/ui.js         # rendering and event handling
js/crypto.js     # key derivation, encrypt, decrypt, base64 helpers
js/storage.js    # IndexedDB / localStorage wrappers
js/sync.js       # GitHub Contents API load/save
js/merge.js      # conflict merge
icons/           # PWA icons
```

## Data model (plaintext, exists only in memory)

```json
{
  "schema": 1,
  "columns": [
    { "id": "uuid", "name": "To Do", "order": 0, "limit": 0, "updatedAt": "ISO", "deleted": false }
  ],
  "cards": [
    {
      "id": "uuid",
      "columnId": "uuid",
      "title": "string",
      "notes": "string",
      "priority": "" | "low" | "medium" | "high" | "critical",
      "project": "string",
      "startDate": "YYYY-MM-DD or empty",
      "dueDate": "YYYY-MM-DD or empty",
      "completedDate": "YYYY-MM-DD or empty",
      "startedAt": "ISO or empty",
      "completedAt": "ISO or empty",
      "checklist": [ { "id": "uuid", "text": "string", "done": false, "updatedAt": "ISO", "deleted": false } ],
      "comments": [ { "id": "uuid", "text": "string", "createdAt": "ISO", "deleted": false } ],
      "archived": false,
      "archivedAt": "ISO or empty",
      "order": 0,
      "createdAt": "ISO",
      "updatedAt": "ISO",
      "deleted": false
    }
  ]
}
```

- IDs from `crypto.randomUUID()`.
- Every mutation sets `updatedAt` to now on the item it changes (a task tick stamps the task; a comment carries its `createdAt`).
- **Deletes are tombstones**: set `deleted: true` and update `updatedAt`; hide them in the UI. Without tombstones, the merge would bring deleted items back. Tombstones older than 30 days may be purged on save.
- Default columns on a fresh board: To Do, In Progress, Done.
- Column `limit` is an optional work-in-progress limit (0 = none, max 99). The card count shows "n/limit" and turns amber when the column has more cards than the limit. It is a warning only; it never blocks a move.
- **Automatic dates** (applied in `moveCard` and `addCard`, so every way of moving a card counts):
  - The leftmost column (To Do) means "not started". A card landing in any other column gets today as its start date if it has none, unless the due date has already passed. Moving back never clears it. There is no setting for this.
  - The rightmost ("done") column sets `completedDate` to today if empty; moving a card out of it clears `completedDate`. It can also be edited by hand.
  - When the app sets one of these dates it also records the exact time (`startedAt`, `completedAt`), and the card view shows date, year and time like Created / Updated. A date changed by hand in the form drops its time (the date picker has none) and shows date and year only.
  - The card view shows "Took N days" (start to completed, inclusive) when both are set. Duration stays start to due.
- Tasks (checklist items) carry their own `updatedAt` and are deleted as tombstones. Ticking a task stamps only the task, never the card, so the merge can combine tasks one by one.
- Adding or deleting a comment does not stamp the card either (comments merge by id). The card's displayed "Updated" time is the latest of the card, its tasks and its comments.
- UI labels: `title` = Name, `notes` = Description, `checklist` = Tasks. A card's Status is its column. Duration is computed from the dates, never stored. The rightmost column counts as "done" (no overdue flag).
- `normalizeBoard()` fills missing card fields, so older boards still load.
- **Duplicate** (card view) opens the Create form pre-filled from the card: name + " (copy)", description, priority, project, dates, and tasks (new ids, unticked). Comments are not copied. The copy is placed right below the original if it stays in the same column.
- Archived cards are hidden from the board, listed under "Archived", read-only until restored. Archive is not delete.
- **Auto-archive:** a card in the rightmost (done) column is archived automatically once its `completedDate` is at least 7 days ago and nothing on it (card, tasks, comments) has changed for 7 days. A card with no `completedDate` is never auto-archived. Runs at unlock, when the app becomes visible, and hourly; it is an ordinary edit and syncs. There is no setting.
- Clicking a card opens a read-only view (status, task ticks and comments can be changed there); "Edit" opens the form.
- Search/filter/sort state is UI-only and never stored (search terms can contain card text).

## Encrypted file format (`board.enc.json` in the private repo)

```json
{ "version": 1, "salt": "base64", "iv": "base64", "ct": "base64" }
```

- `salt` is 16 random bytes, generated once when the board is first created, then reused.
- `iv` is 12 random bytes, **new on every encryption. Never reuse an IV.**
- `ct` is AES-GCM ciphertext of `JSON.stringify(board)`.

## Crypto spec (`js/crypto.js`)

- Use only the built-in Web Crypto API (`crypto.subtle`). Do not write custom crypto.
- Key derivation: PBKDF2, SHA-256, 600,000 iterations, 16-byte salt, producing an AES-GCM 256-bit key.
- Keys are created with `extractable: false` and kept only in memory. Never stored, never logged.
- Base64 helpers must handle large arrays (encode in chunks; do not spread a large Uint8Array into `String.fromCharCode`).
- A wrong passphrase makes AES-GCM decryption throw. Catch it and show "Wrong passphrase", nothing more specific.

## Secrets and setup flow

The app needs three things from M on each device:
1. Repo owner and name (`miketocoding` / `kanban-data`). Not secret; store in localStorage.
2. GitHub fine-grained personal access token (scoped to `kanban-data` only, Contents read/write).
3. Passphrase. **Never stored anywhere, never sent anywhere.**

**Setup screen** (first run on a device). M enters owner, repo, token, and passphrase.
- If `board.enc.json` does not exist (404), create a new board with a new salt.
- If it exists, use its salt, derive the key, and decrypt to confirm the passphrase is right.
- Encrypt the token with the derived key (its own random IV) and store `{ salt, iv, ct }` for the token in localStorage. **The plaintext token is never stored.**

- Setup requires a passphrase of at least 12 characters, typed twice (a typo would make the board unrecoverable).
- Dev only: on localhost, `?autolock=<seconds>` shortens the auto-lock for testing. It has no effect on any other host.

**Unlock screen** (every later visit). M enters only the passphrase. Derive key, decrypt token, load board.

**Lock.** A "Lock" button, plus auto-lock after 4 hours of inactivity. Locking wipes the key, token, and board from memory and returns to the unlock screen.

**Change passphrase.** A settings option (current passphrase, then the new one twice, at least 12 characters). It checks the current passphrase by decrypting the stored token, fetches and merges GitHub's latest board, encrypts it with a key from the new passphrase and a **new salt**, and saves it to GitHub. Only after GitHub accepts it does this device switch: the token and the cache are re-encrypted with the new key. If anything fails before that, nothing has changed. Needs a connection.

**Passphrase changed on another device.** A device still on the old key sees a different salt on GitHub. It stops syncing, keeps its board in memory, and asks for the new passphrase. The new passphrase must open GitHub's board; then the token is re-encrypted, local changes are merged in and pushed. On such a device, unlock with the old passphrase once (its token is still under the old key). Old backups keep needing the passphrase they were made with.

**Reset device.** A settings option that clears this device's stored config and encrypted token (with confirmation). It does not touch the remote file.

## Local cache

Keep the latest encrypted file (same format as remote, never plaintext) plus its GitHub `sha` in IndexedDB. On unlock, render from the cache immediately, then fetch remote in the background. This also lets the board open offline.

## Sync spec (`js/sync.js`)

GitHub Contents API, `https://api.github.com/repos/{owner}/{repo}/contents/board.enc.json`.

Headers on every request:
```
Authorization: Bearer <token>
Accept: application/vnd.github+json
X-GitHub-Api-Version: 2022-11-28
```

- **Load**: GET. Response `content` is base64 with line breaks; strip whitespace before decoding. Keep the returned `sha`. 404 means no file yet.
- **Save**: PUT with `{ message: "update", content: <base64 of the JSON file>, sha }` (omit `sha` only when creating). Store the new `sha` from the response.
- **Commit messages are always exactly `update`.** Never put card titles or any board content in commit messages, filenames, or anything else unencrypted.
- Debounce saves to 1.5 seconds after the last edit. Also save on `visibilitychange` to hidden.
- **Conflict** (409, or 422 mentioning sha): GET the latest, decrypt, merge (below), re-encrypt with a new IV, PUT again with the new sha. Retry up to 3 times, then show an error.
- 401/403: show "Token rejected or expired. Update it in settings." Allow entering a new token (encrypted the same way).
- Network failure: keep the change locally, show an "Offline, will sync" indicator, retry when `online` fires.
- Show a small sync status: Saved / Saving… / Offline / Error.
- The IndexedDB cache record is `{ file, sha, dirty }`; `dirty` means "has changes not yet on GitHub", so unsynced edits survive a lock or a closed tab and are pushed at the next unlock.
- When the app becomes visible again, fetch remote (if nothing is unsynced) so edits from other devices show up. Ignore a remote sha this session has already moved past (the API can briefly serve an older version).

## Merge spec (`js/merge.js`)

Merge `local` and `remote` boards item by item:
- Union of all columns and all cards by `id`.
- When an id exists on both sides, keep the one with the newer `updatedAt` (tombstones included).
- Exception: when both sides have the same card, merge its `comments` by `id` union (a comment deleted on either side stays deleted), so comments added on two devices both survive. Other card fields follow the newer `updatedAt`.
- Tasks are merged by `id` too: for each task the newer `updatedAt` wins (tombstones included). Order follows the newer card's list, with tasks only the other side has appended in that side's order.
- Exact `updatedAt` ties are broken deterministically (tombstone first, then content order), so both devices converge on the same result.
- A live card whose column was deleted on the other side is moved to the first live column.
- Pure function with no side effects, so it is easy to test.
- Pulls (app visible again) also merge rather than replace; if the merge contains anything GitHub lacks, it is pushed.

## Security rules (non-negotiable)

- Render all user text with `textContent` or `createTextNode`. **Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval` with user data.**
- No inline `<script>` and no inline event handlers (`onclick=`). All JS lives in files under `js/`.
- Add this CSP as the first element in `<head>`:
  ```html
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://api.github.com; object-src 'none'; base-uri 'none'; form-action 'none'">
  ```
- No analytics, fonts, or anything else loaded from third parties.
- Never `console.log` the token, the passphrase, keys, or decrypted board contents.
- **Never write a real token into any file in this repo.** M pastes the token into the running app only. Add a `.gitignore` covering `.env`, `*.local`, and `.DS_Store`.
- Passphrase input uses `type="password"` with `autocomplete="current-password"` so password managers work.

## PWA

- `manifest.webmanifest` with name, short name, icons (192 and 512), `display: standalone`, `start_url: "./"`, `scope: "./"`.
- `sw.js` caches the app shell (HTML, CSS, JS, icons) so the app loads offline. **It must never cache requests to `api.github.com`.**
- Use a versioned cache name and delete old caches on activate, so updates actually reach the phone.
- **Bump `VERSION` in `sw.js` whenever any app-shell file changes**, or installed copies keep the old app.
- The service worker is not registered on localhost (so edits show on reload) unless the URL has `?sw=1`.

## Tests

`node --test` runs the unit tests in `tests/` (Node's built-in runner, no dependencies): merge, board mutations, restore, crypto. Run them after any change to `merge.js`, `board.js` or `crypto.js`. Tests use fake data only.

## Milestones

Stop after each one and tell M how to test it.

1. **Board UI, local only.** Columns and cards; add, edit, delete, reorder, move between columns (drag on desktop, "Move to…" on mobile). Keep state in memory only for now. Mobile-first styling. CSP and security rules apply from the start.
2. **Crypto.** `crypto.js` with derive/encrypt/decrypt and base64 helpers. A temporary dev-only test page or console check proving round-trip encryption works and a wrong passphrase fails.
3. **Setup, unlock, lock.** Setup and unlock screens, encrypted token storage, auto-lock, encrypted IndexedDB cache. Still no network.
4. **GitHub sync.** Load and save to `kanban-data`, sha handling, debounce, status indicator, error handling.
5. **Conflict merge.** `merge.js` plus conflict-retry flow. Test by editing on two browsers at once.
6. **PWA.** Manifest, icons, service worker, add-to-home-screen on the phone.
7. **Backup.** Export the encrypted file as a download, and import one (with confirmation before overwriting).

**Use fake test data until milestone 4 is finished and tested.**

## Working style

- M is a JavaScript developer who is new to crypto and this kind of architecture. When adding something security-related, explain briefly in plain language what it does and why.
- Keep code readable over clever. Small functions, clear names, short comments where the reason isn't obvious.
- Do not add features outside this brief without asking.
- Do not run `git push` or change GitHub settings. M does those himself.
