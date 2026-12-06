// Data stores (`:datastores`, docs/tools.md#datastores): every SQL database and OpenSearch /
// Elasticsearch cluster the apps of a namespace (or of the context) use, read from their
// containers' env, and the database and search servers that run in the cluster; one entry per
// endpoint with the workloads that use it. Never a password: only where it comes from. Only reads.
// Mirror: src-tauri/src/contract/datastores.rs (types), src-tauri/src/datastores.rs (command).

export interface DataStoresRequest {
  context: string;
  /** one namespace; none: every namespace */
  namespace?: string;
  /** where to look when listing across namespaces is forbidden (a team's namespaces) */
  namespaces?: string[];
}

export type DataStoreKind = "sql" | "search";
/** `mysql` covers MariaDB */
export type DataStoreEngine = "postgres" | "mysql" | "opensearch" | "elasticsearch";
/** Where an endpoint runs, from its host name (or a server's pod). */
export type DataStoreProvider =
  | "aurora" | "auroraReader" | "rdsProxy" | "rds" | "openSearchService" | "openSearchServerless" | "external" | "cluster" | "sidecar";

/** A workload (or a pod without an owner). */
export interface DataStoreWorkload {
  /** `Deployment`, `StatefulSet`, `DaemonSet`, `CronJob`, `Pod` */
  kind: string;
  namespace: string;
  name: string;
}

/** One container whose env names the endpoint. Never a password: where it comes from. */
export interface DataStoreUser {
  workload: DataStoreWorkload;
  container: string;
  /** the host as the env writes it (`orders-db`, `orders-db.payments.svc.cluster.local`) */
  host: string;
  port: number;
  /** the env keys the endpoint was read from, the host's first */
  keys: string[];
  database?: string;
  user?: string;
  /** where the user comes from: `env DB_USER (secret/orders-db:username)` */
  userFrom?: string;
  /** where the password comes from: `env DB_PASSWORD (secret/orders-db:password)` */
  passwordFrom?: string;
  /** search: where an Elasticsearch API key comes from */
  apiKeyFrom?: string;
  /** the app signs in with an AWS IAM token (no password) */
  iamAuth?: boolean;
}

/** The workload that runs an in-cluster server. */
export interface DataStoreServer {
  workload: DataStoreWorkload;
  container: string;
  image: string;
  /** the server's own port in its container */
  port: number;
  /** the Services that select its pods (`orders-db.payments`) */
  services?: string[];
}

/** One endpoint and who uses it. */
export interface DataStore {
  /** stable within one map */
  id: string;
  kind: DataStoreKind;
  engine: DataStoreEngine;
  provider: DataStoreProvider;
  /** `Amazon Aurora PostgreSQL (writer)`, `Amazon OpenSearch Service`, `PostgreSQL in the cluster` */
  label: string;
  /** lowercase; an in-cluster Service as `name.namespace` */
  host: string;
  port: number;
  region?: string;
  /** the databases the users name */
  databases?: string[];
  /** some user signs in with an AWS IAM token */
  iamAuth?: boolean;
  /** SQL: no user's env says PostgreSQL or MySQL (`engine` is a guess; the server tells when the database view connects) */
  engineGuessed?: boolean;
  /** OpenSearch Service: inside a VPC (`vpc-`, reached from the cluster) or public (`search-`) */
  inVpc?: boolean;
  /** search: `http` or `https` as the first user writes it (or guesses) */
  scheme?: string;
  /** an ExternalName Service the env names, followed to `host` */
  viaService?: string;
  /** set for a server that runs in the cluster */
  server?: DataStoreServer;
  /** by namespace and name */
  usedBy: DataStoreUser[];
}

export interface DataStoreMap {
  stores: DataStore[];
  /** how many workloads (and pods without an owner) were read */
  workloads: number;
  /** what could not be read (forbidden lists, Secrets, a cap) */
  notes?: string[];
  /** RFC 3339 */
  at: string;
}

export interface DataStoresBackend {
  /** Every database and search cluster the apps of a namespace (or every namespace) use. Only reads. */
  dataStores(req: DataStoresRequest): Promise<DataStoreMap>;
}
