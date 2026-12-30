/**
 * Outbox runner: the only place kernel effects touch the network. Every `step` result is committed to
 * `state.sqlite` before its effects run (the in-flight op is checkpointed before the request leaves),
 * so a crash at any point restarts from a durable state; recovery feeds `interrupted`, and the kernel
 * decides (proved in Lean) that non-idempotent requests are never re-sent blindly.
 */
import { readMeta, renderTemplate } from "@elabox/notemd";
import type { Approval, Effect, ElabEntity, ElabStep, KEvent, Remote } from "@elabox/protocol";
import { ElabClient, LostResponse } from "./elab.ts";
import { step } from "./kernel.ts";
import type { BaseSnapshot, BindingRow, IndexStore, LocalSlotSnap, StateStore } from "./store.ts";
import { contentFp, fingerprint, permsOf, snapshot } from "./util.ts";

interface Outcome {
  ev: KEvent;
  base?: {
    source?: string;
    remote: BaseSnapshot;
    completedSteps?: { ordinal: number; body: string; finished: boolean }[];
  };
}

export class Outbox {
  private running = new Map<number, Promise<void>>();

  private state: StateStore;
  private index: IndexStore;
  private client: ElabClient;
  private baseUrl: string;
  private scope: string;
  private onChange: (b: BindingRow) => void;

  constructor(
    state: StateStore,
    index: IndexStore,
    client: ElabClient,
    baseUrl: string,
    scope: string,
    onChange: (b: BindingRow) => void = () => {},
  ) {
    this.state = state;
    this.index = index;
    this.client = client;
    this.baseUrl = baseUrl;
    this.scope = scope;
    this.onChange = onChange;
  }

  /**
   * Feed an event to a binding's kernel and execute the resulting effects until quiescent. `check` runs when the
   * event's turn comes: a throw drops it.
   */
  dispatch(bindingId: number, ev: KEvent, check?: (b: BindingRow) => void): Promise<void> {
    const prev = this.running.get(bindingId) ?? Promise.resolve();
    const next = prev.then(() => {
      check?.(this.state.bindingById(bindingId));
      return this.processQueue(bindingId, [{ ev }]);
    });
    this.running.set(
      bindingId,
      next.catch(() => {}),
    );
    return next;
  }

  /**
   * Atomically commit pinned blobs + approval + initial job checkpoint in one SQLite transaction,
   * resolve once durable, and continue running network effects on the binding's serialized queue.
   */
  approve(
    bindingId: number,
    commitApproval: (b: BindingRow) => Approval,
    underLock: <T>(fn: () => T) => Promise<T> = async (fn) => fn(),
  ): Promise<void> {
    const prev = this.running.get(bindingId) ?? Promise.resolve();
    let ackOk!: () => void;
    let ackErr!: (e: unknown) => void;
    const ack = new Promise<void>((res, rej) => {
      ackOk = res;
      ackErr = rej;
    });
    const next = prev.then(async () => {
      let effects: Effect[];
      try {
        effects = await underLock(() =>
          this.state.tx(() => {
            const b = this.state.bindingById(bindingId);
            const a = commitApproval(b);
            const [k, effs] = step(b.kernel, { approve: { a } });
            if (k.job?.approval.approvalId !== a.approvalId) {
              throw new Error("approval rejected by the kernel (stale or conflicting state)");
            }
            this.state.saveKernel(bindingId, k);
            return effs;
          }),
        );
        ackOk();
      } catch (e) {
        ackErr(e);
        return;
      }
      this.notify(bindingId);
      await this.runEffects(bindingId, effects);
    });
    this.running.set(
      bindingId,
      next.catch(() => {}),
    );
    return ack;
  }

  /**
   * Adopt the live remote entity as the new 3-way base (persisting full BaseSnapshot atomically). The GET
   * runs on the binding's serialized queue, so it can never observe a pre-PATCH entity of a job that
   * completes meanwhile.
   */
  adopt(
    bindingId: number,
    /** Rewrites the note from that same observation (`notes.pull`); its text and files join the new base. */
    rewrite?: (e: ElabEntity) => Promise<{ source: string; localSlots: LocalSlotSnap[] }>,
    check?: (b: BindingRow) => void,
  ): Promise<void> {
    const prev = this.running.get(bindingId) ?? Promise.resolve();
    const next = prev.then(async () => {
      const b = this.state.bindingById(bindingId);
      check?.(b);
      if (b.kernel.job?.phase === "running") throw new Error("cannot adopt while a publish job is running");
      const id = b.entityId ?? b.kernel.job?.entityId ?? null;
      if (id === null) throw new Error("no remote entity to adopt");
      const e = await this.client.entity(b.entityType, id);
      this.index.putEntity(b.entityType, e);
      const [k, effects] = step(b.kernel, { adopt: { entityId: e.id, fp: fingerprint(e) } });
      const note = await rewrite?.(e);
      this.state.saveKernel(
        bindingId,
        k,
        {
          source: note?.source,
          remote: snapshot(e, note?.localSlots ?? b.baseRemote?.localSlots ?? []),
        },
        b.kernel.job && !k.job ? { approvalId: b.kernel.job.approval.approvalId, outcome: "cancelled" } : undefined,
      );
      this.notify(bindingId);
      await this.runEffects(bindingId, effects);
    });
    this.running.set(
      bindingId,
      next.catch(() => {}),
    );
    return next;
  }

  /** Crash recovery at startup: scoped to current (baseUrl, scope) bindings only. */
  async recover(): Promise<void> {
    for (const id of this.state.bindingIds(this.baseUrl, this.scope)) {
      // One faulty binding row (even an undecodable one) must never abort startup recovery of the others.
      try {
        const b = this.state.bindingById(id);
        const busy =
          b.kernel.job !== null ||
          b.kernel.steps.some((s) => ["checking", "toggling", "verifying"].includes(s.phase)) ||
          b.kernel.stepCreates.some((c) => ["checking", "creating"].includes(c.phase));
        if (busy) await this.dispatch(id, "interrupted");
      } catch (e) {
        console.error(`elabox: recovery of binding #${id} failed`, e);
      }
    }
  }

  private async runEffects(bindingId: number, initialEffects: Effect[]): Promise<void> {
    const queue: Outcome[] = [];
    for (const eff of initialEffects) {
      queue.push(await this.execute(this.state.bindingById(bindingId), eff));
    }
    if (queue.length) await this.processQueue(bindingId, queue);
  }

  private async processQueue(bindingId: number, queue: Outcome[]): Promise<void> {
    while (queue.length) {
      const { ev, base } = queue.shift()!;
      const b = this.state.bindingById(bindingId);
      const [k, effects] = step(b.kernel, ev);
      const job = k.job === null ? b.kernel.job : null; // the one this event ended
      this.state.saveKernel(
        bindingId,
        k,
        job ? base : undefined,
        job ? { approvalId: job.approval.approvalId, outcome: base ? "published" : "cancelled" } : undefined,
      );
      this.notify(bindingId);
      for (const eff of effects) {
        queue.push(await this.execute(this.state.bindingById(bindingId), eff));
      }
    }
  }

  /**
   * Tell subscribers about a durable checkpoint. They only observe it: a throwing subscriber must never
   * fail an approval that is already committed or stop the Outbox mid-job (a stuck `running` job).
   */
  private notify(bindingId: number) {
    try {
      this.onChange(this.state.bindingById(bindingId));
    } catch (e) {
      console.error(`elabox: change subscriber of binding #${bindingId} failed`, e);
    }
  }

  /** Run one effect; any throw (network, lost response, corrupt stored payload) becomes its failure event. */
  private async execute(b: BindingRow, eff: Effect): Promise<Outcome> {
    try {
      return await this.perform(b, eff);
    } catch (e) {
      return { ev: failureEvent(eff, e) };
    }
  }

  private async perform(b: BindingRow, eff: Effect): Promise<Outcome> {
    const t = b.entityType;
    const c = this.client;
    if ("getEntity" in eff) {
      const e = await c.entity(t, eff.getEntity.entityId);
      this.index.putEntity(t, e);
      const j = b.kernel.job;
      // the first observation of a new entity must see its Steps to judge `pristine`
      const needSteps = !!j && (j.expectFp === null || j.approval.steps.length > 0 || j.approval.stepGoals.length > 0);
      const rawSteps: ElabStep[] = Array.isArray(e.steps)
        ? e.steps
        : needSteps
          ? ((await c.request("GET", `${t}/${eff.getEntity.entityId}/steps`)).json as ElabStep[])
          : [];
      const remote: Remote = {
        locked: e.locked === 1,
        fp: fingerprint(e),
        uploads: (e.uploads ?? []).map((u) => ({
          uploadId: u.id,
          realName: u.real_name,
          longName: u.long_name,
          storage: u.storage,
          sha256: u.hash,
        })),
        steps: rawSteps.map((s) => ({
          stepId: s.id,
          body: s.body,
          finished: s.finished === 1,
          hasDeadline: s.deadline !== null && s.deadline !== "",
        })),
        // eLabFTW 6.0.9 `POST /{entity}` with `{}` creates `body: null`, `metadata: null`, no uploads, no Steps
        pristine:
          e.body === null &&
          e.metadata === null &&
          Array.isArray(e.uploads) &&
          e.uploads.length === 0 &&
          rawSteps.length === 0,
      };
      return { ev: { observed: { entityId: e.id, remote } } };
    }
    if ("createEntity" in eff)
      return { ev: { created: { entityId: ElabClient.idFrom(await c.request("POST", t, {})) } } };
    if ("patchPerms" in eff) {
      const { entityId, perms } = eff.patchPerms;
      const e = (await c.request("PATCH", `${t}/${entityId}`, perms)).json as ElabEntity;
      this.index.putEntity(t, e);
      if (JSON.stringify(permsOf(e)) !== JSON.stringify(perms)) throw new Error("permissions not applied as approved");
      // the new expectation may only move the permission half: a concurrent body/title/… edit must not be adopted
      if (contentFp(e) !== b.kernel.job!.expectFp!.split(":")[0]) {
        throw new Error("remote entry changed during permission update");
      }
      return { ev: { permsPatched: { fp: fingerprint(e) } } };
    }
    if ("uploadFile" in eff) {
      const { entityId, slot } = eff.uploadFile;
      const form = new FormData();
      form.append("file", new Blob([this.state.blob(slot.sha256) as Uint8Array<ArrayBuffer>]), slot.realName);
      const uid = ElabClient.idFrom(await c.request("POST", `${t}/${entityId}/uploads`, form));
      const u = await c.upload(t, entityId, uid);
      return {
        ev: {
          uploaded: {
            slotId: slot.slotId,
            upload: {
              uploadId: u.id,
              realName: u.real_name,
              longName: u.long_name,
              storage: u.storage,
              sha256: u.hash,
            },
          },
        },
      };
    }
    if ("addTag" in eff) {
      await c.request("POST", `${t}/${eff.addTag.entityId}/tags`, { tag: eff.addTag.tag });
      return { ev: "posted" };
    }
    if ("addLink" in eff) {
      const [kind, id] = eff.addLink.link.split("/");
      // 6.0.9 trap: Content-Type: application/json is mandatory even for an empty body.
      await c.request("POST", `${t}/${eff.addLink.entityId}/${kind}_links/${id}`, {});
      return { ev: "posted" };
    }
    if ("addStep" in eff) {
      const { entityId, i, step: draft } = eff.addStep;
      const sid = ElabClient.idFrom(await c.request("POST", `${t}/${entityId}/steps`, { body: draft.body }));
      this.state.linkLocalStep(b.id, draft.ordinal, sid);
      return { ev: { draftStepCreated: { i, stepId: sid } } };
    }
    if ("finishJobStep" in eff) {
      const { entityId, stepId } = eff.finishJobStep;
      const op = b.kernel.job!.inflight;
      const body = op && typeof op === "object" && "finishStep" in op ? op.finishStep.body : null;
      const s = (await c.request("PATCH", `${t}/${entityId}/steps/${stepId}`, { action: "finish" })).json as ElabStep;
      // a Step edited upstream after the preflight GET is not the Step the reviewer approved finishing
      if (s.id !== stepId || s.body !== body) throw new Error("step changed during the finish toggle");
      return { ev: { jobStepToggled: { stepId, finished: s.finished === 1 } } };
    }
    if ("patchEntity" in eff) {
      const p = eff.patchEntity;
      const job = b.kernel.job!;
      const body = renderTemplate(p.template, job.approval.slots, p.bindings);
      // explicit projection: an undeclared category/status is left out, never sent as `null` (which clears it)
      const { title, category, status } = p.fields;
      const source = this.state.approvalSource(p.approvalId);
      // the date is outside the kernel's fields (and the fingerprint): sent only when the note moved it
      const { date } = readMeta(source);
      const payload = {
        title,
        ...(date !== undefined && date !== b.baseRemote?.date && { date }),
        ...(category !== null && { category }),
        ...(status !== null && { status }),
        body,
        content_type: 1,
      };
      const localSlots = job.approval.slots.map(({ relPath, realName, sha256 }) => ({ relPath, realName, sha256 }));
      const candidates = [
        ...job.approval.steps,
        ...job.approval.stepGoals.map(({ ordinal, body, finished }) => ({ ordinal, body, finished })),
      ];
      const e = (await c.request("PATCH", `${t}/${p.entityId}`, payload)).json as ElabEntity;
      this.index.putEntity(t, e);
      const finalSteps = e.steps;
      const currentLocals = this.state.localSteps(b.id);
      // Only clear local step rows whose remote state is confirmed in the final PATCH response itself:
      // without its Steps (never the stale pre-PATCH GET) every local row is kept.
      const completedSteps = candidates.filter((st) => {
        if (!Array.isArray(finalSteps)) return false;
        const row = currentLocals.find((l) => l.ordinal === st.ordinal);
        if (!row) return false;
        if (row.remoteStepId === null) return false;
        const obs = finalSteps.find((x) => x.id === row.remoteStepId);
        if (!obs) {
          // Step disappeared remotely before final observation: unlink so user does not lose the draft step
          this.state.unlinkLocalStep(b.id, st.ordinal);
          return false;
        }
        // an upstream body edit keeps the local row: the user's text is never lost
        return obs.body === st.body && (obs.finished === 1) === st.finished;
      });
      return {
        ev: { patched: { fp: fingerprint(e) } },
        base: { source, remote: snapshot(e, localSlots), completedSteps },
      };
    }
    if ("getStep" in eff) {
      const { entityId, stepId } = eff.getStep;
      const [entity, stepsRes] = await Promise.all([c.entity(t, entityId), c.request("GET", `${t}/${entityId}/steps`)]);
      const allSteps = stepsRes.json as ElabStep[];
      this.index.putEntity(t, entity);
      this.index.putSteps(t, entityId, allSteps);
      const s = allSteps.find((x) => x.id === stepId);
      if (!s) return { ev: { stepReadFailed: { stepId } } };
      return {
        ev: {
          stepObserved: {
            stepId,
            body: s.body,
            finished: s.finished === 1,
            hasDeadline: s.deadline !== null && s.deadline !== "",
            locked: entity.locked === 1,
          },
        },
      };
    }
    if ("toggleStep" in eff) {
      const { entityId, stepId } = eff.toggleStep;
      const s = (await c.request("PATCH", `${t}/${entityId}/steps/${stepId}`, { action: "finish" })).json as ElabStep;
      // an answer about another Step proves nothing: re-read it (`interrupted` → verifying), never confirm
      if (s.id !== stepId) throw new Error("finish toggle answered for another step");
      this.index.patchStep(t, entityId, s);
      return { ev: { stepToggled: { stepId, body: s.body, finished: s.finished === 1 } } };
    }
    if ("checkStepAdd" in eff) {
      const { entityId, reqId } = eff.checkStepAdd;
      const entity = await c.entity(t, entityId);
      this.index.putEntity(t, entity);
      return { ev: { stepAddObserved: { reqId, locked: entity.locked === 1 } } };
    }
    const { reqId, entityId, body } = eff.createStep;
    const sid = ElabClient.idFrom(await c.request("POST", `${t}/${entityId}/steps`, { body }));
    this.index.appendStep(t, entityId, {
      id: sid,
      body,
      ordering: 0,
      finished: 0,
      finished_time: null,
      deadline: null,
    });
    return { ev: { stepCreated: { reqId } } };
  }
}

/**
 * The event a thrown effect reports. Reads fail as reads; a write whose response was lost (or a toggle,
 * whose outcome is always re-read) reports `interrupted`; any other write failure — including a throw
 * before the request left — stops the job via `failed` (in-flight op → `needsReconciliation`).
 */
function failureEvent(eff: Effect, e: unknown): KEvent {
  if ("getEntity" in eff) return "failed";
  if ("getStep" in eff) return { stepReadFailed: { stepId: eff.getStep.stepId } };
  if ("checkStepAdd" in eff) return { stepAddFailed: { reqId: eff.checkStepAdd.reqId } };
  if ("toggleStep" in eff || e instanceof LostResponse) return "interrupted";
  if ("createStep" in eff) return { stepAddFailed: { reqId: eff.createStep.reqId } };
  return "failed";
}
