// Search view (`:search`, docs/tools.md#opensearch): an OpenSearch or Elasticsearch cluster, a server in
// a pod or the one an app's env points at (Amazon OpenSearch Service, OpenSearch Serverless, a
// Service in the cluster, another host), opened over a port-forward, a relay pod or straight from
// this machine. Passwords, API keys and AWS credentials stay in Rust: the UI is told where they come
// from. Requests are read-only (GET, HEAD, POST to the reading APIs) unless `write` is set.
// Mirror: src-tauri/src/contract/search.rs (types), src-tauri/src/search.rs (commands).
import type { ObjRef } from "../types";

/** a hint from the image or the env keys; the REST API is the same for reading */
export type SearchFlavor = "opensearch" | "elasticsearch";

/** Where an endpoint runs (src-tauri/src/endpoints.rs Provider). */
export type SearchProvider =
  | { kind: "awsAurora"; region: string }
  | { kind: "awsAuroraReader"; region: string }
  | { kind: "awsRdsProxy"; region: string }
  | { kind: "awsRds"; region: string }
  | { kind: "awsOpenSearch"; region: string }
  | { kind: "awsOpenSearchServerless"; region: string }
  | { kind: "inCluster" }
  | { kind: "loopback" }
  | { kind: "external" };

export interface SearchDetectRequest {
  /** a pod, workload or Service: a search server, or an app whose env names one */
  ref: ObjRef;
}

/** server: the pod runs OpenSearch / Elasticsearch; app: its env points at a cluster elsewhere */
export type SearchFound = "server" | "app";

/**
 * pod: a port-forward to a pod (the server's, or the app's own for a sidecar on localhost);
 * cluster: a Service, port-forward to a running pod behind it; remote: a relay pod or direct.
 */
export type SearchRoute = "pod" | "cluster" | "remote";

/** auto: what the route needs (port-forward for pod and cluster routes, else the suggested mode) */
export type SearchMode = "auto" | "relay" | "direct";

export type SearchAuthKind = "none" | "basic" | "apiKey" | "sigv4";

/** How kns signs in, as shown (never the secret). */
export interface SearchAuth {
  kind: SearchAuthKind;
  user?: string;
  /** where the password or API key comes from: `env OPENSEARCH_PASSWORD (secret/os:password)` */
  from?: string;
  /** SigV4: the AWS profile of the context (absent: the AWS CLI's default chain) */
  profile?: string;
  /** SigV4: `es` or `aoss` */
  service?: string;
  region?: string;
}

/** One cluster kns can open. */
export interface SearchCandidate {
  /** pass back in SearchConnectRequest */
  id: string;
  flavor: SearchFlavor;
  url: string;
  host: string;
  port: number;
  scheme: string;
  /** the env did not say http or https: kns tries the other one too (pod and cluster routes) */
  schemeGuessed: boolean;
  provider: SearchProvider;
  route: SearchRoute;
  /** an OpenSearch Service domain inside a VPC (`vpc-`) or public (`search-`) */
  inVpc?: boolean;
  /** the container that runs the server or whose env names it */
  container: string;
  auth: SearchAuth;
  /** the env keys it was read from */
  keys: string[];
  /** a remote route's default: relay for a VPC endpoint, direct for a public one or in a read-only context */
  suggestedMode?: SearchMode;
}

export interface SearchTarget {
  found: SearchFound;
  namespace: string;
  /** the pod whose spec and env were read */
  pod: string;
  /** best first */
  candidates: SearchCandidate[];
  notes?: string[];
}

export interface SearchConnectRequest {
  /** the object that was detected (Rust reads it again for the secrets) */
  ref: ObjRef;
  candidate: string;
  mode: SearchMode;
  /** typed by the human: basic auth instead of what the env says */
  user?: string;
  password?: string;
}

/** What `GET /` and `_cluster/health` say (absent when the server does not answer them: Serverless). */
export interface SearchCluster {
  name?: string;
  version?: string;
  /** opensearch, elasticsearch, serverless */
  distribution: string;
  /** green, yellow, red */
  health?: string;
  nodes?: number;
  activeShards?: number;
  unassignedShards?: number;
}

/** An open connection. */
export interface SearchSession {
  id: string;
  url: string;
  /** `port-forward to pod logs/opensearch-0:9200`, `relay pod kns-relay-x7k2p in shop`, `direct from this machine` */
  via: string;
  auth: SearchAuth;
  cluster: SearchCluster;
  /** a write in a protected context: type this (the cluster name, else the host) */
  confirmName: string;
}

export interface SearchIndex {
  name: string;
  health?: string;
  /** open, close */
  status?: string;
  docs?: number;
  /** store size in bytes (primaries and replicas) */
  bytes?: number;
  primaries?: number;
  replicas?: number;
  aliases?: string[];
  /** the data stream it backs */
  dataStream?: string;
  /** a system or hidden index (`.kibana`, `.opendistro-...`) */
  system: boolean;
}

export interface SearchIndices {
  indices: SearchIndex[];
  dataStreams?: string[];
}

export interface SearchIndexRequest {
  session: string;
  /** an index, alias, data stream or pattern */
  index: string;
}

export interface SearchField {
  /** dotted path (`customer.name`, `title.keyword`) */
  name: string;
  type: string;
}

export interface SearchIndexInfo {
  fields: SearchField[];
  /** pretty JSON */
  mapping: string;
  /** pretty JSON */
  settings: string;
  shards?: number;
  replicas?: number;
  /** RFC 3339 */
  created?: string;
}

export interface SearchDocsRequest {
  session: string;
  index: string;
  /** query_string syntax (`status:paid AND total:>100`); empty = everything */
  query?: string;
  /** a full search body (JSON) instead of `query`; from/size/sort below win */
  dsl?: string;
  from: number;
  /** at most 500 */
  size: number;
  sort?: string;
  desc: boolean;
}

export interface SearchHit {
  id: string;
  index: string;
  score?: number;
  /** one per column of SearchHits (null = no such field); long values are cut */
  values: (string | null)[];
  /** `_source`, pretty JSON */
  source: string;
}

/** A page of documents, `_source` flattened into columns (dotted paths, arrays as JSON). */
export interface SearchHits {
  columns: string[];
  hits: SearchHit[];
  total?: number;
  /** false: `total` is a lower bound */
  totalExact: boolean;
  tookMs?: number;
  /** the body kns sent (for the console) */
  request: string;
}

export interface SearchRawRequest {
  session: string;
  /** GET, POST, PUT, DELETE, HEAD */
  method: string;
  /** `/orders/_search?size=5` */
  path: string;
  body?: string;
  /** allow a request that is not a read; refused in a read-only context */
  write: boolean;
  /** a write in a protected context: SearchSession.confirmName, typed by the human */
  confirmText?: string;
}

export interface SearchRawResponse {
  status: number;
  /** pretty JSON when it is JSON; cut when long */
  body: string;
  truncated: boolean;
  contentType?: string;
  elapsedMs: number;
}

export interface SearchBackend {
  /** What search cluster runs behind an object or its env names. Rejects with reason "NoSearch" when none is found. */
  searchDetect(req: SearchDetectRequest): Promise<SearchTarget>;
  /**
   * Opens a connection. Reasons: "SearchAuth" (401), "SearchForbidden" (403), "Network", "Tls",
   * "AwsCredentials" (SigV4: the AWS CLI could not export credentials); through a relay also
   * "ReadOnly" (read-only context) and "RelayStart" (the relay pod did not start).
   */
  searchConnect(req: SearchConnectRequest): Promise<SearchSession>;
  searchClose(session: string): Promise<void>;
  searchIndices(session: string): Promise<SearchIndices>;
  searchIndex(req: SearchIndexRequest): Promise<SearchIndexInfo>;
  /** A page of documents (read-only). */
  searchDocs(req: SearchDocsRequest): Promise<SearchHits>;
  /** One request. Reasons: "SearchReadOnly" (not a read, without `write`), "ReadOnly", "ConfirmText". HTTP errors come back as a status. */
  searchRequest(req: SearchRawRequest): Promise<SearchRawResponse>;
}
