/**
 * Pure logic for saved database connections (no React / "@/" imports so it runs under node:test;
 * see connectionForm.test.ts). Constraints mirror backend:
 * src/backend/src/modules/database_connections/schemas.py and service.py (_validate_fields).
 */

export type ConnectionType =
  | "postgres"
  | "mysql"
  | "sqlite"
  | "duckdb"
  | "mongodb"
  | "mssql"
  | "oracle"
  | "clickhouse"
  | "trino"
  | "hive"
  | "snowflake"
  | "bigquery"
  | "redshift";

export type ConnectionKind = "server" | "file" | "mongo" | "cloud";

export interface ConnectionTypeConfig {
  label: string;
  kind: ConnectionKind;
  defaultPort?: number;
  usernameRequired: boolean;
  hasSchema: boolean;
  supportsFreeQuery: boolean;
  databasePlaceholder: string;
  hostPlaceholder?: string;
  usernamePlaceholder?: string;
}

export const CONNECTION_TYPES: Record<ConnectionType, ConnectionTypeConfig> = {
  postgres: {
    label: "PostgreSQL",
    kind: "server",
    defaultPort: 5432,
    usernameRequired: true,
    hasSchema: true,
    supportsFreeQuery: true,
    databasePlaceholder: "datasets",
    hostPlaceholder: "db.example.internal",
    usernamePlaceholder: "hautoml_ro",
  },
  mysql: {
    label: "MySQL",
    kind: "server",
    defaultPort: 3306,
    usernameRequired: true,
    hasSchema: false,
    supportsFreeQuery: true,
    databasePlaceholder: "datasets",
    hostPlaceholder: "db.example.internal",
    usernamePlaceholder: "hautoml_ro",
  },
  sqlite: {
    label: "SQLite",
    kind: "file",
    usernameRequired: false,
    hasSchema: false,
    supportsFreeQuery: true,
    databasePlaceholder: "glass.sqlite",
  },
  duckdb: {
    label: "DuckDB",
    kind: "file",
    usernameRequired: false,
    hasSchema: false,
    supportsFreeQuery: true,
    databasePlaceholder: "sales.duckdb",
  },
  mongodb: {
    label: "MongoDB",
    kind: "mongo",
    defaultPort: 27017,
    usernameRequired: false,
    hasSchema: false,
    supportsFreeQuery: true,
    databasePlaceholder: "shop",
    hostPlaceholder: "mongo.example.internal",
    usernamePlaceholder: "reader",
  },
  mssql: {
    label: "SQL Server (MSSQL)",
    kind: "server",
    defaultPort: 1433,
    usernameRequired: true,
    hasSchema: true,
    supportsFreeQuery: false,
    databasePlaceholder: "my_database",
    hostPlaceholder: "mssql.example.internal",
    usernamePlaceholder: "reader",
  },
  oracle: {
    label: "Oracle Database",
    kind: "server",
    defaultPort: 1521,
    usernameRequired: true,
    hasSchema: true,
    supportsFreeQuery: false,
    databasePlaceholder: "ORCL",
    hostPlaceholder: "oracle.example.internal",
    usernamePlaceholder: "reader",
  },
  clickhouse: {
    label: "ClickHouse",
    kind: "server",
    defaultPort: 8123,
    usernameRequired: false,
    hasSchema: false,
    supportsFreeQuery: false,
    databasePlaceholder: "default",
    hostPlaceholder: "clickhouse.example.internal",
    usernamePlaceholder: "default",
  },
  trino: {
    label: "Trino / Presto",
    kind: "server",
    defaultPort: 8080,
    usernameRequired: false,
    hasSchema: true,
    supportsFreeQuery: false,
    databasePlaceholder: "catalog (e.g. hive)",
    hostPlaceholder: "trino.example.internal",
    usernamePlaceholder: "admin",
  },
  hive: {
    label: "Apache Hive",
    kind: "server",
    defaultPort: 10000,
    usernameRequired: false,
    hasSchema: false,
    supportsFreeQuery: false,
    databasePlaceholder: "default",
    hostPlaceholder: "hive.example.internal",
    usernamePlaceholder: "hive",
  },
  snowflake: {
    label: "Snowflake",
    kind: "server",
    defaultPort: 443,
    usernameRequired: true,
    hasSchema: true,
    supportsFreeQuery: false,
    databasePlaceholder: "SNOWFLAKE_SAMPLE_DATA",
    hostPlaceholder: "account.region.snowflakecomputing.com",
    usernamePlaceholder: "reader",
  },
  bigquery: {
    label: "Google BigQuery",
    kind: "cloud",
    usernameRequired: false,
    hasSchema: true,
    supportsFreeQuery: false,
    databasePlaceholder: "my-gcp-project",
  },
  redshift: {
    label: "Amazon Redshift",
    kind: "server",
    defaultPort: 5439,
    usernameRequired: true,
    hasSchema: true,
    supportsFreeQuery: false,
    databasePlaceholder: "dev",
    hostPlaceholder: "cluster.redshift.amazonaws.com",
    usernamePlaceholder: "awsuser",
  },
};

export const CONNECTION_TYPE_ORDER: ConnectionType[] = [
  "postgres",
  "mysql",
  "sqlite",
  "duckdb",
  "mongodb",
  "mssql",
  "oracle",
  "clickhouse",
  "trino",
  "hive",
  "snowflake",
  "bigquery",
  "redshift",
];

export const MAX_IMPORT_TABLES = 50;

export const isConnectionType = (value: unknown): value is ConnectionType =>
  typeof value === "string" && value in CONNECTION_TYPES;

export const supportsFreeQuery = (dbType: string): boolean =>
  isConnectionType(dbType) && CONNECTION_TYPES[dbType].supportsFreeQuery;

/** Length limits mirroring backend schemas.py. */
export const LIMITS = {
  name: 100,
  database: 255,
  host: 255,
  username: 255,
  description: 1000,
  extraParam: 255,
  datasetName: 100,
} as const;

const SCHEMA_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

export interface ConnectionFormState {
  name: string;
  db_type: ConnectionType;
  database: string;
  host: string;
  port: string;
  username: string;
  password: string;
  schema_name: string;
  description: string;
  trust_server_certificate: "" | "true" | "false";
  oracle_sid: string;
  snowflake_warehouse: string;
  snowflake_role: string;
  bigquery_dataset_id: string;
  bigquery_cred_file: string;
  hive_auth: string;
}

export const emptyForm = (dbType: ConnectionType = "postgres"): ConnectionFormState => ({
  name: "",
  db_type: dbType,
  database: "",
  host: "",
  port: CONNECTION_TYPES[dbType].defaultPort ? String(CONNECTION_TYPES[dbType].defaultPort) : "",
  username: "",
  password: "",
  schema_name: "",
  description: "",
  trust_server_certificate: "",
  oracle_sid: "",
  snowflake_warehouse: "",
  snowflake_role: "",
  bigquery_dataset_id: "",
  bigquery_cred_file: "",
  hive_auth: "",
});

type SavedConnection = { db_type: string; name: string; description?: string | null };

/** Starting form. Edit: connection fields stay blank, port included (the backend never returns stored values). */
export const initialForm = (connection?: SavedConnection | null): ConnectionFormState => {
  if (!connection) return emptyForm("postgres");
  return {
    ...emptyForm(isConnectionType(connection.db_type) ? connection.db_type : "postgres"),
    port: "",
    name: connection.name,
    description: connection.description ?? "",
  };
};

/**
 * Would closing the form lose anything the user typed? Compared with the starting values of the SELECTED type, so
 * switching type alone is clean; a cleared port counts as untouched.
 */
export const isFormDirty = (form: ConnectionFormState, connection?: SavedConnection | null): boolean => {
  const start = connection ? initialForm(connection) : emptyForm(form.db_type);
  return (Object.keys(start) as (keyof ConnectionFormState)[]).some(
    (key) => form[key] !== start[key] && !(key === "port" && !form.port),
  );
};

/** Preserve name/description when switching type; reset incompatible fields. */
export const changeType = (
  form: ConnectionFormState,
  dbType: ConnectionType,
): ConnectionFormState => ({
  ...emptyForm(dbType),
  name: form.name,
  description: form.description,
});

export type FormMode = "create" | "edit";

/** i18n keys (namespace DatabaseConnections.errors) for the first error per field. */
export type FieldErrors = Partial<Record<keyof ConnectionFormState, string>>;

const parsePort = (raw: string): number | null | "invalid" => {
  const text = raw.trim();
  if (!text) return null;
  if (!/^\d{1,5}$/.test(text)) return "invalid";
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : "invalid";
};

export function validateForm(form: ConnectionFormState, mode: FormMode): FieldErrors {
  const config = CONNECTION_TYPES[form.db_type];
  const errors: FieldErrors = {};
  const name = form.name.trim();
  if (!name) errors.name = "nameRequired";
  else if (name.length > LIMITS.name) errors.name = "tooLong";

  // Edit mode: leaving connection fields blank keeps stored values.
  const required = mode === "create";
  if (required && !form.database.trim()) errors.database = "databaseRequired";
  if (form.database.trim().length > LIMITS.database) errors.database = "tooLong";

  if (config.kind !== "file" && config.kind !== "cloud") {
    if (required && !form.host.trim()) errors.host = "hostRequired";
    else if (/[\s,/]/.test(form.host.trim())) errors.host = "hostInvalid";
    if (form.host.trim().length > LIMITS.host) errors.host = "tooLong";
    if (parsePort(form.port) === "invalid") errors.port = "portInvalid";
    if (required && config.usernameRequired && !form.username.trim()) {
      errors.username = "usernameRequired";
    }
    if (form.username.trim().length > LIMITS.username) errors.username = "tooLong";
  }
  if (config.hasSchema && form.schema_name.trim() && !SCHEMA_PATTERN.test(form.schema_name.trim())) {
    errors.schema_name = "schemaInvalid";
  }
  if (form.description.length > LIMITS.description) errors.description = "tooLong";

  for (const key of [
    "oracle_sid",
    "snowflake_warehouse",
    "snowflake_role",
    "bigquery_dataset_id",
    "bigquery_cred_file",
    "hive_auth",
  ] as const) {
    if (form[key].trim().length > LIMITS.extraParam) errors[key] = "tooLong";
  }
  return errors;
}

export interface CreatePayload {
  name: string;
  db_type: ConnectionType;
  database: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  schema_name?: string;
  extra_params?: Record<string, unknown>;
  description?: string;
}

export type UpdatePayload = Partial<Omit<CreatePayload, "db_type">>;

function buildExtraParams(form: ConnectionFormState): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  if (form.db_type === "mssql" && (form.trust_server_certificate === "true" || form.trust_server_certificate === "false")) {
    extra.trust_server_certificate = form.trust_server_certificate === "true";
  } else if (form.db_type === "oracle" && form.oracle_sid.trim()) {
    extra.sid = form.oracle_sid.trim();
  } else if (form.db_type === "snowflake") {
    if (form.snowflake_warehouse.trim()) extra.warehouse = form.snowflake_warehouse.trim();
    if (form.snowflake_role.trim()) extra.role = form.snowflake_role.trim();
  } else if (form.db_type === "bigquery") {
    if (form.bigquery_dataset_id.trim()) extra.dataset_id = form.bigquery_dataset_id.trim();
    if (form.bigquery_cred_file.trim()) extra.cred_file_path = form.bigquery_cred_file.trim();
  } else if (form.db_type === "hive" && form.hive_auth.trim()) {
    extra.auth = form.hive_auth.trim();
  }
  return Object.keys(extra).length > 0 ? extra : undefined;
}

/** Send only fields valid for the selected DB type. */
function connectionFields(form: ConnectionFormState): UpdatePayload {
  const config = CONNECTION_TYPES[form.db_type];
  const out: UpdatePayload = {};
  const database = form.database.trim();
  if (database) out.database = database;
  if (config.kind === "file") return out;

  const schema = form.schema_name.trim();
  if (config.hasSchema && schema) out.schema_name = schema;

  const extra = buildExtraParams(form);
  if (extra) out.extra_params = extra;

  if (config.kind === "cloud") return out;

  const host = form.host.trim();
  if (host) out.host = host;
  const port = parsePort(form.port);
  if (typeof port === "number") out.port = port;
  const username = form.username.trim();
  if (username) out.username = username;
  // Preserve password characters verbatim (may include leading/trailing spaces).
  if (form.password) out.password = form.password;
  return out;
}

export function buildCreatePayload(form: ConnectionFormState): CreatePayload {
  const description = form.description.trim();
  return {
    name: form.name.trim(),
    db_type: form.db_type,
    database: form.database.trim(),
    ...connectionFields(form),
    ...(description ? { description } : {}),
  };
}

/**
 * Edit: always send name; send description when changed (empty string clears it); send connection
 * fields only when entered (empty password keeps the stored password).
 */
export function buildUpdatePayload(
  form: ConnectionFormState,
  previousDescription?: string | null,
): UpdatePayload {
  const payload: UpdatePayload = { name: form.name.trim(), ...connectionFields(form) };
  const description = form.description.trim();
  if (description !== (previousDescription ?? "").trim()) payload.description = description;
  return payload;
}

// ------------------------------------------------------------------ display helpers

/** Convert a table cell to display text (escaped by React, never raw HTML). */
export function formatCell(value: unknown, maxLength = 200): string {
  let text: string;
  if (value === null || value === undefined) text = "NULL";
  else if (typeof value === "object") {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  } else text = String(value);
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** Column label from describe output (SQL: {name, type}; MongoDB: {name, types}). */
export function columnLabel(column: Record<string, unknown>): { name: string; type: string } {
  const name = typeof column.name === "string" ? column.name : formatCell(column.name);
  const raw = column.type ?? column.types ?? column.data_type ?? "";
  const type = Array.isArray(raw) ? raw.join(" | ") : formatCell(raw, 60);
  return { name, type: type === "NULL" ? "" : type };
}
