import Elabox.Relay

/-! # Universal relay authorization theorems for `relayStep` (no `sorry`, no axioms beyond Lean's core). -/

namespace Elabox

/-! ## Helper lemmas -/

theorem lookup_spec {p : String} {o : Option Gen} {e : RelayEffect} (h : lookup p o = some e) :
    ∃ c, o = some c ∧ e = .serve c.gen p ∧ p ∈ c.assets := by
  cases o with
  | none => simp [lookup] at h
  | some c =>
    simp only [lookup] at h
    split at h
    · rename_i hm; simp at h; refine ⟨c, ?_, ?_, ?_⟩ <;> simp_all
    · simp at h

/-- Serving reads only: a fetch never changes state and answers one asset of a live generation or a 404. -/
theorem fetch_spec (s : RelayState) (p : String) :
    (relayStep s (.fetch p)).1 = s ∧ ((relayStep s (.fetch p)).2 = [.notFound] ∨
      ∃ c, (s.current = some c ∨ s.previous = some c) ∧ (relayStep s (.fetch p)).2 = [.serve c.gen p] ∧ p ∈ c.assets) := by
  simp only [relayStep, Option.orElse]
  refine ⟨trivial, ?_⟩
  cases ha : lookup p s.current with
  | some e =>
    obtain ⟨c, hc, rfl, hm⟩ := lookup_spec ha
    exact Or.inr ⟨c, Or.inl hc, rfl, hm⟩
  | none =>
    cases hb : lookup p s.previous with
    | some e =>
      obtain ⟨c, hc, rfl, hm⟩ := lookup_spec hb
      exact Or.inr ⟨c, Or.inr hc, rfl, hm⟩
    | none => exact Or.inl rfl

/-! ## 1. Capability path -/

/-- A wrong or missing `<url-key>` is a bare 404: no state change and no other effect (no DO wake,
no SQLite, no relay traffic). -/
theorem gate_rejects (s : RelayState) (k : Option String) (h : k ≠ some s.urlKey) :
    relayStep s (.request k) = (s, [.notFound]) := by
  simp [relayStep, h]

/-- The Durable Object is only ever woken by a request carrying exactly the capability key. -/
theorem wake_requires_key (s : RelayState) (ev : RelayEvent) (h : RelayEffect.wake ∈ (relayStep s ev).2) :
    ev = .request (some s.urlKey) := by
  cases ev with
  | fetch p =>
    rcases (fetch_spec s p).2 with h' | ⟨c, -, h', -⟩ <;> rw [h'] at h <;> simp at h
  | _ =>
    simp only [relayStep] at h
    repeat' split at h
    all_goals simp_all

/-! ## 2. Pairing window -/

/-- Outside an open, unexpired window a join request is rejected and registers nothing. -/
theorem join_outside_window (s : RelayState) (d : Device) (now : Nat) (h : windowOpen s now = false) :
    relayStep s (.join d now) = (s, [.rejected d.id]) := by
  simp [relayStep, h]

/-- A pending registration only ever appears through a join inside an open, unexpired window. -/
theorem pending_requires_window (s : RelayState) (ev : RelayEvent) (d : Device)
    (h : d ∈ (relayStep s ev).1.pending) :
    d ∈ s.pending ∨ ∃ now, ev = .join d now ∧ windowOpen s now = true := by
  cases ev with
  | fetch p => rw [(fetch_spec s p).1] at h; exact Or.inl h
  | join d' now =>
    simp only [relayStep] at h
    split at h
    · rename_i hc
      simp at h hc
      rcases h with h | h
      · exact Or.inl h
      · subst h; exact Or.inr ⟨now, rfl, hc.1.1⟩
    · exact Or.inl h
  | _ =>
    simp only [relayStep] at h
    repeat' split at h
    all_goals simp_all [List.mem_filter]

/-! ## 3. Device approval and revocation -/

/-- Only an approved device key ever reaches an RPC dispatch. -/
theorem dispatch_requires_device (s : RelayState) (ev : RelayEvent) (id : String)
    (h : RelayEffect.dispatch id ∈ (relayStep s ev).2) :
    ∃ d, ev = .rpc d ∧ d ∈ s.devices ∧ d.id = id := by
  cases ev with
  | fetch p =>
    rcases (fetch_spec s p).2 with h' | ⟨c, -, h', -⟩ <;> rw [h'] at h <;> simp at h
  | rpc d =>
    simp only [relayStep] at h
    split at h
    · rename_i hc; simp at h hc; exact ⟨d, rfl, hc, h.symm⟩
    · simp at h
  | closePairing => simp [relayStep] at h
  | _ =>
    simp only [relayStep] at h
    repeat' split at h
    all_goals simp_all

/-- A device key becomes approved only by approving its pending join while the window is open. -/
theorem device_requires_approval (s : RelayState) (ev : RelayEvent) (d : Device)
    (h : d ∈ (relayStep s ev).1.devices) :
    d ∈ s.devices ∨ ∃ now, ev = .approve d.id now ∧ d ∈ s.pending ∧ windowOpen s now = true := by
  cases ev with
  | fetch p => rw [(fetch_spec s p).1] at h; exact Or.inl h
  | approve id now =>
    simp only [relayStep] at h
    split at h
    · rename_i x hf
      split at h
      · rename_i hw
        simp at h
        rcases h with h | h
        · exact Or.inl h
        · subst h
          have hid := List.find?_some hf
          simp at hid
          exact Or.inr ⟨now, by rw [hid], List.mem_of_find?_eq_some hf, hw⟩
      · exact Or.inl h
    · exact Or.inl h
  | _ =>
    simp only [relayStep] at h
    repeat' split at h
    all_goals simp_all [List.mem_filter]

/-- Revocation is immediate: the very next RPC frame of the revoked key is denied. -/
theorem revoke_terminates (s : RelayState) (d : Device) :
    (relayStep (relayStep s (.revoke d.id)).1 (.rpc d)).2 = [.denied d.id] := by
  simp only [relayStep]
  split
  · have : d ∉ (s.devices.filter (·.id != d.id)) := by simp [List.mem_filter]
    simp [this]
  · rename_i hn
    have : d ∉ s.devices := fun hm => by simp [hasId] at hn; exact hn d hm rfl
    simp [this]

/-! ## 4. Two-generation SPA manifest -/

/-- Only assets of the live generations (`current`, `previous`) are ever served. -/
theorem serve_only_live (s : RelayState) (ev : RelayEvent) (g : Nat) (p : String)
    (h : RelayEffect.serve g p ∈ (relayStep s ev).2) :
    ∃ c, (s.current = some c ∨ s.previous = some c) ∧ c.gen = g ∧ p ∈ c.assets := by
  cases ev with
  | fetch q =>
    rcases (fetch_spec s q).2 with h' | ⟨c, hc, h', hm⟩ <;> rw [h'] at h <;> simp at h
    obtain ⟨rfl, rfl⟩ := h
    exact ⟨c, hc, rfl, hm⟩
  | closePairing => simp [relayStep] at h
  | _ =>
    simp only [relayStep] at h
    repeat' split at h
    all_goals simp_all

/-- Staging writes only into a generation newer than both live ones, never above the size cap, and
never touches what is served. -/
theorem stage_isolated (s : RelayState) (g : Nat) (p : String) (n : Nat) :
    (relayStep s (.stage g p n)).1.current = s.current ∧ (relayStep s (.stage g p n)).1.previous = s.previous ∧
    (RelayEffect.stored g p ∈ (relayStep s (.stage g p n)).2 → newer s g = true ∧ n ≤ maxAsset) := by
  simp only [relayStep]
  split <;> simp_all

theorem oversized_rejected (s : RelayState) (g : Nat) (p : String) (n : Nat) (h : maxAsset < n) :
    relayStep s (.stage g p n) = (s, []) := by
  simp [relayStep, Nat.not_le.mpr h]

/-- The live pair changes only by a verified manifest commit, and atomically: the new `current` is the
committed manifest (every asset staged for it), the new `previous` is the old `current`. -/
theorem live_switch_atomic (s : RelayState) (ev : RelayEvent)
    (h : (relayStep s ev).1.current ≠ s.current ∨ (relayStep s ev).1.previous ≠ s.previous) :
    ∃ g as, ev = .commit g as ∧ (relayStep s ev).1.current = some ⟨g, as⟩ ∧
      (relayStep s ev).1.previous = s.current ∧ newer s g = true ∧ ∀ p ∈ as, isStaged s.staged g p = true := by
  cases ev with
  | fetch q => rw [(fetch_spec s q).1] at h; simp at h
  | commit g as =>
    simp only [relayStep] at h ⊢
    split at h
    · rename_i hc
      simp at hc
      refine ⟨g, as, rfl, ?_, ?_, hc.1, hc.2⟩ <;> simp_all
    · simp at h
  | _ =>
    simp only [relayStep] at h
    repeat' split at h
    all_goals simp_all

theorem fetch_current (t : RelayState) (c : Gen) (p : String) (hc : t.current = some c) (hp : p ∈ c.assets) :
    (relayStep t (.fetch p)).2 = [.serve c.gen p] := by
  simp [relayStep, lookup, Option.orElse, hc, hp]

theorem fetch_previous (t : RelayState) (c c' : Gen) (p : String) (hc : t.current = some c) (hp : p ∉ c.assets)
    (hc' : t.previous = some c') (hp' : p ∈ c'.assets) :
    (relayStep t (.fetch p)).2 = [.serve c'.gen p] := by
  simp [relayStep, lookup, Option.orElse, hc, hp, hc', hp']

/-- Open tabs never 404: right after a switch, every asset of the replaced generation is still served. -/
theorem previous_readable (s : RelayState) (g : Nat) (as : List String) (c : Gen)
    (hs : (relayStep s (.commit g as)).1.current = some ⟨g, as⟩) (hc : s.current = some c) (p : String) (hp : p ∈ c.assets) :
    ∃ g', (relayStep (relayStep s (.commit g as)).1 (.fetch p)).2 = [.serve g' p] := by
  by_cases ha : p ∈ as
  · exact ⟨g, fetch_current _ ⟨g, as⟩ p hs ha⟩
  · refine ⟨c.gen, fetch_previous _ ⟨g, as⟩ c p hs ha ?_ hp⟩
    by_cases hk : (newer s g && as.all (isStaged s.staged g)) = true
    · simp only [relayStep, hk, ite_true]; exact hc
    · have hs' : s.current = some ⟨g, as⟩ := by simpa [relayStep, hk] using hs
      rw [hc] at hs'; cases hs'; exact absurd hp ha

/-- Garbage collection spares both live generations: it deletes only rows below the new `current` and
names the new `previous` as the one exception. -/
theorem gc_spares_live (s : RelayState) (ev : RelayEvent) (below : Nat) (keep : Option Nat)
    (h : RelayEffect.gc below keep ∈ (relayStep s ev).2) :
    (∃ c, (relayStep s ev).1.current = some c ∧ below ≤ c.gen) ∧ keep = genOf (relayStep s ev).1.previous := by
  cases ev with
  | fetch q =>
    rcases (fetch_spec s q).2 with h' | ⟨c, -, h', -⟩ <;> rw [h'] at h <;> simp at h
  | closePairing => simp [relayStep] at h
  | _ =>
    simp only [relayStep] at h ⊢
    repeat' split at h
    all_goals simp_all

/-- Closing the pairing window clears the window and every pending attempt, emitting one rejection per pending device. -/
theorem closePairing_clears_pending (s : RelayState) :
    (relayStep s .closePairing).1.window = none ∧
    (relayStep s .closePairing).1.pending = [] ∧
    (relayStep s .closePairing).2 = s.pending.map (fun d => .rejected d.id) := by
  simp [relayStep]

end Elabox
