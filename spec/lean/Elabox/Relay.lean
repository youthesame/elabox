import Lean.Data.Json

/-!
# Relay authorization, pairing and the 2-generation SPA manifest (docs/internals/remote-security.md)

`relayStep : RelayState → RelayEvent → RelayState × List RelayEffect` decides every authorization
question of the personal relay:

* the `/s/<url-key>/` capability gate in front of the Durable Object (a wrong or missing key is a
  `notFound` with no other effect: no DO wake, no SQLite, no relay traffic),
* the pairing window (join requests are only registered while it is open and unexpired),
* approved device keys (only they reach an RPC `dispatch`; revocation removes them at once),
* the SPA cache (assets are staged into a generation newer than every live one, the manifest commit
  switches `current` and `previous` in one step, and garbage collection spares both).

The TypeScript twin is `packages/protocol/src/relay.ts`; `lake exe oracle` runs this file for the
differential test (`{"relay": {"state": …, "events": […]}}` lines).
-/

namespace Elabox
open Lean

/-- Largest SPA asset a generation may hold: 7 MiB, under the 8 MB SQLite row limit of a Durable Object. -/
def maxAsset : Nat := 7340032

structure Device where
  id : String
  pubKey : String
deriving Repr, DecidableEq, ToJson, FromJson

structure Gen where
  gen : Nat
  assets : List String
deriving Repr, DecidableEq, ToJson, FromJson

structure Staged where
  gen : Nat
  path : String
deriving Repr, DecidableEq, ToJson, FromJson

structure RelayState where
  urlKey : String
  /-- the pairing window accepts join requests strictly before this instant (`none`: closed) -/
  window : Option Nat
  pending : List Device
  devices : List Device
  current : Option Gen
  previous : Option Gen
  staged : List Staged
deriving Repr, DecidableEq, ToJson, FromJson

inductive RelayEvent where
  /-- a request reached the Worker entrypoint; `key` is the `<url-key>` path segment, if any -/
  | request (key : Option String)
  | openPairing (expires : Nat)
  | closePairing
  | join (device : Device) (now : Nat)
  | approve (id : String) (now : Nat)
  | reject (id : String)
  | revoke (id : String)
  /-- an RPC frame from a session whose device key was proven by signature -/
  | rpc (device : Device)
  | stage (gen : Nat) (path : String) (size : Nat)
  | commit (gen : Nat) (assets : List String)
  | fetch (path : String)
deriving Repr, DecidableEq, ToJson, FromJson

inductive RelayEffect where
  | notFound
  | wake
  | sas (id : String)
  | rejected (id : String)
  | registered (id : String)
  | disconnect (id : String)
  | dispatch (id : String)
  | denied (id : String)
  | stored (gen : Nat) (path : String)
  | activate (gen : Nat)
  /-- delete every stored asset row with `gen < below`, except generation `keep` -/
  | gc (below : Nat) (keep : Option Nat)
  | serve (gen : Nat) (path : String)
deriving Repr, DecidableEq, ToJson, FromJson

def windowOpen (s : RelayState) (now : Nat) : Bool :=
  match s.window with
  | some e => decide (now < e)
  | none => false

def hasId (ds : List Device) (id : String) : Bool := ds.any (·.id == id)

def genOf : Option Gen → Option Nat
  | some g => some g.gen
  | none => none

def above (g : Nat) : Option Gen → Bool
  | some c => decide (c.gen < g)
  | none => true

/-- A generation strictly newer than both live ones: the only place staging may write. -/
def newer (s : RelayState) (g : Nat) : Bool := above g s.current && above g s.previous

def isStaged (st : List Staged) (g : Nat) (p : String) : Bool := st.any fun x => x.gen == g && x.path == p

def lookup (p : String) : Option Gen → Option RelayEffect
  | some c => if c.assets.contains p then some (.serve c.gen p) else none
  | none => none

def relayStep (s : RelayState) : RelayEvent → RelayState × List RelayEffect
  | .request k => if k = some s.urlKey then (s, [.wake]) else (s, [.notFound])
  | .openPairing e => ({ s with window := some e }, [])
  | .closePairing => ({ s with window := none, pending := [] }, s.pending.map fun d => .rejected d.id)
  | .join d now =>
    if windowOpen s now && !hasId s.devices d.id && !hasId s.pending d.id then
      ({ s with pending := s.pending ++ [d] }, [.sas d.id])
    else (s, [.rejected d.id])
  | .approve id now =>
    match s.pending.find? (·.id == id) with
    | some d =>
      let rest := s.pending.filter (·.id != id)
      if windowOpen s now then ({ s with pending := rest, devices := s.devices ++ [d] }, [.registered id])
      else ({ s with pending := rest }, [.rejected id])
    | none => (s, [])
  | .reject id =>
    if hasId s.pending id then ({ s with pending := s.pending.filter (·.id != id) }, [.rejected id]) else (s, [])
  | .revoke id =>
    if hasId s.devices id then ({ s with devices := s.devices.filter (·.id != id) }, [.disconnect id]) else (s, [])
  | .rpc d => if s.devices.contains d then (s, [.dispatch d.id]) else (s, [.denied d.id])
  | .stage g p n =>
    if newer s g && decide (n ≤ maxAsset) then
      ({ s with staged := if isStaged s.staged g p then s.staged else s.staged ++ [⟨g, p⟩] }, [.stored g p])
    else (s, [])
  | .commit g as =>
    if newer s g && as.all (isStaged s.staged g) then
      ({ s with previous := s.current, current := some ⟨g, as⟩, staged := s.staged.filter (fun x => decide (g < x.gen)) },
       [.activate g, .gc g (genOf s.current)])
    else (s, [])
  | .fetch p => (s, [((lookup p s.current).orElse fun _ => lookup p s.previous).getD .notFound])

end Elabox
