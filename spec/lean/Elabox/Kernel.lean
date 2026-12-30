import Lean.Data.Json

/-!
# elabox client transition kernel

`step : State → Event → State × List Effect` is the single pure transition function that owns every
client-side decision of one binding `(base_url, user/team scope, entity type, entity)`:

* Publish of an approved, slot-bound HTML template (3-way expectation, permissions before any upload,
  SHA-256 bound uploads, sequential draft-step creation and desired-state step goals),
* the Outbox (one in-flight Publish op per job, checkpoints, crash/lost-response recovery),
* standalone desired-state `Steps` sync on top of eLabFTW 6.0.9's non-idempotent `finish` toggle and
  step creation (a toggle is pinned to the Step id AND the body the human saw).

`Reachable` (in `Theorems.lean`) is the set of states `step` can reach from `State.init`; the
proofs assume the runtime faithfully persists and restores those states.

`step` = `handle` (apply the observed event) followed by `drive` (decide the next Outbox effect).
Remote writes are emitted in `drive` (Publish ops), `onStepObserved` (standalone toggle), and
`onStepAddObserved` (standalone step creation). The TypeScript twin lives in
`apps/server/src/kernel.ts`; `lake exe oracle` runs this file for the differential test.
-/

namespace Elabox
open Lean

structure Slot where
  slotId : Nat
  relPath : String
  realName : String
  sha256 : String
deriving Repr, DecidableEq, ToJson, FromJson

inductive Dest where
  | existing (entityId : Nat)
  | createNew
deriving Repr, DecidableEq, ToJson, FromJson

/-- eLabFTW 6.0.9 permission fields exactly as PATCHed and as returned by GET: a base level
(10 owner … 50 everyone) plus canonical `{"teams":[…],"users":[…],"teamgroups":[…]}` JSON. -/
structure Perms where
  canread_base : Nat
  canread : String
  canwrite_base : Nat
  canwrite : String
deriving Repr, DecidableEq, ToJson, FromJson

structure DraftStep where
  ordinal : Nat
  body : String
  finished : Bool
deriving Repr, DecidableEq, ToJson, FromJson

structure StepGoal where
  ordinal : Nat
  stepId : Nat
  body : String
  finished : Bool
deriving Repr, DecidableEq, ToJson, FromJson

/-- The managed scalar fields of the body PATCH. `none` means "not declared in the note": the field is
left out of the PATCH (never sent as `null`, which would clear the remote value). -/
structure PublishFields where
  title : String
  category : Option Nat
  status : Option Nat
deriving Repr, DecidableEq, ToJson, FromJson

/-- The snapshot a human approved in the Publish review. Never changes while its job runs. -/
structure Approval where
  approvalId : Nat
  template : String
  slots : List Slot
  dest : Dest
  fields : PublishFields
  tags : List String
  links : List String
  /-- local draft steps to create (preserving ordinal and desired finished state) -/
  steps : List DraftStep
  /-- desired-state overrides for previously created steps -/
  stepGoals : List StepGoal
  /-- only present when the note declares permissions -/
  perms : Option Perms
  /-- fingerprint of the live remote the reviewer compared against (none for `createNew`) -/
  remoteFp : Option String
deriving Repr, DecidableEq, ToJson, FromJson

structure Upload where
  uploadId : Nat
  realName : String
  longName : String
  storage : Nat
  sha256 : String
deriving Repr, DecidableEq, ToJson, FromJson

/-- A durable upload or SHA-256 reuse result bound to one template slot. -/
structure Binding where
  slotId : Nat
  uploadId : Nat
  longName : String
  storage : Nat
  sha256 : String
deriving Repr, DecidableEq, ToJson, FromJson

structure RemoteStep where
  stepId : Nat
  body : String
  finished : Bool
  hasDeadline : Bool
deriving Repr, DecidableEq, ToJson, FromJson

/-- What one `GET /{entity}/{id}` told us. `pristine` reports null body and metadata, no uploads
and no Steps. It cannot distinguish changes to configurable defaults such as the title. -/
structure Remote where
  locked : Bool
  fp : String
  uploads : List Upload
  steps : List RemoteStep
  pristine : Bool
deriving Repr, DecidableEq, ToJson, FromJson

inductive Op where
  | create
  | perms
  | upload (slotId : Nat)
  | tag (i : Nat)
  | link (i : Nat)
  | step (i : Nat)
  | finishStep (stepId : Nat) (body : String) (desired : Bool)
  | verifyStep (stepId : Nat) (body : String) (desired : Bool)
  | patch
deriving Repr, DecidableEq, ToJson, FromJson

inductive Phase where
  | running
  | blockedLocked
  | readFailed
  | conflict
  | needsReconciliation
deriving Repr, DecidableEq, ToJson, FromJson

structure Job where
  approval : Approval
  entityId : Option Nat
  pending : List Op
  bound : List Binding
  /-- sent (checkpointed before the request) but its response is not yet recorded -/
  inflight : Option Op
  expectFp : Option String
  /-- an idempotent PATCH was interrupted once: the next observation decides resend vs reconciliation,
  and a second interruption of that resend halts (`second_patch_interrupt_halts`) -/
  recovering : Bool
  phase : Phase
deriving Repr, DecidableEq, ToJson, FromJson

inductive StepPhase where
  | checking
  | toggling
  | creating
  | verifying
  | confirmed
  | readFailed
  | blockedLocked
  | needsReconciliation
deriving Repr, DecidableEq, ToJson, FromJson

/-- A standalone desired-state toggle of one published Step, pinned to the body the human saw. -/
structure StepSync where
  stepId : Nat
  body : String
  desired : Bool
  phase : StepPhase
deriving Repr, DecidableEq, ToJson, FromJson

structure StepCreate where
  reqId : Nat
  body : String
  phase : StepPhase
deriving Repr, DecidableEq, ToJson, FromJson

structure State where
  entityId : Option Nat
  base : Option String
  remote : Option Remote
  fresh : Bool
  awaitingGet : Bool
  job : Option Job
  steps : List StepSync
  stepCreates : List StepCreate
  localChanged : Bool
deriving Repr, DecidableEq, ToJson, FromJson

inductive Event where
  | approve (a : Approval)
  | cancel
  | retry
  | adopt (entityId : Nat) (fp : String)
  | tick
  | observed (entityId : Nat) (remote : Remote)
  | created (entityId : Nat)
  | permsPatched (fp : String)
  | uploaded (slotId : Nat) (upload : Upload)
  | draftStepCreated (i : Nat) (stepId : Nat)
  | jobStepToggled (stepId : Nat) (finished : Bool)
  | posted
  | patched (fp : String)
  | failed
  | interrupted
  | localEdit (relPath : String) (sha256 : String)
  | stepDesire (stepId : Nat) (body : String) (finished : Bool)
  | stepObserved (stepId : Nat) (body : String) (finished : Bool) (hasDeadline : Bool) (locked : Bool)
  | stepToggled (stepId : Nat) (body : String) (finished : Bool)
  | stepReadFailed (stepId : Nat)
  | stepAdd (reqId : Nat) (body : String)
  | stepAddObserved (reqId : Nat) (locked : Bool)
  | stepCreated (reqId : Nat)
  | stepAddFailed (reqId : Nat)
deriving Repr, DecidableEq, ToJson, FromJson

inductive Effect where
  | getEntity (entityId : Nat)
  | createEntity (approvalId : Nat)
  | patchPerms (approvalId : Nat) (entityId : Nat) (perms : Perms)
  | uploadFile (approvalId : Nat) (entityId : Nat) (slot : Slot)
  | addTag (approvalId : Nat) (entityId : Nat) (tag : String)
  | addLink (approvalId : Nat) (entityId : Nat) (link : String)
  | addStep (approvalId : Nat) (entityId : Nat) (i : Nat) (step : DraftStep)
  | finishJobStep (approvalId : Nat) (entityId : Nat) (stepId : Nat)
  | patchEntity (approvalId : Nat) (entityId : Nat) (template : String) (bindings : List Binding)
      (fields : PublishFields)
  | getStep (entityId : Nat) (stepId : Nat)
  | toggleStep (entityId : Nat) (stepId : Nat)
  | checkStepAdd (entityId : Nat) (reqId : Nat)
  | createStep (reqId : Nat) (entityId : Nat) (body : String)
deriving Repr, DecidableEq, ToJson, FromJson

def State.init : State :=
  { entityId := none, base := none, remote := none, fresh := false, awaitingGet := false,
    job := none, steps := [], stepCreates := [], localChanged := false }

/-! ## Classification -/

/-- Writes that belong to a Publish approval. -/
def Effect.approvalId? : Effect → Option Nat
  | .createEntity a | .patchPerms a .. | .uploadFile a .. | .addTag a .. | .addLink a .. | .addStep a ..
  | .finishJobStep a .. | .patchEntity a .. => some a
  | _ => none

/-- Every effect that mutates the remote eLabFTW server. -/
def Effect.isWrite : Effect → Bool
  | .toggleStep .. | .createStep .. => true
  | e => e.approvalId?.isSome

/-- Ops whose interruption halts immediately in `NeedsReconciliation` without GET verification. -/
def Op.haltsOnInterrupt : Op → Bool
  | .patch | .finishStep .. => false
  | _ => true

def Op.isVerifyStep : Op → Bool
  | .verifyStep .. => true
  | _ => false

def lockedObs (s : State) : Bool :=
  match s.remote with
  | some r => r.locked
  | none => false

def unlockedObs (s : State) : Bool :=
  match s.remote with
  | some r => !r.locked
  | none => false

/-! ## Publish planning -/

/-- Permissions go first (right after `create`), so no attachment is ever exposed under default
permissions (`upload_only_after_perms`). -/
def plan (a : Approval) : List Op :=
  (match a.dest with | .createNew => [Op.create] | .existing _ => []) ++
  (match a.perms with | some _ => [Op.perms] | none => []) ++
  a.slots.map (fun sl => Op.upload sl.slotId) ++
  (List.range a.tags.length).map Op.tag ++
  (List.range a.links.length).map Op.link ++
  (List.range a.steps.length).map Op.step ++
  a.stepGoals.map (fun g => Op.finishStep g.stepId g.body g.finished) ++
  [Op.patch]

/-- An existing entity is only re-published against the 3-way base this binding recorded (the last
acknowledged PATCH or an explicit `adopt`): the reviewed fingerprint must equal it
(`approve_existing_matches_base`). -/
def approvalValid (s : State) (a : Approval) : Bool :=
  s.job.isNone &&
  (a.slots.map (·.slotId)).eraseDups.length == a.slots.length &&
  match a.dest with
  | .createNew => s.entityId.isNone && a.remoteFp.isNone && a.stepGoals.isEmpty
  | .existing e => s.entityId == some e && a.remoteFp.isSome && s.base == a.remoteFp

def destId : Dest → Option Nat
  | .existing e => some e
  | .createNew => none

/-- A bound upload is still present on the latest entity observation with identical coordinates and hash. -/
def uploadLive (uploads : List Upload) (b : Binding) : Bool :=
  uploads.any fun u =>
    u.uploadId == b.uploadId && u.sha256 == b.sha256 && u.longName == b.longName && u.storage == b.storage

/-- Bind every approved slot to a durable result that matches its SHA-256 and is live on the remote entity. -/
def bindAll (bound : List Binding) (uploads : List Upload) : List Slot → Option (List Binding)
  | [] => some []
  | sl :: rest =>
    match bound.find? (fun b => b.slotId == sl.slotId && b.sha256 == sl.sha256 && uploadLive uploads b),
          bindAll bound uploads rest with
    | some b, some bs => some (b :: bs)
    | _, _ => none

def reuseOf (j : Job) (r : Remote) : Op → Option Binding
  | .upload sid =>
    match j.approval.slots.find? (fun sl => sl.slotId == sid) with
    | some sl =>
      match r.uploads.find? (fun u => u.sha256 == sl.sha256) with
      | some u => some { slotId := sid, uploadId := u.uploadId, longName := u.longName,
                         storage := u.storage, sha256 := u.sha256 }
      | none => none
    | none => none
  | _ => none

/-- The step (same id AND same body, so an upstream body edit never counts) is already in the desired state. -/
def stepAlreadyAt (steps : List RemoteStep) : Op → Bool
  | .finishStep sid body desired | .verifyStep sid body desired =>
    steps.any fun st => st.stepId == sid && st.body == body && st.finished == desired
  | _ => false

def dropHeadSteps (steps : List RemoteStep) : List Op → List Op
  | op :: rest =>
    if stepAlreadyAt steps op then dropHeadSteps steps rest
    else op :: rest
  | [] => []

/-- Pending uploads whose bytes already exist are reused; step goals are evaluated only at the queue head. -/
def reuse (j : Job) (r : Remote) : Job :=
  let p1 := j.pending.filter (fun op => (reuseOf j r op).isNone)
  let p2 := dropHeadSteps r.steps p1
  let j1 := { j with pending := p2, bound := j.bound ++ j.pending.filterMap (reuseOf j r) }
  match p2 with
  | .verifyStep .. :: _ => { j1 with phase := .needsReconciliation }
  | _ => j1

def opEffect (j : Job) (e : Nat) (uploads : List Upload) (steps : List RemoteStep) : Op → Option Effect
  | .create | .verifyStep .. => none
  | .perms => j.approval.perms.map (Effect.patchPerms j.approval.approvalId e)
  | .upload sid => (j.approval.slots.find? (fun sl => sl.slotId == sid)).map
      (Effect.uploadFile j.approval.approvalId e)
  | .tag i => j.approval.tags[i]?.map (Effect.addTag j.approval.approvalId e)
  | .link i => j.approval.links[i]?.map (Effect.addLink j.approval.approvalId e)
  | .step i => j.approval.steps[i]?.map (Effect.addStep j.approval.approvalId e i)
  | .finishStep sid body desired =>
    match steps.find? (fun st => st.stepId == sid) with
    | some st =>
      if st.body == body && !st.hasDeadline && st.finished != desired then
        some (Effect.finishJobStep j.approval.approvalId e sid)
      else none
    | none => none
  | .patch => (bindAll j.bound uploads j.approval.slots).map fun bs =>
      Effect.patchEntity j.approval.approvalId e j.approval.template bs j.approval.fields

/-- A write against an existing entity needs a fresh, unlocked observation matching `expectFp`: the
human-reviewed fingerprint (existing entity) or the first post-create observation (new entity, only if
still `pristine`: `expectFp_set_only_by_pristine_or_perms`), moved only by the job's own permission
PATCH (`expectFp_moves_only_on_perms`). -/
def writeOk (s : State) (j : Job) : Bool :=
  match s.remote with
  | some r => s.fresh && !r.locked && j.expectFp == some r.fp
  | none => false

def remoteUploads (s : State) : List Upload :=
  match s.remote with
  | some r => r.uploads
  | none => []

def remoteSteps (s : State) : List RemoteStep :=
  match s.remote with
  | some r => r.steps
  | none => []

/-! ## Outbox scheduler -/

/-- A running job with nothing in flight always emits an effect, waits on its own `GET`, or halts
(`drive_progress`): every state the scheduler cannot act on leaves `running`. -/
def drive (s : State) : State × List Effect :=
  match s.job with
  | none => (s, [])
  | some j =>
    if j.phase ≠ .running then (s, []) else
    if j.inflight.isSome then (s, []) else
    match j.pending, j.entityId with
    | .create :: rest, none =>
      if lockedObs s then ({ s with job := some { j with phase := .blockedLocked } }, [])
      else ({ s with job := some { j with pending := rest, inflight := some .create } },
            [.createEntity j.approval.approvalId])
    | op :: rest, some e =>
      if writeOk s j then
        match opEffect j e (remoteUploads s) (remoteSteps s) op with
        | some eff => ({ s with fresh := false, job := some { j with pending := rest, inflight := some op } }, [eff])
        | none => ({ s with job := some { j with phase := .needsReconciliation } }, [])
      else if s.fresh then
        ({ s with job := some { j with phase := if lockedObs s then .blockedLocked else .needsReconciliation } }, [])
      else if s.awaitingGet then (s, [])
      else ({ s with awaitingGet := true }, [.getEntity e])
    | _, _ => ({ s with job := some { j with phase := .needsReconciliation } }, [])

/-! ## Event handlers -/

def target (s : State) : Option Nat :=
  match s.job with
  | some j => j.entityId
  | none => s.entityId

def onObserved (s : State) (e : Nat) (r : Remote) : State :=
  if target s ≠ some e then s else
  match s.job with
  | none => { s with remote := some r, fresh := true, awaitingGet := false }
  | some j =>
    if j.inflight.isSome then { s with remote := some r, awaitingGet := false } else
    let s := { s with remote := some r, fresh := true, awaitingGet := false }
    if j.phase = .running ∨ j.phase = .blockedLocked ∨ j.phase = .readFailed then
      if r.locked then { s with job := some { j with phase := .blockedLocked } }
      else match j.expectFp with
        | some f =>
          if f = r.fp then { s with job := some (reuse { j with phase := .running } r) }
          else { s with job := some { j with phase := if j.recovering then .needsReconciliation else .conflict } }
        | none =>
          -- Check the first unlocked observation even after retry or restart.
          if r.pristine then { s with job := some (reuse { j with phase := .running, expectFp := some r.fp } r) }
          else { s with job := some { j with phase := .needsReconciliation } }
    else s

/-- Apply `f` to the running job whose in-flight op satisfies `p`. -/
def onResponse (s : State) (p : Op → Bool) (f : Job → State) : State :=
  match s.job with
  | some j =>
    match j.inflight with
    | some op => if j.phase = .running ∧ p op = true then f j else s
    | none => s
  | none => s

def onUploaded (s : State) (sid : Nat) (u : Upload) : State :=
  onResponse s (· == .upload sid) fun j =>
    match j.approval.slots.find? (fun sl => sl.slotId == sid) with
    | some sl =>
      if sl.sha256 = u.sha256 then
        { s with job := some { j with inflight := none, bound := j.bound ++
          [{ slotId := sid, uploadId := u.uploadId, longName := u.longName, storage := u.storage,
             sha256 := u.sha256 }] } }
      else { s with job := some { j with inflight := none, phase := .needsReconciliation } }
    | none => { s with job := some { j with inflight := none, phase := .needsReconciliation } }

def onDraftStepCreated (s : State) (i : Nat) (sid : Nat) : State :=
  onResponse s (· == .step i) fun j =>
    let extra := match j.approval.steps[i]? with
      | some st => if st.finished then [Op.finishStep sid st.body true] else []
      | none => []
    { s with job := some { j with inflight := none, pending := extra ++ j.pending } }

def onJobStepToggled (s : State) (sid : Nat) (f : Bool) : State :=
  match s.job with
  | some j =>
    match j.inflight with
    | some (.finishStep sid' _ desired) =>
      if j.phase = .running ∧ sid' = sid then
        if f = desired then { s with job := some { j with inflight := none } }
        else { s with job := some { j with inflight := none, phase := .needsReconciliation } }
      else s
    | _ => s
  | none => s

def isPost : Op → Bool
  | .tag _ | .link _ => true
  | _ => false

def recoverJob (j : Job) : Job :=
  match j.inflight with
  | none => j
  | some .patch =>
    if j.recovering then { j with inflight := none, phase := .needsReconciliation }
    else { j with inflight := none, pending := .patch :: j.pending, recovering := true }
  | some (.finishStep sid body desired) =>
    { j with inflight := none, pending := .verifyStep sid body desired :: j.pending }
  | some _ => { j with inflight := none, phase := .needsReconciliation }

def recoverStep (r : StepSync) : StepSync :=
  if r.phase = .toggling then { r with phase := .verifying } else r

def recoverCreate (c : StepCreate) : StepCreate :=
  if c.phase = .creating then { c with phase := .needsReconciliation }
  else if c.phase = .checking then { c with phase := .readFailed }
  else c

def stepGets (e : Nat) (rs : List StepSync) : List Effect :=
  rs.filterMap fun r =>
    if r.phase = .checking ∨ r.phase = .verifying then some (.getStep e r.stepId) else none

def onInterrupted (s : State) : State × List Effect :=
  let steps := s.steps.map recoverStep
  let creates := s.stepCreates.map recoverCreate
  ({ s with fresh := false, awaitingGet := false, job := s.job.map recoverJob, steps := steps,
            stepCreates := creates },
   match s.entityId with
   | some e => stepGets e steps
   | none => [])

def setStep (rs : List StepSync) (r : StepSync) : List StepSync :=
  r :: rs.filter (fun x => x.stepId != r.stepId)

def setCreate (cs : List StepCreate) (c : StepCreate) : List StepCreate :=
  c :: cs.filter (fun x => x.reqId != c.reqId)

def syncLock (s : State) (locked : Bool) : State :=
  { s with remote := s.remote.map fun rem => { rem with locked := locked } }

def onStepDesire (s : State) (sid : Nat) (body : String) (d : Bool) : State × List Effect :=
  match s.entityId with
  | none => (s, [])
  | some e =>
    let r' : StepSync := { stepId := sid, body := body, desired := d, phase := .checking }
    match s.steps.find? (fun r => r.stepId == sid) with
    | some r =>
      if r.phase = .toggling ∨ r.phase = .verifying then (s, [])
      else ({ s with steps := setStep s.steps r' }, [.getStep e sid])
    | none => ({ s with steps := setStep s.steps r' }, [.getStep e sid])

/-- A Step whose body differs from the one the human saw is another Step: never confirmed. -/
def settle (r : StepSync) (body : String) (f : Bool) : StepSync :=
  { r with phase := if r.body = body ∧ r.desired = f then .confirmed else .needsReconciliation }

def onStepObserved (s : State) (sid : Nat) (body : String) (f : Bool) (hasDeadline : Bool) (locked : Bool) :
    State × List Effect :=
  match s.entityId, s.steps.find? (fun r => r.stepId == sid) with
  | some e, some r =>
    let s := syncLock s locked
    if r.phase = .checking then
      if r.body ≠ body then ({ s with steps := setStep s.steps { r with phase := .needsReconciliation } }, [])
      else if r.desired = f then ({ s with steps := setStep s.steps { r with phase := .confirmed } }, [])
      else if locked then ({ s with steps := setStep s.steps { r with phase := .blockedLocked } }, [])
      else if hasDeadline then ({ s with steps := setStep s.steps { r with phase := .needsReconciliation } }, [])
      else ({ s with steps := setStep s.steps { r with phase := .toggling } }, [.toggleStep e sid])
    else if r.phase = .verifying then
      ({ s with steps := setStep s.steps (settle r body f) }, [])
    else (s, [])
  | _, _ => (s, [])

def onStepToggled (s : State) (sid : Nat) (body : String) (f : Bool) : State :=
  match s.steps.find? (fun r => r.stepId == sid) with
  | some r =>
    if r.phase = .toggling then
      { s with steps := setStep s.steps (settle r body f) }
    else s
  | none => s

def onStepReadFailed (s : State) (sid : Nat) : State :=
  match s.steps.find? (fun r => r.stepId == sid) with
  | some r =>
    if r.phase = .checking then { s with steps := setStep s.steps { r with phase := .readFailed } }
    else if r.phase = .verifying then { s with steps := setStep s.steps { r with phase := .needsReconciliation } }
    else s
  | none => s

def onStepAdd (s : State) (reqId : Nat) (body : String) : State × List Effect :=
  match s.entityId with
  | none => (s, [])
  | some e =>
    match s.stepCreates.find? (fun c => c.reqId == reqId) with
    | some c =>
      if c.phase = .creating ∨ c.phase = .checking then (s, [])
      else ({ s with stepCreates := setCreate s.stepCreates { reqId := reqId, body := body, phase := .checking } },
            [.checkStepAdd e reqId])
    | none =>
      ({ s with stepCreates := setCreate s.stepCreates { reqId := reqId, body := body, phase := .checking } },
       [.checkStepAdd e reqId])

def onStepAddObserved (s : State) (reqId : Nat) (locked : Bool) : State × List Effect :=
  match s.entityId, s.stepCreates.find? (fun c => c.reqId == reqId) with
  | some e, some c =>
    let s := syncLock s locked
    if c.phase = .checking then
      if locked then ({ s with stepCreates := setCreate s.stepCreates { c with phase := .blockedLocked } }, [])
      else ({ s with stepCreates := setCreate s.stepCreates { c with phase := .creating } },
            [.createStep reqId e c.body])
    else (s, [])
  | _, _ => (s, [])

def onStepCreated (s : State) (reqId : Nat) : State :=
  match s.stepCreates.find? (fun c => c.reqId == reqId) with
  | some c =>
    if c.phase = .creating then { s with stepCreates := setCreate s.stepCreates { c with phase := .confirmed } }
    else s
  | none => s

def onStepAddFailed (s : State) (reqId : Nat) : State :=
  match s.stepCreates.find? (fun c => c.reqId == reqId) with
  | some c =>
    if c.phase = .checking then { s with stepCreates := setCreate s.stepCreates { c with phase := .readFailed } }
    else if c.phase = .creating then { s with stepCreates := setCreate s.stepCreates { c with phase := .needsReconciliation } }
    else s
  | none => s

def handle (s : State) : Event → State × List Effect
  | .approve a =>
    if approvalValid s a then
      ({ s with fresh := false, awaitingGet := false, localChanged := false,
                job := some { approval := a, entityId := destId a.dest, pending := plan a, bound := [],
                              inflight := none, expectFp := a.remoteFp, recovering := false,
                              phase := .running } }, [])
    else (s, [])
  | .cancel =>
    match s.job with
    | some j => if j.inflight.isNone then ({ s with job := none }, []) else (s, [])
    | none => (s, [])
  | .retry =>
    match s.job with
    | some j =>
      if j.inflight.isNone ∧ (j.phase = .readFailed ∨ j.phase = .blockedLocked) then
        ({ s with fresh := false, awaitingGet := false, job := some { j with phase := .running } }, [])
      else (s, [])
    | none => (s, [])
  | .adopt e fp =>
    match s.job with
    | some j => if j.phase ≠ .running then ({ s with job := none, entityId := some e, base := some fp, fresh := false }, [])
                else (s, [])
    | none => ({ s with entityId := some e, base := some fp, fresh := false }, [])
  | .tick => (s, [])
  | .observed e r => (onObserved s e r, [])
  | .created e =>
    (onResponse s (· == .create) fun j =>
      { s with entityId := some e, fresh := false, job := some { j with entityId := some e, inflight := none } }, [])
  | .permsPatched fp =>
    (onResponse s (· == .perms) fun j => { s with job := some { j with inflight := none, expectFp := some fp } }, [])
  | .uploaded sid u => (onUploaded s sid u, [])
  | .draftStepCreated i sid => (onDraftStepCreated s i sid, [])
  | .jobStepToggled sid f => (onJobStepToggled s sid f, [])
  | .posted => (onResponse s isPost fun j => { s with job := some { j with inflight := none } }, [])
  | .patched fp =>
    (onResponse s (· == .patch) fun j =>
      { s with job := none, base := some fp, entityId := j.entityId, fresh := false }, [])
  | .failed =>
    match s.job with
    | some j =>
      match j.inflight with
      | some _ => ({ s with awaitingGet := false, job := some { j with inflight := none, phase := .needsReconciliation } }, [])
      | none =>
        let j' := if j.phase = .running then { j with phase := .readFailed } else j
        ({ s with awaitingGet := false, job := some j' }, [])
    | none => ({ s with awaitingGet := false }, [])
  | .interrupted => onInterrupted s
  | .localEdit _ _ => ({ s with localChanged := true }, [])
  | .stepDesire sid b d => onStepDesire s sid b d
  | .stepObserved sid b f dl lk => onStepObserved s sid b f dl lk
  | .stepToggled sid b f => (onStepToggled s sid b f, [])
  | .stepReadFailed sid => (onStepReadFailed s sid, [])
  | .stepAdd reqId body => onStepAdd s reqId body
  | .stepAddObserved reqId lk => onStepAddObserved s reqId lk
  | .stepCreated reqId => (onStepCreated s reqId, [])
  | .stepAddFailed reqId => (onStepAddFailed s reqId, [])

def step (s : State) (ev : Event) : State × List Effect :=
  let (s1, e1) := handle s ev
  let (s2, e2) := drive s1
  (s2, e1 ++ e2)

end Elabox
