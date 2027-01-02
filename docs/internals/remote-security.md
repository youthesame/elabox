# Remote security

Another device can reach the host directly or through a relay. Every way in ends at the same gate on the host. The user's side is described in [Remote access](../user/remote-access.md).

## One gate for every session

`sessions.ts` owns all sessions; transports only carry frames. `REMOTE_ACCESS` in `packages/protocol/src/rpc.ts` assigns every RPC method a level, and its type makes the table exhaustive. `remoteCall` checks it first, whatever carried the call.

| Level     | Covers                                                                                      |
| --------- | ------------------------------------------------------------------------------------------- |
| `read`    | Visible notes, remote entities, bookings, and files a visible note refers to                |
| `operate` | Also editing, history, booking, files of both roots, and publishing                         |
| `host`    | Never remote: `companion.*`, `relay.*`, `direct.*`, `config.*`, and the live context `ui.*` |

History needs `operate` because it holds what was deleted. `session.info` never tells a device an absolute path of the host.

### Permission changes take effect mid-flight

- Access is read from SQLite for **every** frame, so a change applies to the next one.
- It is checked again before a reply leaves. A read that began before a downgrade is refused if the device may no longer see the result.
- A mutation that was already committed still reports its real outcome. Hiding it would make the client misreport a completed write.
- An upload is checked chunk by chunk until its commit.
- The change is pushed as `{ready: true, access}`. Pairing and session stay.

`denied` is reserved for revocation: it wipes the device's keys and cache.

Frames are opened and checked in order but answered concurrently, so a slow review does not hold up a save.

### Files and events

- `asset.get`, `asset.office`, and `asset.peek` name files the same way and pass the same check (`isAssetRead`).
- Files travel in chunks of at most 1 MiB. `version` refuses a file that changed between two chunks. An unfinished upload is dropped with its session.
- `sessions.broadcast` forwards only `RELAY_EVENTS`. Host-local events such as `relay.changed` and `ui.openReview` never reach a device.

## Ways in

| Way                        | Identity                                        | Encryption                    | Decided by                   |
| -------------------------- | ----------------------------------------------- | ----------------------------- | ---------------------------- |
| Pairing, direct or relayed | ECDSA P-384 device key, confirmed with 6 digits | E2EE                          | `relayStep`, proved in Lean  |
| One-time invite            | Device key plus a 24-hour token                 | E2EE                          | TypeScript, `direct.test.ts` |
| Own Tailscale device       | `tailscale whois`                               | Tailscale; also E2EE on `/ws` | TypeScript, `direct.test.ts` |

An invite is used up in the same transaction that registers its device, and only its SHA-256 is stored. A Tailscale login is never written to `relay_device`. Losing or replacing the relay ends only the relay's sessions and keeps the devices.

## Handshake and the 6 digits

`packages/protocol/src/e2ee.ts` uses one versioned handshake (`v: 2`) for the first pairing and every reconnect. Both sides know each other by the SHA-256 fingerprint of an ECDSA P-384 key. The session combines ECDH P-384 and ML-KEM-1024 via HKDF-SHA-384 into one AES-256-GCM key per direction. Each frame's counter strictly increases, so replayed and reordered frames are refused.

The transcript is hashed in two stages with SHA-384:

- `t1` binds both long-term keys, both ephemeral ECDH P-384 keys, the host's ML-KEM-1024 encapsulation key (`ek`), both nonces, and the device name. The device commits to its inputs in `hello` before seeing the host's, and the 6 digits are derived strictly from `t1`, so neither side can grind the ML-KEM ciphertext (`ct`) to search for a matching code.
- `t2` hashes `t1` together with `ct` and is used for both ECDSA P-384 signatures and the HKDF-SHA-384 salt.

The pairing window is open exactly as long as its dialog, and for 10 minutes at most. At most three devices can wait for a decision.

## Direct port

By default no port is open beyond loopback. Turning on connections from other devices opens one, TCP and UDP with the same number (`direct.ts`). It never serves `/rpc`, `/asset`, `/upload`, or `/events`.

| Path    | Serves                                                                  | Required                                                                                            |
| ------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `/t/…`  | The built interface                                                     | The Tailscale address, and a `Host` that is one of this computer's own names, against DNS rebinding |
| `/t/ws` | Plain JSON inside Tailscale's encryption (`plainWire()`, not `e2ee.ts`) | The same, plus the page's exact `Origin`                                                            |
| `/ws`   | Desktop clients                                                         | `Origin: elabox://app`, which no web page can send, then the E2EE handshake                         |

At most 8 connections may be undecided, for 10 seconds each.

### Tailscale

`tailscale whois` is asked anew for every connection, using the socket's own addresses. The peer must be another device of the same user and neither shared nor tagged. This computer itself is refused too, because its other OS accounts would pass for its owner.

The login is pinned when the user allows this way in. A different login suspends it until the user allows it again. If Tailscale does not answer, nothing is decided: the connection closes without `denied`, so the device keeps its keys.

### Discovery

Nothing is announced unasked.

- `discover` is answered only while the pairing window is open.
- `find` carries a salted hash of the host's fingerprint, so it tells nothing to anyone who does not already know the host.
- A host found on the network is unverified. The client ignores everything it says, `ready` included, until the user has typed the host's 6 digits.

## Cloudflare relay

`packages/relay-worker` is one Worker with one SQLite-backed Durable Object, in the user's own account. It sees only the interface files and opaque frames. The host signs in with an ECDSA P-384 challenge against a key pinned at deployment.

When the interface is opened through the relay in a browser or iOS PWA (`https://<worker>/s/<url-key>/`), the Worker serves the JavaScript itself, so E2EE protects against passive recording and relay frame inspection; desktop clients run local code and do not trust the relay for code delivery.

The host deploys it through the Cloudflare REST API, without `wrangler`. The API token exists only in the arguments of that call and is never stored, logged, or returned.

### The URL gate

Everything lies below `/s/<url-key>/`. The key is compared in constant time by stateless code. A wrong key gets a `404` before `idFromName` runs, so strangers cannot wake the Durable Object or cause storage work.

The key only opens the door to asking. Data still needs an approved device.

### Two generations of the interface

The relay stores the interface so a device can load it from anywhere. A new version is staged first, then one commit switches `current` and `previous`. Both stay available, so an open tab can still load its lazy chunks after an update.

An asset may be at most 7 MiB, below the row limit of a Durable Object. `test/arch.test.ts` checks the build against this limit.

### What Lean covers

`Relay.lean` models the gate, the pairing window, approval and revocation, and the two generations. `RelayTheorems.lean` proves, among others:

- `wake_requires_key`: only the right key wakes the Durable Object.
- `pending_requires_window` and `device_requires_approval`: no pairing outside the window, no device without approval.
- `dispatch_requires_device` and `revoke_terminates`: only approved devices reach an RPC, and revocation removes them at once.
- `live_switch_atomic` and `gc_spares_live`: generations switch atomically, and cleanup spares both live ones.

`read` and `operate`, Tailscale, invites, and the cryptography are outside the model. [Publishing and Lean](./publishing-and-lean.md) explains how the model is tied to the code.

## Offline copies on a device

- Only `read` methods are cached, in IndexedDB, and never `publish.status`. The cache is kept apart per host fingerprint, and a Tailscale login apart from a pairing.
- Nothing is cached under `/t/`.
- A downgrade to `read` drops the host's files (`asset.*` by path) from the cache and the screen. Revocation drops everything.
- On reconnect, everything is read again.
- A `notes.save` whose answer was lost counts as saved if the host has exactly that text. No other write is retried on its own.
