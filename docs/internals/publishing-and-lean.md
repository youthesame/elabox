# Publishing and Lean

eLabFTW has no atomic compare-and-swap and no idempotent create. Publishing therefore has to survive crashes, lost responses, and concurrent edits without overwriting anyone's work. The decisions are a pure state machine, proved in Lean 4 and mirrored in TypeScript.

## From review to eLabFTW

1. **`publish.review`** compiles the note, compares it with the base and the live entity, and returns a content-addressed review. Its id covers `sourceSha256`, the attachment hashes, and the local Steps.
2. **A human approves it** in the app.
3. **`publish.approve`** verifies all three parts again under the note's save lock and a SQLite transaction, then commits a job to the Outbox.
4. **The Outbox** performs the job's effects one at a time and records each result in `state.sqlite`.

### One approval, one job

The client names each approval with an `approvalId`. Sending the same id again returns the same job. `publish.status` and `publish.resolve` with that id speak only of that job (`published`, `cancelled`, or `failed`), never of the note merely being idle.

### Conflicts

An existing entity is written only when the reviewed fingerprint equals the recorded base. If the entity has changed since, the job stops in a conflict and emits nothing. The user then loads the remote version, or explicitly adopts it as the new base and reviews again.

### Lost responses

A lost response to a non-idempotent request ends in `NeedsReconciliation`. The kernel never blindly retries:

- a `POST` that creates an entity,
- an upload,
- a Step `{"action":"finish"}`, which is a toggle: a second one flips the state back, and it also clears `deadline`.

An interrupted body `PATCH` is sent again at most once. A second interruption halts (`second_patch_interrupt_halts`). A job is never left stalled without a visible state.

### Locks and permissions

eLabFTW lets the owner `PATCH` a locked entity, so elabox itself refuses to write when it observes `locked: 1`.

Undeclared permissions are never sent. Declared ones are sent as `canread_base`/`canread` JSON right after the create and before any upload, so a file is never briefly visible to the wrong people. The accepted shape is strict; anything else blocks the review:

```yaml
permissions:
  canread: { base: 10, users: [2] } # base 10…50, optional teams, users, teamgroups
  canwrite: { base: 10 }
```

## Body and attachment slots

Bodies are always published as HTML with `content_type: 1`. `packages/notemd` compiles each local file to a placeholder, `elabox-slot:<n>`. After the uploads finish, the kernel binds each slot to the upload with the approved content and only then sends the body. Files under `attachments:` get a slot without appearing in the text.

The body `PATCH` is an explicit projection of typed fields: `title`, and optionally `category` and `status`. An undeclared category or status is omitted, never sent as `null`. Tags and links are only added, never removed.

## The Lean kernels

| File                                  | Contents                                                                                           |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `spec/lean/Elabox/Kernel.lean`        | The publish and Step state machine                                                                 |
| `spec/lean/Elabox/Theorems.lean`      | Its theorems                                                                                       |
| `spec/lean/Elabox/Relay.lean`         | Relay gate, pairing, devices, and the interface cache; see [Remote security](./remote-security.md) |
| `spec/lean/Elabox/RelayTheorems.lean` | Its theorems                                                                                       |
| `spec/lean/CheckAxioms.lean`          | The axiom check                                                                                    |
| `spec/lean/Oracle.lean`               | The kernels as an executable, for the tests                                                        |

`CheckAxioms.lean` covers all 926 theorems in the `Elabox` namespace, including those Lean generates. The build fails if any of them depends on more than `propext`, `Classical.choice`, and `Quot.sound`. That rules out `sorry`, `native_decide`, and custom axioms.

### From proof to running code

The proofs are about the Lean model, not the TypeScript. `kernel.diff.test.ts` and `relay.diff.test.ts` connect the two: `fast-check` generates random traces of crashes and conflicts, and the TypeScript twin and `lake exe oracle` must agree on the state and the exact effects after every event. This is strong evidence, not a proof.

Change a kernel in Lean first, then its twin in `apps/server/src/kernel.ts` or `packages/protocol/src/relay.ts`.

## What is proved

### Publishing

- **Only over the recorded base** (`approve_existing_matches_base`): an existing entity is approved only when the reviewed fingerprint equals the kernel's base. The base is the last acknowledged body `PATCH` or an explicit `adopt`.
- **The first observation must be pristine** (`expectFp_set_only_by_pristine_or_perms`, `populated_first_observation_halts`): after a create, the first successful `GET` becomes the expectation only if the entity is still empty. Anything else halts before another write. This also holds after failed reads, retries on a lock, and restarts.
- **Permissions before uploads** (`upload_only_after_perms`).
- **Reachable invariants** (`reachable_inv`): in every state reachable from `State.init`, permissions precede uploads, approved slot ids are unique, and a job on an existing entity carries a reviewed expectation.
- **A running job's approval never changes** (`approval_stable`).

### Steps

Checking a published Step is pinned to the text the user saw. The app sends the displayed body; the CLI's standalone mode uses the body read when the command ran. Linked Steps are matched by id and body.

- `toggle_only_after_checked_mismatch`: a `GET` with another body prevents the toggle.
- `step_confirm_requires_matching_body`: a `PATCH` response with another body prevents confirmation. The toggle may already have happened by then.

A response with the wrong id forces a fresh read.

## What it assumes

These facts about eLabFTW are outside the proofs. `packages/testkit/src/contract.ts` checks payload shapes against the real `6.0.9` server and the fake.

- **An empty create is pristine.** `POST /{entity}` with `{}` creates `body: null`, `metadata: null`, no uploads, and no Steps. The first test of the contract suite asserts this.
- **Responses are complete.** The detail `GET` and `PATCH` responses embed `steps` and `uploads`, and `fingerprint` covers every field the body `PATCH` overwrites.

### Known gaps

- Title, category, status, and permissions of a fresh entity depend on team and user settings. If a colleague edits only those between the create and the first `GET`, the edit goes unnoticed and is overwritten.
- A Step can change between the last check and the toggle, because eLabFTW has no atomic compare-and-swap.
- An edit that was reverted to the same text cannot be told apart from no edit.

### Enforced only at runtime

These rules are tested, not modelled in Lean:

- The review blocks a linked Step goal that would toggle a Step with a `deadline`. The kernel's halt is the backstop.
- Local Step rows are cleared only when the final `PATCH` response itself carries the Steps that confirm them.
- Subscribers to `publish.changed` are isolated from the Outbox. One that throws never fails a committed approval or stalls a job.
