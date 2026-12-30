/**
 * `wrangler`-free deploy of the frozen relay Worker straight against the Cloudflare REST API
 * (docs/internals/remote-security.md), through the injected transport (campus proxy / PAC aware).
 *
 * The API token lives only in this call's arguments: it is never stored, logged or returned. A
 * Cloudflare error surfaces verbatim as `Cloudflare <code>: <message>` (e.g. `10063`, `8000030`).
 */
import type { Transport } from "./transport.ts";

export const CF_API = "https://api.cloudflare.com/client/v4";
/** `workerd` compatibility date the bundled Worker was tested against. */
export const COMPATIBILITY_DATE = "2026-11-01";

interface CfEnvelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
}

export class CloudflareError extends Error {
  readonly codes: number[];
  constructor(errors: { code: number; message: string }[], status: number) {
    super(
      errors.length ? errors.map((e) => `Cloudflare ${e.code}: ${e.message}`).join("; ") : `Cloudflare HTTP ${status}`,
    );
    this.codes = errors.map((e) => e.code);
  }
}

const api =
  (transport: Transport, cfToken: string) =>
  async <T>(method: string, path: string, body?: RequestInit["body"], json = true): Promise<T> => {
    const headers: Record<string, string> = { authorization: `Bearer ${cfToken}` };
    if (json && body !== undefined) headers["content-type"] = "application/json";
    const res = await transport(`${CF_API}${path}`, { method, headers, body });
    const env = (await res.json().catch(() => ({ success: false, errors: [] }))) as CfEnvelope<T>;
    if (!res.ok || !env.success) throw new CloudflareError(env.errors ?? [], res.status);
    return env.result;
  };

/** The accounts the token reaches: at least one. */
export async function listAccounts(transport: Transport, cfToken: string): Promise<{ id: string; name: string }[]> {
  const accounts = await api(transport, cfToken)<{ id: string; name: string }[]>("GET", "/accounts?per_page=50");
  if (!accounts.length) throw new Error("Cloudflare: this token sees no account (it needs Account Settings: Read)");
  return accounts.map(({ id, name }) => ({ id, name }));
}

export interface DeployInput {
  transport: Transport;
  cfToken: string;
  accountId: string;
  /** Worker script name (the `<slug>` of `<slug>.<sub-domain>.workers.dev`). */
  slug: string;
  script: string;
  urlKey: string;
  /** base64url Ed25519 public key of the host: the only key that may serve SPA generations or be the host socket. */
  hostKey: string;
}

export async function deployWorker(i: DeployInput): Promise<{ workerUrl: string; workersPaid: boolean | null }> {
  const cf = api(i.transport, i.cfToken);
  const acc = `/accounts/${i.accountId}`;

  // Workers Paid shows up as an account subscription; reading it may need more than our two permissions.
  const workersPaid = await cf<{ rate_plan?: { id?: string } }[]>("GET", `${acc}/subscriptions`).then(
    (subs) => subs.some((s) => /workers_paid/i.test(s.rate_plan?.id ?? "")),
    () => null,
  );

  let subdomain = await cf<{ subdomain?: string }>("GET", `${acc}/workers/subdomain`).then(
    (r) => r.subdomain ?? "",
    (e: unknown) => {
      if (e instanceof CloudflareError && e.codes.includes(10007)) return ""; // no workers.dev subdomain registered yet
      throw e;
    },
  );
  if (!subdomain) {
    const suffix = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join("");
    subdomain = (
      await cf<{ subdomain: string }>(
        "PUT",
        `${acc}/workers/subdomain`,
        JSON.stringify({ subdomain: `elab-${suffix}` }),
      )
    ).subdomain;
  }

  const form = new FormData();
  form.append(
    "metadata",
    new Blob(
      [
        JSON.stringify({
          main_module: "worker.js",
          compatibility_date: COMPATIBILITY_DATE,
          bindings: [
            { type: "durable_object_namespace", name: "RELAY", class_name: "RelayRoom" },
            { type: "secret_text", name: "URL_KEY", text: i.urlKey },
            { type: "plain_text", name: "HOST_KEY", text: i.hostKey },
          ],
          migrations: { new_tag: "v1", new_sqlite_classes: ["RelayRoom"] },
        }),
      ],
      { type: "application/json" },
    ),
  );
  form.append("worker.js", new Blob([i.script], { type: "application/javascript+module" }), "worker.js");
  await cf("PUT", `${acc}/workers/scripts/${i.slug}`, form, false);
  await cf(
    "POST",
    `${acc}/workers/scripts/${i.slug}/subdomain`,
    JSON.stringify({ enabled: true, previews_enabled: false }),
  );
  return { workerUrl: `https://${i.slug}.${subdomain}.workers.dev`, workersPaid };
}
