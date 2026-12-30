export { createApp, type App } from "./app.ts";
export { attach, type RpcCaller } from "./client.ts";
export { computerName, discoverLan, discoverTailscale, findHost } from "./discovery.ts";
export { configFile, defaultNotesDir, readUserConfig, writeUserConfig } from "./config.ts";
export { serveSpa, listen, resolveSocketPath, type FetchHandler, type Listening } from "./http.ts";
export { step, drive, handle } from "./kernel.ts";
export { refreshInstalledSkills } from "./skills.ts";
export type { Net, Transport, WebSocketFactory } from "./transport.ts";
