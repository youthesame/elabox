type Katex = typeof import("katex").default;

let loaded: Katex | null = null;
let loading: Promise<Katex> | null = null;

export const katexSync = (): Katex | null => loaded;

export function loadKatex(): Promise<Katex> {
  if (loaded) return Promise.resolve(loaded);
  return (loading ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")]).then(
    ([{ default: k }]) => (loaded = k),
    (e) => {
      loading = null;
      throw e;
    },
  ));
}
