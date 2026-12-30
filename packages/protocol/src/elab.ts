export interface ElabUpload {
  id: number;
  real_name: string;
  long_name: string;
  hash: string;
  hash_algorithm: string;
  storage: number;
  filesize: number;
  state: number;
  comment?: string;
  item_id?: number;
  userid?: number;
  type?: string;
  created_at?: string;
  immutable?: number;
  fullname?: string;
}

export interface ElabStep {
  id: number;
  body: string;
  ordering: number;
  finished: 0 | 1;
  finished_time: string | null;
  deadline: string | null;
  item_id?: number;
  deadline_notif?: number;
  is_immutable?: 0 | 1;
}

export interface ElabComment {
  id: number;
  comment: string;
  created_at: string;
  fullname: string;
  item_id?: number;
  userid?: number;
  modified_at?: string;
}

export interface ElabLink {
  entityid: number;
  title: string;
  is_bookable?: number;
  link_state?: number;
  category_id?: number | null;
  category_color?: string | null;
  category_title?: string | null;
  status_id?: number | null;
  status_color?: string | null;
  status_title?: string | null;
  custom_id?: number | null;
  page?: string;
  type?: string;
}

export type ElabTag = { id: number; tag: string; is_favorite: number };

/** `GET /api/v2/{experiments|items}/{id}` as measured on 6.0.9. */
export interface ElabEntity {
  id: number;
  title: string;
  /** `null` right after POST; `""` after `PATCH {"body": ""}` */
  body: string | null;
  body_html: string | null;
  content_type: 1 | 2;
  category: number | null;
  category_title: string | null;
  status: number | null;
  status_title: string | null;
  metadata: string | null;
  locked: 0 | 1;
  userid: number;
  fullname: string;
  /** The entry's own date (`YYYY-MM-DD`), editable apart from the timestamps. */
  date?: string;
  modified_at: string;
  created_at: string;
  /** 6.0.9: base level (10 owner … 50 everyone) separate from the `{"teams","users","teamgroups"}` JSON */
  canread_base: number;
  canread: string;
  canwrite_base: number;
  canwrite: string;
  tags: string | null;
  tags_decoded: ElabTag[] | null;
  uploads: ElabUpload[];
  steps: ElabStep[];
  comments: ElabComment[];
  items_links: ElabLink[];
  experiments_links: ElabLink[];
  related_items_links: ElabLink[];
  related_experiments_links: ElabLink[];
  /** Of a resource: whether it can be booked, and how long at most (`0`: any time). */
  is_bookable?: 0 | 1;
  book_max_minutes?: number;
}

/** A row of `GET /api/v2/events`. */
export interface ElabEvent {
  id: number;
  start: string;
  end: string;
  userid: number;
  fullname: string;
  experiment: number | null;
  experiment_title: string | null;
  items_id: number;
  item_title: string;
  title_only: string;
  title?: string;
  team?: number;
  team_name?: string;
  book_cancel_minutes?: number | null;
  book_is_cancellable?: number;
  canbook?: number;
  created_at?: string;
  modified_at?: string;
  event_duration_minutes?: number;
  items_category?: number | null;
  items_category_title?: string | null;
  item_link?: number | null;
  item_link_title?: string | null;
  color?: string | null;
}
/** A row of `GET /api/v2/{type}/{id}/revisions`; alone it has its text as well. */
export interface ElabRevision {
  id: number;
  content_type: 1 | 2;
  created_at: string;
  fullname: string;
  body?: string | null;
  body_html?: string | null;
}

/** The extra fields of an entry (its `metadata`) that are filled in, in eLabFTW's order: label, and value with unit. */
export function extraFields(metadata: string | null | undefined): [label: string, value: string][] {
  type Field = { value?: string | number | (string | number)[] | null; unit?: string; position?: number | string };
  let fields: Record<string, Field>;
  try {
    fields = (JSON.parse(metadata || "{}") as { extra_fields?: Record<string, Field> } | null)?.extra_fields ?? {};
  } catch {
    return [];
  }
  const at = (f: Field) => Number(f.position ?? Number.MAX_SAFE_INTEGER);
  return Object.entries(fields)
    .sort(([, a], [, b]) => at(a) - at(b))
    .flatMap(([label, { value, unit }]): [string, string][] => {
      const text = (Array.isArray(value) ? value.join(", ") : String(value ?? "")).trim();
      return text ? [[label, unit ? `${text} ${unit}` : text]] : [];
    });
}

export interface ElabUser {
  userid: number;
  team: number;
  fullname: string;
  email: string;
}
export interface ElabCatalogEntry {
  id: number;
  title: string;
  color?: string;
}
