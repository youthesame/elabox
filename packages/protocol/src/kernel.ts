/**
 * Transition-kernel schema: State / Event / Effect of `step(state, observedEvent) -> [state, effects]`.
 *
 * These types are the JSON encoding of `spec/lean/Elabox/Kernel.lean` (Lean's derived ToJson):
 * a nullary constructor is a string, a constructor with arguments is `{ ctor: { arg: value } }`,
 * `Option` is `null | value`. The Lean oracle and the TypeScript kernel exchange exactly these shapes.
 */

export interface Slot {
  slotId: number;
  relPath: string;
  realName: string;
  sha256: string;
}
export type Dest = { existing: { entityId: number } } | "createNew";
/** eLabFTW 6.0.9 permission fields, exactly the PATCH keys (base level + `{"teams","users","teamgroups"}` JSON). */
export interface Perms {
  canread_base: number;
  canread: string;
  canwrite_base: number;
  canwrite: string;
}
export interface DraftStep {
  ordinal: number;
  body: string;
  finished: boolean;
}
export interface StepGoal {
  ordinal: number;
  stepId: number;
  body: string;
  finished: boolean;
}

/**
 * Managed scalar fields of the body PATCH: team catalog ids for category/status. `null` = not declared
 * in the note, so the key is left out of the PATCH (never sent as `null`, which would clear it).
 */
export interface PublishFields {
  title: string;
  category: number | null;
  status: number | null;
}

/** The snapshot a human approved in the Publish review. */
export interface Approval {
  approvalId: number;
  /** compiled HTML with `elabox-slot:<slotId>` tokens in place of attachment URLs */
  template: string;
  slots: Slot[];
  dest: Dest;
  fields: PublishFields;
  tags: string[];
  links: string[];
  steps: DraftStep[];
  stepGoals: StepGoal[];
  perms: Perms | null;
  remoteFp: string | null;
}

export interface Upload {
  uploadId: number;
  realName: string;
  longName: string;
  storage: number;
  sha256: string;
}
export interface Binding {
  slotId: number;
  uploadId: number;
  longName: string;
  storage: number;
  sha256: string;
}
export interface RemoteStep {
  stepId: number;
  body: string;
  finished: boolean;
  hasDeadline: boolean;
}
export interface Remote {
  locked: boolean;
  fp: string;
  uploads: Upload[];
  steps: RemoteStep[];
  /** still exactly as eLabFTW 6.0.9's `POST /{entity}` with `{}` leaves it (nobody populated it yet) */
  pristine: boolean;
}

export type Op =
  | "create"
  | "perms"
  | "patch"
  | { upload: { slotId: number } }
  | { tag: { i: number } }
  | { link: { i: number } }
  | { step: { i: number } }
  | { finishStep: { stepId: number; body: string; desired: boolean } }
  | { verifyStep: { stepId: number; body: string; desired: boolean } };

export type Phase = "running" | "blockedLocked" | "readFailed" | "conflict" | "needsReconciliation";

export interface Job {
  approval: Approval;
  entityId: number | null;
  pending: Op[];
  bound: Binding[];
  inflight: Op | null;
  expectFp: string | null;
  recovering: boolean;
  phase: Phase;
}

export type StepPhase =
  | "checking"
  | "toggling"
  | "creating"
  | "verifying"
  | "confirmed"
  | "readFailed"
  | "blockedLocked"
  | "needsReconciliation";
export interface StepSync {
  stepId: number;
  /** the body the human saw when asking: any other body is another Step, never toggled or confirmed */
  body: string;
  desired: boolean;
  phase: StepPhase;
}
export interface StepCreate {
  reqId: number;
  body: string;
  phase: StepPhase;
}

export interface KState {
  entityId: number | null;
  base: string | null;
  remote: Remote | null;
  fresh: boolean;
  awaitingGet: boolean;
  job: Job | null;
  steps: StepSync[];
  stepCreates: StepCreate[];
  localChanged: boolean;
}

export type KEvent =
  | "cancel"
  | "retry"
  | "tick"
  | "posted"
  | "failed"
  | "interrupted"
  | { approve: { a: Approval } }
  | { adopt: { entityId: number; fp: string } }
  | { observed: { entityId: number; remote: Remote } }
  | { created: { entityId: number } }
  | { permsPatched: { fp: string } }
  | { uploaded: { slotId: number; upload: Upload } }
  | { draftStepCreated: { i: number; stepId: number } }
  | { jobStepToggled: { stepId: number; finished: boolean } }
  | { patched: { fp: string } }
  | { localEdit: { relPath: string; sha256: string } }
  | { stepDesire: { stepId: number; body: string; finished: boolean } }
  | { stepObserved: { stepId: number; body: string; finished: boolean; hasDeadline: boolean; locked: boolean } }
  | { stepToggled: { stepId: number; body: string; finished: boolean } }
  | { stepReadFailed: { stepId: number } }
  | { stepAdd: { reqId: number; body: string } }
  | { stepAddObserved: { reqId: number; locked: boolean } }
  | { stepCreated: { reqId: number } }
  | { stepAddFailed: { reqId: number } };

export type Effect =
  | { getEntity: { entityId: number } }
  | { createEntity: { approvalId: number } }
  | { patchPerms: { approvalId: number; entityId: number; perms: Perms } }
  | { uploadFile: { approvalId: number; entityId: number; slot: Slot } }
  | { addTag: { approvalId: number; entityId: number; tag: string } }
  | { addLink: { approvalId: number; entityId: number; link: string } }
  | { addStep: { approvalId: number; entityId: number; i: number; step: DraftStep } }
  | { finishJobStep: { approvalId: number; entityId: number; stepId: number } }
  | {
      patchEntity: {
        approvalId: number;
        entityId: number;
        template: string;
        bindings: Binding[];
        fields: PublishFields;
      };
    }
  | { getStep: { entityId: number; stepId: number } }
  | { toggleStep: { entityId: number; stepId: number } }
  | { checkStepAdd: { entityId: number; reqId: number } }
  | { createStep: { reqId: number; entityId: number; body: string } };

export const initState = (): KState => ({
  entityId: null,
  base: null,
  remote: null,
  fresh: false,
  awaitingGet: false,
  job: null,
  steps: [],
  stepCreates: [],
  localChanged: false,
});

/** Token the compiler writes where an attachment URL goes; replaced at Publish from a Binding. */
export const slotToken = (slotId: number) => `elabox-slot:${slotId}`;
