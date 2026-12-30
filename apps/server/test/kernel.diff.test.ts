/**
 * Differential test: the TypeScript kernel and `lake exe oracle` (Lean) must agree on the new state
 * AND the exact effect sequence after every event of randomized multi-step crash/conflict traces.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import fc from "fast-check";
import {
  initState,
  type Approval,
  type Binding,
  type Effect,
  type Job,
  type KEvent,
  type KState,
  type Op,
  type Remote,
  type StepPhase,
  type Upload,
} from "@elabox/protocol";
import { step } from "../src/kernel.ts";
import { jsonEq, Oracle } from "./oracle.ts";

// ---- small domains so equalities (ids, hashes, fingerprints) actually collide ----
const sha = fc.constantFrom("a", "b", "c");
const fp = fc.constantFrom("f1", "f2", "f3");
const eid = fc.constantFrom(1, 2);
const sid = fc.constantFrom(1, 2, 3);
const body = fc.constantFrom("weigh", "weigh", "stir");
const upload = fc.record({
  uploadId: fc.nat(9),
  realName: fc.constantFrom("図 1 (試料).png", "d.csv"),
  longName: fc.constantFrom("ab/x.png"),
  storage: fc.constant(1),
  sha256: sha,
});
const remoteStep = fc.record({
  stepId: sid,
  body,
  finished: fc.boolean(),
  hasDeadline: fc.constantFrom(false, false, false, true),
});
const remote: fc.Arbitrary<Remote> = fc.record({
  locked: fc.constantFrom(false, false, false, true),
  fp,
  uploads: fc.array(upload, { maxLength: 2 }),
  steps: fc.array(remoteStep, { maxLength: 3 }),
  pristine: fc.constantFrom(true, true, false),
});
const fields = fc.record({
  title: fc.constant("t"),
  category: fc.option(fc.constant(1), { nil: null }),
  status: fc.option(fc.constant(2), { nil: null }),
});
const draftStep = fc.record({ ordinal: fc.nat(3), body, finished: fc.boolean() });
const stepGoal = fc.record({ ordinal: fc.nat(3), stepId: sid, body, finished: fc.boolean() });
const slot = fc.record({
  slotId: sid,
  relPath: fc.constant("a/図 1 (試料).png"),
  realName: fc.constant("図 1 (試料).png"),
  sha256: sha,
});
const approval: fc.Arbitrary<Approval> = fc.record({
  approvalId: fc.nat(3),
  template: fc.constantFrom("<p>t</p>", '<img src="elabox-slot:1">'),
  slots: fc.array(slot, { maxLength: 3 }),
  dest: fc.oneof(
    fc.constant("createNew" as const),
    eid.map((entityId) => ({ existing: { entityId } })),
  ),
  fields,
  tags: fc.array(fc.constantFrom("PCR", "1,2-dichloroethane"), { maxLength: 2 }),
  links: fc.array(fc.constant("items/3"), { maxLength: 1 }),
  steps: fc.array(draftStep, { maxLength: 2 }),
  stepGoals: fc.array(stepGoal, { maxLength: 2 }),
  perms: fc.option(
    fc.record({
      canread_base: fc.constantFrom(10, 30),
      canread: fc.constant('{"teams":[],"users":[],"teamgroups":[]}'),
      canwrite_base: fc.constant(10),
      canwrite: fc.constant('{"teams":[],"users":[2],"teamgroups":[]}'),
    }),
    { nil: null },
  ),
  remoteFp: fc.option(fp, { nil: null }),
});

const rawEvent: fc.Arbitrary<KEvent> = fc.oneof(
  approval.map((a) => ({ approve: { a } })),
  fc.constantFrom<KEvent>("cancel", "retry", "tick", "posted", "failed", "interrupted"),
  fc.record({ entityId: eid, fp }).map((adopt) => ({ adopt })),
  fc.record({ entityId: eid, remote }).map((observed) => ({ observed })),
  eid.map((entityId) => ({ created: { entityId } })),
  fp.map((f) => ({ permsPatched: { fp: f } })),
  fc.record({ slotId: sid, upload }).map((uploaded) => ({ uploaded })),
  fc.record({ i: fc.nat(2), stepId: sid }).map((draftStepCreated) => ({ draftStepCreated })),
  fc.record({ stepId: sid, finished: fc.boolean() }).map((jobStepToggled) => ({ jobStepToggled })),
  fp.map((f) => ({ patched: { fp: f } })),
  fc.record({ relPath: fc.constant("n.md"), sha256: sha }).map((localEdit) => ({ localEdit })),
  fc.record({ stepId: sid, body, finished: fc.boolean() }).map((stepDesire) => ({ stepDesire })),
  fc
    .record({ stepId: sid, body, finished: fc.boolean(), hasDeadline: fc.boolean(), locked: fc.boolean() })
    .map((stepObserved) => ({ stepObserved })),
  fc.record({ stepId: sid, body, finished: fc.boolean() }).map((stepToggled) => ({ stepToggled })),
  sid.map((stepId) => ({ stepReadFailed: { stepId } })),
  fc.record({ reqId: sid, body: fc.constant("stir") }).map((stepAdd) => ({ stepAdd })),
  fc.record({ reqId: sid, locked: fc.boolean() }).map((stepAddObserved) => ({ stepAddObserved })),
  sid.map((reqId) => ({ stepCreated: { reqId } })),
  sid.map((reqId) => ({ stepAddFailed: { reqId } })),
);

/**
 * Approve (or, while a halted job blocks it, cancel that job): a valid approval for whatever the state allows:
 * `createNew` (no remote fp, no step goals) before the entity exists, `existing` reviewed against the recorded
 * base after — or, while an entity has no base yet (a job that ended before its PATCH), the human `adopt` that
 * records one first. Slot ids are unique so `approvalValid` accepts it.
 */
type ApproveValid = { approveValid: Approval };
const approveValid: fc.Arbitrary<ApproveValid> = fc
  .record({
    a: approval,
    slots: fc.uniqueArray(slot, { maxLength: 3, selector: (sl) => sl.slotId }),
    tags: fc.array(fc.constant("PCR"), { maxLength: 1 }),
    links: fc.array(fc.constant("items/3"), { maxLength: 1 }),
    steps: fc.array(draftStep, { maxLength: 2 }),
    stepGoals: fc.array(stepGoal, { maxLength: 2 }),
    remoteFp: fp,
  })
  .map(({ a, ...rest }) => ({ approveValid: { ...a, ...rest } }));
const adapt = (a: Approval, s: KState): Approval =>
  s.entityId === null
    ? { ...a, dest: "createNew", remoteFp: null, stepGoals: [] }
    : { ...a, dest: { existing: { entityId: s.entityId } }, remoteFp: s.base };

/**
 * A reactive directive answers the oldest outstanding effect (ok / crash / failure / adversarial); `edit`
 * makes an adversarial Step read or toggle answer carry an upstream-edited body.
 */
type Directive = { react: "ok" | "interrupted" | "failed" | "adversarial"; flip: boolean; edit: boolean };
const directive: fc.Arbitrary<Directive> = fc.record({
  react: fc.constantFrom("ok", "ok", "ok", "interrupted", "failed", "adversarial"),
  flip: fc.boolean(),
  edit: fc.constantFrom(false, false, true),
});

function respond(eff: Effect, d: Directive, s: KState): KEvent {
  if (d.react === "interrupted") return "interrupted";
  if (d.react === "failed") {
    if ("getStep" in eff) return { stepReadFailed: { stepId: eff.getStep.stepId } };
    if ("checkStepAdd" in eff || "createStep" in eff) {
      const reqId = "checkStepAdd" in eff ? eff.checkStepAdd.reqId : eff.createStep.reqId;
      return { stepAddFailed: { reqId } };
    }
    return "failed";
  }
  const bad = d.react === "adversarial";
  if ("getEntity" in eff) {
    const boundUploads: Upload[] = (s.job?.bound ?? []).map((b) => ({
      uploadId: b.uploadId,
      realName: "x",
      longName: b.longName,
      storage: b.storage,
      sha256: b.sha256,
    }));
    const extra: Upload[] = d.flip ? [{ uploadId: 4, realName: "x", longName: "ab/x", storage: 1, sha256: "a" }] : [];
    const steps = [1, 2, 3].map((stepId) => ({
      stepId,
      body: bad && stepId === 1 ? "edited upstream" : "weigh",
      finished: d.flip !== (stepId === 2), // every step is observed both finished and unfinished
      hasDeadline: bad && stepId === 3,
    }));
    const expectFp = s.job?.expectFp ?? null;
    const r: Remote = {
      locked: bad && d.flip,
      // adversarial: a remote that always differs from the job's expectation
      fp: bad && !d.flip ? (expectFp === "f3" ? "f2" : "f3") : (expectFp ?? "f1"),
      uploads: bad || expectFp === null ? [] : [...boundUploads, ...extra],
      steps: expectFp === null ? [] : steps,
      // adversarial: a colleague populated a just-created entity before our first GET
      pristine: expectFp === null && !bad,
    };
    return { observed: { entityId: eff.getEntity.entityId, remote: r } };
  }
  if ("createEntity" in eff) return { created: { entityId: d.flip ? 1 : 2 } };
  // the permission PATCH moves the fingerprint the rest of the job must observe
  if ("patchPerms" in eff) return { permsPatched: { fp: d.flip ? "f2" : "f3" } };
  if ("uploadFile" in eff) {
    const sl = eff.uploadFile.slot;
    return {
      uploaded: {
        slotId: sl.slotId,
        upload: { uploadId: 7, realName: sl.realName, longName: "cd/y", storage: 1, sha256: bad ? "zz" : sl.sha256 },
      },
    };
  }
  if ("addTag" in eff || "addLink" in eff) return "posted";
  if ("addStep" in eff) return { draftStepCreated: { i: eff.addStep.i, stepId: (eff.addStep.i % 3) + 1 } };
  if ("finishJobStep" in eff) {
    const inf = s.job?.inflight;
    const desired = inf && typeof inf === "object" && "finishStep" in inf ? inf.finishStep.desired : true;
    return { jobStepToggled: { stepId: eff.finishJobStep.stepId, finished: bad ? !desired : desired } };
  }
  if ("patchEntity" in eff) return { patched: { fp: "f2" } };
  // the body a Step read/toggle answer carries: the one the human saw, unless edited upstream
  const stepBody = (stepId: number) =>
    bad && d.edit ? "edited upstream" : (s.steps.find((x) => x.stepId === stepId)?.body ?? "weigh");
  if ("getStep" in eff) {
    return {
      stepObserved: {
        stepId: eff.getStep.stepId,
        body: stepBody(eff.getStep.stepId),
        finished: d.flip,
        hasDeadline: bad && !d.flip,
        locked: bad && d.flip,
      },
    };
  }
  if ("toggleStep" in eff) {
    const { stepId } = eff.toggleStep;
    const r = s.steps.find((x) => x.stepId === stepId);
    return { stepToggled: { stepId, body: stepBody(stepId), finished: bad ? !r?.desired : !!r?.desired } };
  }
  if ("checkStepAdd" in eff) return { stepAddObserved: { reqId: eff.checkStepAdd.reqId, locked: bad && d.flip } };
  return { stepCreated: { reqId: eff.createStep.reqId } };
}

/** Materialize a trace: reactive directives are resolved against the TS kernel's outstanding effects. */
function materialize(items: (KEvent | Directive | ApproveValid)[]): KEvent[] {
  let s = initState();
  const outstanding: Effect[] = [];
  const events: KEvent[] = [];
  for (const it of items) {
    let ev: KEvent;
    if (typeof it === "object" && "react" in it) {
      const eff = outstanding.shift();
      if (!eff) continue;
      ev = respond(eff, it, s);
    } else if (typeof it === "object" && "approveValid" in it) {
      // a halted job is cancelled by the human first, as the review UI requires; an entity without a
      // recorded base is adopted first, as the review's "remote changed" blocker requires
      if (s.job === null)
        ev =
          s.entityId !== null && s.base === null
            ? { adopt: { entityId: s.entityId, fp: "f1" } }
            : { approve: { a: adapt(it.approveValid, s) } };
      else if (s.job.phase !== "running" && s.job.inflight === null) ev = "cancel";
      else continue;
    } else ev = it;
    const [s2, effs] = step(s, ev);
    s = s2;
    outstanding.push(...effs);
    events.push(ev);
  }
  return events;
}

const trace = fc.array(
  fc.oneof(
    { weight: 1, arbitrary: rawEvent },
    { weight: 1, arbitrary: approveValid },
    { weight: 8, arbitrary: directive },
  ),
  { minLength: 1, maxLength: 160, size: "max" },
);

/**
 * Named transitions a trace exercised (`prev --ev--> next`), on top of every phase and effect kind. Each is
 * credited from the event that decides it, never from a later halt that merely co-occurs (e.g. `drive`
 * stopping on a missing upload).
 */
function transitions(prev: KState, ev: KEvent, next: KState, resent: boolean, out: Set<string>) {
  if (typeof ev === "object" && ("stepObserved" in ev || "stepToggled" in ev)) {
    const o = "stepObserved" in ev ? ev.stepObserved : ev.stepToggled;
    const r = prev.steps.find((x) => x.stepId === o.stepId);
    const n = next.steps.find((x) => x.stepId === o.stepId);
    if (r && r.body !== o.body && r.phase !== n?.phase && n?.phase === "needsReconciliation")
      out.add("step body edited→needsReconciliation");
    if (r && r.phase !== "confirmed" && n?.phase === "confirmed") out.add("step confirmed");
  }
  if (typeof ev === "object" && "approve" in ev && prev.job === null && next.job !== null)
    out.add(ev.approve.a.dest === "createNew" ? "approve:createNew" : "approve:existing");
  const j = prev.job;
  if (!j) return;
  if (ev === "interrupted" && j.inflight === "patch" && j.recovering && next.job?.phase === "needsReconciliation")
    out.add("second patch interrupt→needsReconciliation");
  if (
    typeof ev === "object" &&
    "permsPatched" in ev &&
    j.inflight === "perms" &&
    next.job?.expectFp === ev.permsPatched.fp
  )
    out.add("permsPatched→expectFp");
  if (typeof ev === "object" && "patched" in ev && j.inflight === "patch" && next.job === null) {
    out.add(j.approval.dest === "createNew" ? "patched:createNew" : "patched:existing");
    if (resent) out.add("recovering→resend→patched");
  }
  // an unlocked observation the job actually judges (onObserved's fingerprint branch)
  if (typeof ev !== "object" || !("observed" in ev) || ev.observed.entityId !== j.entityId) return;
  if (j.inflight !== null || !["running", "blockedLocked", "readFailed"].includes(j.phase)) return;
  const r = ev.observed.remote;
  const f = j.expectFp;
  if (!r.locked && f === null && next.job) {
    if (r.pristine && next.job.expectFp === r.fp) out.add("pristine first observation→expectFp");
    if (!r.pristine && next.job.phase === "needsReconciliation" && next.job.expectFp === null)
      out.add("populated first observation→needsReconciliation");
  }
  if (r.locked || f === null) return;
  if (f !== r.fp) {
    if (j.recovering && next.job?.phase === "needsReconciliation") out.add("recovering→needsReconciliation");
    return;
  }
  const v = j.pending[0];
  if (typeof v === "object" && "verifyStep" in v) {
    const { stepId, body, desired } = v.verifyStep;
    const at = r.steps.some((st) => st.stepId === stepId && st.body === body && st.finished === desired);
    if (at && next.job !== null && next.job.pending[0] !== v) out.add("verifyStep→resolved");
    if (!at && next.job?.phase === "needsReconciliation" && next.job.pending[0] === v)
      out.add("verifyStep→needsReconciliation");
  }
}

// ---- arbitrary (also unreachable / invariant-breaking) kernel states ----
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.constantFrom<Op>("create", "perms", "patch"),
  sid.map((slotId) => ({ upload: { slotId } })),
  fc.nat(2).map((i) => ({ tag: { i } })),
  fc.nat(1).map((i) => ({ link: { i } })),
  fc.nat(2).map((i) => ({ step: { i } })),
  fc.record({ stepId: sid, body, desired: fc.boolean() }).map((finishStep) => ({ finishStep })),
  fc.record({ stepId: sid, body, desired: fc.boolean() }).map((verifyStep) => ({ verifyStep })),
);
const binding: fc.Arbitrary<Binding> = fc.record({
  slotId: sid,
  uploadId: fc.nat(9),
  longName: fc.constantFrom("ab/x.png", "cd/y"),
  storage: fc.constant(1),
  sha256: sha,
});
const job: fc.Arbitrary<Job> = fc.record({
  approval,
  entityId: fc.option(eid, { nil: null }),
  pending: fc.array(op, { maxLength: 4 }),
  bound: fc.array(binding, { maxLength: 2 }),
  inflight: fc.option(op, { nil: null }),
  expectFp: fc.option(fp, { nil: null }),
  recovering: fc.boolean(),
  phase: fc.constantFrom("running", "running", "blockedLocked", "readFailed", "conflict", "needsReconciliation"),
});
const stepPhase = fc.constantFrom<StepPhase>(
  "checking",
  "toggling",
  "creating",
  "verifying",
  "confirmed",
  "readFailed",
  "blockedLocked",
  "needsReconciliation",
);
const kstate: fc.Arbitrary<KState> = fc.record({
  entityId: fc.option(eid, { nil: null }),
  base: fc.option(fp, { nil: null }),
  remote: fc.option(remote, { nil: null }),
  fresh: fc.boolean(),
  awaitingGet: fc.boolean(),
  job: fc.option(job, { nil: null, freq: 3 }),
  steps: fc.array(fc.record({ stepId: sid, body, desired: fc.boolean(), phase: stepPhase }), { maxLength: 3 }),
  stepCreates: fc.array(fc.record({ reqId: sid, body: fc.constant("stir"), phase: stepPhase }), { maxLength: 3 }),
  localChanged: fc.boolean(),
});

describe("Lean oracle ⇔ TypeScript kernel", () => {
  let oracle: Oracle;
  beforeAll(() => {
    oracle = new Oracle();
  });
  afterAll(() => oracle.close());

  test("100% agreement on newState and effects[] over random crash/conflict traces", async () => {
    const runs = new Map<string, number>(); // transition → number of runs that fired it
    await fc.assert(
      fc.asyncProperty(trace, async (items) => {
        const events = materialize(items);
        const lean = await oracle.run<KState, KEvent, Effect>(initState(), events);
        const reached = new Set<string>();
        let s = initState();
        let resent = false;
        events.forEach((ev, i) => {
          const [s2, effs] = step(s, ev);
          const actual = { state: s2, effects: effs };
          if (!jsonEq(actual, lean[i])) expect(actual, `event #${i} ${JSON.stringify(ev)}`).toEqual(lean[i]);
          transitions(s, ev, s2, resent, reached);
          // the in-flight PATCH was re-emitted by a recovering job (cleared once that job ends)
          resent = s2.job !== null && (resent || (!!s.job?.recovering && effs.some((e) => "patchEntity" in e)));
          s = s2;
          if (s.job) reached.add(s.job.phase);
          for (const e of effs) reached.add(Object.keys(e)[0]!);
        });
        for (const k of reached) runs.set(k, (runs.get(k) ?? 0) + 1);
      }),
      { numRuns: 4000, seed: 20261209 },
    );
    // the generator must actually drive every Publish / recovery path end to end
    const required = [
      "approve:existing",
      "approve:createNew",
      "patched:existing",
      "patched:createNew",
      "pristine first observation→expectFp",
      "populated first observation→needsReconciliation",
      "step body edited→needsReconciliation",
      "step confirmed",
      "recovering→resend→patched",
      "recovering→needsReconciliation",
      "second patch interrupt→needsReconciliation",
      "permsPatched→expectFp",
      "verifyStep→resolved",
      "verifyStep→needsReconciliation",
      "needsReconciliation",
      "conflict",
      "blockedLocked",
      "readFailed",
      "createEntity",
      "patchPerms",
      "uploadFile",
      "addStep",
      "finishJobStep",
      "patchEntity",
      "toggleStep",
      "createStep",
    ];
    console.info(
      "kernel differential coverage (runs of 4000):",
      Object.fromEntries(required.map((k) => [k, runs.get(k) ?? 0])),
    );
    for (const k of required) expect(runs.get(k) ?? 0, k).toBeGreaterThan(0);
  });

  test("100% agreement from arbitrary (also unreachable / invariant-breaking) states", async () => {
    await fc.assert(
      fc.asyncProperty(kstate, fc.array(rawEvent, { maxLength: 15 }), async (s0, events) => {
        const lean = await oracle.run<KState, KEvent, Effect>(s0, events);
        let s = s0;
        events.forEach((ev, i) => {
          const [s2, effs] = step(s, ev);
          const actual = { state: s2, effects: effs };
          if (!jsonEq(actual, lean[i])) expect(actual, `event #${i} ${JSON.stringify(ev)}`).toEqual(lean[i]);
          s = s2;
        });
      }),
      { numRuns: 3000, seed: 7 },
    );
  });
});
