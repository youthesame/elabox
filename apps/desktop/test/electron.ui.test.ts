import { expect, test, vi } from "vitest";
import { drive, fake, launch, workspace } from "./harness.ts";

test("the language changes while a note is being written, and changes nothing about the writing", async () => {
  const elab = await fake();
  const ws = workspace({ "n.md": "---\ntitle: N\n---\n\nHello\n" });
  const app = launch(ws, elab.url, ["--remote-debugging-port=0"]);
  await app.smoke;
  const { ask, run, open, soon } = await drive(app);
  await run(
    `localStorage.setItem("elabox.locale", '"en"'), localStorage.setItem("elabox.note", '"n.md"'), location.reload()`,
  );
  await soon(`document.querySelector(".ProseMirror p")?.textContent`, "Hello");
  expect(await run(`document.documentElement.lang`)).toBe("en");
  // the words of the stylesheet as well
  const drop = `getComputedStyle(document.documentElement).getPropertyValue("--say-drop")`;
  expect(await run(drop)).toContain("Images go into the text");
  const speak = async (language: string, close: string) => {
    await run(`window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true }))`);
    await open(language);
    await open(close);
  };
  await run(
    `window.pm = document.querySelector(".ProseMirror"), pm.focus(), getSelection().collapse(pm.querySelector("p").firstChild, 5)`,
  );
  await ask("Input.insertText", { text: " there" });
  await speak("日本語", "閉じる");
  await soon(`document.documentElement.lang`, "ja");
  expect(await run(drop)).toContain("画像は本文へ");
  await speak("English", "Close");
  await soon(`document.documentElement.lang`, "en");
  expect(await run(`pm === document.querySelector(".ProseMirror") && pm.innerText.trim()`)).toBe("Hello there");
  expect(await run(`document.body.innerText.match(/[\\u3040-\\u30ff\\u3400-\\u9fff]+/g)`)).toBeNull();
  await run(`pm.focus()`);
  await run(
    `pm.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: ${process.platform === "darwin"}, ctrlKey: ${process.platform !== "darwin"}, bubbles: true, cancelable: true }))`,
  );
  await soon(`pm.innerText.trim()`, "Hello");
  expect(await app.quit()).toBe(0);
}, 60_000);

test("only what is near the window is drawn, wherever the sections scroll; what is said of a paper scrolls within its card", async () => {
  const elab = await fake();
  const names = Array.from({ length: 60 }, (_, i) => `m${i}.xyz`);
  const ws = workspace({
    "n.md": `---\ntitle: N\nattachments: [${names.join(", ")}]\n---\n\nsee [this](https://doi.org/10.1234/x) and more\n`,
    ...Object.fromEntries(names.map((n) => [n, "2\n\nC 0 0 0\nO 1.2 0 0\n"])),
  });
  const app = launch(ws, elab.url, ["--remote-debugging-port=0"]);
  await app.smoke;
  const { run, open, soon } = await drive(app);
  await run(
    `localStorage.setItem("elabox.locale", '"ja"'), localStorage.setItem("elabox.note", '"n.md"'), localStorage.setItem("elabox.railView", '"card"'), location.reload()`,
  );
  await soon(`document.querySelectorAll(".rcard").length`, 60);
  /** What the sections scroll in, how many structures are drawn, and whether those are the ones near it. */
  const drawn = () =>
    run(`(() => {
      const secs = document.querySelector(".secs");
      const beside = getComputedStyle(secs).overflowY === "auto";
      const at = (beside ? secs : secs.closest(".scroll")).getBoundingClientRect();
      const tiles = [...document.querySelectorAll(".rcard")];
      const near = tiles.filter((t) => { const r = t.getBoundingClientRect(); return r.bottom > at.top - at.height && r.top < at.bottom + at.height; });
      const shown = tiles.filter((t) => t.querySelector(".mol-thumb canvas"));
      return { beside, count: shown.length, right: shown.length === near.length && near.every((t) => shown.includes(t)) };
    })()`);
  const settled = (beside: boolean) =>
    vi.waitFor(
      async () => {
        const now = await drawn();
        expect(now).toMatchObject({ beside, right: true });
        expect(now.count).toBeGreaterThan(0);
        expect(now.count).toBeLessThan(40);
      },
      { timeout: 20_000, interval: 100 },
    );
  await settled(true);
  await open("m0.xyz");
  await soon(`!!document.querySelector(".pane.ref .mol-view canvas")`, true);
  await settled(false);
  await run(`document.querySelector(".rcard:last-child").scrollIntoView()`);
  await settled(false);
  await open("参照を閉じる");
  await settled(true);

  const info = {
    title: "On the ".repeat(57),
    authors: "Somebody Withalongname, ".repeat(10),
    venue: "Journal of ".repeat(30),
    year: "2020",
    abstract: "Much. ".repeat(200),
    doi: `10.1234/${"y".repeat(300)}`,
  };
  const answer = JSON.stringify({ ok: true, result: { papers: { "doi:10.1234/x": info } } });
  await run(`(() => {
    const real = window.fetch;
    window.fetch = (url, init) => String(init?.body).includes('"method":"papers"') ? Promise.resolve(new Response(${JSON.stringify(answer)})) : real(url, init);
  })()`);
  await vi.waitFor(
    async () => {
      await run(
        `!!document.querySelector(".peek-card") || document.querySelector(".ProseMirror a").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))`,
      );
      expect(await run(`document.querySelector(".peek-body")?.textContent.includes("Much.")`)).toBe(true);
    },
    { timeout: 20_000, interval: 400 },
  );
  for (const entered of [false, true]) {
    if (entered)
      await run(
        `document.querySelector(".peek-card").dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }))`,
      );
    await soon(`!!document.querySelector(".peek-card.interactive")`, entered);
    const seen = await run(`(() => {
      const [card, top, body] = [".peek-card", ".peek-top", ".peek-body"].map((s) => document.querySelector(s));
      body.scrollTop = body.scrollHeight;
      const [c, t, b, end, act] = [card, top, body, body.lastElementChild, top.querySelector(".paper-acts")].map((e) => e.getBoundingClientRect());
      return { height: c.height, top: t.height, inside: b.bottom <= c.bottom + 1, end: end.bottom <= b.bottom + 1, act: act.bottom <= t.bottom, bridge: getComputedStyle(card).overflow };
    })()`);
    expect(seen, JSON.stringify(seen)).toMatchObject({ inside: true, end: true, act: true, bridge: "visible" });
    expect(seen.top).toBeLessThan(120);
    expect(seen.height).toBeLessThan(441);
  }
  expect(await app.quit()).toBe(0);
}, 60_000);
