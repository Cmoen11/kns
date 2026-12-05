// Tauri mapping of DataStoresBackend (contract/datastores.ts, datastores.rs).
import type { DataStoresBackend } from "../types";
import { call } from "./call";

export const datastoresTauri: DataStoresBackend = {
  dataStores: (req) => call("data_stores", { req }),
};
