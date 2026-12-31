import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CHUNK, type ServerEvent } from "@elabox/protocol";
import { lookup } from "../src/lookup.ts";
import { useNear } from "../src/Pdf.tsx";
import {
  Disconnected,
  inlineAssets,
  readBytes,
  readRange,
  setTransport,
  thumbSrc,
  uploadAsset,
  type RpcTransport,
} from "../src/rpc.ts";

let root: Root;
let host: HTMLElement;
const draw = (el: React.ReactNode) => act(async () => root.render(el));
const wait = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTransport(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A host that answers nothing by itself. */
function transport(call: (method: string, params: any) => unknown = () => null) {
  const listeners = new Set<(e: ServerEvent) => void>();
  const t: RpcTransport = {
    call: (async (method: string, params: unknown) => call(method, params)) as RpcTransport["call"],
    subscribe(f) {
      listeners.add(f);
      return () => void listeners.delete(f);
    },
  };
  return { t, listeners, emit: (e: ServerEvent) => act(async () => listeners.forEach((f) => f(e))) };
}

describe("a lookup", () => {
  /** Answers come when `settle` is called. */
  function looking() {
    const asked: string[] = [];
    const settle: ((v: string | null) => Promise<void>)[] = [];
    const use = lookup<string, string>({
      key: (k) => k,
      most: 1,
      ask: ([k]) => {
        asked.push(k!);
        return new Promise((ok) => settle.push((v) => act(async () => ok([v]))));
      },
      stale: (e) => (e.type === "remote.changed" ? () => true : null),
    });
    const Look = ({ of }: { of: string[] }) => {
      const got = use(of);
      return <p>{of.map((k) => String(got(k))).join()}</p>;
    };
    return { asked, settle, Look };
  }

  it("hears the next host once the transport changes, and the one before no more", async () => {
    const [one, two] = [transport(), transport()];
    setTransport(one.t);
    const { asked, settle, Look } = looking();
    await draw(<Look of={["a"]} />);
    await settle[0]!("old");
    expect([host.textContent, one.listeners.size]).toEqual(["old", 1]);

    await act(async () => setTransport(two.t));
    expect([one.listeners.size, two.listeners.size]).toEqual([0, 1]);
    expect([host.textContent, asked]).toEqual(["undefined", ["a", "a"]]);
    await settle[1]!("new");
    await one.emit({ type: "remote.changed" });
    expect(asked).toHaveLength(2);
    await two.emit({ type: "remote.changed" });
    expect([host.textContent, asked.length]).toEqual(["new", 3]); // shown until the answer is there
    await settle[2]!("newer");
    expect(host.textContent).toBe("newer");

    await draw(null);
    expect(two.listeners.size).toBe(0);
    await act(async () => setTransport(one.t)); // nobody looks: nobody listens
    expect(one.listeners.size).toBe(0);
  });

  it("an answer that took over a minute to be none is not asked for again by itself, but a minute later by a new look", async () => {
    const { t, emit } = transport();
    setTransport(t);
    const { asked, settle, Look } = looking();
    // as with the host of the cards, somebody is always there
    const look = (el: React.ReactNode) => draw([<Look key="always" of={[]} />, el]);
    await look(<Look key="first" of={["a"]} />);
    await wait(61_000);
    await look(<Look key="again" of={["a"]} />); // it is still on its way
    await settle[0]!(null);
    expect([host.textContent, asked]).toEqual(["null", ["a"]]);
    // two that fail in turn do not set each other going either
    await look(<Look key="again" of={["a", "b"]} />);
    await wait(61_000);
    await settle[1]!(null);
    expect(asked).toEqual(["a", "b"]);

    await wait(59_000);
    await look(<Look key="soon" of={["b"]} />);
    expect(asked).toHaveLength(2);
    await wait(2_000);
    await look(<Look key="late" of={["b"]} />);
    expect(asked).toEqual(["a", "b", "b"]);
    await settle[2]!(null);
    // news make it old at once
    await emit({ type: "remote.changed" });
    expect(asked).toEqual(["a", "b", "b", "b"]);
  });
});

describe("a file in several parts", () => {
  const REF = { path: "a.bin" };
  /** A host that answers the first part only when told to. */
  function slow() {
    let answer = () => {};
    const asked: string[] = [];
    const first = transport(async (method) => {
      asked.push(method);
      await new Promise<void>((ok) => (answer = ok));
      return { type: "", base64: "AAAA", size: 3 * MAX_CHUNK, version: "v" };
    });
    return { t: first.t, asked, answer: () => answer() };
  }

  it.each([
    ["read whole", () => readBytes(REF, 9 * MAX_CHUNK)],
    ["read in ranges", () => readRange(REF, "v", 0, 3 * MAX_CHUNK)],
    ["sent", () => uploadAsset("", new Blob([new Uint8Array(3 * MAX_CHUNK)]), "a.bin")],
    ["inlined across images", () => inlineAssets('<img src="/asset?path=a.bin"><img src="/asset?path=b.bin">')!.all()],
  ])("is not %s any further once another host is connected", async (_how, go) => {
    vi.useRealTimers();
    const one = slow();
    const asked: string[] = [];
    const two = transport((method) => void asked.push(method));
    setTransport(one.t);
    const done = go();
    const refused = expect(done).rejects.toBeInstanceOf(Disconnected);
    await vi.waitFor(() => expect(one.asked).toHaveLength(1));
    setTransport(two.t);
    one.answer();
    await refused;
    expect([one.asked.length, asked]).toEqual([1, []]);
  });

  it("thumbSrc forwards localOnly to the remote transport", async () => {
    const seen: unknown[] = [];
    const one = transport((method, params) => {
      seen.push([method, params]);
      return { type: "image/png", base64: "AAAA", size: 3, version: "v1" };
    });
    setTransport(one.t);
    await thumbSrc({ entityType: "experiments", id: 7, uploadId: 6 }, true);
    expect(seen).toEqual([
      [
        "asset.get",
        { entityType: "experiments", id: 7, uploadId: 6, offset: 0, length: expect.any(Number), localOnly: true },
      ],
    ]);
  });
});

describe("what is near the window", () => {
  it("is measured in what scrolls now: the sections beside the text, or the sheet once they are under it", async () => {
    const roots: (Element | null | undefined)[] = [];
    let tell = (_near: boolean) => {};
    let resized = () => {};
    let watched: Element | undefined;
    const ended = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        private target?: Element;
        constructor(f: (e: object[]) => void, { root }: IntersectionObserverInit) {
          roots.push(root as Element);
          tell = (isIntersecting) => f([{ target: this.target, isIntersecting }]);
        }
        observe(el: Element) {
          this.target = el;
        }
        unobserve() {}
        disconnect = ended;
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(f: (e: object[]) => void) {
          resized = () => f([{ target: watched }]);
        }
        observe(el: Element) {
          watched = el;
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const Tile = () => {
      const el = useRef<HTMLDivElement>(null);
      return <div ref={el}>{useNear(el) ? "near" : "far"}</div>;
    };
    await draw(
      <div className="scroll" style={{ overflowY: "auto" }}>
        <div className="secs" style={{ overflowY: "auto" }}>
          <Tile />
        </div>
      </div>,
    );
    const [scroll, secs] = [host.querySelector(".scroll")!, host.querySelector<HTMLElement>(".secs")!];
    expect([roots, watched]).toEqual([[secs], secs]);
    act(() => tell(true));
    expect(host.textContent).toBe("near");
    act(resized); // only its size is another one
    expect(roots).toHaveLength(1);

    secs.style.overflowY = "visible";
    act(resized);
    expect([roots, ended.mock.calls.length]).toEqual([[secs, scroll], 1]);
    act(() => tell(false));
    expect(host.textContent).toBe("far");
    secs.style.overflowY = "auto";
    act(resized);
    expect(roots).toEqual([secs, scroll, secs]);
    await draw(null);
    expect(ended).toHaveBeenCalledTimes(3);
  });
});
