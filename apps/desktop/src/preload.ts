import { contextBridge } from "electron";

const port = process.env.HAOAGENT_PORT || "18790";
const host = process.env.HAOAGENT_HOST || "127.0.0.1";

contextBridge.exposeInMainWorld("__HAOAGENT_API__", `http://${host}:${port}`);
