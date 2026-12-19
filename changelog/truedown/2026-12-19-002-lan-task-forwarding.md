# LAN task forwarding

- Pair two TrueDown devices and find the receiver on the local network, with a manual IPv4 address option.
- Forward new HTTP(S) tasks to the paired receiver. Check pending assignments and confirmed remote queue receipts in Settings.
- Keep pending assignments across restarts and retry them when the receiver is reachable. A repeated assignment does not create another inbox entry.

## Verification

- Go tests cover paired TLS, receipt validation, outbox restart, and replay after the receiving inbox has retired an assignment.
- The desktop settings browser fixture exercises discovery, saving a pair, and showing the receipt.
