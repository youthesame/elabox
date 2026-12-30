/**
 * TypeScript twin of `spec/lean/Elabox/Kernel.lean`. Every function mirrors the Lean definition of
 * the same name; `kernel.diff.test.ts` checks state + effects agree with `lake exe oracle` on random
 * crash/conflict traces. Keep the two in lockstep — change Lean first, then this file.
 */
import type {
  Approval,
  Binding,
  Effect,
  Job,
  KEvent,
  KState,
  Op,
  Phase,
  Remote,
  RemoteStep,
  StepCreate,
  StepSync,
  Upload,
} from "@elabox/protocol";

type Out = [KState, Effect[]];

const opEq = (a: Op, b: Op) => JSON.stringify(a) === JSON.stringify(b);
const isUpload = (op: Op): op is { upload: { slotId: number } } => typeof op === "object" && "upload" in op;
const isVerifyStep = (op: Op): op is { verifyStep: { stepId: number; body: string; desired: boolean } } =>
  typeof op === "object" && "verifyStep" in op;

export const lockedObs = (s: KState) => s.remote?.locked ?? false;
export const unlockedObs = (s: KState) => (s.remote ? !s.remote.locked : false);

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

export function plan(a: Approval): Op[] {
  return [
    ...(a.dest === "createNew" ? (["create"] as Op[]) : []),
    ...(a.perms !== null ? (["perms"] as Op[]) : []),
    ...a.slots.map((sl): Op => ({ upload: { slotId: sl.slotId } })),
    ...range(a.tags.length).map((i): Op => ({ tag: { i } })),
    ...range(a.links.length).map((i): Op => ({ link: { i } })),
    ...range(a.steps.length).map((i): Op => ({ step: { i } })),
    ...a.stepGoals.map((g): Op => ({ finishStep: { stepId: g.stepId, body: g.body, desired: g.finished } })),
    "patch",
  ];
}

function approvalValid(s: KState, a: Approval): boolean {
  if (s.job !== null) return false;
  if (new Set(a.slots.map((sl) => sl.slotId)).size !== a.slots.length) return false;
  if (a.dest === "createNew") return s.entityId === null && a.remoteFp === null && a.stepGoals.length === 0;
  const e = a.dest.existing.entityId;
  return s.entityId === e && a.remoteFp !== null && s.base === a.remoteFp;
}

const destId = (a: Approval) => (a.dest === "createNew" ? null : a.dest.existing.entityId);

export function uploadLive(uploads: Upload[], b: Binding): boolean {
  return uploads.some(
    (u) => u.uploadId === b.uploadId && u.sha256 === b.sha256 && u.longName === b.longName && u.storage === b.storage,
  );
}

export function bindAll(bound: Binding[], uploads: Upload[], slots: Approval["slots"]): Binding[] | null {
  const out: Binding[] = [];
  for (const sl of slots) {
    const b = bound.find((b) => b.slotId === sl.slotId && b.sha256 === sl.sha256 && uploadLive(uploads, b));
    if (!b) return null;
    out.push(b);
  }
  return out;
}

function reuseOf(j: Job, r: Remote, op: Op): Binding | null {
  if (!isUpload(op)) return null;
  const sid = op.upload.slotId;
  const sl = j.approval.slots.find((sl) => sl.slotId === sid);
  if (!sl) return null;
  const u = r.uploads.find((u) => u.sha256 === sl.sha256);
  if (!u) return null;
  return { slotId: sid, uploadId: u.uploadId, longName: u.longName, storage: u.storage, sha256: u.sha256 };
}

function stepAlreadyAt(steps: RemoteStep[], op: Op): boolean {
  if (typeof op !== "object" || !("finishStep" in op || "verifyStep" in op)) return false;
  const g = "finishStep" in op ? op.finishStep : op.verifyStep;
  return steps.some((st) => st.stepId === g.stepId && st.body === g.body && st.finished === g.desired);
}

function dropHeadSteps(steps: RemoteStep[], ops: Op[]): Op[] {
  let i = 0;
  while (i < ops.length && stepAlreadyAt(steps, ops[i]!)) i++;
  return ops.slice(i);
}

function reuse(j: Job, r: Remote): Job {
  const p1 = j.pending.filter((op) => reuseOf(j, r, op) === null);
  const p2 = dropHeadSteps(r.steps, p1);
  const j1: Job = {
    ...j,
    pending: p2,
    bound: [...j.bound, ...j.pending.flatMap((op) => reuseOf(j, r, op) ?? [])],
  };
  return p2[0] !== undefined && isVerifyStep(p2[0]) ? { ...j1, phase: "needsReconciliation" } : j1;
}

function opEffect(j: Job, e: number, uploads: Upload[], steps: RemoteStep[], op: Op): Effect | null {
  const approvalId = j.approval.approvalId;
  if (op === "create" || isVerifyStep(op)) return null;
  if (op === "perms") {
    const perms = j.approval.perms;
    return perms && { patchPerms: { approvalId, entityId: e, perms } };
  }
  if (op === "patch") {
    const bindings = bindAll(j.bound, uploads, j.approval.slots);
    return (
      bindings && {
        patchEntity: {
          approvalId,
          entityId: e,
          template: j.approval.template,
          bindings,
          fields: j.approval.fields,
        },
      }
    );
  }
  if ("upload" in op) {
    const slot = j.approval.slots.find((sl) => sl.slotId === op.upload.slotId);
    return slot ? { uploadFile: { approvalId, entityId: e, slot } } : null;
  }
  if ("tag" in op) {
    const tag = j.approval.tags[op.tag.i];
    return tag === undefined ? null : { addTag: { approvalId, entityId: e, tag } };
  }
  if ("link" in op) {
    const link = j.approval.links[op.link.i];
    return link === undefined ? null : { addLink: { approvalId, entityId: e, link } };
  }
  if ("finishStep" in op) {
    const st = steps.find((x) => x.stepId === op.finishStep.stepId);
    return st && st.body === op.finishStep.body && !st.hasDeadline && st.finished !== op.finishStep.desired
      ? { finishJobStep: { approvalId, entityId: e, stepId: op.finishStep.stepId } }
      : null;
  }
  const i = op.step.i;
  const step = j.approval.steps[i];
  return step === undefined ? null : { addStep: { approvalId, entityId: e, i, step } };
}

function writeOk(s: KState, j: Job): boolean {
  const r = s.remote;
  return r !== null && s.fresh && !r.locked && j.expectFp === r.fp;
}

const remoteUploads = (s: KState): Upload[] => s.remote?.uploads ?? [];
const remoteSteps = (s: KState): RemoteStep[] => s.remote?.steps ?? [];

export function drive(s: KState): Out {
  const j = s.job;
  if (!j || j.phase !== "running" || j.inflight !== null) return [s, []];
  const halt = (phase: Phase): Out => [{ ...s, job: { ...j, phase } }, []];
  const [op, ...rest] = j.pending;
  if (op === undefined) return halt("needsReconciliation");
  if (j.entityId === null) {
    if (op !== "create") return halt("needsReconciliation");
    if (lockedObs(s)) return halt("blockedLocked");
    return [
      { ...s, job: { ...j, pending: rest, inflight: "create" } },
      [{ createEntity: { approvalId: j.approval.approvalId } }],
    ];
  }
  const e = j.entityId;
  if (writeOk(s, j)) {
    const eff = opEffect(j, e, remoteUploads(s), remoteSteps(s), op);
    if (eff) return [{ ...s, fresh: false, job: { ...j, pending: rest, inflight: op } }, [eff]];
    return halt("needsReconciliation");
  }
  if (s.fresh) return halt(lockedObs(s) ? "blockedLocked" : "needsReconciliation");
  if (s.awaitingGet) return [s, []];
  return [{ ...s, awaitingGet: true }, [{ getEntity: { entityId: e } }]];
}

const target = (s: KState) => (s.job ? s.job.entityId : s.entityId);

function onObserved(s0: KState, e: number, r: Remote): KState {
  if (target(s0) !== e) return s0;
  const j = s0.job;
  if (!j) return { ...s0, remote: r, fresh: true, awaitingGet: false };
  if (j.inflight !== null) return { ...s0, remote: r, awaitingGet: false };
  const s = { ...s0, remote: r, fresh: true, awaitingGet: false };
  if (j.phase !== "running" && j.phase !== "blockedLocked" && j.phase !== "readFailed") return s;
  if (r.locked) return { ...s, job: { ...j, phase: "blockedLocked" } };
  const f = j.expectFp;
  if (f === null) {
    // Check the first unlocked observation even after retry or restart.
    return r.pristine
      ? { ...s, job: reuse({ ...j, phase: "running", expectFp: r.fp }, r) }
      : { ...s, job: { ...j, phase: "needsReconciliation" } };
  }
  if (f === r.fp) return { ...s, job: reuse({ ...j, phase: "running" }, r) };
  return { ...s, job: { ...j, phase: j.recovering ? "needsReconciliation" : "conflict" } };
}

function onResponse(s: KState, p: (op: Op) => boolean, f: (j: Job) => KState): KState {
  const j = s.job;
  if (!j || j.inflight === null) return s;
  return j.phase === "running" && p(j.inflight) ? f(j) : s;
}

function onUploaded(s: KState, sid: number, u: Upload): KState {
  return onResponse(
    s,
    (op) => opEq(op, { upload: { slotId: sid } }),
    (j) => {
      const sl = j.approval.slots.find((sl) => sl.slotId === sid);
      if (sl && sl.sha256 === u.sha256) {
        const b: Binding = {
          slotId: sid,
          uploadId: u.uploadId,
          longName: u.longName,
          storage: u.storage,
          sha256: u.sha256,
        };
        return { ...s, job: { ...j, inflight: null, bound: [...j.bound, b] } };
      }
      return { ...s, job: { ...j, inflight: null, phase: "needsReconciliation" } };
    },
  );
}

function onDraftStepCreated(s: KState, i: number, sid: number): KState {
  return onResponse(
    s,
    (op) => opEq(op, { step: { i } }),
    (j) => {
      const st = j.approval.steps[i];
      const extra: Op[] = st?.finished ? [{ finishStep: { stepId: sid, body: st.body, desired: true } }] : [];
      return { ...s, job: { ...j, inflight: null, pending: [...extra, ...j.pending] } };
    },
  );
}

function onJobStepToggled(s: KState, sid: number, f: boolean): KState {
  const j = s.job;
  if (!j || j.phase !== "running" || !j.inflight || typeof j.inflight !== "object" || !("finishStep" in j.inflight))
    return s;
  if (j.inflight.finishStep.stepId !== sid) return s;
  return f === j.inflight.finishStep.desired
    ? { ...s, job: { ...j, inflight: null } }
    : { ...s, job: { ...j, inflight: null, phase: "needsReconciliation" } };
}

const isPost = (op: Op) => typeof op === "object" && ("tag" in op || "link" in op);

function recoverJob(j: Job): Job {
  const op = j.inflight;
  if (op === null) return j;
  if (op === "patch") {
    return j.recovering
      ? { ...j, inflight: null, phase: "needsReconciliation" }
      : { ...j, inflight: null, pending: [op, ...j.pending], recovering: true };
  }
  if (typeof op === "object" && "finishStep" in op) {
    return { ...j, inflight: null, pending: [{ verifyStep: op.finishStep }, ...j.pending] };
  }
  return { ...j, inflight: null, phase: "needsReconciliation" };
}

const recoverStep = (r: StepSync): StepSync => (r.phase === "toggling" ? { ...r, phase: "verifying" } : r);
const recoverCreate = (c: StepCreate): StepCreate =>
  c.phase === "creating"
    ? { ...c, phase: "needsReconciliation" }
    : c.phase === "checking"
      ? { ...c, phase: "readFailed" }
      : c;

const stepGets = (e: number, rs: StepSync[]): Effect[] =>
  rs
    .filter((r) => r.phase === "checking" || r.phase === "verifying")
    .map((r) => ({ getStep: { entityId: e, stepId: r.stepId } }));

function onInterrupted(s: KState): Out {
  const steps = s.steps.map(recoverStep);
  const stepCreates = s.stepCreates.map(recoverCreate);
  return [
    { ...s, fresh: false, awaitingGet: false, job: s.job && recoverJob(s.job), steps, stepCreates },
    s.entityId === null ? [] : stepGets(s.entityId, steps),
  ];
}

const setStep = (rs: StepSync[], r: StepSync) => [r, ...rs.filter((x) => x.stepId !== r.stepId)];
const findStep = (s: KState, sid: number) => s.steps.find((r) => r.stepId === sid);
const setCreate = (cs: StepCreate[], c: StepCreate) => [c, ...cs.filter((x) => x.reqId !== c.reqId)];
const findCreate = (s: KState, reqId: number) => s.stepCreates.find((c) => c.reqId === reqId);
const syncLock = (s: KState, locked: boolean): KState => ({ ...s, remote: s.remote && { ...s.remote, locked } });

function onStepDesire(s: KState, sid: number, body: string, d: boolean): Out {
  if (s.entityId === null) return [s, []];
  const r = findStep(s, sid);
  if (r && (r.phase === "toggling" || r.phase === "verifying")) return [s, []];
  return [
    { ...s, steps: setStep(s.steps, { stepId: sid, body, desired: d, phase: "checking" }) },
    [{ getStep: { entityId: s.entityId, stepId: sid } }],
  ];
}

const settle = (r: StepSync, body: string, f: boolean): StepSync => ({
  ...r,
  phase: r.body === body && r.desired === f ? "confirmed" : "needsReconciliation",
});

function onStepObserved(s0: KState, sid: number, body: string, f: boolean, hasDeadline: boolean, locked: boolean): Out {
  const r = findStep(s0, sid);
  if (s0.entityId === null || !r) return [s0, []];
  const s = syncLock(s0, locked);
  if (r.phase === "checking") {
    if (r.body !== body) return [{ ...s, steps: setStep(s.steps, { ...r, phase: "needsReconciliation" }) }, []];
    if (r.desired === f) return [{ ...s, steps: setStep(s.steps, { ...r, phase: "confirmed" }) }, []];
    if (locked) return [{ ...s, steps: setStep(s.steps, { ...r, phase: "blockedLocked" }) }, []];
    if (hasDeadline) return [{ ...s, steps: setStep(s.steps, { ...r, phase: "needsReconciliation" }) }, []];
    return [
      { ...s, steps: setStep(s.steps, { ...r, phase: "toggling" }) },
      [{ toggleStep: { entityId: s.entityId!, stepId: sid } }],
    ];
  }
  if (r.phase === "verifying") return [{ ...s, steps: setStep(s.steps, settle(r, body, f)) }, []];
  return [s, []];
}

function onStepToggled(s: KState, sid: number, body: string, f: boolean): KState {
  const r = findStep(s, sid);
  return r && r.phase === "toggling" ? { ...s, steps: setStep(s.steps, settle(r, body, f)) } : s;
}

function onStepReadFailed(s: KState, sid: number): KState {
  const r = findStep(s, sid);
  if (!r) return s;
  if (r.phase === "checking") return { ...s, steps: setStep(s.steps, { ...r, phase: "readFailed" }) };
  if (r.phase === "verifying") return { ...s, steps: setStep(s.steps, { ...r, phase: "needsReconciliation" }) };
  return s;
}

function onStepAdd(s: KState, reqId: number, body: string): Out {
  if (s.entityId === null) return [s, []];
  const c = findCreate(s, reqId);
  if (c && (c.phase === "creating" || c.phase === "checking")) return [s, []];
  return [
    { ...s, stepCreates: setCreate(s.stepCreates, { reqId, body, phase: "checking" }) },
    [{ checkStepAdd: { entityId: s.entityId, reqId } }],
  ];
}

function onStepAddObserved(s0: KState, reqId: number, locked: boolean): Out {
  const c = findCreate(s0, reqId);
  if (s0.entityId === null || !c) return [s0, []];
  const s = syncLock(s0, locked);
  if (c.phase !== "checking") return [s, []];
  if (locked) return [{ ...s, stepCreates: setCreate(s.stepCreates, { ...c, phase: "blockedLocked" }) }, []];
  return [
    { ...s, stepCreates: setCreate(s.stepCreates, { ...c, phase: "creating" }) },
    [{ createStep: { reqId, entityId: s.entityId!, body: c.body } }],
  ];
}

function onStepCreated(s: KState, reqId: number): KState {
  const c = findCreate(s, reqId);
  return c && c.phase === "creating"
    ? { ...s, stepCreates: setCreate(s.stepCreates, { ...c, phase: "confirmed" }) }
    : s;
}

function onStepAddFailed(s: KState, reqId: number): KState {
  const c = findCreate(s, reqId);
  if (!c) return s;
  if (c.phase === "checking") return { ...s, stepCreates: setCreate(s.stepCreates, { ...c, phase: "readFailed" }) };
  if (c.phase === "creating")
    return { ...s, stepCreates: setCreate(s.stepCreates, { ...c, phase: "needsReconciliation" }) };
  return s;
}

export function handle(s: KState, ev: KEvent): Out {
  switch (ev) {
    case "cancel":
      return [s.job && s.job.inflight === null ? { ...s, job: null } : s, []];
    case "retry": {
      const j = s.job;
      if (j && j.inflight === null && (j.phase === "readFailed" || j.phase === "blockedLocked")) {
        return [{ ...s, fresh: false, awaitingGet: false, job: { ...j, phase: "running" } }, []];
      }
      return [s, []];
    }
    case "tick":
      return [s, []];
    case "posted":
      return [onResponse(s, isPost, (j) => ({ ...s, job: { ...j, inflight: null } })), []];
    case "failed": {
      const j = s.job;
      if (!j) return [{ ...s, awaitingGet: false }, []];
      if (j.inflight !== null)
        return [{ ...s, awaitingGet: false, job: { ...j, inflight: null, phase: "needsReconciliation" } }, []];
      return [{ ...s, awaitingGet: false, job: j.phase === "running" ? { ...j, phase: "readFailed" } : j }, []];
    }
    case "interrupted":
      return onInterrupted(s);
  }
  if ("approve" in ev) {
    const a = ev.approve.a;
    if (!approvalValid(s, a)) return [s, []];
    const job: Job = {
      approval: a,
      entityId: destId(a),
      pending: plan(a),
      bound: [],
      inflight: null,
      expectFp: a.remoteFp,
      recovering: false,
      phase: "running",
    };
    return [{ ...s, fresh: false, awaitingGet: false, localChanged: false, job }, []];
  }
  if ("adopt" in ev) {
    const { entityId, fp } = ev.adopt;
    if (s.job && s.job.phase === "running") return [s, []];
    return [{ ...s, job: null, entityId, base: fp, fresh: false }, []];
  }
  if ("observed" in ev) return [onObserved(s, ev.observed.entityId, ev.observed.remote), []];
  if ("created" in ev) {
    const e = ev.created.entityId;
    return [
      onResponse(
        s,
        (op) => op === "create",
        (j) => ({ ...s, entityId: e, fresh: false, job: { ...j, entityId: e, inflight: null } }),
      ),
      [],
    ];
  }
  if ("permsPatched" in ev) {
    const fp = ev.permsPatched.fp;
    return [
      onResponse(
        s,
        (op) => op === "perms",
        (j) => ({ ...s, job: { ...j, inflight: null, expectFp: fp } }),
      ),
      [],
    ];
  }
  if ("uploaded" in ev) return [onUploaded(s, ev.uploaded.slotId, ev.uploaded.upload), []];
  if ("draftStepCreated" in ev) return [onDraftStepCreated(s, ev.draftStepCreated.i, ev.draftStepCreated.stepId), []];
  if ("jobStepToggled" in ev) return [onJobStepToggled(s, ev.jobStepToggled.stepId, ev.jobStepToggled.finished), []];
  if ("patched" in ev) {
    const fp = ev.patched.fp;
    return [
      onResponse(
        s,
        (op) => op === "patch",
        (j) => ({ ...s, job: null, base: fp, entityId: j.entityId, fresh: false }),
      ),
      [],
    ];
  }
  if ("localEdit" in ev) return [{ ...s, localChanged: true }, []];
  if ("stepDesire" in ev) return onStepDesire(s, ev.stepDesire.stepId, ev.stepDesire.body, ev.stepDesire.finished);
  if ("stepObserved" in ev) {
    const o = ev.stepObserved;
    return onStepObserved(s, o.stepId, o.body, o.finished, o.hasDeadline, o.locked);
  }
  if ("stepToggled" in ev) {
    const t = ev.stepToggled;
    return [onStepToggled(s, t.stepId, t.body, t.finished), []];
  }
  if ("stepReadFailed" in ev) return [onStepReadFailed(s, ev.stepReadFailed.stepId), []];
  if ("stepAdd" in ev) return onStepAdd(s, ev.stepAdd.reqId, ev.stepAdd.body);
  if ("stepAddObserved" in ev) return onStepAddObserved(s, ev.stepAddObserved.reqId, ev.stepAddObserved.locked);
  if ("stepCreated" in ev) return [onStepCreated(s, ev.stepCreated.reqId), []];
  return [onStepAddFailed(s, ev.stepAddFailed.reqId), []];
}

export function step(s: KState, ev: KEvent): Out {
  const [s1, e1] = handle(s, ev);
  const [s2, e2] = drive(s1);
  return [s2, [...e1, ...e2]];
}

export const isWrite = (e: Effect) =>
  "toggleStep" in e ||
  "createStep" in e ||
  "finishJobStep" in e ||
  "createEntity" in e ||
  "patchPerms" in e ||
  "uploadFile" in e ||
  "addTag" in e ||
  "addLink" in e ||
  "addStep" in e ||
  "patchEntity" in e;
