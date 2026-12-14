"use client";

import { useState } from "react";
import {
  Database,
  ShieldCheck,
  CheckCircle2,
  ArrowLeft,
  ArrowRight,
  RotateCcw,
  Table2,
  Server,
  AlertCircle,
  Loader2,
  Eye,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import { Label } from "@/shared/components/ui/label";
import { useToast } from "@/shared/hooks/use-toast";
import { useTranslations } from "next-intl";
import {
  useConnectDatabaseMutation,
  useImportDatabaseTablesMutation,
  useGetTableInfoMutation,
  type TableInfoData,
} from "@/core/api/datasetApi";
import { getApiErrorMessage } from "@/core/api/baseApi";

type ConnectDatabaseDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess?: () => void;
};

type DatabaseType =
  | "postgres"
  | "mysql"
  | "sqlite"
  | "duckdb"
  | "mssql"
  | "oracle"
  | "clickhouse"
  | "trino"
  | "hive"
  | "snowflake"
  | "bigquery"
  | "redshift";

interface DatabaseOptionConfig {
  label: string;
  defaultPort?: string;
  isFilePath?: boolean;
  hasSchema?: boolean;
  defaultSchema?: string;
  hostPlaceholder?: string;
  userPlaceholder?: string;
  databasePlaceholder: string;
}

const databaseConfigs: Record<DatabaseType, DatabaseOptionConfig> = {
  postgres: {
    label: "PostgreSQL",
    defaultPort: "5432",
    hasSchema: true,
    defaultSchema: "public",
    hostPlaceholder: "localhost",
    userPlaceholder: "postgres",
    databasePlaceholder: "my_database",
  },
  mysql: {
    label: "MySQL",
    defaultPort: "3306",
    hostPlaceholder: "localhost",
    userPlaceholder: "root",
    databasePlaceholder: "my_database",
  },
  sqlite: {
    label: "SQLite",
    isFilePath: true,
    databasePlaceholder: "/path/to/database.db hoặc :memory:",
  },
  duckdb: {
    label: "DuckDB",
    isFilePath: true,
    databasePlaceholder: "/path/to/database.duckdb",
  },
  mssql: {
    label: "SQL Server (MSSQL)",
    defaultPort: "1433",
    hasSchema: true,
    defaultSchema: "dbo",
    hostPlaceholder: "localhost",
    userPlaceholder: "sa",
    databasePlaceholder: "my_database",
  },
  oracle: {
    label: "Oracle Database",
    defaultPort: "1521",
    hostPlaceholder: "localhost",
    userPlaceholder: "system",
    databasePlaceholder: "ORCL",
  },
  clickhouse: {
    label: "ClickHouse",
    defaultPort: "8123",
    hostPlaceholder: "localhost",
    userPlaceholder: "default",
    databasePlaceholder: "default",
  },
  trino: {
    label: "Trino / Presto",
    defaultPort: "8080",
    hasSchema: true,
    defaultSchema: "default",
    hostPlaceholder: "localhost",
    userPlaceholder: "admin",
    databasePlaceholder: "catalog (e.g. memory, hive)",
  },
  hive: {
    label: "Apache Hive",
    defaultPort: "10000",
    hostPlaceholder: "localhost",
    userPlaceholder: "hive",
    databasePlaceholder: "default",
  },
  snowflake: {
    label: "Snowflake",
    hasSchema: true,
    defaultSchema: "PUBLIC",
    hostPlaceholder: "account.region.snowflakecomputing.com",
    userPlaceholder: "user_name",
    databasePlaceholder: "SNOWFLAKE_SAMPLE_DATA",
  },
  bigquery: {
    label: "Google BigQuery",
    hasSchema: true,
    hostPlaceholder: "my-gcp-project (optional)",
    userPlaceholder: "(uses GCP credentials)",
    databasePlaceholder: "my-gcp-project",
  },
  redshift: {
    label: "Amazon Redshift",
    defaultPort: "5439",
    hasSchema: true,
    defaultSchema: "public",
    hostPlaceholder: "cluster.redshift.amazonaws.com",
    userPlaceholder: "awsuser",
    databasePlaceholder: "dev",
  },
};

type FormState = {
  db_type: DatabaseType;
  database: string;
  host: string;
  port: string;
  user: string;
  password: string;
  schema_name: string;
  trustServerCertificate: boolean;
};

const initialForm: FormState = {
  db_type: "postgres",
  database: "",
  host: "localhost",
  port: "5432",
  user: "",
  password: "",
  schema_name: "public",
  trustServerCertificate: false,
};

const extractErrorMessage = (err: unknown, fallback: string): string => {
  const detail = (err as { data?: { detail?: unknown } })?.data?.detail;
  if (Array.isArray(detail)) {
    const messages = detail
      .map((item) => (item as { msg?: string })?.msg)
      .filter((msg): msg is string => Boolean(msg));
    if (messages.length > 0) {
      return messages.join("; ");
    }
  }
  return getApiErrorMessage(err, fallback);
};

export default function ConnectDatabaseDialog({
  open,
  onOpenChange,
  onSuccess,
}: ConnectDatabaseDialogProps) {
  const t = useTranslations("DatasetDialogs.database");
  const { toast } = useToast();

  const [connectDatabase, { isLoading: isConnecting }] =
    useConnectDatabaseMutation();
  const [importDatabaseTables, { isLoading: isImporting }] =
    useImportDatabaseTablesMutation();
  const [getTableInfo, { isLoading: isPreviewingTable }] =
    useGetTableInfoMutation();

  // Wizard step: 1 = Cấu hình kết nối, 2 = Chọn bảng & Đặt tên
  const [step, setStep] = useState<1 | 2>(1);
  const [form, setForm] = useState<FormState>(initialForm);

  // Dữ liệu sau khi kết nối bước 1
  const [tables, setTables] = useState<string[]>([]);
  const [checkedTables, setCheckedTables] = useState<string[]>([]);
  const [datasetNames, setDatasetNames] = useState<Record<string, string>>({});
  const [previewingTableName, setPreviewingTableName] = useState<string | null>(
    null
  );
  const [tablePreview, setTablePreview] = useState<TableInfoData | null>(null);

  const selectedConfig = databaseConfigs[form.db_type];

  const connectionPayload = () => ({
    db_type: form.db_type,
    database: form.database.trim(),
    host: selectedConfig.isFilePath
      ? undefined
      : form.db_type === "bigquery"
        ? form.host.trim() || undefined
        : form.host.trim() || "localhost",
    port: selectedConfig.isFilePath || !form.port ? undefined : Number(form.port),
    user: selectedConfig.isFilePath ? undefined : form.user.trim() || undefined,
    password: selectedConfig.isFilePath ? undefined : form.password || undefined,
    schema_name:
      selectedConfig.hasSchema && form.schema_name.trim()
        ? form.schema_name.trim()
        : undefined,
    extra_params:
      form.db_type === "mssql" && form.trustServerCertificate
        ? { TrustServerCertificate: "yes" }
        : {},
  });

  const toggleTable = (table: string) => {
    if (checkedTables.includes(table)) {
      setCheckedTables((prev) => prev.filter((item) => item !== table));
      return;
    }
    if (checkedTables.length >= 50) {
      toast({
        title: "Tối đa 50 bảng mỗi lượt nhập",
        variant: "destructive",
      });
      return;
    }
    setCheckedTables((prev) => [...prev, table]);
  };

  const toggleAllTables = () => {
    setCheckedTables(
      checkedTables.length >= Math.min(tables.length, 50)
        ? []
        : tables.slice(0, 50)
    );
  };

  const updateDatasetName = (table: string, name: string) => {
    setDatasetNames((prev) => ({ ...prev, [table]: name }));
  };

  const hasMissingDatasetName = checkedTables.some(
    (tbl) => !(datasetNames[tbl] || "").trim()
  );

  const updateField = <K extends keyof FormState>(
    field: K,
    value: FormState[K]
  ) => {
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  const handleTypeChange = (newType: DatabaseType) => {
    const config = databaseConfigs[newType];
    setForm((prev) => ({
      ...prev,
      db_type: newType,
      port: config.defaultPort || "",
      schema_name: config.defaultSchema || "",
      host:
        config.isFilePath || newType === "bigquery"
          ? ""
          : prev.host || "localhost",
      trustServerCertificate:
        newType === "mssql" ? prev.trustServerCertificate : false,
    }));
  };

  const resetForm = () => {
    setForm(initialForm);
    setTables([]);
    setCheckedTables([]);
    setDatasetNames({});
    setPreviewingTableName(null);
    setTablePreview(null);
    setStep(1);
  };

  const handleDialogChange = (isOpen: boolean) => {
    onOpenChange(isOpen);
    if (!isOpen) {
      // Khi đóng modal, reset về bước 1
      setStep(1);
    }
  };

  // Bước 1: Kiểm tra kết nối & lấy danh sách tables
  const handleConnect = async () => {
    if (!form.database.trim()) {
      toast({
        title: t("missingDb"),
        variant: "destructive",
      });
      return;
    }

    try {
      const res = await connectDatabase(connectionPayload()).unwrap();

      const tableList: string[] =
        (res as any)?.data?.tables || (res as any)?.tables || [];
      setTables(tableList);
      setTablePreview(null);
      setPreviewingTableName(null);

      const initialNames: Record<string, string> = {};
      tableList.forEach((tbl) => {
        initialNames[tbl] = tbl;
      });
      setDatasetNames(initialNames);
      setCheckedTables(tableList.length > 0 ? [tableList[0]] : []);

      toast({
        title: t("connectSuccess"),
        description: res.message || t("tablesFound", { count: tableList.length }),
      });

      setStep(2);
    } catch (err: unknown) {
      console.error("Connect DB error:", err);
      toast({
        title: t("connectFailed"),
        description: extractErrorMessage(err, t("connectFailed")),
        variant: "destructive",
        duration: 5000,
      });
    }
  };

  // Xem trước schema & 5 dòng dữ liệu của bảng được chọn (API 4.6 POST /api/v1/datasets/database/table-info)
  const handlePreviewTable = async (tableName: string) => {
    if (!tableName) return;
    setPreviewingTableName(tableName);
    try {
      const res = await getTableInfo({
        ...connectionPayload(),
        table_name: tableName,
        limit: 5,
      }).unwrap();
      const previewData = (res as any)?.data || res;
      setTablePreview(previewData);

      toast({
        title: "Đã tải cấu trúc bảng",
        description: `Bảng '${tableName}' có ${previewData?.columns?.length || 0} cột và ${previewData?.preview_count || 0} dòng mẫu.`,
        className: "bg-green-100 text-green-800 border border-green-300",
      });
    } catch (err: unknown) {
      console.error("Preview table error:", err);
      toast({
        title: "Lỗi xem trước",
        description: extractErrorMessage(err, "Không thể xem trước bảng."),
        variant: "destructive",
      });
    } finally {
      setPreviewingTableName(null);
    }
  };

  // Bước 2: Import các bảng đã chọn vào AutoML
  const handleImport = async () => {
    if (checkedTables.length === 0 || hasMissingDatasetName) {
      toast({
        title: t("missingTableOrName"),
        variant: "destructive",
      });
      return;
    }

    const items = checkedTables.map((table_name) => ({
      table_name,
      data_name: (datasetNames[table_name] || "").trim(),
    }));

    try {
      const res = await importDatabaseTables({
        ...connectionPayload(),
        tables: items,
      }).unwrap();

      const result = res.data;
      if (!result || result.total_imported === 0) {
        toast({
          title: t("importFailed"),
          description: result?.failed?.length
            ? result.failed
                .map((item) => `${item.table_name} (${item.error})`)
                .join("; ")
            : t("importFailed"),
          variant: "destructive",
          duration: 6000,
        });
        return;
      }

      if (result.total_failed > 0) {
        toast({
          title: `Đã nhập ${result.total_imported}/${result.total_requested} bảng`,
          description: `Không thể nhập: ${result.failed
            .map((item) => `${item.table_name} (${item.error})`)
            .join("; ")}`,
          variant: "destructive",
          duration: 7000,
        });
        setCheckedTables(result.failed.map((item) => item.table_name));
        onSuccess?.();
        return;
      }

      toast({
        title: t("importSuccess"),
        description:
          result.total_imported === 1
            ? `Đã nhập thành công bảng '${items[0].table_name}' vào AutoML!`
            : `Đã nhập thành công ${result.total_imported} bảng thành ${result.total_imported} tập dữ liệu trong AutoML!`,
        className: "bg-green-100 text-green-800 border border-green-300",
        duration: 4000,
      });

      resetForm();
      onOpenChange(false);
      onSuccess?.();
    } catch (err: unknown) {
      console.error("Import DB tables error:", err);
      toast({
        title: t("importFailed"),
        description: extractErrorMessage(err, t("importFailed")),
        variant: "destructive",
        duration: 6000,
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogChange}>
      <DialogContent className="automl-dialog-content max-w-2xl">
        <DialogHeader className="automl-dialog-header">
          <div className="flex items-center gap-2">
            <div className="automl-dialog-kicker">
              <Database className="h-5 w-5" />
            </div>
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider">
              <span
                className={`rounded-full px-2.5 py-0.5 transition-colors ${
                  step === 1
                    ? "bg-primary text-primary-foreground"
                    : "bg-muted text-muted-foreground"
                }`}
              >
                {t("step1")}
              </span>
              <span className="text-muted-foreground">/</span>
              <span
                className={`rounded-full px-2.5 py-0.5 transition-colors ${
                  step === 2
                    ? "bg-primary text-primary-foreground"
                    : "bg-muted text-muted-foreground"
                }`}
              >
                {t("step2")}
              </span>
            </div>
          </div>
          <DialogTitle className="automl-dialog-title mt-2">
            {t("title")}
          </DialogTitle>
          <DialogDescription className="automl-dialog-description">
            {step === 1 ? t("descStep1") : t("descStep2")}
          </DialogDescription>
        </DialogHeader>

        <div className="automl-dialog-body mt-2">
          {step === 1 ? (
            /* =================== BƯỚC 1: CẤU HÌNH KẾT NỐI =================== */
            <div className="space-y-4">
              <div className="grid gap-4 md:grid-cols-2">
                <div className="automl-dialog-field">
                  <Label>{t("databaseType")}</Label>
                  <select
                    value={form.db_type}
                    onChange={(e) =>
                      handleTypeChange(e.target.value as DatabaseType)
                    }
                    className="automl-dialog-input w-full"
                  >
                    {Object.entries(databaseConfigs).map(([key, config]) => (
                      <option key={key} value={key}>
                        {config.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="automl-dialog-field">
                  <Label>
                    {selectedConfig.isFilePath
                      ? t("databasePath")
                      : t("databaseName")}
                    <span className="text-destructive ml-1">*</span>
                  </Label>
                  <Input
                    className="automl-dialog-input"
                    value={form.database}
                    onChange={(e) => updateField("database", e.target.value)}
                    placeholder={selectedConfig.databasePlaceholder}
                  />
                </div>

                {!selectedConfig.isFilePath && (
                  <>
                    <div className="automl-dialog-field">
                      <Label>{t("host")}</Label>
                      <Input
                        className="automl-dialog-input"
                        value={form.host}
                        onChange={(e) => updateField("host", e.target.value)}
                        placeholder={
                          selectedConfig.hostPlaceholder || "localhost"
                        }
                      />
                    </div>

                    <div className="automl-dialog-field">
                      <Label>{t("port")}</Label>
                      <Input
                        className="automl-dialog-input"
                        value={form.port}
                        onChange={(e) => updateField("port", e.target.value)}
                        inputMode="numeric"
                        placeholder={selectedConfig.defaultPort || "Port"}
                      />
                    </div>

                    <div className="automl-dialog-field">
                      <Label>{t("username")}</Label>
                      <Input
                        className="automl-dialog-input"
                        value={form.user}
                        onChange={(e) => updateField("user", e.target.value)}
                        placeholder={
                          selectedConfig.userPlaceholder || "Username"
                        }
                      />
                    </div>

                    <div className="automl-dialog-field">
                      <Label>{t("password")}</Label>
                      <Input
                        className="automl-dialog-input"
                        type="password"
                        value={form.password}
                        onChange={(e) =>
                          updateField("password", e.target.value)
                        }
                        placeholder={t("passwordPlaceholder")}
                      />
                    </div>

                    {selectedConfig.hasSchema && (
                      <div className="automl-dialog-field md:col-span-2">
                        <Label>{t("schemaName")}</Label>
                        <Input
                          className="automl-dialog-input"
                          value={form.schema_name}
                          onChange={(e) =>
                            updateField("schema_name", e.target.value)
                          }
                          placeholder={
                            selectedConfig.defaultSchema || "public"
                          }
                        />
                      </div>
                    )}

                    {form.db_type === "mssql" && (
                      <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground md:col-span-2">
                        <input
                          type="checkbox"
                          className="h-4 w-4 shrink-0"
                          checked={form.trustServerCertificate}
                          onChange={(e) =>
                            updateField(
                              "trustServerCertificate",
                              e.target.checked
                            )
                          }
                        />
                        <span>
                          Tin cậy chứng chỉ SSL máy chủ (TrustServerCertificate
                          - cần khi dùng ODBC Driver 18 với chứng chỉ tự ký)
                        </span>
                      </label>
                    )}
                  </>
                )}
              </div>

              <div className="automl-dialog-note mt-3">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-automl-blue" />
                <p>{t("securityNote")}</p>
              </div>
            </div>
          ) : (
            /* =================== BƯỚC 2: CHỌN BẢNG & ĐẶT TÊN DATASET =================== */
            <div className="space-y-4">
              <div className="rounded-lg border border-border/70 bg-muted/40 p-3.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Server className="h-4 w-4 text-primary" />
                    <span className="text-sm font-medium">
                      {selectedConfig.label}:{" "}
                      <span className="font-semibold text-foreground">
                        {form.database}
                      </span>
                    </span>
                  </div>
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    {t("tablesFound", { count: tables.length })}
                  </span>
                </div>
              </div>

              {tables.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-amber-300 bg-amber-50/50 p-6 text-center dark:border-amber-900/60 dark:bg-amber-950/20">
                  <AlertCircle className="h-8 w-8 text-amber-500 mb-2" />
                  <p className="text-sm font-medium text-amber-800 dark:text-amber-300">
                    {t("noTables")}
                  </p>
                  <p className="text-xs text-muted-foreground mt-1">
                    Vui lòng kiểm tra lại quyền truy cập hoặc quay lại bước trước để chọn schema/database khác.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="automl-dialog-field">
                    <div className="flex items-center justify-between gap-2">
                      <Label>
                        Chọn các bảng cần nhập ({checkedTables.length}/
                        {tables.length})
                      </Label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={toggleAllTables}
                        className="h-7 px-2 text-xs font-semibold"
                      >
                        {checkedTables.length >= Math.min(tables.length, 50)
                          ? "Bỏ chọn tất cả"
                          : tables.length > 50
                            ? "Chọn 50 bảng đầu"
                            : "Chọn tất cả"}
                      </Button>
                    </div>

                    <div className="mt-1.5 max-h-56 space-y-2 overflow-y-auto rounded-lg border border-border/70 p-2.5">
                      {tables.map((tbl) => {
                        const isChecked = checkedTables.includes(tbl);
                        const isThisPreviewing =
                          isPreviewingTable && previewingTableName === tbl;
                        return (
                          <div
                            key={tbl}
                            className={`flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-2 transition-colors sm:flex-nowrap ${
                              isChecked
                                ? "border-primary/40 bg-primary/5"
                                : "border-border/50 bg-background"
                            }`}
                          >
                            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                              <input
                                type="checkbox"
                                className="h-4 w-4 shrink-0"
                                checked={isChecked}
                                disabled={!isChecked && checkedTables.length >= 50}
                                onChange={() => toggleTable(tbl)}
                              />
                              <span className="truncate font-mono text-xs font-semibold">
                                {tbl}
                              </span>
                            </label>

                            <Input
                              className="automl-dialog-input h-8 w-full text-xs sm:w-48"
                              value={datasetNames[tbl] ?? tbl}
                              disabled={!isChecked}
                              onChange={(e) =>
                                updateDatasetName(tbl, e.target.value)
                              }
                              placeholder={t("datasetNamePlaceholder")}
                              aria-label={`Dataset name for ${tbl}`}
                            />

                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => handlePreviewTable(tbl)}
                              disabled={isPreviewingTable}
                              className="h-8 shrink-0 px-2.5 text-xs font-semibold"
                            >
                              {isThisPreviewing ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <>
                                  <Eye className="mr-1 h-3.5 w-3.5" />
                                  Xem trước
                                </>
                              )}
                            </Button>
                          </div>
                        );
                      })}
                    </div>

                    <p className="automl-dialog-helper mt-1.5 text-xs text-muted-foreground">
                      Mỗi bảng được chọn sẽ được nhập thành một tập dữ liệu riêng trong &quot;Bộ dữ liệu của tôi&quot;. Bạn có thể sửa tên từng tập dữ liệu ở ô bên cạnh.
                      {tables.length > 50 && " (Tối đa 50 bảng mỗi lượt nhập.)"}
                    </p>
                  </div>

                  {tablePreview && (
                    <div className="rounded-xl border border-border/80 bg-muted/30 p-3 space-y-2 max-h-48 overflow-y-auto">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-mono font-semibold">
                          Xem trước: {tablePreview.table_name}
                        </span>
                        <span className="text-muted-foreground font-mono">
                          {tablePreview.columns.length} cột ·{" "}
                          {tablePreview.preview_count} dòng mẫu
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {tablePreview.columns.map((col) => (
                          <span
                            key={col.name}
                            className="inline-flex items-center gap-1 rounded-md bg-background px-2 py-0.5 text-[11px] font-mono border"
                          >
                            <span className="font-semibold">{col.name}</span>
                            <span className="text-muted-foreground text-[10px]">
                              ({col.type})
                            </span>
                          </span>
                        ))}
                      </div>
                      {tablePreview.preview_data.length > 0 && (
                        <div className="overflow-x-auto">
                          <table className="w-full text-[11px] font-mono">
                            <thead>
                              <tr>
                                {tablePreview.columns.map((col) => (
                                  <th
                                    key={col.name}
                                    className="whitespace-nowrap px-2 py-1 text-left font-semibold"
                                  >
                                    {col.name}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {tablePreview.preview_data.map((row, i) => (
                                <tr key={i} className="border-t border-border/60">
                                  {tablePreview.columns.map((col) => (
                                    <td
                                      key={col.name}
                                      className="whitespace-nowrap px-2 py-1"
                                    >
                                      {row[col.name] == null
                                        ? "—"
                                        : String(row[col.name])}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="automl-dialog-footer mt-4">
          {step === 1 ? (
            <>
              <Button
                variant="outline"
                className="automl-dialog-button-muted"
                onClick={resetForm}
                disabled={isConnecting}
              >
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                {t("clearForm")}
              </Button>
              <Button
                className="automl-action-primary"
                onClick={handleConnect}
                disabled={isConnecting || !form.database.trim()}
              >
                {isConnecting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {t("connecting")}
                  </>
                ) : (
                  <>
                    {t("connectBtn")}
                    <ArrowRight className="ml-1.5 h-4 w-4" />
                  </>
                )}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                className="automl-dialog-button-muted"
                onClick={() => setStep(1)}
                disabled={isImporting}
              >
                <ArrowLeft className="mr-1.5 h-3.5 w-3.5" />
                {t("back")}
              </Button>
              <Button
                className="automl-action-primary"
                onClick={handleImport}
                disabled={
                  isImporting ||
                  tables.length === 0 ||
                  checkedTables.length === 0 ||
                  hasMissingDatasetName
                }
              >
                {isImporting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {t("importing")}
                  </>
                ) : (
                  <>
                    <Table2 className="mr-1.5 h-4 w-4" />
                    {checkedTables.length > 1
                      ? `Nhập ${checkedTables.length} bảng vào AutoML`
                      : t("importBtn")}
                  </>
                )}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
