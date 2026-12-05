// Tauri mapping of SearchBackend (contract/search.ts, search.rs).
import type { SearchBackend } from "../types";
import { call } from "./call";

export const searchTauri: SearchBackend = {
  searchDetect: (req) => call("search_detect", { req }),
  searchConnect: (req) => call("search_connect", { req }),
  searchClose: (session) => call("search_close", { session }),
  searchIndices: (session) => call("search_indices", { session }),
  searchIndex: (req) => call("search_index", { req }),
  searchDocs: (req) => call("search_docs", { req }),
  searchRequest: (req) => call("search_request", { req }),
};
