// Encryption (js/crypto.js). Node has the same Web Crypto API as the browser.
// Each key derivation takes ~0.5 s on purpose (600,000 PBKDF2 rounds).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../js/crypto.js';

const PASS = 'correct horse battery staple';

test('round trip: encrypt then decrypt gives the same board', async () => {
  const salt = C.newSalt();
  const key = await C.deriveKey(PASS, salt);
  const value = { cards: [{ title: 'Fake card ✓ é 日本' }] };
  const file = await C.encryptJSON(key, salt, value);
  assert.deepEqual(Object.keys(file).sort(), ['ct', 'iv', 'salt', 'version']);
  assert.ok(!JSON.stringify(file).includes('Fake card'), 'no plaintext in the file');
  assert.deepEqual(await C.decryptJSON(key, file), value);
  // A second device derives the key again from the passphrase and the stored salt.
  assert.deepEqual(await C.decryptJSON(await C.deriveKey(PASS, C.saltFromFile(file)), file), value);
});

test('wrong passphrase throws WrongPassphraseError', async () => {
  const salt = C.newSalt();
  const file = await C.encryptJSON(await C.deriveKey(PASS, salt), salt, { a: 1 });
  const wrong = await C.deriveKey('not the passphrase', salt);
  await assert.rejects(C.decryptJSON(wrong, file), C.WrongPassphraseError);
});

test('same passphrase with a different salt is a different key', async () => {
  const salt = C.newSalt();
  const file = await C.encryptJSON(await C.deriveKey(PASS, salt), salt, { a: 1 });
  await assert.rejects(C.decryptJSON(await C.deriveKey(PASS, C.newSalt()), file), C.WrongPassphraseError);
});

test('a fresh IV on every encryption', async () => {
  const salt = C.newSalt();
  const key = await C.deriveKey(PASS, salt);
  const ivs = new Set();
  for (let i = 0; i < 20; i++) ivs.add((await C.encryptJSON(key, salt, { a: 1 })).iv);
  assert.equal(ivs.size, 20);
});

test('tampered ciphertext is detected', async () => {
  const salt = C.newSalt();
  const key = await C.deriveKey(PASS, salt);
  const file = await C.encryptJSON(key, salt, { a: 1 });
  const bytes = C.base64ToBytes(file.ct);
  bytes[0] ^= 1;
  await assert.rejects(C.decryptJSON(key, { ...file, ct: C.bytesToBase64(bytes) }), C.WrongPassphraseError);
});

test('base64 handles large arrays and line breaks', () => {
  // getRandomValues fills at most 64 KB per call; any 5 MB pattern will do here.
  const big = new Uint8Array(5 * 1024 * 1024).map((_, i) => (i * 31 + (i >> 9)) & 255);
  const b64 = C.bytesToBase64(big);
  const wrapped = b64.replace(/(.{60})/g, '$1\n');
  assert.deepEqual(C.base64ToBytes(wrapped), big);
});

test('the key cannot be exported', async () => {
  const key = await C.deriveKey(PASS, C.newSalt());
  assert.equal(key.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', key));
});

test('malformed files are rejected before decrypting', () => {
  assert.throws(() => C.parseEncryptedFile({ version: 2, salt: 'a', iv: 'b', ct: 'c' }), C.InvalidFileError);
  assert.throws(() => C.parseEncryptedFile({ version: 1, salt: 'AAAA', iv: 'b', ct: 'c' }), C.InvalidFileError);
  assert.throws(() => C.parseEncryptedFile(null), C.InvalidFileError);
});
