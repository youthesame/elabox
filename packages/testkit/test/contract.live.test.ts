/** Live run against the pinned elabftw/elabimg:6.0.9 container (`pnpm contract`). */
import { describe } from "vitest";
import { contractSuite } from "../src/contract.ts";

const url = process.env.ELAB_URL;
if (url && !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
  throw new Error(`contract suite only talks to a local container, got ${url}`);

describe.skipIf(!url)("live", () => {
  contractSuite(
    "elabftw/elabimg:6.0.9 container",
    () => ({
      url: url!,
      ownerKey: process.env.ELAB_OWNER_KEY!,
      peerKey: process.env.ELAB_PEER_KEY!,
    }),
    { record: process.env.ELAB_RECORD === "1" },
  );
});
