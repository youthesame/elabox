import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { dirName, refMarkdown } from "@elabox/notemd";
import { MAX_CHUNK, MAX_FILE } from "@elabox/protocol";
import type { RpcCaller } from "./client.ts";

export interface FileRef {
  file: string;
  /** As written in `attachments:` of a note at the notes root, or `research:<relpath>`. */
  path: string;
  /** Ready to paste into the note asked for. */
  markdown: string;
}

/** Send a file's bytes to the notes folder. This process reads it: the owner is never asked to open an outside path. */
async function copyIn(call: RpcCaller, file: string): Promise<string> {
  const f = await open(file, "r");
  try {
    const st = await f.stat();
    if (!st.isFile()) throw new Error(`not a file: ${file}`);
    if (st.size > MAX_FILE) throw new Error(`${file} is over 100 MB`);
    const upload = { uploadId: randomUUID(), dir: "assets", name: basename(file) };
    const buf = Buffer.alloc(MAX_CHUNK);
    for (let offset = 0; ;) {
      const { bytesRead } = await f.read(buf, 0, buf.length, offset);
      const done = offset + bytesRead >= st.size;
      const base64 = buf.subarray(0, bytesRead).toString("base64");
      const r = await call("asset.put", { ...upload, offset, base64, done });
      if (r) return r.path;
      if (!bytesRead) throw new Error(`${file} changed while it was read`);
      offset += bytesRead;
    }
  } finally {
    await f.close();
  }
}

/** How a note names the host file `file` (absolute). One outside both folders is refused, or copied in with `copy`. */
export async function refFile(
  call: RpcCaller,
  file: string,
  { note = "", copy = false }: { note?: string; copy?: boolean } = {},
): Promise<FileRef> {
  if (!isAbsolute(file)) throw new Error(`path must be absolute: ${file}`);
  let { path } = await call("files.ref", { path: file });
  if (path === null) {
    if (!copy)
      throw new Error(
        `${file} is outside the notes and research folders — pass --copy (copy: true) to copy it into the notes`,
      );
    path = await copyIn(call, file);
  }
  return { file, path, markdown: refMarkdown(dirName(note), path) };
}
