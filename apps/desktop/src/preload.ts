import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { DesktopUpdateState, HostTarget } from "@elabox/protocol";

const { remote, computerName } = ipcRenderer.sendSync("elabox:remote") as {
  remote: HostTarget | null;
  computerName: string;
};
contextBridge.exposeInMainWorld("elaboxDesktop", {
  remote,
  // a client's page belongs to notes of another computer: it learns nothing of this one's files and network
  ...(remote === null
    ? {
        pathForFile: (f: File) => webUtils.getPathForFile(f),
        pickFolder: (defaultPath?: string) =>
          ipcRenderer.invoke("elabox:pickFolder", defaultPath) as Promise<string | null>,
        discover: () => ipcRenderer.invoke("elabox:discover") as Promise<HostTarget[]>,
      }
    : { computerName, find: () => ipcRenderer.invoke("elabox:find") as Promise<string[]> }),
  update: {
    get: () => ipcRenderer.invoke("elabox:update") as Promise<DesktopUpdateState | null>,
    subscribe(cb: (state: DesktopUpdateState) => void) {
      const heard = (_e: unknown, state: DesktopUpdateState) => cb(state);
      ipcRenderer.on("elabox:update", heard);
      return () => void ipcRenderer.off("elabox:update", heard);
    },
    act: () => ipcRenderer.invoke("elabox:update.act") as Promise<void>,
  },
  connect: async (to: HostTarget | string | null) => {
    const refused = (await ipcRenderer.invoke("elabox:connect", to)) as string | null;
    if (refused !== null) throw new Error(refused);
  },
});
