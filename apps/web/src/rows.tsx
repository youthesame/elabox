import type { IconName } from "./icons.ts";
import { attentionText, unsynced, type Item, type RecordRef } from "./library.ts";
import { Dot, Icon } from "./ui.tsx";
import { tr } from "./i18n.ts";

export function Hit({ text, q }: { text: string; q: string }) {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

const Sign = ({ icon, label }: { icon: IconName; label: string }) => (
  <span className="sign" role="img" title={label} aria-label={label}>
    <Icon name={icon} />
  </span>
);
export const Signs = ({ item }: { item: Item }) => (
  <>
    {item.locked && <Sign icon="lock" label={tr("ロック中", "Locked")} />}
    {unsynced(item) && (
      <Sign
        icon="arrowUp"
        label={tr("まだ eLabFTW に反映していない変更があります", "Some changes are not in eLabFTW yet")}
      />
    )}
  </>
);
export const StatusDot = ({ item }: { item: Item }) => (
  <span
    className="st-dot"
    role="img"
    aria-label={tr(`状態: ${item.statusTitle}`, `Status: ${item.statusTitle}`)}
    title={item.statusTitle!}
  >
    <Dot color={item.statusColor} />
  </span>
);
export const attention = (item: Item) =>
  item.status && !(item.locked && item.status === "blockedLocked") && attentionText(item.status);

export interface RowProps {
  item: Item;
  q: string;
  selected: boolean;
  /** Where ↑↓ in the search field stands. */
  current: boolean;
  snippet?: string;
  /** A click anywhere on the row; its title is the button for the keyboard. */
  onPick: (t: RecordRef) => void;
}
export const rowClass = ({ selected, current }: RowProps) => `row${selected ? " sel" : ""}${current ? " cur" : ""}`;
export const RowTitle = ({ item, q, selected }: RowProps) => (
  <button type="button" className="t el" aria-current={selected}>
    {item.title ? <Hit text={item.title} q={q} /> : <span className="m">{tr("無題", "Untitled")}</span>}
  </button>
);
