// Mock of DataStoresBackend (contract/datastores.ts): the shop's Aurora PostgreSQL (writer and
// reader), RDS for MySQL behind checkout, an RDS Proxy for payments, the OpenSearch Service domain
// the apps log to, an Elasticsearch at a vendor, and the servers that run in the cluster (postgres
// and an OpenSearch in shop, MariaDB in payments), each with the workloads that use it. The names
// match the database and search mocks, so opening one finds the same endpoint.
import type { DataStore, DataStoreMap, DataStoreUser, DataStoreWorkload, DataStoresBackend } from "../types";
import { delay } from "./shared";

const wl = (kind: string, namespace: string, name: string): DataStoreWorkload => ({ kind, namespace, name });
const deploy = (namespace: string, name: string) => wl("Deployment", namespace, name);

const AURORA = "orders.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com";
const AURORA_RO = "orders.cluster-ro-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com";

const user = (workload: DataStoreWorkload, container: string, host: string, port: number, extra: Partial<DataStoreUser> = {}): DataStoreUser => ({
  workload, container, host, port, keys: [], ...extra,
});

function stores(context: string): DataStore[] {
  const staging = context === "staging";
  const domain = staging ? "search-shop-staging-k2j4h1.eu-north-1.es.amazonaws.com" : "vpc-shop-logs-abc123xyz.eu-west-1.es.amazonaws.com";
  const domainRegion = staging ? "eu-north-1" : "eu-west-1";
  const dbUser = (w: DataStoreWorkload, c: string, host: string, secret: string, database = "shop", u = "app"): DataStoreUser =>
    user(w, c, host, 5432, { keys: ["DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME"], database, user: u, userFrom: "env DB_USER", passwordFrom: `env DB_PASSWORD (secret/${secret}:password)` });
  return [
    {
      id: `sql/${AURORA}:5432`, kind: "sql", engine: "postgres", provider: "aurora", label: "Amazon Aurora PostgreSQL (writer)", host: AURORA, port: 5432, region: "eu-north-1",
      databases: ["shop"], iamAuth: true,
      usedBy: [
        dbUser(deploy("shop", "api"), "api", AURORA, "api-db"),
        dbUser(deploy("shop", "orders"), "orders", AURORA, "orders-db"),
        user(wl("CronJob", "shop", "orders-nightly"), "report", AURORA, 5432, { keys: ["DATABASE_URL"], database: "shop", user: "report", userFrom: "env DATABASE_URL (secret/orders-report:url)", iamAuth: true }),
      ],
    },
    {
      id: `sql/${AURORA_RO}:5432`, kind: "sql", engine: "postgres", provider: "auroraReader", label: "Amazon Aurora PostgreSQL (reader)", host: AURORA_RO, port: 5432, region: "eu-north-1",
      databases: ["shop"],
      usedBy: [
        { ...dbUser(deploy("shop", "api"), "api", AURORA_RO, "api-db"), keys: ["DB_READER_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME"] },
        { ...dbUser(deploy("shop", "orders"), "orders", AURORA_RO, "orders-db"), keys: ["DB_READER_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME"] },
      ],
    },
    {
      id: "sql/payments.proxy-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com:5432", kind: "sql", engine: "postgres", provider: "rdsProxy", label: "Amazon RDS Proxy (PostgreSQL)",
      host: "payments.proxy-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com", port: 5432, region: "eu-north-1", databases: ["payments"],
      usedBy: [user(deploy("payments", "payments-api"), "api", "payments.proxy-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com", 5432, {
        keys: ["SPRING_DATASOURCE_URL", "SPRING_DATASOURCE_USERNAME", "SPRING_DATASOURCE_PASSWORD"], database: "payments", user: "payments",
        userFrom: "env SPRING_DATASOURCE_USERNAME (configmap/payments-api:db.user)", passwordFrom: "env SPRING_DATASOURCE_PASSWORD (secret/payments-db:password)",
      })],
    },
    {
      id: "sql/checkout.c4r9xk2m1abc.eu-north-1.rds.amazonaws.com:3306", kind: "sql", engine: "mysql", provider: "rds", label: "Amazon RDS for MySQL",
      host: "checkout.c4r9xk2m1abc.eu-north-1.rds.amazonaws.com", port: 3306, region: "eu-north-1", databases: ["shop"],
      usedBy: [user(deploy("shop", "checkout"), "checkout", "checkout.c4r9xk2m1abc.eu-north-1.rds.amazonaws.com", 3306, {
        keys: ["SPRING_DATASOURCE_URL", "SPRING_DATASOURCE_USERNAME", "SPRING_DATASOURCE_PASSWORD"], database: "shop", user: "checkout",
        userFrom: "env SPRING_DATASOURCE_USERNAME", passwordFrom: "env SPRING_DATASOURCE_PASSWORD (secret/checkout-db:password)",
      })],
    },
    {
      // the env names neither the engine nor a user: the database view asks the server, and for a user
      id: "sql/shared.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com:5432", kind: "sql", engine: "postgres", engineGuessed: true, provider: "aurora", label: "Amazon Aurora (writer)",
      host: "shared.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com", port: 5432, region: "eu-north-1",
      usedBy: [user(deploy("shop", "admin"), "admin", "shared.cluster-c4r9xk2m1abc.eu-north-1.rds.amazonaws.com", 5432, {
        keys: ["DB_CLUSTER_ENDPOINT_READ_WRITE", "DB_PASSWORD", "DB_ADMIN_PASSWORD"], passwordFrom: "env DB_PASSWORD (secret/admin-secrets:db-password)",
      })],
    },
    {
      id: "server/shop/StatefulSet/postgres/postgres", kind: "sql", engine: "postgres", provider: "cluster", label: "PostgreSQL in the cluster", host: "postgres.shop", port: 5432,
      databases: ["jobs"],
      server: { workload: wl("StatefulSet", "shop", "postgres"), container: "postgres", image: "postgres:17.2", port: 5432, services: ["postgres.shop", "postgres-headless.shop"] },
      usedBy: [user(deploy("shop", "worker"), "worker", "postgres", 5432, { keys: ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE"], database: "jobs", user: "worker", userFrom: "env PGUSER", passwordFrom: "env PGPASSWORD (secret/postgres:PASSWORD)" })],
    },
    {
      id: "server/payments/StatefulSet/payments-mariadb/mariadb", kind: "sql", engine: "mysql", provider: "cluster", label: "MySQL in the cluster", host: "payments-mariadb.payments", port: 3306,
      databases: ["ledger"],
      server: { workload: wl("StatefulSet", "payments", "payments-mariadb"), container: "mariadb", image: "mariadb:11.4", port: 3306, services: ["payments-mariadb.payments"] },
      usedBy: [user(deploy("payments", "ledger"), "ledger", "payments-mariadb", 3306, { keys: ["DATABASE_URL"], database: "ledger", user: "ledger", userFrom: "env DATABASE_URL (secret/ledger-db:url)", passwordFrom: "env DATABASE_URL (secret/ledger-db:url)" })],
    },
    {
      id: "server/kafka/StatefulSet/schema-postgres/postgres", kind: "sql", engine: "postgres", provider: "cluster", label: "PostgreSQL in the cluster", host: "schema-postgres.kafka", port: 5432,
      server: { workload: wl("StatefulSet", "kafka", "schema-postgres"), container: "postgres", image: "bitnami/postgresql:16.4.0", port: 5432, services: ["schema-postgres.kafka"] },
      usedBy: [],
    },
    {
      id: `search/${domain}:443`, kind: "search", engine: "opensearch", provider: "openSearchService", label: "Amazon OpenSearch Service", host: domain, port: 443, region: domainRegion,
      inVpc: !staging, scheme: "https",
      usedBy: [
        user(deploy("shop", "api"), "app", domain, 443, staging ? { keys: ["OPENSEARCH_URL", "OPENSEARCH_USERNAME", "OPENSEARCH_PASSWORD"], user: "master", userFrom: "env OPENSEARCH_USERNAME", passwordFrom: "env OPENSEARCH_PASSWORD (secret/search-master:password)" } : { keys: ["OPENSEARCH_URL"] }),
        user(deploy("shop", "orders"), "orders", domain, 443, { keys: ["OPENSEARCH_URL"] }),
        user(deploy("payments", "payments-api"), "api", domain, 443, { keys: ["LOGS_OPENSEARCH_ENDPOINT"] }),
      ],
    },
    {
      id: "search/es.helpdesk-vendor.example.net:9243", kind: "search", engine: "elasticsearch", provider: "external", label: "Elasticsearch at another host", host: "es.helpdesk-vendor.example.net", port: 9243,
      scheme: "https",
      usedBy: [user(deploy("support", "helpdesk"), "helpdesk", "es.helpdesk-vendor.example.net", 9243, { keys: ["ELASTICSEARCH_URL", "ELASTICSEARCH_API_KEY"], apiKeyFrom: "env ELASTICSEARCH_API_KEY (secret/helpdesk-search:apiKey)" })],
    },
    {
      id: "server/shop/StatefulSet/search/opensearch", kind: "search", engine: "opensearch", provider: "cluster", label: "OpenSearch in the cluster", host: "search.shop", port: 9200, scheme: "https",
      server: { workload: wl("StatefulSet", "shop", "search"), container: "opensearch", image: "opensearchproject/opensearch:2.17.0", port: 9200, services: ["search.shop"] },
      usedBy: [user(deploy("shop", "web"), "web", "search", 9200, { keys: ["SPRING_ELASTICSEARCH_URIS"] })],
    },
  ];
}

export const datastoresMock: DataStoresBackend = {
  dataStores: (req) => {
    const ns = req.namespace;
    const all = stores(req.context);
    const inNs = (s: DataStore) => s.server?.workload.namespace === ns || s.usedBy.some((u) => u.workload.namespace === ns);
    const picked = ns ? all.filter(inNs).map((s) => ({ ...s, usedBy: s.usedBy.filter((u) => u.workload.namespace === ns) })) : all;
    const notes = req.context === "team-test"
      ? ["secrets: forbidden across all namespaces; looked in shop, payments"]
      : !ns || ns === "support" ? ["1 Secret could not be read (Forbidden): endpoints and users in them are not shown: support/helpdesk-legacy"] : [];
    const map: DataStoreMap = { stores: picked, workloads: ns ? 9 : 41, notes, at: new Date().toISOString().replace(/\.\d+Z$/, "Z") };
    return delay(map, 220);
  },
};
