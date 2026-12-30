import { posix } from "node:path";
import {
  compile,
  decodeAttr,
  htmlToMarkdown,
  parseFrontmatter,
  relPath,
  relRef,
  splitFrontmatter,
  type CompileResult,
} from "@elabox/notemd";
import {
  blockerText,
  hasSharedTargets,
  levelOf,
  parsePerms,
  permsOf,
  type Approval,
  type AttachmentPlanRow,
  type DraftStep,
  type ElabCatalogEntry,
  type ElabEntity,
  type EntityType,
  type FieldDiff,
  type NoteMeta,
  type Perms,
  type PublishBlocker,
  type PublishFields,
  type PublishReview,
  type PublishStatus,
  type RpcMethods,
  type StepGoal,
  type VersionKind,
} from "@elabox/protocol";
import type { Outbox } from "./outbox.ts";
import type { BindingRow, LocalSlotSnap, StateStore } from "./store.ts";
import {
  entityLinks,
  entityTags,
  fingerprint,
  LINK_RE,
  noteDirOf,
  proxiedHtml,
  renderedHtml,
  sha256,
  titleOf,
  uploadRefs,
  visibilityPerms,
} from "./util.ts";
import { Disconnected, TooLarge, visiblePath, type Workspace } from "./workspace.ts";

export interface PinnedReviewAsset {
  bytes: Uint8Array;
  realName: string;
}

interface PendingReview {
  bindingId: number;
  entityType: EntityType;
  baseFp: string | null;
  approval: Omit<Approval, "approvalId">;
  blobs: Map<string, Uint8Array>;
  source: string;
  blockers: PublishBlocker[];
  /** What the reviewer saw, re-checked at Approve: the note file and its draft Steps. */
  path: string;
  sourceSha256: string;
  localSteps: string;
}

interface ReviewEntry {
  pending: PendingReview | null;
  assets: Map<number, PinnedReviewAsset>;
}

/** An entry's body in which the uploads that came from this machine name their local files again. */
export interface Kept {
  html: string;
  /** The `f=` of a rewritten URL → the reference to write in the note. */
  refs: Map<string, string>;
  /** Local file → SHA-256 of the upload it stands for. */
  base: Map<string, string>;
}

export type Staged = { longName: string; realName: string; id: number; sha: string; bytes: Uint8Array }[];

export const asIs = (e: ElabEntity): Kept => ({ html: renderedHtml(e) ?? "", refs: new Map(), base: new Map() });

/** What the frontmatter of a note bound to `e` says about it (`""` clears a key). */
export const entryMeta = (t: EntityType, e: ElabEntity): NoteMeta => ({
  id: e.id,
  ...(t === "items" && { entity: t }),
  title: e.title,
  date: e.date,
  category: e.category_title ?? "",
  status: e.status_title ?? "",
  tags: entityTags(e),
  links: entityLinks(e),
  read: levelOf(e.canread_base),
  write: levelOf(e.canwrite_base),
});

interface ReadSlot {
  slot: CompileResult["slots"][number];
  bytes: Uint8Array | Error;
}

interface BuildReviewInput {
  baseUrl: string;
  scope: string;
  path: string;
  text: string;
  sourceSha256: string;
  rawMeta: Record<string, unknown>;
  meta: NoteMeta;
  metaErr: string | null;
  binding: BindingRow;
  compiled: CompileResult;
  remote: ElabEntity | null;
  cat: { categories: ElabCatalogEntry[]; statuses: ElabCatalogEntry[] };
  slotFiles: ReadSlot[];
  allLocalSteps: { ordinal: number; body: string; finished: boolean; remoteStepId: number | null }[];
}

function buildReview(input: BuildReviewInput): {
  review: PublishReview;
  pending: PendingReview;
  slotAssets: Map<number, PinnedReviewAsset>;
} {
  const {
    baseUrl,
    scope,
    path,
    text,
    sourceSha256,
    rawMeta,
    meta,
    metaErr,
    binding: b,
    compiled,
    remote,
    cat,
    slotFiles,
    allLocalSteps,
  } = input;
  const blockers: PublishBlocker[] = [];
  if (metaErr !== null) blockers.push({ kind: "invalidFrontmatter", detail: metaErr });
  const pick = (list: ElabCatalogEntry[], name: string | undefined, kind: "unknownCategory" | "unknownStatus") => {
    if (name === undefined) return undefined;
    const hit = list.find((c) => c.title === name);
    if (!hit) blockers.push({ kind, name });
    return hit?.id;
  };
  const title = titleOf(path, text, meta);
  const category = pick(cat.categories, meta.category, "unknownCategory");
  const statusId = pick(cat.statuses, meta.status, "unknownStatus");
  const fields: PublishFields = { title, category: category ?? null, status: statusId ?? null };
  const blobs = new Map<string, Uint8Array>();
  const slotAssets = new Map<number, PinnedReviewAsset>();
  const slots: Approval["slots"] = [];
  const attachments: AttachmentPlanRow[] = [];
  for (const { slot: s, bytes } of slotFiles) {
    if (bytes instanceof Error) {
      if (bytes instanceof Disconnected) blockers.push({ kind: "disconnectedAttachment", path: s.relPath });
      else if (bytes instanceof TooLarge) blockers.push({ kind: "tooLargeAttachment", path: s.relPath });
      else blockers.push({ kind: "missingAttachment", path: s.relPath });
      attachments.push({ ...s, sha256: "", action: "missing", uploadId: null });
      continue;
    }
    const h = sha256(bytes);
    blobs.set(h, bytes);
    slotAssets.set(s.slotId, { bytes, realName: s.realName });
    slots.push({ ...s, sha256: h });
    const reuse = remote?.uploads?.find((u) => u.hash === h);
    attachments.push({ ...s, sha256: h, action: reuse ? "reuse" : "upload", uploadId: reuse?.id ?? null });
  }
  for (const [tok, n] of compiled.template.matchAll(/elabox-slot:(\d+)/g))
    if (!compiled.slots.some((s) => s.slotId === Number(n))) blockers.push({ kind: "unallocatedSlot", token: tok });
  const remoteTags = remote ? entityTags(remote) : [];
  const remoteLinks = remote ? entityLinks(remote) : [];
  for (const l of meta.links ?? []) if (!LINK_RE.test(l)) blockers.push({ kind: "invalidLink", link: l });
  const tagsToAdd = (meta.tags ?? []).filter((t) => !remoteTags.includes(t));
  const links = [...new Set([...(meta.links ?? []), ...compiled.refs])].filter(
    (l) => l !== `${b.entityType}/${b.entityId}`,
  );
  const linksToAdd = links.filter((l) => LINK_RE.test(l) && !remoteLinks.includes(l));
  const draftSteps: DraftStep[] = allLocalSteps
    .filter((s) => b.entityId === null || s.remoteStepId === null)
    .map(({ ordinal, body, finished }) => ({ ordinal, body, finished }));
  const stepGoals: StepGoal[] =
    b.entityId === null
      ? []
      : allLocalSteps
          .filter((s): s is typeof s & { remoteStepId: number } => s.remoteStepId !== null)
          .map((s) => ({ ordinal: s.ordinal, stepId: s.remoteStepId, body: s.body, finished: s.finished }));
  // a linked Step is only toggled when it is still the Step the reviewer sees (id AND body)
  const liveSteps = remote?.steps ?? [];
  for (const g of stepGoals) {
    const st = liveSteps.find((x) => x.id === g.stepId);
    if (!st) blockers.push({ kind: "stepMissing", body: g.body });
    else if (st.body !== g.body) blockers.push({ kind: "stepEdited", body: g.body, remoteBody: st.body });
    // the job would halt at this goal after its earlier writes: refuse before any effect instead
    else if ((st.finished === 1) !== g.finished && st.deadline !== null && st.deadline !== "")
      blockers.push({ kind: "stepHasDeadline", body: g.body });
  }
  if (remote?.locked === 1) blockers.push({ kind: "locked" });
  if (b.kernel.job) blockers.push({ kind: "jobActive", phase: b.kernel.job.phase });
  const base = b.baseRemote;
  const remoteFp = remote ? fingerprint(remote) : null;
  const remoteChanged = !!(b.entityId !== null && (base === null || (remoteFp !== null && base.fp !== remoteFp)));
  if (remoteChanged) blockers.push({ kind: "remoteChanged" });
  // a present `permissions` key (even `null` or empty) must parse: only an absent one means team defaults
  const declared = Object.hasOwn(rawMeta, "permissions");
  const perms = declared ? parsePerms(rawMeta.permissions) : visibilityPerms(meta, remote);
  if (declared && !perms) blockers.push({ kind: "invalidPermissions" });
  const conflictish = (l: string | null, bs: string | null, r: string | null) =>
    remote !== null && base !== null && r !== bs && l !== bs && l !== r;
  const row = (field: string, l: string | null, bs: string | null, r: string | null): FieldDiff => ({
    field,
    local: l,
    base: bs,
    remote: r,
    conflict: conflictish(l, bs, r),
  });
  const catName = (id: number | null | undefined) =>
    id == null ? null : (cat.categories.find((c) => c.id === id)?.title ?? String(id));
  const stName = (id: number | null | undefined) =>
    id == null ? null : (cat.statuses.find((c) => c.id === id)?.title ?? String(id));
  const fieldRows: FieldDiff[] = [
    row("title", title, base?.title ?? null, remote?.title ?? null),
    row("category", meta.category ?? catName(remote?.category), catName(base?.category), catName(remote?.category)),
    row("status", meta.status ?? stName(remote?.status), stName(base?.status), stName(remote?.status)),
    row(
      "tags",
      [...new Set([...remoteTags, ...(meta.tags ?? [])])].sort().join(", "),
      base?.tags.join(", ") ?? null,
      remote ? remoteTags.join(", ") : null,
    ),
    row(
      "links",
      [...new Set([...remoteLinks, ...links])].sort().join(", "),
      base?.links.join(", ") ?? null,
      remote ? remoteLinks.join(", ") : null,
    ),
  ];
  if (perms) {
    const view = (p: Perms | null, k: "canread" | "canwrite") => p && `${p[`${k}_base`]} ${p[k]}`;
    const [bp, rp] = [base && permsOf(base), remote && permsOf(remote)];
    fieldRows.push(
      row("canread", view(perms, "canread"), view(bp, "canread"), view(rp, "canread")),
      row("canwrite", view(perms, "canwrite"), view(bp, "canwrite"), view(rp, "canwrite")),
    );
  }
  if (meta.date !== undefined) fieldRows.push(row("date", meta.date, base?.date ?? null, remote?.date ?? null));
  fieldRows.push({
    field: "remote changed since last publish",
    local: null,
    base: base?.fp ?? null,
    remote: remoteFp,
    conflict: remoteChanged,
  });
  const approval: PendingReview["approval"] = {
    template: compiled.template,
    slots,
    dest: b.entityId === null ? "createNew" : { existing: { entityId: b.entityId } },
    fields,
    tags: tagsToAdd,
    links: linksToAdd,
    steps: draftSteps,
    stepGoals,
    perms,
    remoteFp,
  };
  const localSteps = JSON.stringify(allLocalSteps);
  // Content-addressed: the same unchanged note reviews to the same id in any process (CLI `review` → `publish --approve`).
  const reviewId = sha256(
    JSON.stringify({
      baseUrl,
      scope,
      entityType: b.entityType,
      path,
      sourceSha256,
      bindingId: b.id,
      baseFp: base?.fp ?? null,
      localSteps,
      approval,
      blockers,
    }),
  );
  const preview = compiled.template.replace(/elabox-slot:(\d+)/g, (_t, n: string) => `/review-asset/${reviewId}/${n}`);
  const effectivePerms = perms ?? (remote ? permsOf(remote) : null);
  const sharedPerms = effectivePerms ? hasSharedTargets(effectivePerms.canread, effectivePerms.canwrite) : false;
  const review: PublishReview = {
    reviewId,
    path,
    sourceSha256,
    dest: { entityType: b.entityType, entityId: b.entityId },
    locked: remote?.locked === 1,
    fields: fieldRows,
    bodyHtml: {
      local: preview,
      base:
        base && b.entityId !== null
          ? proxiedHtml(b.entityType, b.entityId, renderedHtml(base), base.uploads ?? [])
          : base
            ? renderedHtml(base)
            : null,
      remote: remote ? proxiedHtml(b.entityType, remote.id, renderedHtml(remote), remote.uploads ?? []) : null,
    },
    attachments,
    csvNotice: compiled.csv.map(
      (p) =>
        `${p} is shown as a read-only local preview only; attach a PNG (or similar) for figures that must be part of the record.`,
    ),
    steps: [
      ...draftSteps.map(({ body, finished }) => ({ body, finished })),
      ...stepGoals.map(({ body, finished }) => ({ body, finished })),
    ],
    tagsToAdd,
    linksToAdd,
    blockers,
    remoteChanged,
    visibility: effectivePerms
      ? {
          read: effectivePerms.canread_base,
          write: effectivePerms.canwrite_base,
          ...(declared && { custom: true }),
          ...(sharedPerms && { shared: true }),
        }
      : declared
        ? { read: 0, write: 0, custom: true }
        : null,
  };
  return {
    review,
    slotAssets,
    pending: {
      bindingId: b.id,
      entityType: b.entityType,
      baseFp: base?.fp ?? null,
      source: text,
      blobs,
      blockers,
      path,
      sourceSha256,
      localSteps,
      approval,
    },
  };
}

export interface ReviewDeps {
  baseUrl: string;
  scope: string;
  ws: Workspace;
  state: StateStore;
  outbox: Outbox;
  ensureVerified: () => Promise<void>;
  binding: (path: string) => BindingRow | null;
  lookupNote: (path: string) => Promise<BindingRow | null>;
  bindNote: (raw: string, meta?: NoteMeta) => Promise<BindingRow>;
  compiledOf: (path: string, text: string) => CompileResult;
  fileHash: (rel: string) => Promise<{ sha256: string; size: number }>;
  keepVersion: (path: string, kind: Exclude<VersionKind, "elabftw">, text: string) => void;
  live: (b: BindingRow) => Promise<ElabEntity | null>;
  catalog: (t: EntityType) => Promise<{ categories: ElabCatalogEntry[]; statuses: ElabCatalogEntry[] }>;
  download: (t: EntityType, id: number, u: { id: number; hash: string }) => Promise<Uint8Array>;
  allocateExclusiveAsset: (
    dir: string,
    rawName: string,
    fallbackId: number,
    bytes: Uint8Array,
  ) => Promise<{ path: string; created: boolean }>;
}

export function createReview(d: ReviewDeps) {
  const { ws, state, outbox, ensureVerified, binding, lookupNote, bindNote, compiledOf, fileHash, keepVersion } = d;
  const reviews = new Map<string, ReviewEntry>();
  /** Approvals being committed, by the caller's id: the same one sent twice waits for the first. */
  const approving = new Map<string, Promise<PublishStatus>>();

  /** `approvalId`: the approval to report on instead of the newest; `null` in the answer when it never arrived. */
  function publishStatus(b: BindingRow | null, approvalId?: string): PublishStatus {
    if (!b) return { phase: "idle", pending: [], inflight: null, entityId: null, localChanged: false, approval: null };
    const j = b.kernel.job;
    const a = approvalId === undefined ? state.latestApproval(b.id) : state.approvalByKey(approvalId);
    const halted = j !== null && j.approval.approvalId === a?.id && j.phase !== "running";
    const opName = (o: unknown) => (typeof o === "string" ? o : Object.keys(o as object)[0]!);
    return {
      phase: j?.phase ?? "idle",
      pending: j?.pending.map(opName) ?? [],
      inflight: j?.inflight ? opName(j.inflight) : null,
      entityId: b.entityId,
      localChanged: b.kernel.localChanged,
      approval: a && { id: a.key, outcome: a.outcome ?? (halted ? "failed" : null) },
    };
  }

  /** Refuses a decision about another job than the one on the note now. */
  const sameJob = (approvalId: string | null) => (b: BindingRow) => {
    const id = b.kernel.job?.approval.approvalId;
    if ((id === undefined ? null : state.approvalById(id).key) !== approvalId)
      throw new Error("the publish job on this note has changed — check it again");
  };

  async function approve(reviewId: string, approvalId: string): Promise<PublishStatus> {
    const entry = reviews.get(reviewId);
    const r = entry?.pending ?? null;
    if (!r) throw new Error("review expired — open the review again");
    if (r.blockers.length) throw new Error(`cannot publish: ${r.blockers.map(blockerText).join("; ")}`);
    await ensureVerified();
    if (entry!.pending !== r) throw new Error("review expired — open the review again");
    entry!.pending = null; // keep `entry.assets` alive for post-approval preview fetches
    // Binding queue first, note save lock second (matching `notes.pull`), with Step snapshot checked inside the approval transaction.
    await outbox.approve(
      r.bindingId,
      (cur) => {
        if (cur.entityType !== r.entityType) throw new Error("review is stale — entity type changed");
        if ((cur.baseRemote?.fp ?? null) !== r.baseFp) {
          throw new Error("review is stale — base changed since review opened");
        }
        const currentLocals = state.localSteps(cur.id);
        if (JSON.stringify(currentLocals) !== r.localSteps) {
          throw new Error("Note or attachments changed after review — please re-review");
        }
        for (const st of r.approval.steps) {
          const hit = currentLocals.find((l) => l.ordinal === st.ordinal);
          if (!hit || hit.remoteStepId !== null || hit.body !== st.body) {
            throw new Error("review is stale — draft step was already published or changed");
          }
        }
        for (const g of r.approval.stepGoals) {
          const hit = currentLocals.find((l) => l.ordinal === g.ordinal);
          if (!hit || hit.remoteStepId !== g.stepId) {
            throw new Error("review is stale — step state was already synced");
          }
        }
        for (const [h, bytes] of r.blobs) state.putBlob(h, bytes);
        keepVersion(r.path, "published", r.source);
        return state.addApproval(r.bindingId, r.approval, r.source, approvalId);
      },
      (commit) =>
        ws.withLock(r.path, async () => {
          const curSha = await ws.read(r.path).then(
            (n) => n.sha256,
            () => "",
          );
          if (curSha !== r.sourceSha256) {
            throw new Error("Note or attachments changed after review — please re-review");
          }
          for (const s of r.approval.slots) {
            const ok = await ws.readBytes(s.relPath).then(
              (b) => sha256(b) === s.sha256,
              () => false,
            );
            if (!ok) throw new Error("Note or attachments changed after review — please re-review");
          }
          return commit();
        }),
    );
    return publishStatus(state.bindingById(r.bindingId), approvalId);
  }

  /** The entry's uploads (or only those `html` shows) in memory, before the visible workspace is touched. */
  async function stageUploads(t: EntityType, e: ElabEntity, html: string, all = false): Promise<Staged> {
    const used = uploadRefs(html);
    const out: Staged = [];
    for (const u of e.uploads ?? [])
      if (all || used.has(u.long_name))
        out.push({
          longName: u.long_name,
          realName: u.real_name,
          id: u.id,
          sha: u.hash,
          bytes: await d.download(t, e.id, u),
        });
    return out;
  }

  /**
   * Which uploads in the entry's body are files the note at `path` already refers to: the ones last published from
   * it (even if redrawn since) or now holding the same bytes. When several files have the same bytes, the n-th
   * appearance in the entry is the n-th in the note; if their numbers differ, nobody can tell, and it is downloaded.
   */
  async function keepLocal(path: string, b: BindingRow, e: ElabEntity, text: string): Promise<Kept> {
    const kept = asIs(e);
    const published = new Map((b.baseRemote?.localSlots ?? []).map((s) => [s.relPath, s.sha256]));
    const shaOf = new Map((e.uploads ?? []).map((u) => [u.long_name, u.hash]));
    const remote = new Set(shaOf.values());
    const files = new Map<string, string[]>();
    for (const file of new Set([...published.keys(), ...compiledOf(path, text).slots.map((s) => s.relPath)])) {
      const now = (await fileHash(file).catch(() => null))?.sha256;
      if (now === undefined && !ws.unavailable(file)) continue;
      const pub = published.get(file);
      const sha = pub !== undefined && remote.has(pub) ? pub : now !== undefined && remote.has(now) ? now : undefined;
      if (sha) files.set(sha, [...(files.get(sha) ?? []), file]);
    }
    const order = (source: string) => {
      const { template, slots } = compile(splitFrontmatter(source).body, noteDirOf(path));
      return [...template.matchAll(/elabox-slot:(\d+)/g)].map((m) => slots[Number(m[1]) - 1]!.relPath);
    };
    const local = order(b.baseSource ?? text);
    const DOWNLOAD = /app\/download\.php\?([^"'\s>]*)/g;
    const shaAt = (query: string) => shaOf.get(new URLSearchParams(decodeAttr(query)).get("f") ?? "");
    const shown = [...kept.html.matchAll(DOWNLOAD)].map((m) => shaAt(m[1]!));
    const queues = new Map<string, string[]>();
    for (const [sha, same] of files) {
      const n = shown.filter((s) => s === sha).length;
      const mine = same.length === 1 ? Array<string>(n).fill(same[0]!) : local.filter((f) => same.includes(f));
      if (mine.length === n) queues.set(sha, mine);
    }
    kept.html = kept.html.replace(DOWNLOAD, (url, query: string) => {
      const sha = shaAt(query);
      const file = sha === undefined ? undefined : queues.get(sha)?.shift();
      if (file === undefined) return url;
      const f = `local${kept.refs.size}`;
      kept.refs.set(f, relRef(noteDirOf(path), file));
      kept.base.set(file, sha!);
      return `app/download.php?f=${f}`;
    });
    return kept;
  }

  /**
   * Write an entry as the note at `path`: staged uploads land in `<stem>.assets/`, the body becomes Markdown, and
   * `install` writes the text. A failure removes what was added.
   */
  async function importEntry<T>(
    path: string,
    { html, refs }: Kept,
    staged: Staged,
    install: (body: string, unshown: string[]) => Promise<T>,
  ): Promise<T> {
    const dir = noteDirOf(path);
    const created: { path: string; sha: string }[] = [];
    try {
      const files = new Map(refs);
      const unshown: string[] = [];
      for (const u of staged) {
        const assetDir = posix.join(dir, `${posix.basename(path, ".md")}.assets`);
        const file = await d.allocateExclusiveAsset(assetDir, u.realName, u.id, u.bytes);
        if (file.created) created.push({ path: file.path, sha: u.sha });
        files.set(u.longName, relRef(dir, file.path));
        if (!uploadRefs(html).has(u.longName)) unshown.push(relPath(dir, file.path));
      }
      return await install(htmlToMarkdown(html, { files }), unshown);
    } catch (err) {
      for (const a of created.reverse()) await ws.removeIfHash(a.path, a.sha).catch(() => {});
      throw err;
    }
  }

  /** The files a note refers to, as the 3-way base records them: one redrawn since counts as what was published. */
  const localSlots = (path: string, text: string, base: Kept["base"]): Promise<LocalSlotSnap[]> =>
    Promise.all(
      compiledOf(path, text).slots.map(async ({ relPath, realName }) => ({
        relPath,
        realName,
        sha256: base.get(relPath) ?? (await fileHash(relPath).catch(() => null))?.sha256 ?? "",
      })),
    );

  const handlers = {
    "publish.review": async ({ path: raw }: RpcMethods["publish.review"]["params"]) => {
      const path = visiblePath(raw);
      const { text, sha256: sourceSha256 } = await ws.read(path);
      const { raw: rawMeta, meta, error: metaErr } = parseFrontmatter(text);
      const b = await bindNote(path, meta);
      const compiled = compiledOf(path, text);
      const remote = await d.live(b);
      const cat = await d.catalog(b.entityType);
      const slotFiles: ReadSlot[] = [];
      for (const slot of compiled.slots) {
        slotFiles.push({ slot, bytes: await ws.readBytes(slot.relPath).catch((e: Error) => e) });
      }
      const { review, pending, slotAssets } = buildReview({
        baseUrl: d.baseUrl,
        scope: d.scope,
        path,
        text,
        sourceSha256,
        rawMeta,
        meta,
        metaErr,
        binding: b,
        compiled,
        remote,
        cat,
        slotFiles,
        allLocalSteps: state.localSteps(b.id),
      });
      reviews.delete(review.reviewId); // a re-review of unchanged inputs becomes the newest entry again
      if (reviews.size >= 32) {
        const oldest = reviews.keys().next().value;
        if (oldest) reviews.delete(oldest);
      }
      reviews.set(review.reviewId, { pending, assets: slotAssets });
      return review;
    },
    "publish.approve": async ({ reviewId, approvalId }: RpcMethods["publish.approve"]["params"]) => {
      if (typeof approvalId !== "string" || !/^[0-9a-f-]{36}$/.test(approvalId))
        throw new Error("approvalId must be a UUID");
      const running = approving.get(approvalId); // no await before `set`: two at once must not both miss it
      if (running) return running;
      const prior = state.approvalByKey(approvalId);
      if (prior) return publishStatus(state.bindingById(prior.bindingId), approvalId);
      const first = approve(reviewId, approvalId).finally(() => approving.delete(approvalId));
      approving.set(approvalId, first);
      return first;
    },
    "publish.status": async ({ path, approvalId }: RpcMethods["publish.status"]["params"]) =>
      publishStatus(await lookupNote(path), approvalId),
    "publish.resolve": async ({ path, action, approvalId }: RpcMethods["publish.resolve"]["params"]) => {
      const b = binding(path) ?? (await bindNote(path));
      const check = sameJob(approvalId);
      if (action !== "cancel") await ensureVerified();
      if (action === "cancel") await outbox.dispatch(b.id, "cancel", check);
      else if (action === "retry") await outbox.dispatch(b.id, "retry", check);
      else if (action === "adoptRemote") await outbox.adopt(b.id, undefined, check);
      else throw new Error("unknown action");
      return publishStatus(state.bindingById(b.id));
    },
  };

  return {
    handlers,
    reviewAsset: (reviewId: string, slotId: number): PinnedReviewAsset | null =>
      reviews.get(reviewId)?.assets.get(slotId) ?? null,
    stageUploads,
    keepLocal,
    importEntry,
    localSlots,
  };
}
