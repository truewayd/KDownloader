# Recover LAN reception when default ports are reserved

- Fall back to TCP 18152 and UDP 18153 when the receiver cannot open the default port pair.
- Discover and connect on either port pair. Show the receiver's active ports and explain when both pairs are unavailable.

## Verification

- Go tests exercise occupied TCP and UDP sockets, legacy discovery replies, and delivery to a paired receiver on a second port.
- The desktop settings browser test verifies that discovery identifies a receiver on the alternate port.
