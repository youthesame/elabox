import { useEffect, useState, type ReactNode } from "react";
import {
  VISIBILITY,
  type ElabCatalogEntry,
  type EntityType,
  type NoteMeta,
  type RpcResult,
  type VisibilityLevel,
} from "@elabox/protocol";
import { LEVELS, WHO, localDate, shortDate, visibilityText, type RawVisibility } from "./library.ts";
import { cachedCatalog } from "./rpc.ts";
import { Dot, Icon, IconButton, MenuItem, PopButton, isEnter, isIme } from "./ui.tsx";
import { monthText, plural, tr } from "./i18n.ts";

export function Title({
  title,
  readOnly,
  onChange,
  onLeave,
}: {
  title: string;
  readOnly?: boolean;
  onChange: (title: string) => void;
  /** Enter / ↓ moves on into the text. */
  onLeave: () => void;
}) {
  const [value, setValue] = useState(title);
  // the field owns the text while it is typed (trailing spaces included); follow the file only when it says something else
  useEffect(() => {
    setValue((t) => (t.trim() === title ? t : title));
  }, [title]);
  return (
    <textarea
      className="title"
      rows={1}
      value={value}
      readOnly={readOnly}
      placeholder={tr("無題", "Untitled")}
      spellCheck={false}
      aria-label={tr("題名", "Title")}
      onChange={(e) => {
        if (readOnly) return;
        const v = e.target.value.replace(/\n/g, " ");
        setValue(v);
        if (v.trim() !== title) onChange(v.trim());
      }}
      onKeyDown={(e) => {
        if (!isIme(e) && (e.key === "Enter" || e.key === "ArrowDown")) {
          e.preventDefault();
          onLeave();
        }
      }}
    />
  );
}

export function Calendar({ value, onPick }: { value: string | undefined; onPick: (d: string) => void }) {
  const [month, setMonth] = useState(() => new Date(`${(value ?? localDate(new Date())).slice(0, 7)}-01T00:00`));
  const [y, m] = [month.getFullYear(), month.getMonth()];
  const move = (n: number) => setMonth(new Date(y, m + n, 1));
  const days = new Date(y, m + 1, 0).getDate();
  return (
    <>
      <div className="calh num">
        {monthText(m + 1, y)}
        <span className="sp" />
        <IconButton icon="chevronLeft" label={tr("前の月", "Previous month")} onClick={() => move(-1)} />
        <IconButton icon="chevronRight" label={tr("次の月", "Next month")} onClick={() => move(1)} />
      </div>
      <div className="cal">
        {tr(["月", "火", "水", "木", "金", "土", "日"], ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]).map((d) => (
          <span key={d}>{d}</span>
        ))}
        {Array.from({ length: (month.getDay() + 6) % 7 }, (_, i) => (
          <span key={`pad${i}`} />
        ))}
        {Array.from({ length: days }, (_, i) => {
          const d = localDate(new Date(y, m, i + 1));
          return (
            <button key={d} type="button" className={d === value ? "d" : ""} onClick={() => onPick(d)}>
              {i + 1}
            </button>
          );
        })}
      </div>
    </>
  );
}

function CatalogMenu({
  options,
  value,
  dots,
  onPick,
}: {
  options: ElabCatalogEntry[] | undefined;
  value: string | undefined;
  dots?: boolean;
  onPick: (v: string) => void;
}) {
  if (!options) return <p className="pad m">{tr("eLabFTW に接続すると選べます。", "Connect to eLabFTW to choose.")}</p>;
  return (
    <>
      {options.map((o) => (
        <MenuItem key={o.id} on={o.title === value} onClick={() => onPick(o.title)}>
          {dots && <Dot color={o.color} />}
          {o.title}
        </MenuItem>
      ))}
      {options.length === 0 && <p className="pad m">{tr("eLabFTW に登録がありません。", "eLabFTW has none.")}</p>}
      {value && (
        <>
          <hr />
          <MenuItem onClick={() => onPick("")}>{tr("なし", "None")}</MenuItem>
        </>
      )}
    </>
  );
}

/** eLabFTW's own defaults for a level the note leaves out. */
const DEFAULT = { read: "team", write: "owner+admin" } as const;
const visibilityOf = (m: NoteMeta) =>
  m.read || m.write ? { read: m.read ?? DEFAULT.read, write: m.write ?? DEFAULT.write } : null;

/** Who may read, then who may edit; editing is never wider than reading. */
export function VisibilityMenu({
  value,
  onPick,
}: {
  value: { read: VisibilityLevel; write: VisibilityLevel } | null;
  onPick: (v: { read: VisibilityLevel; write: VisibilityLevel }) => void;
}) {
  const levels = LEVELS.filter((l) => l !== "owner+admin" || value?.read === l || value?.write === l);
  const name = (l: VisibilityLevel) => (l === "owner" ? tr("自分のみ", "Only me") : tr(...WHO[l]));
  const write = value?.write ?? "owner";
  return (
    <>
      <h4>{tr("閲覧できる人", "Who can view")}</h4>
      {levels.map((l) => (
        <MenuItem
          key={l}
          on={l === value?.read}
          onClick={() => onPick({ read: l, write: VISIBILITY[write] > VISIBILITY[l] ? l : write })}
        >
          {name(l)}
        </MenuItem>
      ))}
      {value && value.read !== "owner" && (
        <>
          <h4>{tr("編集できる人", "Who can edit")}</h4>
          {levels
            .filter((l) => VISIBILITY[l] <= VISIBILITY[value.read])
            .map((l) => (
              <MenuItem key={l} on={l === value.write} onClick={() => onPick({ read: value.read, write: l })}>
                {name(l)}
              </MenuItem>
            ))}
        </>
      )}
    </>
  );
}

function TagMenu({ tags, known, onChange }: { tags: string[]; known: string[]; onChange: (tags: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const add = (t: string) => {
    setDraft("");
    if (t && !tags.includes(t)) onChange([...tags, t]);
  };
  const q = draft.trim().toLowerCase();
  return (
    <>
      {tags.length > 0 && (
        <div className="chips">
          {tags.map((t) => (
            <span key={t} className="chip">
              #{t}
              <button
                type="button"
                aria-label={tr(`${t} を外す`, `Remove ${t}`)}
                onClick={() => onChange(tags.filter((x) => x !== t))}
              >
                <Icon name="x" />
              </button>
            </span>
          ))}
        </div>
      )}
      <input
        className="in"
        autoFocus
        value={draft}
        placeholder={tr("タグを追加", "Add a tag")}
        aria-label={tr("タグを追加", "Add a tag")}
        spellCheck={false}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (isEnter(e)) add(draft.trim());
        }}
      />
      {known
        .filter((t) => !tags.includes(t) && t.toLowerCase().includes(q))
        .slice(0, 5)
        .map((t) => (
          <MenuItem key={t} onClick={() => add(t)}>
            {t}
          </MenuItem>
        ))}
    </>
  );
}

const SHOWN_TAGS = 6;

/**
 * The line under the title. Each property is told by its shape alone: the status is the only pill, a category plain
 * text, who may see it comes after two people, tags after a `#`. Without `onPatch` it can only be read.
 */
export function Meta({
  meta,
  entityType,
  author,
  locked,
  shared,
  rawPermissions,
  knownTags = [],
  onPatch,
}: {
  meta: NoteMeta;
  entityType: EntityType;
  /** Named when it is somebody else's. */
  author?: string;
  locked?: boolean;
  shared?: boolean;
  rawPermissions?: RawVisibility | null;
  /** Tags used elsewhere, most used first. */
  knownTags?: string[];
  onPatch?: (patch: NoteMeta) => void;
}) {
  const [catalog, setCatalog] = useState<RpcResult<"catalog"> | null>(null);
  const [allTags, setAllTags] = useState(false);
  useEffect(() => {
    let live = true;
    cachedCatalog(entityType).then(
      (c) => live && setCatalog(c),
      () => live && setCatalog(null),
    );
    return () => {
      live = false;
    };
  }, [entityType]);
  const field = (
    label: string,
    kind: string,
    value: ReactNode,
    panel: (patch: (p: NoteMeta) => void, close: () => void) => ReactNode,
  ) => {
    if (!onPatch) return value && <span className={kind}>{value}</span>;
    return (
      <PopButton className={value ? kind : "unset"} title={label} content={(close) => panel(onPatch, close)}>
        {value || (
          <>
            <Icon name="plus" />
            {label}
          </>
        )}
      </PopButton>
    );
  };
  const visibility = visibilityOf(meta);
  const tags = meta.tags ?? [];
  const shown = allTags ? tags : tags.slice(0, SHOWN_TAGS);
  const rest = tags.length - shown.length;
  return (
    <div className="meta num">
      {author && <span>{author}</span>}
      {field(tr("日付", "Date"), "date", meta.date && shortDate(meta.date), (patch, close) => (
        <Calendar
          value={meta.date}
          onPick={(date) => {
            patch({ date });
            close();
          }}
        />
      ))}
      {field(
        tr("状態", "Status"),
        "status",
        meta.status && (
          <>
            <Dot color={catalog?.statuses.find((s) => s.title === meta.status)?.color} />
            {meta.status}
          </>
        ),
        (patch, close) => (
          <CatalogMenu
            dots
            options={catalog?.statuses}
            value={meta.status}
            onPick={(status) => {
              patch({ status });
              close();
            }}
          />
        ),
      )}
      {field(tr("カテゴリ", "Category"), "category", meta.category, (patch, close) => (
        <CatalogMenu
          options={catalog?.categories}
          value={meta.category}
          onPick={(category) => {
            patch({ category });
            close();
          }}
        />
      ))}
      {rawPermissions ? (
        <span className="visibility" title={tr("Markdown の permissions で指定", "Set by permissions in the Markdown")}>
          <Icon name="people" />
          {rawPermissions === "invalid"
            ? tr("permissions 設定エラー", "Invalid permissions")
            : visibilityText(rawPermissions.read, rawPermissions.write, rawPermissions.shared)}
        </span>
      ) : (
        field(
          tr("公開範囲", "Visibility"),
          "visibility",
          visibility && (
            <>
              <Icon name="people" />
              {visibilityText(visibility.read, visibility.write, shared)}
            </>
          ),
          (patch) => <VisibilityMenu value={visibility} onPick={patch} />,
        )
      )}
      {field(
        tr("タグ", "Tags"),
        "tags",
        tags.length > 0 && (
          <>
            {shown.map((t) => (
              <span key={t}>#{t}</span>
            ))}
            {rest > 0 &&
              (onPatch ? (
                <span>+{rest}</span>
              ) : (
                <button
                  type="button"
                  aria-label={tr(`ほか ${rest} 件のタグを表示`, `Show ${plural(rest, "more tag")}`)}
                  onClick={() => setAllTags(true)}
                >
                  +{rest}
                </button>
              ))}
          </>
        ),
        (patch) => (
          <TagMenu tags={tags} known={knownTags} onChange={(tags) => patch({ tags })} />
        ),
      )}
      {locked && (
        <span className="badge locked">
          <Icon name="lock" />
          {tr("ロック中", "Locked")}
        </span>
      )}
    </div>
  );
}
