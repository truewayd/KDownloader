# KDownloader Relay v3

A Relay is an authenticated, append-only store of encrypted envelopes. You can implement it on any server with durable storage, per-vault uniqueness and ordered reads. The extension handles encryption, verification and merging. The reference implementation is in [worker.js](worker.js).

## Connection and authentication

- Configure an HTTPS origin such as `https://relay.example.com` on the default port. The client appends `/v3/history`, omits cookies, rejects redirects and times out after 15 seconds. Return UTF-8 JSON with `Cache-Control: no-store`.
- Require `Authorization: Bearer <token>` on both methods. The token is 64 lowercase hex characters. Authenticate before touching history. Never log this header. Map each token to one vault and its key ID on the server. Do not accept a caller-supplied vault.
- [provision.mjs](provision.mjs) generates two independent device tokens by default. The `device-keys.txt` JSON maps the lowercase SHA-256 hex digest of each UTF-8 token string to `{ "vault": "main", "keyId": "..." }`. Revoke one device by removing its mapping. You can add more tokens to a vault.
- The shared recovery key stays on clients. Its public `keyId` is the lowercase SHA-256 hex digest of UTF-8 `KDownloader/v2/key/` followed by the entire recovery key string including `kd2-`. Use the provisioned identifier. The server never needs the recovery key.
- Assign each vault a stable `epoch` matching `^[a-z0-9.-]{1,96}$`. It must change when replacing the store or starting a new vault. All devices for one vault must receive the same epoch and key ID.

## Optional device import codes

The client accepts `kdr-` followed by unpadded canonical Base64url of the following bytes in order. [import-codes.mjs](import-codes.mjs) generates one code per device offline.

| Bytes | Value |
| --- | --- |
| 1 | Format version 1 (0x01) |
| 32 | Device token decoded from hex |
| 32 | Recovery key decoded from hex after removing `kd2-` |
| 1 to 248 | Canonical lowercase ASCII hostname, without scheme, port or path |
| 8 | First eight bytes of SHA-256 of all preceding bytes |

The extension restores the HTTPS scheme and displays the destination before requesting permission. The checksum detects accidental corruption only. Codes contain both credentials in a reversible form. Keep them off the server, out of URLs and out of logs. No Relay endpoint accepts or needs an import code.

## GET /v3/history

An authenticated probe returns HTTP 200 with these fields. Examples use placeholders for opaque values.

```json
{"version":3,"epoch":"main.abc","keyId":"<64 lowercase hex characters>","tip":0}
```

## POST /v3/history

Accept `Content-Type: application/json`. Each operation includes `op`, `epoch` and `keyId`. Include `version: 3`, `epoch` and `keyId` in every successful response. The vault's `tip` is its highest committed sequence, or zero for an empty vault. All snapshot reads must use the supplied inclusive tip. Reject future tips and cursors.

### Incremental exchange

The first cursor is zero. An empty records array is a pull-only request. Generate a random lowercase UUID for `sender` on connection. Keep it stable across retries and generate a new one on reconnect. It is independent of authentication and the device token.

```json
{"op":"sync","cursor":0,"sender":"<UUID>","epoch":"main.abc","keyId":"<key id>","records":[{"id":"<id>","iv":"<iv>","data":"<ciphertext>"}]}
```

1. Check the epoch and key ID against the authenticated vault. Validate the entire batch before writing. Each record has exactly three string fields. The opaque `id` is 64 lowercase hex characters. The `iv` is a 12-byte nonce encoded as 16 standard Base64 characters. The `data` is canonical standard Base64 ciphertext including its authentication tag, 24 to 131072 characters.
2. Persist each new `(vault, id)` once, keeping the first envelope unchanged on duplicate or replay. Assign a positive, strictly increasing safe integer `seq` in commit order. Gaps are allowed. Concurrent commits must never make a lower sequence visible after a higher sequence has already been returned.
3. Store the original sender with each new envelope. In the same transaction, read changes with `seq > cursor` in ascending order, excluding this sender. Rows without a sender are visible to everyone. HTTP 200 acknowledges the entire upload. When truncated, set `more` and return the last included sequence as the cursor. Otherwise return the snapshot tip, including skipped uploads. Never return an empty page with `more: true`.

```json
{"version":3,"epoch":"main.abc","keyId":"<key id>","changes":[],"more":false,"cursor":1}
```

Both directions allow up to 768 envelopes and 394240 UTF-8 bytes per complete JSON body (384 KiB plus 1 KiB for framing). Bound pages by both limits. The client verifies every envelope before committing the page and its cursor. It may replay requests. Never replace existing ciphertext, return plaintext or expose a delete endpoint.

The D1 implementation validates the request before opening a batch. An upload checks the epoch and the pre-write tip inside the insert statement, then reads the peer page and resulting tip in the same transaction. An interrupted batch rolls back as a unit. A retry can reuse the previous cursor and sender.

### Reconciling populated stores

1. `{"op":"summary", ...}` returns `tip` and `hashes`. Group IDs by the first two hex characters. For each nonempty group, sort the 64-character IDs in ASCII order, concatenate without separators and compute SHA-256 over the ASCII string. Map each prefix to the lowercase hex digest. Cache results by vault and recompute only groups with newer inserts. A slow reader must never overwrite a newer cache entry.
2. `{"op":"ids","tip":123,"buckets":["0a","ef"],"after":"", ...}` returns `ids` and `more`. Return up to 4096 matching IDs in ascending order, strictly after the supplied ID. Use the last returned ID for the next page. Only differing groups need enumeration.
3. `{"op":"fetch","tip":123,"ids":["<id>"], ...}` returns missing encrypted `changes` ordered by sequence and `more`. Request up to 768 distinct IDs. Retry unreturned IDs on byte truncation. Verify each requested ID, authenticated envelope and group digest. Queue local-only records durably before committing the snapshot tip. Subsequent incremental exchanges pick up concurrent changes.

The v3 transport retains the encrypted record format, key derivation and existing import codes. There is no earlier API fallback.

## Errors

| HTTP status | Meaning |
| --- | --- |
| 400 | Invalid batch, envelope, cursor or limit |
| 401 or 403 | Missing, invalid or revoked device token |
| 404 | Unsupported path or method |
| 409 | Epoch or key ID mismatch, future cursor or tip, or missing snapshot identity |
| 503 | Temporary storage or service failure |

For compatibility testing, see [the protocol tests](https://github.com/truewayd/KDownloader/blob/main/tests/historySync.test.mjs). Cover empty pulls, retries with a new nonce for an existing ID, concurrent inserts, pagination, vault isolation and revoked tokens.
