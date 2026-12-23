import type { BaseResponse, PaginatedResponse } from "./common.types";
import type { Dataset } from "./dataset.types";

/**
 * Saved database connections shared by manual table import and SQL Agent
 * (backend: /api/v1/database-connections).
 * Backend never returns host, username, port, extra_params or password.
 */
export type DatabaseConnectionType =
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

export interface DatabaseConnection {
  id: string;
  name: string;
  db_type: DatabaseConnectionType;
  database_label: string;
  description?: string | null;
  version: number;
  created_at: number;
  updated_at: number;
}

export interface DatabaseConnectionCreatePayload {
  name: string;
  db_type: DatabaseConnectionType;
  database: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  schema_name?: string;
  extra_params?: Record<string, unknown>;
  description?: string;
}

/** Omitted fields keep their stored values on update. */
export type DatabaseConnectionUpdatePayload = Partial<
  Omit<DatabaseConnectionCreatePayload, "db_type">
>;

export interface DatabaseConnectionTable {
  name: string;
  kind: "table" | "collection" | string;
}

export interface DatabaseConnectionTestResult {
  connected: boolean;
  table_count: number;
}

export interface DatabaseTableDescription {
  table: string;
  columns: Array<Record<string, unknown>>;
  rows: Array<Record<string, unknown>>;
  schema_inferred?: boolean;
  omitted_columns?: number;
}

export interface DatabaseTableImportItem {
  table_name: string;
  data_name: string;
  description?: string | null;
  public?: boolean;
}

export interface DatabaseImportTablesPayload {
  tables: DatabaseTableImportItem[];
  allow_truncated?: boolean;
}

export interface DatabaseTableImportFailure {
  table_name: string;
  data_name: string;
  error: string;
}

export interface DatabaseImportTablesData {
  imported: Dataset[];
  failed: DatabaseTableImportFailure[];
  total_requested: number;
  total_imported: number;
  total_failed: number;
}

export type DatabaseConnectionsListResponse =
  PaginatedResponse<DatabaseConnection>;
export type DatabaseConnectionResponse = BaseResponse<DatabaseConnection>;
export type DatabaseImportTablesResponse =
  BaseResponse<DatabaseImportTablesData>;
