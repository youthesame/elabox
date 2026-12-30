import Lean.Elab.Command
import Elabox
open Lean Elab Command

/-!
Built as a default `lake build` target (cached as `.olean` until `Elabox` changes): every theorem in the `Elabox` namespace
may depend only on Lean's standard axioms `propext`, `Classical.choice` and `Quot.sound`. A `sorry`
(`sorryAx`), `native_decide` (`Lean.ofReduceBool`) or any custom `axiom` fails the check.
-/

elab "#check_elabox_axioms" : command => do
  let allowed := [``propext, ``Classical.choice, ``Quot.sound]
  let mut checked : Nat := 0
  for (name, ci) in (← getEnv).constants.toList do
    -- Private declarations carry a module prefix before their source namespace.
    unless (`Elabox).isPrefixOf ((privateToUserName? name).getD name) do continue
    match ci with
    | .axiomInfo _ => throwError "custom axiom {name} declared in Elabox"
    | .thmInfo _ =>
      for ax in ← collectAxioms name do
        unless allowed.contains ax do throwError "theorem {name} depends on axiom {ax}"
      checked := checked + 1
    | _ => pure ()
  if checked == 0 then throwError "no Elabox theorems found"
  logInfo m!"{checked} Elabox theorems depend only on propext, Classical.choice, Quot.sound"

#check_elabox_axioms
