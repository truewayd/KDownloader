# KDownloader Relay v2

A Relay is an authenticated, append-only store of encrypted envelopes. You can implement it on any server with durable storage, per-vault uniqueness and ordered reads. The extension handles encryption, verification and merging. The reference implementation is in [worker.js](worker.js).

## Connection and authentication

- Configure an HTTPS origin such as `https://relay.example.com` on the default port. The client appends `/v2/history`, omits cookies, rejects redirects and times out after 15 seconds. Return UTF-8 JSON with `Cache-Control: no-store`.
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

## GET /v2/history

An authenticated probe returns HTTP 200 with these fields. Examples use placeholders for opaque values.

```json
{"version":2,"epoch":"main.abc","keyId":"<64 lowercase hex characters>"}
```

## POST /v2/history

Accept `Content-Type: application/json`. The first cursor is zero. An empty records array is a pull-only request.

```json
{"cursor":0,"epoch":"main.abc","keyId":"<key id>","records":[{"id":"<id>","iv":"<iv>","data":"<ciphertext>"}]}
```

1. Check the epoch and key ID against the authenticated vault. Validate the entire batch before writing. Each record has exactly three string fields. The opaque `id` is 64 lowercase hex characters. The `iv` is a 12-byte nonce encoded as 16 standard Base64 characters. The `data` is canonical standard Base64 ciphertext including its authentication tag, 24 to 131072 characters.
2. Persist each new `(vault, id)` once, keeping the first envelope unchanged on duplicate or replay. Assign a positive, strictly increasing safe integer `seq` in commit order. Gaps are allowed. Concurrent commits must never make a lower sequence visible after a higher sequence has already been returned.
3. After writing, return records for this vault with `seq > cursor` in ascending order, including the caller's own uploads. HTTP 200 acknowledges the entire upload. Set `more` if another page exists. Never return an empty page with `more: true`. Do not advance the cursor on behalf of the client.

```json
{"version":2,"epoch":"main.abc","keyId":"<key id>","changes":[{"seq":1,"record":{"id":"<id>","iv":"<iv>","data":"<ciphertext>"}}],"more":false}
```

Both directions allow up to 256 records and 394240 UTF-8 bytes per complete JSON body (384 KiB plus 1 KiB for framing). Bound pages by both limits. The client verifies every envelope before committing the page and resuming after its last sequence. It may replay requests. Never replace existing ciphertext, return plaintext or expose a delete endpoint.

## Errors

| HTTP status | Meaning |
| --- | --- |
| 400 | Invalid batch, envelope, cursor or limit |
| 401 or 403 | Missing, invalid or revoked device token |
| 404 | Unsupported path or method |
| 409 | Epoch or key ID mismatch |
| 503 | Temporary storage or service failure |

For compatibility testing, see [the protocol tests](https://github.com/truewayd/KDownloader/blob/main/tests/historySync.test.mjs). Cover empty pulls, retries with a new nonce for an existing ID, concurrent inserts, pagination, vault isolation and revoked tokens.
