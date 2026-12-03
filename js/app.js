// Entry point: screens (setup / unlock / board), the unlocked session, lock and auto-lock,
// the encrypted cache on this device, and syncing the encrypted file with GitHub.
//
// Data flow:
//   edit -> board in memory -> (0.5 s) encrypted copy in IndexedDB, marked "dirty"
//                           -> (1.5 s) encrypted copy PUT to GitHub, then "dirty" cleared
//   unlock -> render the cached copy immediately -> fetch GitHub in the background
//   save conflict (another device saved first) -> fetch, decrypt, merge, re-encrypt, retry (x3)

import * as Board from './board.js';
import * as C from './crypto.js';
import * as Storage from './storage.js';
import * as Sync from './sync.js';
import { mergeBoards } from './merge.js';
import { initUI, showBoard, replaceBoard, clearBoard } from './ui.js';

const MIN_PASSPHRASE_LENGTH = 12;
const LOCAL_SAVE_DELAY_MS = 500;
const REMOTE_SAVE_DELAY_MS = 1500;
const RETRY_DELAY_MS = 60_000;
const MAX_CONFLICT_RETRIES = 3;
const AUTO_LOCK_MS = autoLockMs();
const TOKEN_PATTERN = /^(github_pat_|ghp_)[A-Za-z0-9_]+$/;

// Everything secret lives here, in memory only, while unlocked. Set to null on lock.
// {
//   key, salt, token, config,   crypto + GitHub access
//   board, sha,                 the board and the GitHub version it is based on
//   dirty,                      true = changes not yet saved to GitHub
//   changeCount,                bumps on every edit (detects edits made during a save)
//   pushing, pushAgain, pulling,
//   blocked,                    'auth' | 'repo' | 'invalid' | 'rekey' | null: stop auto-sync until fixed
//                               ('rekey' = the passphrase was changed on another device)
//   rekeying,                   true while this device is changing the passphrase
//   pastShas,                   versions we've already moved past (ignore stale GitHub reads)
// }
let session = null;

const $ = (id) => document.getElementById(id);

// ---- Startup ----

function start() {
  // Refuse to run inside a frame. Another website could otherwise show this app
  // invisibly inside its own page and trick you into clicking its buttons
  // ("clickjacking"). GitHub Pages can't send the header that normally blocks this.
  if (window.self !== window.top) {
    document.body.textContent = 'Kanban can’t run inside another page. Open it directly.';
    return;
  }

  initUI($('board'), onBoardChange);
  wireSetup();
  wireUnlock();
  wireBoardChrome();
  wireSettings();
  wireAutoLock();
  wireConnectivity();
  registerServiceWorker();

  if (Storage.isSetUp()) showUnlock();
  else showSetup();
}

function showScreen(name) {
  for (const screen of ['setup', 'unlock', 'board']) {
    $(`${screen}-screen`).hidden = screen !== name;
  }
}

function showError(id, message) {
  $(id).textContent = message;
  $(id).hidden = !message;
}

function setBusy(button, busy, busyText, idleText) {
  button.disabled = busy;
  button.textContent = busy ? busyText : idleText;
}

function newSession(fields) {
  return {
    dirty: false,
    changeCount: 0,
    pushing: false,
    pushAgain: false,
    pulling: false,
    blocked: null,
    pastShas: new Set(),
    ...fields,
  };
}

// Begin an unlocked session and show the board.
function startSession(s) {
  session = s;
  lastActivity = Date.now();
  showScreen('board');
  showBoard(s.board);
  setStatus(s.dirty ? 'saving' : 'saved');
  runAutoArchive();
}

// Archive done cards untouched for a week (see Board.autoArchive). Runs at unlock,
// when the app becomes visible again, and hourly. It's an ordinary edit, so it syncs.
function runAutoArchive() {
  if (!session || session.rekeying) return;
  if (Board.autoArchive(session.board) > 0) {
    replaceBoard(session.board);
    onBoardChange();
  }
}

// ---- Sync status indicator ----

const STATUS_TEXT = { saved: 'Saved', saving: 'Saving…', offline: 'Offline', error: 'Error' };

// state: 'saved' | 'saving' | 'offline' | 'error'. `message` explains offline/error.
function setStatus(state, message = '', action = null) {
  if (state === 'saved') offlineRetries = 0; // synced again: the next outage starts with fast retries
  const pill = $('sync-status');
  pill.dataset.state = state;
  pill.textContent = STATUS_TEXT[state];
  pill.title = `${message || STATUS_TEXT[state]} Tap to sync now.`;

  const showBanner = state === 'error' || state === 'offline';
  $('sync-banner').hidden = !showBanner;
  $('sync-banner').dataset.state = state;
  $('sync-banner-text').textContent = showBanner ? message : '';
  // action: 'settings' | 'rekey' | null (a button in the banner that helps fix the problem)
  const button = $('sync-banner-action');
  button.hidden = !action;
  button.dataset.action = action || '';
  button.textContent = action === 'rekey' ? 'Enter new passphrase' : 'Open settings';
}

// ---- Setup screen ----

function showSetup() {
  const config = Storage.loadConfig();
  $('setup-form').reset();
  if (config) {
    $('setup-owner').value = config.owner;
    $('setup-repo').value = config.repo;
  }
  showError('setup-error', '');
  showScreen('setup');
  $('setup-owner').focus();
}

function validateSetup({ owner, repo, token, passphrase, confirm }) {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) return 'Enter a valid GitHub owner (user name).';
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || repo === '.' || repo === '..') return 'Enter a valid repo name.';
  if (!TOKEN_PATTERN.test(token)) {
    return 'That doesn\'t look like a GitHub token. A fine-grained token starts with "github_pat_".';
  }
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    return `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`;
  }
  if (passphrase !== confirm) return 'Passphrases don\'t match.';
  return '';
}

function setupErrorMessage(err) {
  if (err instanceof C.WrongPassphraseError) return 'Wrong passphrase';
  if (err instanceof Sync.SyncError) {
    if (err.kind === 'network') return 'Can\'t reach GitHub. Setup needs a connection; check it and try again.';
    if (err.kind === 'auth') return 'Token rejected or expired. Check the token and try again.';
    if (err.kind === 'conflict') return 'The board was created on another device at the same moment. Try again.';
    return err.message;
  }
  if (err instanceof C.InvalidFileError) return 'The board file on GitHub is not in the expected format.';
  return 'Setup failed. Please try again.';
}

function wireSetup() {
  const repoLabel = () => `${$('setup-owner').value.trim()}/${$('setup-repo').value.trim()}`;
  $('setup-owner').addEventListener('input', () => { $('setup-username').value = repoLabel(); });
  $('setup-repo').addEventListener('input', () => { $('setup-username').value = repoLabel(); });

  $('setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const values = {
      owner: $('setup-owner').value.trim(),
      repo: $('setup-repo').value.trim(),
      token: $('setup-token').value.trim(),
      passphrase: $('setup-passphrase').value,
      confirm: $('setup-confirm').value,
    };
    const problem = validateSetup(values);
    if (problem) return showError('setup-error', problem);
    showError('setup-error', '');

    const button = $('setup-submit');
    setBusy(button, true, 'Connecting to GitHub…', 'Set up');
    try {
      const s = await createSession(values);
      // Only clear the secrets once setup worked, so a typo'd repo name doesn't
      // force retyping everything.
      $('setup-token').value = '';
      $('setup-passphrase').value = '';
      $('setup-confirm').value = '';
      Storage.saveConfig(s.config);
      startSession(s);
      await writeCache(s);
    } catch (err) {
      showError('setup-error', setupErrorMessage(err));
    } finally {
      setBusy(button, false, 'Connecting to GitHub…', 'Set up');
    }
  });
}

// Setup: look for the board on GitHub.
// - Found: reuse its salt, derive the key, decrypt it (this checks the passphrase).
// - Not found: new salt, new empty board, create the file on GitHub.
// Then store the token, encrypted with the derived key.
async function createSession({ owner, repo, token, passphrase }) {
  const config = { owner, repo };
  const remote = await Sync.loadRemote(config, token);

  let salt;
  let key;
  let board;
  let sha;
  if (remote) {
    C.parseEncryptedFile(remote.file);
    salt = C.saltFromFile(remote.file);
    key = await C.deriveKey(passphrase, salt);
    board = Board.normalizeBoard(await C.decryptJSON(key, remote.file)); // throws on wrong passphrase
    sha = remote.sha;
  } else {
    salt = C.newSalt();
    key = await C.deriveKey(passphrase, salt);
    board = Board.createBoard();
    sha = await Sync.saveRemote(config, token, await C.encryptJSON(key, salt, board), null);
  }

  // The token gets its own random IV; the plaintext token is never stored.
  const encryptedToken = await C.encryptString(key, token);
  Storage.saveEncryptedToken({ salt: C.bytesToBase64(salt), ...encryptedToken });

  return newSession({ key, salt, token, config, board, sha });
}

// ---- Unlock screen ----

function showUnlock() {
  const { owner, repo } = Storage.loadConfig();
  $('unlock-repo').textContent = `Board: ${owner}/${repo}`;
  $('unlock-username').value = `${owner}/${repo}`;
  $('unlock-passphrase').value = '';
  showError('unlock-error', '');
  showScreen('unlock');
  $('unlock-passphrase').focus();
}

function wireUnlock() {
  $('unlock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const passphrase = $('unlock-passphrase').value;
    if (!passphrase) return showError('unlock-error', 'Enter your passphrase.');
    $('unlock-passphrase').value = ''; // don't leave it in the page
    showError('unlock-error', '');

    const button = $('unlock-submit');
    setBusy(button, true, 'Unlocking…', 'Unlock');
    try {
      const { session: s, fromCache } = await openSession(passphrase);
      startSession(s);
      if (fromCache) pullRemote(); // background: pick up changes from other devices
      else writeCache(s);
    } catch (err) {
      let message = 'Could not open the board.';
      if (err instanceof C.WrongPassphraseError) message = 'Wrong passphrase';
      else if (err instanceof Sync.SyncError && err.kind === 'network') {
        message = 'No copy of the board on this device yet, and GitHub can\'t be reached. Connect and try again.';
      } else if (err instanceof Sync.SyncError) message = err.message;
      showError('unlock-error', message);
      $('unlock-passphrase').focus();
    } finally {
      setBusy(button, false, 'Unlocking…', 'Unlock');
    }
  });

  $('unlock-reset').addEventListener('click', resetDevice);
}

// Derive the key and decrypt the token (this is where a wrong passphrase is caught).
// Then open the cached board, or if there's no cache, fetch it from GitHub.
async function openSession(passphrase) {
  const config = Storage.loadConfig();
  const tokenRecord = Storage.loadEncryptedToken();
  const tokenSalt = C.base64ToBytes(tokenRecord.salt);
  const tokenKey = await C.deriveKey(passphrase, tokenSalt);
  const token = await C.decryptString(tokenKey, tokenRecord); // throws WrongPassphraseError

  // The board normally shares the token's salt; derive a second key only if it doesn't.
  const keyFor = async (file) => (file.salt === tokenRecord.salt
    ? { key: tokenKey, salt: tokenSalt }
    : { key: await C.deriveKey(passphrase, C.saltFromFile(file)), salt: C.saltFromFile(file) });

  const cached = await Storage.loadCachedFile();
  if (cached) {
    const { key, salt } = await keyFor(cached.file);
    const board = Board.normalizeBoard(await C.decryptJSON(key, cached.file));
    return {
      session: newSession({ key, salt, token, config, board, sha: cached.sha, dirty: cached.dirty }),
      fromCache: true,
    };
  }

  const remote = await Sync.loadRemote(config, token);
  if (!remote) {
    // The file was removed from GitHub. Start a new board; it will be saved there.
    return {
      session: newSession({ key: tokenKey, salt: tokenSalt, token, config, board: Board.createBoard(), sha: null, dirty: true }),
      fromCache: false,
    };
  }
  const { key, salt } = await keyFor(remote.file);
  let board;
  try {
    board = Board.normalizeBoard(await C.decryptJSON(key, remote.file));
  } catch (err) {
    // The token opened, so the passphrase is the one this device knows, but GitHub's board
    // was re-encrypted with a new one elsewhere. Nothing is on this device to keep.
    if (err instanceof C.WrongPassphraseError && remote.file.salt !== tokenRecord.salt) {
      throw new Sync.SyncError('rekey', 'The passphrase was changed on another device. Reset this device and set it up again with the new passphrase.');
    }
    throw err;
  }
  return { session: newSession({ key, salt, token, config, board, sha: remote.sha }), fromCache: false };
}

// ---- Saving ----

let localTimer = null;
let remoteTimer = null;
let retryTimer = null;
let cacheChain = Promise.resolve(); // cache writes run one at a time, in order
let activePush = Promise.resolve();

// Called by the UI after every edit.
function onBoardChange() {
  if (!session) return;
  session.dirty = true;
  session.changeCount++;
  if (!session.blocked) setStatus('saving');

  clearTimeout(localTimer);
  localTimer = setTimeout(() => writeCache(session), LOCAL_SAVE_DELAY_MS);
  clearTimeout(remoteTimer);
  remoteTimer = setTimeout(() => pushRemote(), REMOTE_SAVE_DELAY_MS);
}

// Encrypt the board (fresh IV) and store it on this device, with its sha and dirty flag.
function writeCache(s) {
  if (!s) return cacheChain;
  clearTimeout(localTimer);
  cacheChain = cacheChain
    .then(async () => {
      const file = await C.encryptJSON(s.key, s.salt, s.board);
      await Storage.saveCachedFile({ file, sha: s.sha, dirty: s.dirty });
    })
    .catch(() => {
      // Never log the error object: keep anything board-related out of the console.
      console.error('Saving the board to this device failed.');
    });
  return cacheChain;
}

// Encrypt the board and PUT it to GitHub, based on the sha we last saw.
// `s` defaults to the current session; lock() passes the old session to finish a save.
function pushRemote(s = session) {
  clearTimeout(remoteTimer);
  if (!s || !s.dirty || s.blocked || s.rekeying) return activePush;
  if (s.pushing) {
    s.pushAgain = true; // another edit arrived mid-save; save again afterwards
    return activePush;
  }
  s.pushing = true;
  if (s === session) setStatus('saving');

  activePush = (async () => {
    let failed = false;
    try {
      // First attempt, plus up to MAX_CONFLICT_RETRIES merge-and-retry rounds.
      for (let attempt = 0; ; attempt++) {
        const startCount = s.changeCount;
        Board.purgeTombstones(s.board);
        const file = await C.encryptJSON(s.key, s.salt, s.board); // new IV every attempt
        try {
          const newSha = await Sync.saveRemote(s.config, s.token, file, s.sha);
          moveToSha(s, newSha);
          if (s.changeCount === startCount) s.dirty = false; // nothing new since we started
          await writeCache(s);
          break;
        } catch (err) {
          const isConflict = err instanceof Sync.SyncError && err.kind === 'conflict';
          if (!isConflict) throw err;
          if (attempt >= MAX_CONFLICT_RETRIES) {
            throw new Sync.SyncError('server', 'Couldn\'t save: the board kept changing on another device. Will retry.');
          }
          // Another device saved first: get its version, merge ours in, try again.
          // Short, growing pause: right after a save, GitHub can briefly serve the old version.
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
          await mergeRemoteInto(s);
        }
      }
    } catch (err) {
      failed = true;
      handleSyncError(s, err);
    } finally {
      s.pushing = false;
    }
    if (s !== session) return; // locked meanwhile; cache already holds the result
    if (!failed && s.pushAgain) {
      s.pushAgain = false;
      pushRemote(s);
    } else if (!failed && !s.dirty) {
      setStatus('saved');
    }
  })();
  return activePush;
}

// Record that we've moved to a new GitHub version (and remember the old one as stale).
function moveToSha(s, sha) {
  if (s.sha && s.sha !== sha) s.pastShas.add(s.sha);
  s.pastShas.delete(sha);
  s.sha = sha;
}

// Decrypt a file fetched from GitHub with this session's key.
async function decryptRemote(s, remote) {
  if (remote.file.salt !== C.bytesToBase64(s.salt)) {
    // A new salt means the board was re-encrypted with a new passphrase on another device.
    throw new Sync.SyncError('rekey', 'The passphrase was changed on another device. Enter the new one to keep syncing.');
  }
  try {
    return Board.normalizeBoard(await C.decryptJSON(s.key, remote.file));
  } catch (err) {
    if (err instanceof C.WrongPassphraseError) {
      throw new Sync.SyncError('invalid', 'The board on GitHub can\'t be opened with this passphrase.');
    }
    throw err;
  }
}

// Merge GitHub's version into ours and adopt its sha, so the next save builds on it.
// The merge runs synchronously right after decrypting, against the board as it is
// at that moment, so edits made while we were fetching are included, never lost.
function adoptMerged(s, remoteBoard, sha) {
  const merged = mergeBoards(s.board, remoteBoard);
  s.board = merged;
  moveToSha(s, sha);
  if (s === session) replaceBoard(merged);
  // Did our side contribute anything GitHub doesn't have? (merge(x, x) = x's canonical form)
  return JSON.stringify(merged) !== JSON.stringify(mergeBoards(remoteBoard, remoteBoard));
}

// Used after a save conflict: fetch the latest, decrypt, merge ours in.
async function mergeRemoteInto(s) {
  const remote = await Sync.loadRemote(s.config, s.token);
  if (!remote) {
    s.sha = null; // file was deleted on GitHub: the retry recreates it
    return;
  }
  const remoteBoard = await decryptRemote(s, remote);
  adoptMerged(s, remoteBoard, remote.sha);
  writeCache(s); // still dirty: the merged board is saved on the next attempt
}

// Fetch GitHub's copy and merge in changes from other devices.
async function pullRemote() {
  const s = session;
  if (!s || s.pulling || s.pushing || s.blocked || s.rekeying) return;
  if (s.dirty) {
    pushRemote(s); // our changes go first; a conflict there triggers the merge
    return;
  }
  s.pulling = true;
  try {
    const remote = await Sync.loadRemote(s.config, s.token);
    if (s !== session) return;
    if (!remote) {
      // File deleted on GitHub: put ours back.
      s.sha = null;
      s.dirty = true;
      pushRemote(s);
      return;
    }
    // Same version, or an older one GitHub's API served late: nothing to do.
    if (remote.sha === s.sha || s.pastShas.has(remote.sha)) {
      if (!s.dirty) setStatus('saved');
      return;
    }
    const remoteBoard = await decryptRemote(s, remote);
    if (s !== session) return;
    const weHaveMore = adoptMerged(s, remoteBoard, remote.sha);
    if (weHaveMore || s.dirty) {
      // Edits made during the fetch (or anything GitHub lacks) still need saving.
      s.dirty = true;
      writeCache(s);
      pushRemote(s);
    } else {
      writeCache(s);
      setStatus('saved');
    }
  } catch (err) {
    handleSyncError(s, err);
  } finally {
    s.pulling = false;
  }
}

function handleSyncError(s, err) {
  const kind = err instanceof Sync.SyncError ? err.kind : 'server';
  if (['auth', 'repo', 'invalid', 'rekey'].includes(kind)) s.blocked = kind;
  if (s !== session) return;

  if (kind === 'network') {
    setStatus('offline', 'Offline, will sync when you\'re back online. Your changes are saved on this device.');
    scheduleRetry({ offline: true });
  } else if (kind === 'auth') {
    setStatus('error', Sync.AUTH_MESSAGE, 'settings');
  } else if (kind === 'repo') {
    setStatus('error', `${err.message} Check it in settings.`, 'settings');
  } else if (kind === 'invalid') {
    setStatus('error', err.message);
  } else if (kind === 'rekey') {
    setStatus('error', err.message, 'rekey');
    openRekeyDialog();
  } else {
    if (!(err instanceof Sync.SyncError)) {
      // An unexpected bug, not a GitHub/network problem. Log its type and message for
      // debugging; these describe code, never board contents, tokens or keys.
      console.error(`Sync failed unexpectedly: ${err?.name}: ${err?.message}`);
    }
    setStatus('error', err instanceof Sync.SyncError ? err.message : 'Sync failed. Will retry in a minute.');
    scheduleRetry();
  }
}

// Offline: retry quickly at first (phones report "online" a moment before the connection
// really works), then back off to once a minute. Other errors retry once a minute.
const OFFLINE_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000];
let offlineRetries = 0;

function scheduleRetry({ offline = false } = {}) {
  clearTimeout(retryTimer);
  const delay = offline
    ? OFFLINE_RETRY_DELAYS_MS[offlineRetries++] ?? RETRY_DELAY_MS
    : RETRY_DELAY_MS;
  retryTimer = setTimeout(() => pullRemote(), delay);
}

// Tapping the status pill syncs right away instead of waiting for the next retry.
function syncNow() {
  if (!session || session.pushing || session.pulling || session.rekeying) return; // a sync is already running
  if (session.blocked === 'rekey') return openRekeyDialog();
  clearTimeout(retryTimer);
  offlineRetries = 0;
  if (!session.blocked) setStatus('saving');
  pullRemote(); // pushes first if this device has unsynced changes
}

function wireConnectivity() {
  window.addEventListener('online', () => {
    offlineRetries = 0;
    pullRemote();
  });
  $('sync-status').addEventListener('click', syncNow);
}

// ---- Lock ----

function lock() {
  const s = session;
  if (!s) return;
  clearTimeout(localTimer);
  clearTimeout(remoteTimer);
  clearTimeout(retryTimer);
  // Drop every reference to the key, token and board, then clear the page.
  // (JavaScript can't overwrite memory directly; with no references left, the browser frees it.)
  session = null;
  clearBoard();
  showUnlock();
  // Finish saving in the background: encrypted to this device, and to GitHub if there
  // are unsaved changes. If that fails, the "dirty" cache is pushed at the next unlock.
  writeCache(s);
  pushRemote(s);
}

let lastActivity = Date.now();

// 4 hours of inactivity. On localhost only, ?autolock=<seconds> shortens it for testing.
function autoLockMs() {
  const seconds = isLocalhost() ? Number(new URLSearchParams(location.search).get('autolock')) : 0;
  return seconds > 0 ? seconds * 1000 : 4 * 60 * 60 * 1000;
}

function checkIdle() {
  if (session && Date.now() - lastActivity >= AUTO_LOCK_MS) lock();
}

function wireAutoLock() {
  const markActive = () => { lastActivity = Date.now(); };
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll']) {
    document.addEventListener(type, markActive, { capture: true, passive: true });
  }
  // Compare timestamps instead of relying on one long timer: phones pause timers
  // in the background, so we also check the moment the app becomes visible again.
  setInterval(checkIdle, Math.min(30_000, AUTO_LOCK_MS / 3));
  setInterval(runAutoArchive, 60 * 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      writeCache(session);
      pushRemote();
    } else {
      checkIdle();
      runAutoArchive();
      pullRemote(); // coming back to the app: pick up changes from other devices
    }
  });
  window.addEventListener('pagehide', () => {
    writeCache(session);
    pushRemote();
  });
}

// ---- Header buttons ----

function wireBoardChrome() {
  $('lock-button').addEventListener('click', lock);
  $('open-settings').addEventListener('click', openSettings);
  $('sync-banner-action').addEventListener('click', (e) => {
    if (e.currentTarget.dataset.action === 'rekey') openRekeyDialog();
    else openSettings();
  });
}

// ---- Settings ----

function openSettings() {
  if (!session) return;
  const { owner, repo } = session.config;
  $('settings-repo').textContent = `${owner}/${repo}`;
  $('settings-token').value = '';
  $('token-message').textContent = '';
  $('token-message').classList.remove('field-error');
  $('passphrase-username').value = `${owner}/${repo}`;
  passphraseMessage('');
  $('settings-dialog').showModal();
}

function wireSettings() {
  const dialog = $('settings-dialog');
  $('settings-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });

  // Replace the token: encrypted with the current key and a new IV, like at setup.
  $('token-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = session;
    if (!s) return;
    const token = $('settings-token').value.trim();
    const message = $('token-message');
    message.classList.remove('field-error');
    if (!TOKEN_PATTERN.test(token)) {
      message.textContent = 'That doesn\'t look like a GitHub token.';
      message.classList.add('field-error');
      return;
    }
    $('settings-token').value = '';
    const encrypted = await C.encryptString(s.key, token);
    Storage.saveEncryptedToken({ salt: C.bytesToBase64(s.salt), ...encrypted });
    s.token = token;
    message.textContent = 'Token saved (encrypted).';

    // Try syncing again with the new token.
    if (s.blocked === 'auth' || s.blocked === 'repo') s.blocked = null;
    if (s.dirty) pushRemote(s);
    else pullRemote();
  });

  $('settings-reset').addEventListener('click', resetDevice);
  wirePassphrase();
  wireBackup();
}

// ---- Change passphrase ----
//
// The key comes from passphrase + salt, so a new passphrase means a new key. We also use a
// brand-new salt: the board then has no link to the old key at all.
// Order matters, so a failure halfway never leaves you locked out:
//   1. check the current passphrase (by decrypting the stored token with it);
//   2. fetch GitHub's latest board and merge it in, so other devices' edits are kept;
//   3. encrypt the board with the new key and save it to GitHub (on a conflict: merge, retry);
//   4. only then switch this device over: the token and the local cache, under the new key.
// If step 3 fails, nothing has changed anywhere. Other devices notice the new salt on their
// next sync and ask for the new passphrase (see the rekey dialog below).

function passphraseMessage(text, isError = false) {
  $('passphrase-message').textContent = text;
  $('passphrase-message').classList.toggle('field-error', isError);
}

function wirePassphrase() {
  $('passphrase-form').addEventListener('submit', changePassphrase);
  $('settings-dialog').addEventListener('close', () => {
    for (const id of ['passphrase-current', 'passphrase-new', 'passphrase-confirm']) $(id).value = '';
  });
  wireRekey();
}

async function changePassphrase(e) {
  e.preventDefault();
  const s = session;
  if (!s || s.rekeying) return;
  const current = $('passphrase-current').value;
  const next = $('passphrase-new').value;
  const confirm = $('passphrase-confirm').value;

  if (!current) return passphraseMessage('Enter your current passphrase.', true);
  if (next.length < MIN_PASSPHRASE_LENGTH) {
    return passphraseMessage(`New passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`, true);
  }
  if (next !== confirm) return passphraseMessage('New passphrases don\'t match.', true);
  if (next === current) return passphraseMessage('The new passphrase is the same as the current one.', true);
  if (s.blocked) return passphraseMessage('Fix the sync problem shown on the board first.', true);

  // Don't leave passphrases in the page.
  for (const id of ['passphrase-current', 'passphrase-new', 'passphrase-confirm']) $(id).value = '';
  const button = $('passphrase-submit');
  setBusy(button, true, 'Changing…', 'Change passphrase');
  passphraseMessage('');

  try {
    // 1. The current passphrase must open this device's token.
    const tokenRecord = Storage.loadEncryptedToken();
    await C.decryptString(await C.deriveKey(current, C.base64ToBytes(tokenRecord.salt)), tokenRecord);

    s.rekeying = true; // pause normal syncing
    await activePush;   // let a save that's already running finish first

    const salt = C.newSalt();
    const key = await C.deriveKey(next, salt);
    const encryptedToken = await C.encryptString(key, s.token); // own random IV

    for (let attempt = 0; ; attempt++) {
      // 2. Start from GitHub's latest version.
      const remote = await Sync.loadRemote(s.config, s.token);
      if (!remote) s.sha = null;
      else if (remote.sha !== s.sha && !s.pastShas.has(remote.sha)) {
        adoptMerged(s, await decryptRemote(s, remote), remote.sha);
      }

      // 3. Save the board under the new key.
      const startCount = s.changeCount;
      Board.purgeTombstones(s.board);
      const file = await C.encryptJSON(key, salt, s.board);
      let newSha;
      try {
        newSha = await Sync.saveRemote(s.config, s.token, file, s.sha);
      } catch (err) {
        const isConflict = err instanceof Sync.SyncError && err.kind === 'conflict';
        if (isConflict && attempt < MAX_CONFLICT_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
          continue;
        }
        throw err;
      }

      // 4. GitHub has the new version: switch this device over.
      s.key = key;
      s.salt = salt;
      moveToSha(s, newSha);
      if (s.changeCount === startCount) s.dirty = false;
      Storage.saveEncryptedToken({ salt: C.bytesToBase64(salt), ...encryptedToken });
      await writeCache(s);
      break;
    }
    if (s === session) {
      passphraseMessage('Passphrase changed. On other devices, unlock with the old passphrase once; they\'ll then ask for the new one.');
      if (!s.dirty) setStatus('saved');
    }
  } catch (err) {
    if (s === session) passphraseMessage(changePassphraseError(err), true);
  } finally {
    s.rekeying = false;
    setBusy(button, false, 'Changing…', 'Change passphrase');
    if (s.dirty) pushRemote(s); // edits made meanwhile
  }
}

function changePassphraseError(err) {
  const unchanged = ' Your passphrase was not changed.';
  if (err instanceof C.WrongPassphraseError) return 'Wrong passphrase';
  if (err instanceof Sync.SyncError) {
    if (err.kind === 'network') return `Can't reach GitHub.${unchanged} Try again when you're online.`;
    if (err.kind === 'auth') return `${Sync.AUTH_MESSAGE}${unchanged}`;
    if (err.kind === 'rekey') return 'The passphrase was already changed on another device. Close settings and enter the new one.';
    if (err.kind === 'conflict') return `The board kept changing on another device.${unchanged} Try again.`;
    return `${err.message}${unchanged}`;
  }
  return `Something went wrong.${unchanged}`;
}

// ---- Passphrase changed on another device ("rekey") ----
//
// GitHub's board now has a new salt, so this device's key can't open it. Ask for the new
// passphrase, check it against GitHub's board, then switch this device to the new key.
// This device's board stays in memory the whole time, so its unsynced edits are merged in.

function openRekeyDialog() {
  const dialog = $('rekey-dialog');
  if (!session || dialog.open || document.querySelector('dialog[open]')) return;
  const { owner, repo } = session.config;
  $('rekey-username').value = `${owner}/${repo}`;
  $('rekey-passphrase').value = '';
  $('rekey-error').hidden = true;
  dialog.showModal();
  $('rekey-passphrase').focus();
}

function wireRekey() {
  const dialog = $('rekey-dialog');
  const close = () => dialog.close();
  $('rekey-close').addEventListener('click', close);
  $('rekey-cancel').addEventListener('click', close);
  dialog.addEventListener('close', () => { $('rekey-passphrase').value = ''; });
  $('rekey-form').addEventListener('submit', submitRekey);
}

async function submitRekey(e) {
  e.preventDefault();
  const s = session;
  if (!s || s.blocked !== 'rekey') return $('rekey-dialog').close();
  const passphrase = $('rekey-passphrase').value;
  $('rekey-passphrase').value = '';
  const showRekeyError = (message) => {
    $('rekey-error').textContent = message;
    $('rekey-error').hidden = false;
    $('rekey-passphrase').focus();
  };
  if (!passphrase) return showRekeyError('Enter the new passphrase.');
  $('rekey-error').hidden = true;
  const button = $('rekey-submit');
  setBusy(button, true, 'Checking…', 'Continue');

  try {
    const remote = await Sync.loadRemote(s.config, s.token);
    if (!remote) throw new Sync.SyncError('server', 'The board file is missing on GitHub.');
    const salt = C.saltFromFile(remote.file);
    const key = await C.deriveKey(passphrase, salt);
    const remoteBoard = Board.normalizeBoard(await C.decryptJSON(key, remote.file)); // throws if wrong
    if (s !== session) return;

    // Switch to the new key: token first, then merge and save the board under it.
    const encryptedToken = await C.encryptString(key, s.token);
    Storage.saveEncryptedToken({ salt: C.bytesToBase64(salt), ...encryptedToken });
    s.key = key;
    s.salt = salt;
    s.blocked = null;
    if (adoptMerged(s, remoteBoard, remote.sha)) s.dirty = true;
    $('rekey-dialog').close();
    await writeCache(s);
    if (s.dirty) pushRemote(s);
    else setStatus('saved');
  } catch (err) {
    if (s !== session) return;
    if (err instanceof C.WrongPassphraseError) showRekeyError('Wrong passphrase');
    else if (err instanceof Sync.SyncError && err.kind === 'network') showRekeyError('Can\'t reach GitHub. Try again when you\'re online.');
    else if (err instanceof Sync.SyncError) showRekeyError(err.message);
    else showRekeyError('That didn\'t work. Try again.');
  } finally {
    setBusy(button, false, 'Checking…', 'Continue');
  }
}

// ---- Backup (export / restore) ----
//
// A backup is the same encrypted format as the GitHub file: { version, salt, iv, ct }.
// The plaintext board is never written to disk. Restoring needs the passphrase that was
// in use when the backup was made.

const MAX_BACKUP_BYTES = 20 * 1024 * 1024;

function wireBackup() {
  $('backup-download').addEventListener('click', downloadBackup);
  $('backup-choose').addEventListener('click', () => $('backup-file').click());
  $('backup-file').addEventListener('change', chooseBackupFile);
  $('restore-unlock').addEventListener('submit', openBackup);
  $('restore-apply').addEventListener('click', applyRestore);
  document.querySelectorAll('.restore-cancel').forEach((button) => {
    button.addEventListener('click', () => resetRestore());
  });
  // Closing settings (or locking) abandons a half-finished restore.
  $('settings-dialog').addEventListener('close', () => resetRestore({ clearMessage: true }));
}

function backupMessage(text, isError = false) {
  $('backup-message').textContent = text;
  $('backup-message').classList.toggle('field-error', isError);
}

// Hides the restore steps and forgets the chosen file and any decrypted backup.
function resetRestore({ clearMessage = false } = {}) {
  if (session) delete session.pendingRestore;
  $('restore-unlock').hidden = true;
  $('restore-confirm').hidden = true;
  $('restore-passphrase').value = '';
  $('restore-error').hidden = true;
  $('restore-filename').textContent = '';
  $('restore-summary').textContent = '';
  $('backup-file').value = '';
  if (clearMessage) backupMessage('');
}

// Encrypts the current board (fresh IV) and hands it to the browser as a download.
async function downloadBackup() {
  const s = session;
  if (!s) return;
  const file = await C.encryptJSON(s.key, s.salt, s.board);
  const blob = new Blob([JSON.stringify(file)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `kanban-backup-${Board.todayString()}.json`; // no board content in the name
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  backupMessage('Backup downloaded (encrypted).');
}

// Step 1: a file was chosen. Check its format, then ask for its passphrase.
async function chooseBackupFile() {
  const s = session;
  const chosen = $('backup-file').files[0];
  resetRestore({ clearMessage: true });
  if (!s || !chosen) return;

  let file;
  try {
    if (chosen.size > MAX_BACKUP_BYTES) throw new Error('too large');
    file = C.parseEncryptedFile(JSON.parse(await chosen.text()));
  } catch {
    backupMessage('That isn\'t a Kanban backup file.', true);
    return;
  }
  s.pendingRestore = { file };
  $('restore-filename').textContent = chosen.name;
  $('restore-unlock').hidden = false;
  $('restore-passphrase').focus();
}

// Step 2: decrypt with the passphrase, then show what's inside and ask to confirm.
async function openBackup(e) {
  e.preventDefault();
  const s = session;
  const pending = s?.pendingRestore;
  if (!pending) return;
  const passphrase = $('restore-passphrase').value;
  $('restore-passphrase').value = '';
  $('restore-error').hidden = true;
  $('restore-open').disabled = true;

  try {
    const key = await C.deriveKey(passphrase, C.saltFromFile(pending.file));
    const board = Board.validBackupBoard(await C.decryptJSON(key, pending.file));
    if (s !== session || s.pendingRestore !== pending) return; // locked or cancelled meanwhile
    if (!board) {
      resetRestore();
      backupMessage('That backup doesn\'t contain a valid board.', true);
      return;
    }
    pending.board = board;
    const info = Board.backupSummary(board);
    const archived = info.archived ? `, ${info.archived} archived` : '';
    const when = info.lastChanged ? ` Last changed ${Board.formatDateTime(info.lastChanged)}.` : '';
    $('restore-summary').textContent =
      `This backup has ${info.columns} columns and ${info.cards} cards${archived}.${when}`;
    $('restore-unlock').hidden = true;
    $('restore-confirm').hidden = false;
  } catch (err) {
    if (s !== session) return;
    $('restore-error').textContent = err instanceof C.WrongPassphraseError
      ? 'Wrong passphrase'
      : 'That backup couldn\'t be opened.';
    $('restore-error').hidden = false;
    $('restore-passphrase').focus();
  } finally {
    $('restore-open').disabled = false;
  }
}

// Step 3: confirmed. Replace the board everywhere; the normal save flow pushes it to GitHub.
function applyRestore() {
  const s = session;
  const backup = s?.pendingRestore?.board;
  if (!backup) return;
  s.board = Board.restoreFromBackup(s.board, backup);
  resetRestore();
  replaceBoard(s.board);
  onBoardChange(); // marks unsynced, saves to this device, then to GitHub
  backupMessage('Board restored from backup. Syncing to GitHub…');
}

// ---- Reset device ----

async function resetDevice() {
  const ok = window.confirm(
    'Reset this device?\n\n'
    + 'This removes the repo settings, the encrypted token, and the encrypted board cache '
    + 'from this device. Your board on GitHub is not touched.\n\n'
    + 'Any changes not yet saved to GitHub will be lost.',
  );
  if (!ok) return;

  clearTimeout(localTimer);
  clearTimeout(remoteTimer);
  clearTimeout(retryTimer);
  session = null;
  clearBoard();
  // Let in-progress saves finish before deleting, so nothing is written back afterwards.
  await activePush;
  await cacheChain;
  await Storage.clearDevice();
  showSetup();
}

// ---- Offline app shell (PWA) ----

function isLocalhost() {
  return ['localhost', '127.0.0.1'].includes(location.hostname);
}

// The service worker (sw.js) keeps the app's files on the device so it opens offline.
// On localhost it is off by default, so code edits show up on reload; ?sw=1 turns it on
// for testing. It never touches requests to GitHub's API.
async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const wantWorker = !isLocalhost() || new URLSearchParams(location.search).has('sw');
    if (wantWorker) {
      await navigator.serviceWorker.register('./sw.js');
    } else {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((r) => r.unregister()));
    }
  } catch {
    // No offline support this time; the app itself works the same.
  }
}

start();
