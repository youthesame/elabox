/** Branded primitives: a raw number/string cannot be passed where an id or hash is expected. */
declare const brand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [brand]: B };

export type EntityId = Brand<number, "EntityId">;
export type UploadId = Brand<number, "UploadId">;
export type StepId = Brand<number, "StepId">;
export type Sha256 = Brand<string, "Sha256">;
/** Fingerprint (SHA-256) of every Publish-managed remote field of one entity. */
export type Fingerprint = Brand<string, "Fingerprint">;
/** Path of a note or asset relative to the workspace root, always `/`-separated. */
export type RelPath = Brand<string, "RelPath">;

export const EntityId = (n: number) => n as EntityId;
export const UploadId = (n: number) => n as UploadId;
export const StepId = (n: number) => n as StepId;
export const Sha256 = (s: string) => {
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error(`not a sha256: ${s}`);
  return s as Sha256;
};
export const RelPath = (s: string) => s as RelPath;

export type EntityType = "experiments" | "items";
