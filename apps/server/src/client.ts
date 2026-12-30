/**
 * `POST /rpc` over the workspace's `0600` socket. CLI and MCP attach to the running owner (desktop or
 * `elabox serve`) instead of opening a competing SQLite connection.
 */
import { request } from "node:http";
import type { RpcMethod, RpcParams, RpcResponse, RpcResult } from "@elabox/protocol";

export type RpcCaller = <M extends RpcMethod>(method: M, params: RpcParams<M>) => Promise<RpcResult<M>>;

function post(socketPath: string, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = request(
      { socketPath, path: "/rpc", method: "POST", headers: { "Content-Type": "application/json" } },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => (data += d));
        res.on("end", () => (res.statusCode === 200 ? resolve(data) : reject(new Error(`${res.statusCode} ${data}`))));
      },
    );
    r.on("error", reject);
    r.end(body);
  });
}

export function socketCaller(socketPath: string): RpcCaller {
  return async <M extends RpcMethod>(method: M, params: RpcParams<M>) => {
    const j = JSON.parse(await post(socketPath, JSON.stringify({ method, params }))) as RpcResponse<M>;
    if (!j.ok) throw new Error(j.error);
    return j.result;
  };
}

/** A caller bound to the live owner of `socketPath`, or `null` when nobody listens (no socket, or one left by a crash). */
export async function attach(socketPath: string): Promise<RpcCaller | null> {
  const call = socketCaller(socketPath);
  try {
    await call("session.info", {});
    return call;
  } catch (e) {
    if (["ENOENT", "ECONNREFUSED"].includes((e as NodeJS.ErrnoException).code ?? "")) return null;
    throw e;
  }
}
