import Elabox.Kernel
import Elabox.Relay
open Lean Elabox

/-- JSONL oracle. Each stdin line `{"state": State, "events": [Event]}` yields one stdout line
`[{"state": State, "effects": [Effect]}, ...]` with the result after every event; a line
`{"relay": {"state": RelayState, "events": [RelayEvent]}}` does the same for `relayStep`. -/
structure Trace (σ ε : Type) where
  state : σ
  events : List ε
deriving FromJson

structure Out (σ φ : Type) where
  state : σ
  effects : List φ
deriving ToJson

def run {σ ε φ : Type} (f : σ → ε → σ × List φ) (t : Trace σ ε) : List (Out σ φ) :=
  (t.events.foldl (fun (acc : σ × List (Out σ φ)) ev =>
    let (s, es) := f acc.1 ev
    (s, { state := s, effects := es } :: acc.2)) (t.state, [])).2.reverse

def answer (j : Json) : Except String Json :=
  match j.getObjVal? "relay" with
  | .ok r => return toJson (run relayStep (← fromJson? (α := Trace RelayState RelayEvent) r))
  | .error _ => return toJson (run step (← fromJson? (α := Trace State Event) j))

partial def loop (stdin : IO.FS.Stream) (stdout : IO.FS.Stream) : IO Unit := do
  let line ← stdin.getLine
  if line.isEmpty then return
  let out : Json := match Json.parse line >>= answer with
    | .ok j => j
    | .error err => Json.mkObj [("error", err)]
  stdout.putStrLn out.compress
  stdout.flush
  loop stdin stdout

def main : IO Unit := do
  loop (← IO.getStdin) (← IO.getStdout)
