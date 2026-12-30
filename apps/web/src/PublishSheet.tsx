import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  blockerText,
  hasSharedTargets,
  type AttachmentPlanRow,
  type Booking,
  type FieldDiff,
  type PublishBlocker,
  type PublishReview,
  type PublishStatus,
  type RpcResult,
} from "@elabox/protocol";
import { bookingsOf, isLoose, linkBooking, spanText, useBookings } from "./bookings.ts";
import { randomUuid } from "./compat.ts";
import { runs, textChanges, type Change, type Op } from "./diff.ts";
import { openInElab } from "./EntryPane.tsx";
import { IMAGE_RE } from "./files.ts";
import { levelName, shortDate, visibilityText, type Item, type RemoteRef } from "./library.ts";
import { AssetImage } from "./Previews.tsx";
import type { EditorApi, Review } from "./review.ts";
import { Disconnected, MAX_THUMB, rpc } from "./rpc.ts";
import { StepRow, fileIcon } from "./Sections.tsx";
import { VisibilityMenu } from "./SheetHead.tsx";
import { Icon, Modal, PopButton, toast, useRefresh } from "./ui.tsx";
import { plural, tr, trError, useLocale, type Words } from "./i18n.ts";

/** Paragraphs of a new entry shown before “ほか”. */
const NEW_PREVIEW = 6;

/** Blockers shown as a line of text; the sheet answers `remoteChanged` and `jobActive` with its own choices. */
type ShownBlocker = Exclude<PublishBlocker, { kind: "remoteChanged" | "jobActive" }>;
const isShown = (b: PublishBlocker): b is ShownBlocker => b.kind !== "remoteChanged" && b.kind !== "jobActive";

/** The server's reasons not to publish, for a reader who has never seen the file format. */
function reason(b: ShownBlocker): string {
  switch (b.kind) {
    case "invalidFrontmatter":
      return tr(
        `ノート冒頭の設定を読めません: ${b.detail}`,
        `Cannot read the properties at the top of the note: ${b.detail}`,
      );
    case "unknownCategory":
      return tr(`カテゴリ「${b.name}」は eLabFTW にありません`, `eLabFTW has no category “${b.name}”`);
    case "unknownStatus":
      return tr(`状態「${b.name}」は eLabFTW にありません`, `eLabFTW has no status “${b.name}”`);
    case "missingAttachment":
      return tr(`${b.path} が見つかりません`, `${b.path} not found`);
    case "disconnectedAttachment":
      return tr(`${b.path} のあるドライブが接続されていません`, `The drive with ${b.path} is not connected`);
    case "tooLargeAttachment":
      return tr(
        `${b.path} は 100 MB を超えているため添付できません`,
        `${b.path} is over 100 MB and cannot be attached`,
      );
    case "unallocatedSlot":
      return blockerText(b);
    case "invalidLink":
      return tr(`リンク「${b.link}」は items/12 のように書いてください`, `Write the link “${b.link}” like items/12`);
    case "stepMissing":
      return tr(`手順「${b.body}」は eLabFTW で削除されています`, `The step “${b.body}” was deleted in eLabFTW`);
    case "stepEdited":
      return tr(
        `手順「${b.body}」は eLabFTW で「${b.remoteBody}」に変わっています`,
        `The step “${b.body}” is now “${b.remoteBody}” in eLabFTW`,
      );
    case "stepHasDeadline":
      return tr(
        `手順「${b.body}」には期限があるため、完了は eLabFTW で付けてください`,
        `The step “${b.body}” has a deadline. Finish it in eLabFTW`,
      );
    case "locked":
      return tr("この記録は eLabFTW でロックされています", "This entry is locked in eLabFTW");
    case "invalidPermissions":
      return tr("permissions の書き方が正しくありません", "The permissions are not written correctly");
  }
}

const Text = ({ ops }: { ops: Op<string>[] }) =>
  ops.map(([k, t], i) => (k < 0 ? <del key={i}>{t}</del> : k > 0 ? <ins key={i}>{t}</ins> : t));

export function Changes({ list }: { list: Change[] }) {
  return list.map((c, i) => (
    <div key={i} className={`chg${c.heading ? " h" : ""}`}>
      {c.at && c.at !== list[i - 1]?.at && <em>{c.at}</em>}
      <Text ops={c.ops} />
    </div>
  ));
}

const FIELDS: Record<string, Words> = {
  title: ["題名", "Title"],
  date: ["日付", "Date"],
  category: ["カテゴリ", "Category"],
  status: ["状態", "Status"],
};
type Side = "local" | "base" | "remote";

/** Property changes between two versions, as the same kind of rows as the text. */
function fieldChanges(fields: FieldDiff[], from: Side, to: Side): Change[] {
  const get = (name: string) => fields.find((f) => f.field === name);
  const row = (at: string, a: string, b: string, words = false): Change[] =>
    a === b
      ? []
      : [
          {
            at,
            heading: false,
            ops: words
              ? runs(a, b)
              : ([
                  [-1, a || tr("なし", "None")],
                  [1, b || tr("なし", "None")],
                ] as Op<string>[]),
          },
        ];
  const visibility = (side: Side) => {
    const [r, w] = [get("canread")?.[side], get("canwrite")?.[side]];
    if (!r || !w) return "";
    const jsonOf = (s: string) => (s.includes(" ") ? s.slice(s.indexOf(" ") + 1) : "");
    return visibilityText(levelName(parseInt(r)), levelName(parseInt(w)), hasSharedTargets(jsonOf(r), jsonOf(w)));
  };
  const show = (name: string, v: string | null | undefined) => (name === "date" && v ? shortDate(v) : (v ?? ""));
  return [
    ...Object.entries(FIELDS).flatMap(([name, label]) => {
      const f = get(name);
      return f ? row(tr(...label), show(name, f[from]), show(name, f[to]), name === "title") : [];
    }),
    ...row(tr("公開範囲", "Visibility"), visibility(from), visibility(to)),
    ...(["tags", "links"] as const).flatMap((name) => {
      const list = (side: Side) => get(name)?.[side]?.split(", ").filter(Boolean) ?? [];
      const [a, b] = [list(from), list(to)];
      const ops: Op<string>[] = [
        ...a.filter((x) => !b.includes(x)).map((x): Op<string> => [-1, x]),
        ...b.filter((x) => !a.includes(x)).map((x): Op<string> => [1, x]),
      ];
      const label = name === "tags" ? tr("タグ", "Tags") : tr("リンク", "Links");
      return ops.length
        ? [{ at: label, heading: false, ops: ops.flatMap((o, i) => (i ? [[0, " "] as Op<string>, o] : [o])) }]
        : [];
    }),
  ];
}

const STUCK: Partial<Record<PublishStatus["phase"], Words>> = {
  needsReconciliation: [
    "前回の送信が eLabFTW に届いたか確かめられません。記録を確認してから選んでください。",
    "It is not known whether the last update reached eLabFTW. Check the entry, then choose.",
  ],
  blockedLocked: ["この記録は eLabFTW でロックされています。", "This entry is locked in eLabFTW."],
  readFailed: ["eLabFTW から記録を読み込めません。", "Cannot load the entry from eLabFTW."],
};

/** A file as the review froze it: what is sent, even if the one on disk has changed since. */
const Upload = ({ reviewId, row }: { reviewId: string; row: AttachmentPlanRow }) => (
  <div className="up">
    {IMAGE_RE.test(row.relPath) ? (
      <span className="th">
        <AssetImage of={{ reviewId, slotId: row.slotId }} max={MAX_THUMB} />
      </span>
    ) : (
      <span className="th f">
        <Icon name={fileIcon(row.relPath)} />
      </span>
    )}
    <span className="where" title={row.relPath}>
      {row.relPath}
    </span>
    <span className="sp" />
    <span className="m">{tr("追加", "Add")}</span>
  </div>
);

function ReviewBody({ review, title, api, rv }: { review: PublishReview; title: string } & Shared) {
  const { entityId, entityType } = review.dest;
  const existing = entityId !== null;
  const text = useMemo(() => textChanges(review.bodyHtml.remote, review.bodyHtml.local), [review]);
  const fields = existing ? fieldChanges(review.fields, "remote", "local") : [];
  const uploads = review.attachments.filter((a) => a.action === "upload");
  const blockers = review.blockers.filter(isShown);
  const customPerms = review.visibility?.custom === true;
  const v =
    review.visibility && review.visibility.read > 0
      ? {
          read: levelName(review.visibility.read),
          write: levelName(review.visibility.write),
          shared: review.visibility.shared === true,
        }
      : null;
  const shown = existing ? text : text.slice(0, NEW_PREVIEW);
  return (
    <>
      {blockers.map((b, i) => (
        <p key={i} className="notice error">
          {reason(b)}
        </p>
      ))}
      <dl className="kv">
        <dt>{tr("反映先", "Goes to")}</dt>
        <dd className="num">
          {existing
            ? `#${entityId}`
            : entityType === "items"
              ? tr("新しいリソース", "New resource")
              : tr("新しい記録", "New entry")}
          {"　"}
          {title || tr("無題", "Untitled")}
        </dd>
        <dt>{tr("公開範囲", "Visibility")}</dt>
        <dd>
          {customPerms ? (
            <span>
              {v ? visibilityText(v.read, v.write, v.shared) : tr("permissions 設定エラー", "Invalid permissions")}
            </span>
          ) : (
            <PopButton
              title={tr("公開範囲を変える", "Change visibility")}
              content={(close) => (
                <VisibilityMenu
                  value={v}
                  onPick={(next) => {
                    close();
                    api.current?.patchMeta(next);
                    void rv.request();
                  }}
                />
              )}
            >
              {v ? visibilityText(v.read, v.write, v.shared) : tr("チームの既定", "Team default")}
              <Icon name="chevronDown" />
            </PopButton>
          )}
        </dd>
      </dl>
      {fields.length > 0 && <Changes list={fields} />}
      {shown.length > 0 && (
        <>
          <h3>{existing ? tr("本文の変更", "Changes in the text") : tr("本文", "Text")}</h3>
          <Changes list={shown} />
          {text.length > shown.length && (
            <p className="m">
              {tr(`ほか ${text.length - shown.length} 段落`, plural(text.length - shown.length, "more paragraph"))}
            </p>
          )}
        </>
      )}
      {uploads.length > 0 && (
        <>
          <h3>{tr("図と添付", "Figures and attachments")}</h3>
          {uploads.map((a) => (
            <Upload key={a.slotId} reviewId={review.reviewId} row={a} />
          ))}
        </>
      )}
      {review.steps.length > 0 && (
        <>
          <h3>{tr("手順", "Steps")}</h3>
          <p className="num">
            {review.steps.filter((s) => s.finished).length} / {review.steps.length} {tr("完了", "done")}
          </p>
        </>
      )}
      {existing && !fields.length && !text.length && !uploads.length && (
        <p className="m">{tr("本文と項目に変更はありません。", "No changes in the text or properties.")}</p>
      )}
    </>
  );
}

interface Shared {
  api: RefObject<EditorApi | null>;
  rv: Review;
}

export function PublishSheet({
  path,
  title,
  session,
  booked,
  api,
  rv,
  onCompare,
  onClose,
}: {
  path: string;
  title: string;
  /** The note, when it links to a resource that can be booked. */
  booked: Pick<Item, "refs" | "date"> | null;
  session: RpcResult<"session.info"> | null;
  /** Show the entry as it is on the Web, next to the note. */
  onCompare: (entry: RemoteRef) => void;
  onClose: () => void;
} & Shared) {
  /** The approval given here, and the status on screen at that moment: only a later one tells how it went. */
  const [sent, setSent] = useState<{
    id: string;
    before: PublishStatus | null;
    bookings: Booking[];
    unsure?: boolean;
  } | null>(null);
  const approvalId = sent?.id;
  const [s, refresh, statusError] = useRefresh<PublishStatus>(
    () => rpc("publish.status", { path, ...(approvalId !== undefined && { approvalId }) }),
    [path, approvalId],
    (ev) => ev.type === "publish.changed" && ev.path === path,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seen = useRef(s);
  seen.current = s;
  const { review } = rv;
  const phase = s?.phase;
  const entry =
    review && review.dest.entityId !== null ? { entityType: review.dest.entityType, id: review.dest.entityId } : null;
  const conflict = phase === "conflict" || review?.remoteChanged === true;
  const stuck = phase ? STUCK[phase] : undefined;

  const { request, clear } = rv;
  const waiting = sent !== null;
  useEffect(() => {
    if (phase !== undefined && phase !== "running" && !waiting) void request();
  }, [phase, waiting, request]);
  useEffect(() => clear, [clear]);

  const { got } = useBookings(booked && session?.online ? booked.date : null);
  const loose =
    booked && got && review?.dest.entityType === "experiments"
      ? bookingsOf(booked, got.bookings).filter((b) => isLoose(b, session))
      : [];
  const [picked, setPicked] = useState<number[]>([]);
  const linked = loose.filter((b) => picked.includes(b.id));

  const finish = useRef((_id: number | null, _bookings: Booking[]) => {});
  finish.current = (id, chosen) => {
    onClose();
    const kind = review?.dest.entityType ?? "experiments";
    toast(
      tr(`#${id} に反映しました`, `Published #${id}`),
      session && id !== null
        ? {
            label: tr("eLabFTW で開く", "Open in eLabFTW"),
            run: () => openInElab(session.baseUrl, { entityType: kind, id }),
          }
        : undefined,
    );
    if (id === null) return;
    for (const b of chosen)
      linkBooking(b, id).catch((e: Error) =>
        toast(
          tr(
            `#${id} に反映しましたが、予約に紐づけられません: ${e.message}`,
            `Published #${id}, but could not link the booking: ${trError(e.message)}`,
          ),
        ),
      );
  };
  useEffect(() => {
    if (!sent || !s || s === sent.before) return;
    if (s.approval?.id !== sent.id) {
      // the connection broke before the approval arrived; it is never sent again by itself
      if (sent.unsure) {
        setSent(null);
        setError("反映の指示が届いていませんでした。もう一度送ってください。");
      }
    } else if (s.approval.outcome === "published") finish.current(s.entityId, sent.bookings);
    else if (s.approval.outcome !== null) {
      setSent(null);
      if (s.approval.outcome === "cancelled") toast(tr("送信は取り消されました", "Sending was cancelled"));
    }
  }, [s, sent]);

  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // the server spends a review it refuses, so a failed approval always needs a new one
  const approve = () =>
    run(async () => {
      const id = randomUuid();
      const bookings = [...linked];
      setSent({ id, before: s, bookings });
      try {
        await rpc("publish.approve", { reviewId: review!.reviewId, approvalId: id });
      } catch (e) {
        if (e instanceof Disconnected) return setSent({ id, before: seen.current, bookings, unsure: true });
        setSent(null);
        rv.invalidate();
        throw e;
      }
      refresh();
    });
  const resolve = (action: "cancel" | "adoptRemote" | "retry") =>
    run(async () => {
      const id = s?.approval?.id ?? null;
      await rpc("publish.resolve", { path, action, approvalId: phase === "idle" ? null : id });
      if (action === "retry" && id !== null) setSent({ id, before: s, bookings: sent?.bookings ?? [] });
      refresh();
      if (action !== "retry") await rv.request();
    });
  const pull = () =>
    run(async () => {
      await api.current!.pull();
      onClose();
    });

  const locale = useLocale();
  const webChanges = useMemo(
    () =>
      review?.remoteChanged && review.bodyHtml.base !== null
        ? [
            ...fieldChanges(review.fields, "base", "remote"),
            ...textChanges(review.bodyHtml.base, review.bodyHtml.remote ?? ""),
          ]
        : [],
    [review, locale],
  );
  const sending = sent !== null || phase === "running";
  const choice = conflict || stuck !== undefined;
  const failed = error ?? rv.error ?? statusError;
  const ready = review !== null && !rv.stale && !rv.busy && !choice;
  return (
    <Modal
      title={tr("eLabFTW に反映", "Publish to eLabFTW")}
      className="pub"
      onClose={onClose}
      footer={
        <>
          <span className="el">{session?.online === false && tr("オフライン", "Offline")}</span>
          <span className="sp" />
          <button type="button" className="tb" onClick={onClose}>
            {sending ? tr("閉じる", "Close") : tr("キャンセル", "Cancel")}
          </button>
          {!choice && (
            <button
              type="button"
              className="ink"
              disabled={!ready || busy || sending || review.blockers.length > 0}
              onClick={() => void approve()}
            >
              {sending ? tr("送信中", "Sending") : tr("反映する", "Publish")}
            </button>
          )}
        </>
      }
    >
      {failed && (
        <p className="notice error" role="alert">
          {trError(failed)}
        </p>
      )}
      {sending ? (
        <p className="m">
          {tr("送信中です。閉じても続きます。", "Sending. It goes on when this is closed. ")}
          {(sent ? sent.bookings.length > 0 : linked.length > 0) &&
            tr(
              "予約への紐づけは、この画面を開いているあいだに終わったときだけ行います。",
              "Bookings are only linked if this finishes while the sheet is open.",
            )}
        </p>
      ) : (
        <>
          {conflict && (
            <section className="ask" role="alert">
              <h3>{tr("Web でもこの記録が編集されています", "This entry was also edited on the Web")}</h3>
              <p>{tr("どちらの内容で続けますか", "Which version should continue?")}</p>
              {webChanges.length > 0 && (
                <div className="web">
                  <h4>{tr("Web での変更", "Changes on the Web")}</h4>
                  <Changes list={webChanges} />
                </div>
              )}
              <button type="button" className="opt" disabled={busy} onClick={() => void pull()}>
                <b>{tr("Web の最新の内容を取り込む", "Load the latest from the Web")}</b>
                <span>{tr("このノートの内容は置き換わります。", "It replaces the text of this note.")}</span>
              </button>
              <button type="button" className="opt" disabled={busy} onClick={() => void resolve("adoptRemote")}>
                <b>{tr("このノートの内容で反映する", "Update with this note")}</b>
                <span>{tr("Web での変更は上書きされます。", "It overwrites the changes on the Web.")}</span>
              </button>
              {entry && (
                <button type="button" className="tb" onClick={() => onCompare(entry)}>
                  <Icon name="columns" />
                  {tr("Web の内容を横に並べる", "Show the Web version beside")}
                </button>
              )}
            </section>
          )}
          {!conflict && stuck && (
            <section className="ask" role="alert">
              <h3>{tr("送信が止まっています", "Sending has stopped")}</h3>
              <p>{tr(...stuck)}</p>
              {phase === "needsReconciliation" && s?.entityId != null ? (
                <button type="button" className="opt" disabled={busy} onClick={() => void resolve("adoptRemote")}>
                  <b>{tr("今の Web の内容を基準にして続ける", "Continue from the current Web version")}</b>
                </button>
              ) : (
                phase !== "needsReconciliation" && (
                  <button type="button" className="opt" disabled={busy} onClick={() => void resolve("retry")}>
                    <b>{tr("もう一度送る", "Send again")}</b>
                  </button>
                )
              )}
              <button type="button" className="opt" disabled={busy} onClick={() => void resolve("cancel")}>
                <b>{tr("送信を取り消す", "Cancel sending")}</b>
              </button>
              {entry && session && (
                <button type="button" className="tb" onClick={() => openInElab(session.baseUrl, entry)}>
                  <Icon name="external" />
                  {tr("eLabFTW で確認", "Check in eLabFTW")}
                </button>
              )}
            </section>
          )}
          {!choice && rv.stale && (
            <p className="notice" role="alert">
              {tr("確認のあとでノートが変わりました。", "The note has changed since this check. ")}
              <button type="button" className="tb" disabled={rv.busy} onClick={() => void rv.request()}>
                {rv.busy ? tr("確認しています", "Checking") : tr("もう一度確認", "Check again")}
              </button>
            </p>
          )}
          {!choice && review && <ReviewBody key={review.reviewId} review={review} title={title} api={api} rv={rv} />}
          {!choice && loose.length > 0 && (
            <section className="links">
              <h3>{tr("装置の予約", "Instrument bookings")}</h3>
              {loose.map((b) => (
                <StepRow
                  key={b.id}
                  body={tr(
                    `${spanText(b, booked!.date)} ${b.itemTitle} の予約に紐づける`,
                    `Link to the booking of ${b.itemTitle}, ${spanText(b, booked!.date)}`,
                  )}
                  done={picked.includes(b.id)}
                  onToggle={() =>
                    setPicked(picked.includes(b.id) ? picked.filter((id) => id !== b.id) : [...picked, b.id])
                  }
                />
              ))}
              <p className="m">
                {tr(
                  "非公開の記録がすでにある予約は上書きされます。",
                  "A booking already linked to a private entry is overwritten.",
                )}
              </p>
            </section>
          )}
          {!review && !failed && <p className="m">{tr("変更を確認しています", "Checking the changes")}</p>}
        </>
      )}
    </Modal>
  );
}
