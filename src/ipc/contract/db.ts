// Database view (`:db`, docs/tools.md#database): a Postgres or MySQL/MariaDB server in a pod,
// found from the pod spec (image, ports, env), or a database an app's env points at (Aurora, RDS,
// RDS Proxy, another host, a Service), opened over a private tunnel (a port-forward, a short-lived
// relay pod, or straight from this machine) with credentials read from the pod's env and Secrets. Passwords stay in Rust: the UI is told where one comes
// from, never the value. Queries are read-only (one statement in a read-only transaction) unless
// `write` is set. Mirror: src-tauri/src/contract/db.rs (types), src-tauri/src/database.rs (commands).
import type { ObjRef } from "../types";

/** "mysql" covers MariaDB */
export type DbEngine = "postgres" | "mysql";

/** A user kns can log in as, and where its password comes from. */
export interface DbCredential {
  user: string;
  /** the database to open first, when the env names one */
  database?: string;
  /** `env POSTGRES_PASSWORD (secret/pg:password)`; absent = no password */
  from?: string;
}

export interface DbDetectRequest {
  /** a pod, workload or Service; a workload's or Service's running pod is picked (the primary when labelled) */
  ref: ObjRef;
}

/** Where a database outside the pod runs, from its host name. */
export type DbProvider = "aurora" | "auroraReader" | "rdsProxy" | "rds" | "cluster" | "sidecar" | "external";

/**
 * How kns reaches a database outside the pod: `relay` = a short-lived relay pod in the app's
 * namespace (a cluster write), `direct` = from this machine (VPN, public endpoint), `service` = a
 * port-forward to a pod behind the in-cluster Service, `pod` = a port-forward to the app's pod (sidecar).
 */
export type DbVia = "relay" | "direct" | "service" | "pod";

/** A database the app's env points at, outside the database server's pod. */
export interface DbExternal {
  /** lowercase, no brackets; an ExternalName Service's target when the env names such a Service */
  host: string;
  provider: DbProvider;
  /** `Amazon Aurora PostgreSQL (writer)`, `PostgreSQL in the cluster` */
  label: string;
  region?: string;
  /** the env keys it was read from, the host's first */
  keys: string[];
  /** the ways to reach it, best first */
  via: DbVia[];
  /** the in-cluster Service the env names (`orders-db.payments`), when the host came from it */
  service?: string;
  /** `sslmode` and the like, as written */
  sslMode?: string;
  /** the app signs in with an AWS IAM token; kns does not mint those */
  iamAuth?: boolean;
  /** nothing in the env says Postgres or MySQL: `engine` is a guess and the server's greeting decides when kns connects (the session's `engine` is the real one) */
  engineGuessed?: boolean;
}

/** A password in the env with no user next to it (`DB_PASSWORD`, `DB_ADMIN_PASSWORD`): the human types the user and picks it. The value stays in Rust. */
export interface DbEnvPassword {
  /** the env key, as the env writes it */
  key: string;
  /** `env DB_PASSWORD (secret/app-secrets:db-password)` */
  from: string;
}

/** The database server kns found behind an object. */
export interface DbTarget {
  engine: DbEngine;
  /** the pod (a database server's, or the app's whose env names the database); an ExternalName Service's namespace when there is no pod */
  namespace: string;
  /** empty for an ExternalName Service */
  pod: string;
  /** the server's container, or the app container whose env was read */
  container: string;
  image: string;
  port: number;
  /** best first */
  credentials: DbCredential[];
  /** why something was guessed or could not be read */
  notes?: string[];
  /** set when the database runs outside the pod: Aurora, RDS, another host, a Service */
  external?: DbExternal;
  /** other databases behind the object, to choose from (each with `external`) */
  others?: DbTarget[];
  /** passwords in the env with no user named: log in as a typed user with one of them */
  envPasswords?: DbEnvPassword[];
}

/** The way to a database outside the pod a connection takes. */
export interface DbRoute {
  /** from DbExternal */
  host: string;
  via: DbVia;
  /** from DbExternal: the server's greeting says Postgres or MySQL */
  engineGuessed?: boolean;
}

/** The relay pod a connection runs through. */
export interface DbRelay {
  namespace: string;
  pod: string;
}

export interface DbConnectRequest {
  /** the pod (from DbTarget); the opened object when the target has no pod */
  ref: ObjRef;
  engine: DbEngine;
  container: string;
  port: number;
  user: string;
  /** typed by the human; when absent Rust reads the password of the user's credential again */
  password?: string;
  /** with no typed password: the env key (DbTarget.envPasswords) to read it from, for a typed user */
  passwordKey?: string;
  database?: string;
  /** a database outside the pod (DbTarget.external): `port` is its port. Relay is refused in a read-only context; the env's password is only sent to a host the env names */
  external?: DbRoute;
}

/** An open connection. */
export interface DbSession {
  id: string;
  engine: DbEngine;
  user: string;
  /** the database the connection is in (Postgres); MySQL: the default schema, if any */
  database: string;
  serverVersion: string;
  /** Postgres: the databases to switch to; MySQL: the schemas */
  databases: string[];
  /** how a database outside the pod is reached */
  via?: DbVia;
  relay?: DbRelay;
}

export interface DbTableEntry {
  name: string;
  /** table, view, matview, partitioned, foreign */
  kind: string;
  /** the server's estimate */
  rows?: number;
  /** its columns in order, for the SQL editor's completion (none past the cap) */
  columns?: DbColumnName[];
}

/** A column's name and type, for completion. */
export interface DbColumnName {
  name: string;
  type: string;
}

export interface DbSchemaEntry {
  name: string;
  tables: DbTableEntry[];
}

/** The tables of the open database (Postgres: by schema; MySQL: by database). */
export interface DbSchema {
  schemas: DbSchemaEntry[];
}

export interface DbColumn {
  name: string;
  type: string;
  nullable: boolean;
  default?: string;
  primaryKey: boolean;
}

export interface DbIndex {
  name: string;
  definition: string;
}

export interface DbTableInfo {
  columns: DbColumn[];
  indexes: DbIndex[];
}

export interface DbTableRequest {
  session: string;
  schema: string;
  table: string;
}

export interface DbRowsRequest {
  session: string;
  schema: string;
  table: string;
  offset: number;
  /** at most 1000 */
  limit: number;
  orderBy?: string;
  desc: boolean;
}

export interface DbQueryRequest {
  session: string;
  /** one statement */
  sql: string;
  /** run it read-write and commit; refused in a read-only context */
  write: boolean;
  /** a write in a protected context: the database name, typed by the human */
  confirmText?: string;
  /** rows to return, at most 5000 (default 500) */
  limit?: number;
}

export interface DbResultColumn {
  name: string;
  type?: string;
}

/** Rows as text (`null` = SQL NULL); long values are cut. */
export interface DbResult {
  columns: DbResultColumn[];
  rows: (string | null)[][];
  /** more rows than were returned */
  truncated: boolean;
  /** rows a write changed */
  affected?: number;
  /** SELECT 3, UPDATE 1 */
  command?: string;
  elapsedMs: number;
}

export interface DbBackend {
  /** What database runs behind an object. Rejects with reason "NoDatabase" when none is found. */
  dbDetect(req: DbDetectRequest): Promise<DbTarget>;
  /**
   * Opens a connection. Reasons: "DbAuth" (wrong user or password), "DbConnect", "DbNoDatabase";
   * through a relay also "ReadOnly" (read-only context), "RelayStart" (the relay pod did not start).
   */
  dbConnect(req: DbConnectRequest): Promise<DbSession>;
  /** Switches the database (Postgres reconnects; MySQL changes the default schema). */
  dbUse(session: string, database: string): Promise<DbSession>;
  dbClose(session: string): Promise<void>;
  dbSchema(session: string): Promise<DbSchema>;
  dbTable(req: DbTableRequest): Promise<DbTableInfo>;
  /** A page of a table (read-only). */
  dbRows(req: DbRowsRequest): Promise<DbResult>;
  /** One statement. Reasons: "DbReadOnly" (a writing statement without `write`), "ReadOnly", "ConfirmText", "Database". */
  dbQuery(req: DbQueryRequest): Promise<DbResult>;
}
