import Elabox.Kernel

/-! # Universal safety theorems for `step` (no `sorry`, no axioms beyond Lean's core). -/

namespace Elabox

/-! ## Helper lemmas -/

theorem writeOk_spec {s : State} {j : Job} (h : writeOk s j = true) :
    ∃ r, s.remote = some r ∧ s.fresh = true ∧ r.locked = false ∧ j.expectFp = some r.fp := by
  unfold writeOk at h
  split at h <;> simp_all

theorem writeOk_unlocked {s : State} {j : Job} (h : writeOk s j = true) : lockedObs s = false := by
  obtain ⟨r, hr, -, hl, -⟩ := writeOk_spec h
  simp [lockedObs, hr, hl]

theorem drive_remote (s : State) : (drive s).1.remote = s.remote := by
  unfold drive
  repeat' split
  all_goals simp_all

theorem drive_write (s : State) (e : Effect) (h : e ∈ (drive s).2) (hw : e.isWrite = true) :
    lockedObs s = false := by
  unfold drive at h
  repeat' split at h
  all_goals simp_all [Effect.isWrite, Effect.approvalId?]
  all_goals exact writeOk_unlocked (by assumption)

theorem stepGets_get {e : Nat} {rs : List StepSync} {x : Effect} (h : x ∈ stepGets e rs) :
    ∃ sid, x = .getStep e sid := by
  unfold stepGets at h
  simp only [List.mem_filterMap] at h
  obtain ⟨r, -, hr⟩ := h
  split at hr
  · exact ⟨_, (Option.some.inj hr).symm⟩
  · simp at hr

theorem handle_write (s : State) (ev : Event) (e : Effect) (h : e ∈ (handle s ev).2)
    (hw : e.isWrite = true) :
    lockedObs (handle s ev).1 = false := by
  cases ev with
  | interrupted =>
    simp only [handle, onInterrupted] at h
    split at h
    · obtain ⟨sid, rfl⟩ := stepGets_get h; simp [Effect.isWrite, Effect.approvalId?] at hw
    · simp at h
  | stepObserved sid f dl lk =>
    simp only [handle, onStepObserved, syncLock] at h ⊢
    repeat' split at h
    all_goals simp_all [Effect.isWrite, Effect.approvalId?, lockedObs]
    cases s.remote <;> simp
  | stepAddObserved reqId lk =>
    simp only [handle, onStepAddObserved, syncLock] at h ⊢
    repeat' split at h
    all_goals simp_all [Effect.isWrite, Effect.approvalId?, lockedObs]
    cases s.remote <;> simp
  | _ =>
    simp only [handle, onStepDesire, onStepReadFailed, onStepAdd, onStepCreated, onStepAddFailed] at h
    repeat' split at h
    all_goals simp_all [Effect.isWrite, Effect.approvalId?]

theorem step_eq (s : State) (ev : Event) :
    step s ev = ((drive (handle s ev).1).1, (handle s ev).2 ++ (drive (handle s ev).1).2) := rfl

theorem lockedObs_congr {a b : State} (h : a.remote = b.remote) : lockedObs a = lockedObs b := by
  simp [lockedObs, h]

theorem handle_no_publish (s : State) (ev : Event) (e : Effect) (h : e ∈ (handle s ev).2) :
    e.approvalId? = none := by
  cases ev with
  | interrupted =>
    simp only [handle, onInterrupted] at h
    split at h
    · obtain ⟨sid, rfl⟩ := stepGets_get h; rfl
    · simp at h
  | _ =>
    simp only [handle, onStepDesire, onStepObserved, onStepReadFailed, onStepAdd, onStepAddObserved,
      onStepCreated, onStepAddFailed] at h
    repeat' split at h
    all_goals simp_all [Effect.approvalId?]

theorem opEffect_spec {j : Job} {e : Nat} {ups : List Upload} {sts : List RemoteStep}
    {op : Op} {eff : Effect} (h : opEffect j e ups sts op = some eff) :
    eff.approvalId? = some j.approval.approvalId := by
  cases op with
  | finishStep sid body desired =>
    simp only [opEffect] at h
    repeat' split at h
    all_goals simp at h
    subst h; rfl
  | _ =>
    simp only [opEffect, Option.map_eq_some_iff] at h
    all_goals (try simp at h)
    all_goals (obtain ⟨_, -, rfl⟩ := h; try rfl)

/-- Every outcome of the Outbox scheduler. -/
theorem drive_cases (s : State) :
    drive s = (s, []) ∨
    (∃ e, drive s = ({ s with awaitingGet := true }, [.getEntity e])) ∨
    (∃ j p, s.job = some j ∧ j.phase = .running ∧ p ≠ .running ∧
      drive s = ({ s with job := some { j with phase := p } }, [])) ∨
    (∃ j rest, s.job = some j ∧ j.phase = .running ∧ lockedObs s = false ∧
      drive s = ({ s with job := some { j with pending := rest, inflight := some .create } },
                 [.createEntity j.approval.approvalId])) ∨
    (∃ j op rest e r eff, s.job = some j ∧ j.phase = .running ∧ j.entityId = some e ∧
      s.remote = some r ∧ writeOk s j = true ∧ opEffect j e r.uploads r.steps op = some eff ∧
      drive s = ({ s with fresh := false, job := some { j with pending := rest, inflight := some op } }, [eff])) := by
  unfold drive
  repeat' split
  all_goals simp_all
  · rename_i hw ho
    obtain ⟨r, hr, _⟩ := writeOk_spec hw
    right; right; refine ⟨_, _, r, hr, ?_, rfl, rfl⟩
    simpa [remoteUploads, remoteSteps, hr] using ho

/-- **No silent stall.** A running job with nothing in flight never idles: `drive` emits an effect,
is waiting on its own already-emitted `getEntity`, or moves the job out of `running`. -/
theorem drive_progress (s : State) (j : Job) (hj : s.job = some j) (hp : j.phase = .running)
    (hi : j.inflight = none) :
    (drive s).2 ≠ [] ∨ (drive s).1.awaitingGet = true ∨
      ∃ j', (drive s).1.job = some j' ∧ j'.phase ≠ .running := by
  unfold drive
  simp only [hj, hp, hi, ne_eq, not_true_eq_false, ↓reduceIte, Option.isSome_none, Bool.false_eq_true]
  repeat' split
  all_goals simp_all

theorem drive_steps (s : State) : (drive s).1.steps = s.steps := by
  unfold drive; repeat' split
  all_goals simp_all

theorem drive_stepCreates (s : State) : (drive s).1.stepCreates = s.stepCreates := by
  unfold drive; repeat' split
  all_goals simp_all

theorem drive_no_toggle (s : State) (x : Effect) (h : x ∈ (drive s).2) :
    (∀ e sid, x ≠ .toggleStep e sid) ∧ (∀ r e b, x ≠ .createStep r e b) := by
  rcases drive_cases s with h' | ⟨_, h'⟩ | ⟨_, _, _, _, _, h'⟩ | ⟨_, _, _, _, _, h'⟩ |
      ⟨j, op, _, _, r, _, _, _, _, _, _, ho, h'⟩
  · rw [h'] at h; simp at h
  · rw [h'] at h; simp at h; subst h; simp
  · rw [h'] at h; simp at h
  · rw [h'] at h; simp at h; subst h; simp
  · rw [h'] at h; simp at h; subst h
    cases op with
    | finishStep sid body desired =>
      simp only [opEffect] at ho
      repeat' split at ho
      all_goals simp at ho
      subst ho; simp
    | _ =>
      simp only [opEffect, Option.map_eq_some_iff] at ho
      all_goals (try simp at ho)
      all_goals (obtain ⟨_, -, rfl⟩ := ho; try simp)

theorem bindAll_spec (bound : List Binding) (uploads : List Upload) :
    ∀ (slots : List Slot) (bs : List Binding),
    bindAll bound uploads slots = some bs →
    bs.map (·.slotId) = slots.map (·.slotId) ∧
    ∀ b ∈ bs, b ∈ bound ∧ uploadLive uploads b = true ∧
      ∃ sl ∈ slots, sl.slotId = b.slotId ∧ sl.sha256 = b.sha256
  | [], bs, h => by simp [bindAll] at h; subst h; simp
  | sl :: rest, bs, h => by
    cases hb : bound.find? (fun b => b.slotId == sl.slotId && b.sha256 == sl.sha256 && uploadLive uploads b) with
    | none => simp [bindAll, hb] at h
    | some b =>
      cases hr : bindAll bound uploads rest with
      | none => simp [bindAll, hb, hr] at h
      | some bs' =>
        simp [bindAll, hb, hr] at h
        subst h
        obtain ⟨ih1, ih2⟩ := bindAll_spec bound uploads rest bs' hr
        have hp := List.find?_some hb
        have hm := List.mem_of_find?_eq_some hb
        simp only [Bool.and_eq_true, beq_iff_eq] at hp
        refine ⟨by simp [ih1, hp.1.1], ?_⟩
        intro x hx
        simp only [List.mem_cons] at hx
        rcases hx with rfl | hx
        · exact ⟨hm, hp.2, sl, by simp, hp.1.1.symm, hp.1.2.symm⟩
        · obtain ⟨hxm, hlive, sl', hsl', h1, h2⟩ := ih2 x hx
          exact ⟨hxm, hlive, sl', by simp [hsl'], h1, h2⟩

theorem opEffect_patch {j : Job} {x : Nat} {ups : List Upload} {sts : List RemoteStep} {op : Op}
    {a e : Nat} {tpl : String} {f : PublishFields} {bs : List Binding}
    (h : opEffect j x ups sts op = some (.patchEntity a e tpl bs f)) :
    tpl = j.approval.template ∧ f = j.approval.fields ∧
    bindAll j.bound ups j.approval.slots = some bs := by
  cases op with
  | finishStep _ _ _ =>
    simp only [opEffect] at h
    repeat' split at h
    all_goals simp_all
  | _ =>
    simp only [opEffect, Option.map_eq_some_iff] at h
    all_goals (try simp at h)
    all_goals obtain ⟨_, h1, h2⟩ := h
    all_goals simp_all

/-! ## Main theorems -/

/-- **Lock guard.** If the state after `step` records the entity as locked (`lockedObs`, i.e. the
latest entity/step observation said `locked: 1`), that step emitted no remote write at all — Publish
ops, job step finishes, standalone Steps toggles and Step creation alike. -/
theorem lock_guard (s : State) (ev : Event) (hl : lockedObs (step s ev).1 = true) :
    ∀ e ∈ (step s ev).2, e.isWrite = false := by
  rw [step_eq] at hl ⊢
  have hr : lockedObs (drive (handle s ev).1).1 = lockedObs (handle s ev).1 :=
    lockedObs_congr (drive_remote _)
  intro e he
  cases hw : e.isWrite
  · rfl
  · rcases List.mem_append.mp he with h1 | h2
    · rw [hr, handle_write s ev e h1 hw] at hl
      cases hl
    · rw [hr, drive_write _ e h2 hw] at hl
      cases hl

/-- **Approval guard.** Every Publish write (including job step finishes) belongs to the currently
running approved job and is checkpointed as that job's single in-flight op. -/
theorem publish_write_requires_approval (s : State) (ev : Event) (e : Effect) (a : Nat)
    (he : e ∈ (step s ev).2) (ha : e.approvalId? = some a) :
    ∃ j, (step s ev).1.job = some j ∧ j.approval.approvalId = a ∧ j.phase = .running ∧
      j.inflight.isSome := by
  rw [step_eq] at he ⊢
  rcases List.mem_append.mp he with h1 | h2
  · rw [handle_no_publish s ev e h1] at ha; cases ha
  · rcases drive_cases (handle s ev).1 with h | ⟨_, h⟩ | ⟨_, _, _, _, _, h⟩ | ⟨j, _, _, hp, _, h⟩ |
      ⟨j, _, _, _, _, _, _, hp, _, _, _, ho, h⟩
    · rw [h] at h2; simp at h2
    · rw [h] at h2; simp at h2; subst h2; simp [Effect.approvalId?] at ha
    · rw [h] at h2; simp at h2
    · rw [h] at h2 ⊢; simp at h2; subst h2; simp [Effect.approvalId?] at ha; subst ha
      exact ⟨_, rfl, rfl, hp, rfl⟩
    · rw [h] at h2 ⊢; simp at h2; subst h2; rw [opEffect_spec ho] at ha; cases ha
      exact ⟨_, rfl, rfl, hp, rfl⟩

/-- **Approve emits no premature writes.** The `approve` step itself emits no remote write for an
existing destination; every later write needs a fresh observation (`write_matches_reviewed_remote`). -/
theorem approve_existing_emits_no_write (s : State) (a : Approval) (eid : Nat)
    (hj : s.job = none) (hd : a.dest = .existing eid) :
    ∀ e ∈ (step s (.approve a)).2, e.isWrite = false := by
  rw [step_eq]
  intro e he
  by_cases hv : approvalValid s a = true
  · simp [handle, hv, drive, destId, hd, writeOk] at he
    repeat' split at he
    all_goals simp_all [Effect.isWrite, Effect.approvalId?]
  · simp [handle, hv, drive, hj] at he

/-- **Slot binding + live upload guard.** A body PATCH always carries the approved template and
managed fields (never permissions: see `perms_write_is_approved`), and binds every approved slot — in
order — to a durable upload/reuse result whose SHA-256 equals the approved one and is present on the
latest fresh entity observation. -/
theorem patch_bound_to_approved_slots (s : State) (ev : Event) (a e : Nat) (tpl : String) (f : PublishFields)
    (bs : List Binding) (he : Effect.patchEntity a e tpl bs f ∈ (step s ev).2) :
    ∃ j r, (step s ev).1.job = some j ∧ (step s ev).1.remote = some r ∧
      tpl = j.approval.template ∧ f = j.approval.fields ∧
      bs.map (·.slotId) = j.approval.slots.map (·.slotId) ∧
      ∀ b ∈ bs, b ∈ j.bound ∧ uploadLive r.uploads b = true ∧
        ∃ sl ∈ j.approval.slots, sl.slotId = b.slotId ∧ sl.sha256 = b.sha256 := by
  rw [step_eq] at he ⊢
  rcases List.mem_append.mp he with h1 | h2
  · have := handle_no_publish s ev _ h1; simp [Effect.approvalId?] at this
  · rcases drive_cases (handle s ev).1 with h | ⟨_, h⟩ | ⟨_, _, _, _, _, h⟩ | ⟨j, _, _, _, _, h⟩ |
      ⟨j, _, _, _, r, _, _, _, _, hr, _, ho, h⟩
    · rw [h] at h2; simp at h2
    · rw [h] at h2; simp at h2
    · rw [h] at h2; simp at h2
    · rw [h] at h2; simp at h2
    · rw [h] at h2 ⊢; simp at h2; subst h2
      obtain ⟨rfl, rfl, hb⟩ := opEffect_patch ho
      exact ⟨_, r, rfl, hr, rfl, rfl, bindAll_spec _ _ _ _ hb⟩

/-- **3-way guard.** Every Publish write other than the create POST is authorized by a fresh,
unlocked observation whose fingerprint equals the job's `expectFp`. `approve` sets it to the fingerprint
the human reviewed (`approval.remoteFp`) and only the job's own permission PATCH response ever moves it
(`expectFp_moves_only_on_perms`). -/
theorem write_matches_reviewed_remote (s : State) (ev : Event) (e : Effect) (a : Nat)
    (he : e ∈ (step s ev).2) (ha : e.approvalId? = some a) (hc : e ≠ .createEntity a) :
    (handle s ev).1.fresh = true ∧
    ∃ r j, (step s ev).1.remote = some r ∧ r.locked = false ∧ (step s ev).1.job = some j ∧
      j.expectFp = some r.fp := by
  rw [step_eq] at he ⊢
  rcases List.mem_append.mp he with h1 | h2
  · rw [handle_no_publish s ev e h1] at ha; cases ha
  · rcases drive_cases (handle s ev).1 with h | ⟨_, h⟩ | ⟨_, _, _, _, _, h⟩ | ⟨j, _, _, _, _, h⟩ |
      ⟨j, _, _, _, _, _, _, _, _, _, hw, ho, h⟩
    · rw [h] at h2; simp at h2
    · rw [h] at h2; simp at h2; subst h2; simp [Effect.approvalId?] at ha
    · rw [h] at h2; simp at h2
    · rw [h] at h2; simp at h2; subst h2; simp [Effect.approvalId?] at ha; subst ha; exact absurd rfl hc
    · rw [h]
      obtain ⟨r, hr, hfr, hl, hf⟩ := writeOk_spec hw
      exact ⟨hfr, r, _, hr, hl, rfl, hf⟩

/-- **Conflict.** Observing a remote that differs from the approved expectation emits nothing and
stops the job (conflict, reconciliation, or lock block). -/
theorem conflict_emits_nothing (s : State) (j : Job) (e : Nat) (r : Remote) (f : String)
    (hj : s.job = some j) (hp : j.phase = .running) (hi : j.inflight = none)
    (he : j.entityId = some e) (hf : j.expectFp = some f) (hne : f ≠ r.fp) :
    (step s (.observed e r)).2 = [] ∧ ∃ j', (step s (.observed e r)).1.job = some j' ∧ j'.phase ≠ .running := by
  rw [step_eq]
  cases hl : r.locked
  all_goals simp [handle, onObserved, target, hj, hp, hi, he, hf, hne, hl, drive]
  all_goals split <;> simp

/-- **Bounded failed GET.** A failure emits nothing and clears `awaitingGet`; a failed preflight GET
(running job, nothing in flight) pauses the job in `readFailed`. -/
theorem failed_halts_get_loop (s : State) :
    (step s .failed).2 = [] ∧ (step s .failed).1.awaitingGet = false ∧
    ∀ j, s.job = some j → j.phase = .running → j.inflight = none →
      ∃ j', (step s .failed).1.job = some j' ∧ j'.phase = .readFailed := by
  rw [step_eq]
  cases hj : s.job with
  | none => simp [handle, hj, drive]
  | some j =>
    cases hi : j.inflight with
    | some op => simp [handle, hj, hi, drive]
    | none =>
      by_cases hp : j.phase = .running
      · simp [handle, hj, hi, hp, drive]
      · simp [handle, hj, hi, hp, drive]

def Job.halted (j : Job) : Prop := j.phase = .conflict ∨ j.phase = .needsReconciliation

theorem recoverJob_halted {j : Job} (hh : j.halted) : (recoverJob j).halted := by
  unfold recoverJob; repeat' split
  all_goals first | exact hh | exact Or.inr rfl

theorem handle_keeps_halted (s : State) (ev : Event) (j : Job) (hj : s.job = some j) (hh : j.halted) :
    ∀ j', (handle s ev).1.job = some j' → j'.halted := by
  have hr : j.phase ≠ .running := by rcases hh with h | h <;> simp [h]
  have hb : j.phase ≠ .blockedLocked := by rcases hh with h | h <;> simp [h]
  have hf : j.phase ≠ .readFailed := by rcases hh with h | h <;> simp [h]
  intro j' h
  cases ev
  all_goals simp [handle, onObserved, onResponse, onUploaded, onDraftStepCreated, onJobStepToggled,
    onInterrupted, onStepDesire, onStepObserved, onStepToggled, onStepReadFailed, onStepAdd,
    onStepAddObserved, onStepCreated, onStepAddFailed, syncLock,
    approvalValid, hj, hr, hb, hf] at h
  all_goals (repeat' split at h)
  all_goals simp_all [Job.halted]
  all_goals first
    | (subst h; simp)
    | (subst h; exact recoverJob_halted hh)

/-- **Halted jobs stay halted.** After a conflict or a `NeedsReconciliation`, no event other than an
explicit human `cancel`/`adopt` (which removes the job) can lead to another Publish write. -/
theorem halted_absorbing (s : State) (ev : Event) (j : Job) (hj : s.job = some j) (hh : j.halted) :
    (∀ e ∈ (step s ev).2, e.approvalId? = none) ∧ ∀ j', (step s ev).1.job = some j' → j'.halted := by
  have hk := handle_keeps_halted s ev j hj hh
  rw [step_eq]
  rcases drive_cases (handle s ev).1 with h | ⟨_, h⟩ | ⟨j1, _, hj1, hp, _, h⟩ | ⟨j1, _, hj1, hp, _, h⟩ |
      ⟨j1, _, _, _, _, _, hj1, hp, _, _, _, _, h⟩
  · rw [h]; exact ⟨fun e he => by
      rcases List.mem_append.mp he with h1 | h1
      · exact handle_no_publish s ev e h1
      · simp at h1, hk⟩
  · rw [h]; refine ⟨fun e he => ?_, by simpa using hk⟩
    rcases List.mem_append.mp he with h1 | h1
    · exact handle_no_publish s ev e h1
    · simp at h1; subst h1; rfl
  · rcases hk j1 hj1 with h' | h' <;> simp [h'] at hp
  · rcases hk j1 hj1 with h' | h' <;> simp [h'] at hp
  · rcases hk j1 hj1 with h' | h' <;> simp [h'] at hp

theorem interrupted_halts (s : State) (j : Job) (hj : s.job = some j)
    (hrec : (recoverJob j).phase = .needsReconciliation) :
    (∀ e ∈ (step s .interrupted).2, e.isWrite = false) ∧
    ∃ j', (step s .interrupted).1.job = some j' ∧ j'.phase = .needsReconciliation := by
  have hd : drive (handle s .interrupted).1 = ((handle s .interrupted).1, []) := by
    simp [drive, handle, onInterrupted, hj, hrec]
  rw [step_eq, hd]
  refine ⟨fun e he => ?_, ?_⟩
  · simp only [List.append_nil] at he
    simp only [handle, onInterrupted] at he
    split at he
    · obtain ⟨sid, rfl⟩ := stepGets_get he; rfl
    · simp at he
  · exact ⟨recoverJob j, by simp [handle, onInterrupted, hj], hrec⟩

/-- **Lost response after a non-verifiable request.** Recovery never re-sends: the job moves to
`NeedsReconciliation`, and the recovery step emits no remote write. -/
theorem interrupted_never_resends (s : State) (j : Job) (op : Op) (hj : s.job = some j)
    (hi : j.inflight = some op) (hop : op.haltsOnInterrupt = true) :
    (∀ e ∈ (step s .interrupted).2, e.isWrite = false) ∧
    ∃ j', (step s .interrupted).1.job = some j' ∧ j'.phase = .needsReconciliation :=
  interrupted_halts s j hj (by cases op <;> simp [Op.haltsOnInterrupt] at hop <;> simp [recoverJob, hi])

/-- **Bounded PATCH resend.** Once an interrupted body PATCH has been re-sent (`recovering`), losing the
response of that resend too halts in `NeedsReconciliation` with no write — never a GET → PATCH loop. -/
theorem second_patch_interrupt_halts (s : State) (j : Job) (hj : s.job = some j)
    (hi : j.inflight = some .patch) (hr : j.recovering = true) :
    (∀ e ∈ (step s .interrupted).2, e.isWrite = false) ∧
    ∃ j', (step s .interrupted).1.job = some j' ∧ j'.phase = .needsReconciliation :=
  interrupted_halts s j hj (by simp [recoverJob, hi, hr])

theorem reuse_recovering (j : Job) (r : Remote) : (reuse j r).recovering = j.recovering := by
  simp only [reuse]; split <;> rfl

theorem reuse_expectFp (j : Job) (r : Remote) : (reuse j r).expectFp = j.expectFp := by
  simp only [reuse]; split <;> rfl

/-- `drive` only moves a job's phase, pending queue and in-flight op. -/
theorem drive_job (s : State) (j' : Job) (h : (drive s).1.job = some j') :
    ∃ j, s.job = some j ∧ j'.recovering = j.recovering ∧ j'.expectFp = j.expectFp := by
  unfold drive at h
  repeat' split at h
  all_goals simp_all
  all_goals (subst h; simp)

/-- **At most one automatic PATCH resend.** `recovering` is only ever set (by an interrupted PATCH)
while a job lives, never cleared, so with `second_patch_interrupt_halts` a job re-sends its body PATCH
at most once. -/
theorem recovering_persists (s : State) (ev : Event) (j j' : Job) (hj : s.job = some j)
    (hr : j.recovering = true) (hj' : (step s ev).1.job = some j') : j'.recovering = true := by
  rw [step_eq] at hj'
  obtain ⟨j1, h1, hrec, -⟩ := drive_job _ _ hj'
  rw [hrec]
  cases ev
  all_goals simp [handle, onObserved, onResponse, onUploaded, onDraftStepCreated, onJobStepToggled,
    onInterrupted, onStepDesire, onStepObserved, onStepToggled, onStepReadFailed, onStepAdd,
    onStepAddObserved, onStepCreated, onStepAddFailed, syncLock, approvalValid, hj] at h1
  all_goals (repeat' split at h1)
  all_goals simp_all
  all_goals subst h1
  all_goals first
    | simp [reuse_recovering]
    | (unfold recoverJob; repeat' split) <;> simp_all

/-- **Interrupted step-finish verification.** An interrupted `finishStep` becomes `verifyStep`: the
recovery step emits no write, the job keeps a queued `verifyStep sid desired` at the head of its pending
ops (nothing in flight), and `verifyStep` has no request of its own (`opEffect` is `none`), so it is only
ever resolved by an observation. -/
theorem interrupted_finishStep_verifies (s : State) (j : Job) (sid : Nat) (body : String) (desired : Bool)
    (hj : s.job = some j) (hi : j.inflight = some (.finishStep sid body desired)) :
    (∀ e ∈ (step s .interrupted).2, e.isWrite = false) ∧
    (∃ j', (step s .interrupted).1.job = some j' ∧ j'.inflight = none ∧
      j'.pending = .verifyStep sid body desired :: j.pending) ∧
    ∀ j' x ups sts, opEffect j' x ups sts (.verifyStep sid body desired) = none := by
  refine ⟨?_, ?_, fun _ _ _ _ => rfl⟩
  · rw [step_eq]
    intro e he
    rcases List.mem_append.mp he with h1 | h2
    · simp only [handle, onInterrupted] at h1
      split at h1
      · obtain ⟨_, rfl⟩ := stepGets_get h1; rfl
      · simp at h1
    · simp [drive, handle, onInterrupted, hj, recoverJob, hi, writeOk] at h2
      repeat' split at h2
      all_goals simp_all [Effect.isWrite, Effect.approvalId?]
  · rw [step_eq]
    simp [drive, handle, onInterrupted, hj, recoverJob, hi, writeOk]
    repeat' split
    all_goals simp_all

/-- **Steps toggle discipline.** A non-idempotent standalone `finish` toggle is only ever emitted
right after a GET showed the step — with exactly the body the human saw — in the opposite of the
desired state with no deadline and live `locked = false`, while the step was `checking` (never while
`verifying` a lost toggle). -/
theorem toggle_only_after_checked_mismatch (s : State) (ev : Event) (e sid : Nat)
    (he : Effect.toggleStep e sid ∈ (step s ev).2) :
    ∃ f r, ev = .stepObserved sid r.body f false false ∧ s.steps.find? (fun r => r.stepId == sid) = some r ∧
      r.phase = .checking ∧ r.desired ≠ f := by
  rw [step_eq] at he
  rcases List.mem_append.mp he with h1 | h2
  · cases ev with
    | stepObserved sid' b f dl lk =>
      simp only [handle, onStepObserved] at h1
      split at h1
      · rename_i hfind
        repeat' split at h1
        all_goals simp_all
        cases f <;> simp_all <;> exact ⟨_, by simp_all, rfl, by simp_all, by simp_all⟩
      · simp at h1
    | interrupted =>
      simp only [handle, onInterrupted] at h1
      split at h1
      · obtain ⟨_, h'⟩ := stepGets_get h1; cases h'
      · simp at h1
    | _ =>
      simp only [handle, onStepDesire, onStepReadFailed, onStepAdd, onStepAddObserved,
        onStepCreated, onStepAddFailed] at h1
      repeat' split at h1
      all_goals simp_all
  · exact absurd rfl ((drive_no_toggle _ _ h2).1 e sid)

/-- **Step creation discipline.** A step-create POST is only emitted in direct response to the live
lock check of that request (`stepAddObserved reqId false`) while it is still `checking`, carrying its
body. An interrupted `creating` request becomes `needsReconciliation` (`interrupted_steps_verify`), so
a lost POST is only repeated by a new human `stepAdd`. -/
theorem createStep_requires_unlocked_check (s : State) (ev : Event) (reqId e : Nat) (body : String)
    (he : Effect.createStep reqId e body ∈ (step s ev).2) :
    ∃ c, ev = .stepAddObserved reqId false ∧ s.stepCreates.find? (fun c => c.reqId == reqId) = some c ∧
      c.phase = .checking ∧ c.body = body := by
  rw [step_eq] at he
  rcases List.mem_append.mp he with h1 | h2
  · cases ev with
    | stepAddObserved reqId' lk =>
      simp only [handle, onStepAddObserved] at h1
      split at h1
      · rename_i hfind
        repeat' split at h1
        all_goals simp_all
      · simp at h1
    | interrupted =>
      simp only [handle, onInterrupted] at h1
      split at h1
      · obtain ⟨_, h'⟩ := stepGets_get h1; cases h'
      · simp at h1
    | _ =>
      simp only [handle, onStepDesire, onStepObserved, onStepReadFailed, onStepAdd,
        onStepCreated, onStepAddFailed] at h1
      repeat' split at h1
      all_goals simp_all
  · exact absurd rfl ((drive_no_toggle _ _ h2).2 reqId e body)

/-- After a crash or lost response nothing is left `toggling` or `creating`. -/
theorem interrupted_steps_verify (s : State) :
    (∀ r ∈ (step s .interrupted).1.steps, r.phase ≠ .toggling) ∧
    (∀ c ∈ (step s .interrupted).1.stepCreates, c.phase ≠ .creating) := by
  rw [step_eq, drive_steps, drive_stepCreates]
  refine ⟨?_, ?_⟩
  · simp only [handle, onInterrupted, List.mem_map]
    rintro r ⟨r0, -, rfl⟩
    unfold recoverStep; split <;> simp_all
  · simp only [handle, onInterrupted, List.mem_map]
    rintro c ⟨c0, -, rfl⟩
    unfold recoverCreate; repeat' split <;> simp_all

/-- A new desire never overrides a step whose toggle is in flight or being verified. -/
theorem stepDesire_respects_inflight (s : State) (sid : Nat) (b : String) (d : Bool) (r : StepSync)
    (hr : s.steps.find? (fun r => r.stepId == sid) = some r)
    (hp : r.phase = .toggling ∨ r.phase = .verifying) :
    (step s (.stepDesire sid b d)).1.steps = s.steps := by
  rw [step_eq, drive_steps]
  simp only [handle, onStepDesire]
  split
  · rfl
  · simp [hr, hp]

theorem drive_localChanged (s : State) (b : Bool) :
    (drive { s with localChanged := b }).2 = (drive s).2 ∧
    (drive { s with localChanged := b }).1.job = (drive s).1.job := by
  unfold drive writeOk lockedObs remoteUploads remoteSteps
  repeat' split
  all_goals simp_all

/-- **Post-approval local edits never leak into the Outbox.** A local edit has exactly the Outbox
consequences of a no-op tick: same effects, same job (the approval pins template and bytes). -/
theorem local_edit_isolated (s : State) (p h : String) :
    (step s (.localEdit p h)).2 = (step s .tick).2 ∧
    (step s (.localEdit p h)).1.job = (step s .tick).1.job := by
  simp only [step_eq, handle]
  exact ⟨by simpa using (drive_localChanged s true).1, (drive_localChanged s true).2⟩

/-- **Expectation stability.** Within one job, a set `expectFp` (the reviewed fingerprint for an
existing entity, the first post-create observation for a new one) only moves when that job's own
in-flight permission PATCH answers, and then to the fingerprint that response returned. -/
theorem expectFp_moves_only_on_perms (s : State) (ev : Event) (j j' : Job) (f : String)
    (hj : s.job = some j) (hf : j.expectFp = some f) (hj' : (step s ev).1.job = some j')
    (hne : j'.expectFp ≠ some f) :
    j.inflight = some .perms ∧ ∃ fp, ev = .permsPatched fp ∧ j'.expectFp = some fp := by
  rw [step_eq] at hj'
  obtain ⟨j1, h1, -, hexp⟩ := drive_job _ _ hj'
  rw [hexp] at hne ⊢
  cases ev
  all_goals simp [handle, onObserved, onResponse, onUploaded, onDraftStepCreated, onJobStepToggled,
    onInterrupted, onStepDesire, onStepObserved, onStepToggled, onStepReadFailed, onStepAdd,
    onStepAddObserved, onStepCreated, onStepAddFailed, syncLock, approvalValid, hj] at h1
  all_goals (repeat' split at h1)
  all_goals simp_all
  all_goals subst h1
  all_goals first
    | simp_all [reuse_expectFp]
    | (unfold recoverJob at hne; repeat' split at hne) <;> simp_all

/-! ## Initial observation guard (new entities) -/

/-- **Initial observation guard.** A job without an expectation yet (a new entity right after its
create POST, also across `readFailed`/locked retries and restarts) only gains one from an observation
reported as `pristine` or from the answer to its own permission PATCH. -/
theorem expectFp_set_only_by_pristine_or_perms (s : State) (ev : Event) (j j' : Job) (f : String)
    (hj : s.job = some j) (hn : j.expectFp = none) (hj' : (step s ev).1.job = some j')
    (hf : j'.expectFp = some f) :
    (∃ e r, ev = .observed e r ∧ r.pristine = true ∧ r.fp = f) ∨
    (j.inflight = some .perms ∧ ev = .permsPatched f) := by
  rw [step_eq] at hj'
  obtain ⟨j1, h1, -, hexp⟩ := drive_job _ _ hj'
  rw [hexp] at hf
  cases ev
  all_goals simp [handle, onObserved, onResponse, onUploaded, onDraftStepCreated, onJobStepToggled,
    onInterrupted, onStepDesire, onStepObserved, onStepToggled, onStepReadFailed, onStepAdd,
    onStepAddObserved, onStepCreated, onStepAddFailed, syncLock, approvalValid, hj] at h1
  all_goals (repeat' split at h1)
  all_goals simp_all
  all_goals first
    | exact ⟨_, _, ⟨rfl, rfl⟩, by assumption, by assumption⟩
    | (subst h1; simp only [reuse_expectFp, Option.some.injEq] at hf
       first
         | exact ⟨_, _, ⟨rfl, rfl⟩, by assumption, hf⟩
         | exact Or.inl ⟨_, _, rfl, by assumption, hf⟩)
    | (subst h1; simp_all; done)
    | (subst h1; (unfold recoverJob at hf; repeat' split at hf) <;> simp_all)

/-- **A populated first observation halts.** If the first unlocked observation of a new entity is
not `pristine`, that step emits nothing and the job stops in `needsReconciliation` — before any
permission PATCH, upload, Step or body write. -/
theorem populated_first_observation_halts (s : State) (j : Job) (e : Nat) (r : Remote)
    (hj : s.job = some j) (hp : j.phase = .running ∨ j.phase = .blockedLocked ∨ j.phase = .readFailed)
    (hi : j.inflight = none) (he : j.entityId = some e) (hn : j.expectFp = none)
    (hl : r.locked = false) (hpr : r.pristine = false) :
    (step s (.observed e r)).2 = [] ∧
      ∃ j', (step s (.observed e r)).1.job = some j' ∧ j'.phase = .needsReconciliation := by
  rw [step_eq]
  rcases hp with hp | hp | hp <;> simp [handle, onObserved, target, hj, hp, hi, he, hn, hl, hpr, drive]

/-! ## Permissions before uploads -/

/-- No permission op is queued behind an upload. -/
def PermsFirst : List Op → Prop
  | [] => True
  | .upload _ :: rest => Op.perms ∉ rest
  | _ :: rest => PermsFirst rest

/-- The queue invariant of every live job (`permsFirst_step`). -/
def JobPermsFirst (s : State) : Prop := ∀ j, s.job = some j → PermsFirst j.pending

theorem permsFirst_of_not_mem : ∀ {l : List Op}, Op.perms ∉ l → PermsFirst l
  | [], _ => trivial
  | x :: rest, h => by
    cases x <;> simp_all [PermsFirst] <;> exact permsFirst_of_not_mem h

theorem permsFirst_tail {x : Op} {l : List Op} (h : PermsFirst (x :: l)) : PermsFirst l := by
  cases x <;> simp_all [PermsFirst]
  exact permsFirst_of_not_mem h

theorem permsFirst_cons {x : Op} {l : List Op} (hx : ∀ sid, x ≠ .upload sid) (h : PermsFirst l) :
    PermsFirst (x :: l) := by
  cases x <;> simp_all [PermsFirst]

theorem permsFirst_filter (p : Op → Bool) : ∀ {l : List Op}, PermsFirst l → PermsFirst (l.filter p)
  | [], _ => trivial
  | x :: rest, h => by
    have ih := permsFirst_filter p (permsFirst_tail h)
    by_cases hp : p x = true
    · rw [List.filter_cons_of_pos hp]
      cases x with
      | upload sid =>
        simp only [PermsFirst] at h ⊢
        exact fun hm => h (List.mem_filter.mp hm).1
      | _ => exact permsFirst_cons (by simp) ih
    · rw [List.filter_cons_of_neg hp]; exact ih

theorem permsFirst_dropHeadSteps (sts : List RemoteStep) :
    ∀ {l : List Op}, PermsFirst l → PermsFirst (dropHeadSteps sts l)
  | [], h => h
  | x :: rest, h => by
    unfold dropHeadSteps
    split
    · exact permsFirst_dropHeadSteps sts (permsFirst_tail h)
    · exact h

theorem permsFirst_reuse (j : Job) (r : Remote) (h : PermsFirst j.pending) : PermsFirst (reuse j r).pending := by
  have := permsFirst_dropHeadSteps r.steps (permsFirst_filter (fun op => (reuseOf j r op).isNone) h)
  simp only [reuse]; split <;> exact this

theorem permsFirst_append {l1 l2 : List Op} (h1 : ∀ x ∈ l1, ∀ sid, x ≠ .upload sid) (h2 : PermsFirst l2) :
    PermsFirst (l1 ++ l2) := by
  induction l1 with
  | nil => exact h2
  | cons x rest ih =>
    exact permsFirst_cons (h1 x (by simp)) (ih fun y hy => h1 y (by simp [hy]))

/-- `plan` puts `create` and `perms` before every upload and never queues a second `perms`. -/
theorem permsFirst_plan (a : Approval) : PermsFirst (plan a) := by
  unfold plan
  simp only [List.append_assoc]
  refine permsFirst_append (by split <;> simp) (permsFirst_append (by split <;> simp) ?_)
  exact permsFirst_of_not_mem (by simp)

theorem permsFirst_recoverJob {j : Job} (h : PermsFirst j.pending) : PermsFirst (recoverJob j).pending := by
  unfold recoverJob; repeat' split
  all_goals first | exact h | exact permsFirst_cons (by simp) h

theorem drive_permsFirst (s : State) (h : JobPermsFirst s) : JobPermsFirst (drive s).1 := by
  intro j' hj'
  unfold drive at hj'
  split at hj'
  · exact h j' hj'
  · rename_i j hjob
    have hj := h j hjob
    repeat' split at hj'
    all_goals simp_all
    all_goals try (subst hj'; simp only)
    all_goals first | exact hj | exact permsFirst_tail hj

theorem handle_permsFirst (s : State) (ev : Event) (h : JobPermsFirst s) : JobPermsFirst (handle s ev).1 := by
  intro j' hj'
  cases ev
  all_goals simp [handle, onObserved, onResponse, onUploaded, onDraftStepCreated, onJobStepToggled,
    onInterrupted, onStepDesire, onStepObserved, onStepToggled, onStepReadFailed, onStepAdd,
    onStepAddObserved, onStepCreated, onStepAddFailed, syncLock] at hj'
  all_goals (repeat' split at hj')
  all_goals (try simp_all)
  all_goals first
    | exact h _ hj'
    | (obtain ⟨a, ha, rfl⟩ := hj'; exact permsFirst_recoverJob (h a ha))
    | (subst hj'; simp_all [JobPermsFirst, PermsFirst, permsFirst_plan, permsFirst_reuse])

/-- The invariant holds initially (no job) and every `step` keeps it (an `approve` installs `plan`). -/
theorem permsFirst_step (s : State) (ev : Event) (h : JobPermsFirst s) : JobPermsFirst (step s ev).1 := by
  rw [step_eq]; exact drive_permsFirst _ (handle_permsFirst s ev h)

theorem permsFirst_init : JobPermsFirst State.init := by
  intro j h; simp [State.init] at h

theorem opEffect_upload {j : Job} {x : Nat} {ups : List Upload} {sts : List RemoteStep} {op : Op}
    {a e : Nat} {sl : Slot} (h : opEffect j x ups sts op = some (.uploadFile a e sl)) :
    op = .upload sl.slotId := by
  cases op with
  | finishStep _ _ _ =>
    simp only [opEffect] at h
    repeat' split at h
    all_goals simp_all
  | upload sid =>
    simp only [opEffect, Option.map_eq_some_iff] at h
    obtain ⟨sl', hf, h⟩ := h
    cases h
    have := List.find?_some hf
    simp_all
  | _ =>
    simp only [opEffect, Option.map_eq_some_iff] at h
    all_goals (try simp at h)
    all_goals obtain ⟨_, -, h⟩ := h
    all_goals cases h

theorem drive_upload (t : State) (ht : JobPermsFirst t) {a e : Nat} {sl : Slot}
    (h : Effect.uploadFile a e sl ∈ (drive t).2) :
    ∃ j, (drive t).1.job = some j ∧ Op.perms ∉ j.pending ∧ j.inflight = some (.upload sl.slotId) := by
  unfold drive at h ⊢
  split at h
  · simp at h
  · rename_i j hjob
    have hj := ht j hjob
    repeat' split at h
    all_goals simp_all
    rename_i hop
    subst h
    have := opEffect_upload hop
    subst this
    simpa [PermsFirst] using hj

/-- **Permissions before any upload.** On every reachable state (`permsFirst_init`, `permsFirst_step`)
an attachment upload is only emitted by a running job whose permission op is neither queued nor in
flight. With `plan_owes_perms` and `perms_cleared_only_by_ack`, that op was queued at `approve` when
permissions were declared and left only on its successful `permsPatched` answer, so no attachment
exists under default permissions. -/
theorem upload_only_after_perms (s : State) (ev : Event) (h : JobPermsFirst s) (a e : Nat) (sl : Slot)
    (he : Effect.uploadFile a e sl ∈ (step s ev).2) :
    ∃ j, (step s ev).1.job = some j ∧ Op.perms ∉ j.pending ∧ j.inflight = some (.upload sl.slotId) := by
  rw [step_eq] at he ⊢
  rcases List.mem_append.mp he with h1 | h2
  · have := handle_no_publish s ev _ h1; simp [Effect.approvalId?] at this
  · exact drive_upload _ (handle_permsFirst s ev h) h2

/-! ### The permission op leaves a job only through its acknowledged PATCH

`upload_only_after_perms` alone only says `Op.perms` is gone. The lemmas below say how it can go:
`approve` queues it whenever permissions were declared (`plan_owes_perms`), and afterwards it stops
being owed (queued or in flight) only on that PATCH's successful `permsPatched` answer, or with the job
halted for good (`halted_absorbing`) — so a running job past its permission op had it acknowledged. -/

/-- The job still owes its permission PATCH: queued, or sent and unanswered. -/
def PermsOwed (j : Job) : Prop := Op.perms ∈ j.pending ∨ j.inflight = some .perms

theorem plan_owes_perms (a : Approval) (h : a.perms.isSome) : Op.perms ∈ plan a := by
  unfold plan; cases hp : a.perms <;> simp_all

theorem perms_mem_dropHeadSteps (sts : List RemoteStep) :
    ∀ {l : List Op}, Op.perms ∈ l → Op.perms ∈ dropHeadSteps sts l
  | [], h => h
  | x :: rest, h => by
    unfold dropHeadSteps
    split
    · rename_i hs
      have hx : x ≠ .perms := by rintro rfl; simp [stepAlreadyAt] at hs
      exact perms_mem_dropHeadSteps sts (by simpa [hx.symm] using h)
    · exact h

theorem reuse_owes (j : Job) (r : Remote) (h : PermsOwed j) : PermsOwed (reuse j r) := by
  have hm : Op.perms ∈ j.pending → Op.perms ∈ (reuse j r).pending := fun hm => by
    have := perms_mem_dropHeadSteps r.steps
      (List.mem_filter.mpr ⟨hm, by simp [reuseOf]⟩ : Op.perms ∈ j.pending.filter (fun op => (reuseOf j r op).isNone))
    simp only [reuse]; split <;> exact this
  have hi : (reuse j r).inflight = j.inflight := by simp only [reuse]; split <;> rfl
  rcases h with h | h
  · exact Or.inl (hm h)
  · exact Or.inr (hi ▸ h)

theorem recoverJob_owes {j : Job} (h : PermsOwed j) : PermsOwed (recoverJob j) ∨ (recoverJob j).halted := by
  unfold recoverJob; repeat' split
  all_goals simp_all [PermsOwed, Job.halted]

theorem drive_owes (t : State) (j' : Job) (h : (drive t).1.job = some j') :
    ∃ j, t.job = some j ∧ (PermsOwed j → PermsOwed j') ∧ (j.halted → j' = j) := by
  unfold drive at h
  repeat' split at h
  all_goals simp_all
  all_goals (try subst h)
  all_goals simp_all [PermsOwed, Job.halted]
  all_goals (rintro (h | h) <;> simp_all)

theorem handle_owes (s : State) (ev : Event) (j j' : Job) (hj : s.job = some j) (ho : PermsOwed j)
    (hj' : (handle s ev).1.job = some j') : PermsOwed j' ∨ j'.halted ∨ ∃ fp, ev = .permsPatched fp := by
  cases ev
  all_goals simp [handle, onObserved, onResponse, onUploaded, onDraftStepCreated, onJobStepToggled,
    onInterrupted, onStepDesire, onStepObserved, onStepToggled, onStepReadFailed, onStepAdd,
    onStepAddObserved, onStepCreated, onStepAddFailed, syncLock, approvalValid, hj] at hj'
  all_goals (repeat' split at hj')
  all_goals simp_all
  all_goals first
    | (subst hj'; simp_all [PermsOwed, Job.halted, isPost]; done)
    | (subst hj'; refine Or.inl (reuse_owes _ _ ?_); simp_all [PermsOwed]; done)
    | (subst hj'; rcases recoverJob_owes ho with h | h <;> simp only [h, true_or, or_true])
    | (subst hj'; refine Or.inl (Or.inl ?_); rcases ho with h | h
       · exact h
       · rename_i hi hp; rw [hi] at h; cases h; simp [isPost] at hp)

/-- **The permission PATCH is acknowledged before it stops being owed.** A job that owed its
permission op and, one `step` later, neither queues nor awaits it, either received that PATCH's
successful answer (`permsPatched`) or is halted (and stays halted, `halted_absorbing`). -/
theorem perms_cleared_only_by_ack (s : State) (ev : Event) (j j' : Job) (hj : s.job = some j)
    (ho : PermsOwed j) (hj' : (step s ev).1.job = some j') (hn : ¬ PermsOwed j') :
    j'.halted ∨ ∃ fp, ev = .permsPatched fp := by
  rw [step_eq] at hj'
  obtain ⟨j1, h1, hown, hhalt⟩ := drive_owes _ _ hj'
  rcases handle_owes s ev j j1 hj ho h1 with h | h | h
  · exact absurd (hown h) hn
  · exact Or.inl (hhalt h ▸ h)
  · exact Or.inr h

/-- **Permission writes are exactly the approved ones.** A permission PATCH carries the permissions the
human approved for the running job, as that job's single in-flight `perms` op. -/
theorem perms_write_is_approved (s : State) (ev : Event) (a e : Nat) (p : Perms)
    (he : Effect.patchPerms a e p ∈ (step s ev).2) :
    ∃ j, (step s ev).1.job = some j ∧ j.approval.perms = some p ∧ j.inflight = some .perms := by
  rw [step_eq] at he ⊢
  rcases List.mem_append.mp he with h1 | h2
  · have := handle_no_publish s ev _ h1; simp [Effect.approvalId?] at this
  · rcases drive_cases (handle s ev).1 with h | ⟨_, h⟩ | ⟨_, _, _, _, _, h⟩ | ⟨j, _, _, _, _, h⟩ |
      ⟨j, op, _, _, _, _, _, _, _, _, _, ho, h⟩
    · rw [h] at h2; simp at h2
    · rw [h] at h2; simp at h2
    · rw [h] at h2; simp at h2
    · rw [h] at h2; simp at h2
    · rw [h] at h2 ⊢; simp at h2; subst h2
      cases op with
      | perms =>
        simp only [opEffect, Option.map_eq_some_iff] at ho
        obtain ⟨p', hp, h'⟩ := ho
        cases h'
        exact ⟨_, rfl, hp, rfl⟩
      | finishStep _ _ _ =>
        simp only [opEffect] at ho
        repeat' split at ho
        all_goals simp_all
      | _ =>
        simp only [opEffect, Option.map_eq_some_iff] at ho
        all_goals (try simp at ho)
        all_goals obtain ⟨_, -, h'⟩ := ho
        all_goals cases h'

/-! ## Standalone Steps are pinned to the body the human saw -/

theorem mem_setStep {rs : List StepSync} {r x : StepSync} (h : x ∈ setStep rs r) : x = r ∨ x ∈ rs := by
  simp only [setStep, List.mem_cons, List.mem_filter] at h
  rcases h with h | ⟨h, -⟩ <;> simp [h]

/-- **A standalone Step is only confirmed as the Step the human saw.** A sync record that a `step`
newly marks `confirmed` was confirmed by a GET or a toggle answer carrying its Step id, the body the
human saw when asking (`stepDesire`) and the desired state; an upstream body edit is never confirmed
(`toggle_only_after_checked_mismatch` guards the decision to toggle, not concurrent edits). -/
theorem step_confirm_requires_matching_body (s : State) (ev : Event) (r : StepSync)
    (hr : r ∈ (step s ev).1.steps) (hc : r.phase = .confirmed) (hn : r ∉ s.steps) :
    (∃ dl lk, ev = .stepObserved r.stepId r.body r.desired dl lk) ∨
    ev = .stepToggled r.stepId r.body r.desired := by
  rw [step_eq, drive_steps] at hr
  cases ev with
  | interrupted =>
    simp only [handle, onInterrupted, List.mem_map] at hr
    obtain ⟨r0, h0, rfl⟩ := hr
    unfold recoverStep at hc hn; split at hc <;> simp_all
  | stepDesire sid b d =>
    simp only [handle, onStepDesire] at hr
    repeat' split at hr
    all_goals first
      | exact absurd hr hn
      | (rcases mem_setStep hr with rfl | h
         · simp at hc
         · exact absurd h hn)
  | stepObserved sid b f dl lk =>
    simp only [handle, onStepObserved, syncLock] at hr
    split at hr
    · rename_i _ r0 _ hfind
      have hs : r0.stepId = sid := by simpa using List.find?_some hfind
      repeat' split at hr
      all_goals first
        | exact absurd hr hn
        | (rcases mem_setStep hr with rfl | h
           · simp_all [settle]
           · exact absurd h hn)
    · exact absurd hr hn
  | stepToggled sid b f =>
    simp only [handle, onStepToggled] at hr
    split at hr
    · rename_i r0 hfind
      have hs : r0.stepId = sid := by simpa using List.find?_some hfind
      split at hr
      · rcases mem_setStep hr with rfl | h
        · simp_all [settle]
        · exact absurd h hn
      · exact absurd hr hn
    · exact absurd hr hn
  | _ =>
    simp only [handle, onObserved, onResponse, onUploaded, onDraftStepCreated, onJobStepToggled,
      onStepReadFailed, onStepAdd, onStepAddObserved, onStepCreated, onStepAddFailed, syncLock] at hr
    repeat' split at hr
    all_goals first
      | exact absurd hr hn
      | (simp_all; done)
      | (rcases mem_setStep hr with rfl | h
         · simp_all
         · exact absurd h hn)

/-! ## Re-publishing only against the recorded 3-way base -/

/-- **Approve only over the recorded base.** An `approve` for an existing entity installs a job only
when the fingerprint the human reviewed is exactly the binding's 3-way base (`base`: the last
acknowledged body PATCH, or an explicit `adopt`), so an approval is never taken over a remote that
drifted from the base without the human adopting it first. -/
theorem approve_existing_matches_base (s : State) (a : Approval) (e : Nat) (hd : a.dest = .existing e)
    (hj : s.job = none) (hj' : ((step s (.approve a)).1.job).isSome) :
    s.base = a.remoteFp ∧ a.remoteFp.isSome ∧ s.entityId = some e := by
  rw [step_eq] at hj'
  by_cases hv : approvalValid s a = true
  · simp only [approvalValid, hd, Bool.and_eq_true, beq_iff_eq] at hv
    exact ⟨hv.2.2, hv.2.1.2, hv.2.1.1⟩
  · have hd' : drive (handle s (.approve a)).1 = ((handle s (.approve a)).1, []) := by
      simp [drive, handle, hv, hj]
    rw [hd'] at hj'
    simp [handle, hv, hj] at hj'

/-! ## Reachable states and their invariants -/

/-- Every state the kernel can reach from `State.init` through `step`. -/
inductive Reachable : State → Prop
  | init : Reachable State.init
  | step {s : State} (ev : Event) : Reachable s → Reachable (step s ev).1

/-- The approved slot ids are pairwise distinct (so every slot binds to exactly one upload). -/
def SlotsUnique (a : Approval) : Prop := (a.slots.map (·.slotId)).eraseDups.length = a.slots.length

theorem reuse_approval (j : Job) (r : Remote) : (reuse j r).approval = j.approval := by
  simp only [reuse]; split <;> rfl

theorem recoverJob_approval (j : Job) : (recoverJob j).approval = j.approval := by
  unfold recoverJob; repeat' split
  all_goals rfl

theorem drive_job_approval (s : State) (j' : Job) (h : (drive s).1.job = some j') :
    ∃ j, s.job = some j ∧ j'.approval = j.approval := by
  unfold drive at h
  repeat' split at h
  all_goals simp_all
  all_goals (subst h; simp)

/-- A job's approval only ever comes from a valid `approve`, and is then never touched. -/
theorem handle_job_origin (s : State) (ev : Event) (j1 : Job) (h : (handle s ev).1.job = some j1) :
    (∃ j, s.job = some j ∧ j1.approval = j.approval) ∨
    (∃ a, ev = .approve a ∧ approvalValid s a = true ∧ j1.approval = a ∧ j1.expectFp = a.remoteFp) := by
  cases ev
  all_goals simp [handle, onObserved, onResponse, onUploaded, onDraftStepCreated, onJobStepToggled,
    onInterrupted, onStepDesire, onStepObserved, onStepToggled, onStepReadFailed, onStepAdd,
    onStepAddObserved, onStepCreated, onStepAddFailed, syncLock] at h
  all_goals (repeat' split at h)
  all_goals simp_all
  all_goals first
    | (obtain ⟨j, hj, rfl⟩ := h; exact ⟨j, hj, recoverJob_approval j⟩)
    | (subst h; simp [reuse_approval])
    | (subst h; simp)

theorem step_job_origin (s : State) (ev : Event) (j' : Job) (h : (step s ev).1.job = some j') :
    (∃ j, s.job = some j ∧ j'.approval = j.approval) ∨
    (∃ a, ev = .approve a ∧ approvalValid s a = true ∧ j'.approval = a ∧ j'.expectFp = a.remoteFp) := by
  rw [step_eq] at h
  obtain ⟨j1, h1, ha⟩ := drive_job_approval _ _ h
  obtain ⟨j2, h2, -, hexp⟩ := drive_job _ _ h
  rw [h1] at h2; cases h2
  rcases handle_job_origin s ev j1 h1 with ⟨j, hj, ha'⟩ | ⟨a, hev, hv, ha', hf⟩
  · exact Or.inl ⟨j, hj, ha.trans ha'⟩
  · exact Or.inr ⟨a, hev, hv, ha.trans ha', hexp.trans hf⟩

/-- **Approval stability.** While a job lives, every `step` keeps its approval verbatim: a human
approval can neither be replaced (a new `approve` needs `job = none`) nor edited by any event. -/
theorem approval_stable (s : State) (ev : Event) (j j' : Job) (hj : s.job = some j)
    (hj' : (step s ev).1.job = some j') : j'.approval = j.approval := by
  rw [step_eq] at hj'
  obtain ⟨j1, h1, ha⟩ := drive_job_approval _ _ hj'
  rcases handle_job_origin s ev j1 h1 with ⟨j0, h0, ha'⟩ | ⟨a, rfl, hv, -, -⟩
  · rw [hj] at h0; cases h0; rw [ha, ha']
  · simp [approvalValid, hj] at hv

/-- The invariant of every reachable state. -/
structure Inv (s : State) : Prop where
  permsFirst : JobPermsFirst s
  slotsUnique : ∀ j, s.job = some j → SlotsUnique j.approval
  /-- a job against an existing entity always has an expectation (the reviewed fingerprint): the
  pristine first-observation path of `expectFp_set_only_by_pristine_or_perms` is for new entities only -/
  existingExpects : ∀ j, s.job = some j → j.approval.dest ≠ .createNew → j.expectFp.isSome

theorem inv_init : Inv State.init :=
  ⟨permsFirst_init, by simp [State.init], by simp [State.init]⟩

theorem inv_step (s : State) (ev : Event) (h : Inv s) : Inv (step s ev).1 := by
  refine ⟨permsFirst_step s ev h.permsFirst, fun j' hj' => ?_, fun j' hj' hd => ?_⟩
  · rcases step_job_origin s ev j' hj' with ⟨j, hj, ha⟩ | ⟨a, -, hv, ha, -⟩
    · rw [ha]; exact h.slotsUnique j hj
    · rw [ha]
      simp only [approvalValid, Bool.and_eq_true, beq_iff_eq] at hv
      exact hv.1.2
  · rcases step_job_origin s ev j' hj' with ⟨j, hj, ha⟩ | ⟨a, -, hv, ha, hf⟩
    · obtain ⟨f, hf⟩ := Option.isSome_iff_exists.mp (h.existingExpects j hj (by rw [← ha]; exact hd))
      by_cases he : j'.expectFp = some f
      · simp [he]
      · obtain ⟨-, fp, -, h'⟩ := expectFp_moves_only_on_perms s ev j j' f hj hf hj' he
        simp [h']
    · rw [hf]; rw [ha] at hd
      simp only [approvalValid, Bool.and_eq_true] at hv
      revert hv hd; cases a.dest <;> simp_all

theorem reachable_inv {s : State} (h : Reachable s) : Inv s := by
  induction h with
  | init => exact inv_init
  | step ev _ ih => exact inv_step _ ev ih

end Elabox
