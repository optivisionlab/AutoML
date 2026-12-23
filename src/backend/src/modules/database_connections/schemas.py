# Standard Libraries
from typing import Annotated, Any, Literal, Union

# Third-party Libraries
from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator

# Local Libraries
from src.modules.datasets.schemas import DatasetResponse


# Sources with full read-only SQL/NoSQL validation and isolated execution
# (src/adapters/query_runner.py, src/adapters/sql_server.py, src/adapters/mongodb.py).
FILE_SOURCES = ("sqlite", "duckdb")
SERVER_SQL_SOURCES = ("postgres", "mysql")
# Additional SQLAlchemy sources supported for saved connections, table browsing, and batch import.
# Free-form SQL preview remains disabled for these until dialect policies/runners exist.
EXTRA_SQL_SOURCES = (
    "mssql",
    "oracle",
    "clickhouse",
    "trino",
    "hive",
    "snowflake",
    "bigquery",
    "redshift",
)
SOURCE_TYPES = (*FILE_SOURCES, "mongodb", *SERVER_SQL_SOURCES, *EXTRA_SQL_SOURCES)
ConnectionDbType = Literal[
    "sqlite",
    "duckdb",
    "mongodb",
    "postgres",
    "mysql",
    "mssql",
    "oracle",
    "clickhouse",
    "trino",
    "hive",
    "snowflake",
    "bigquery",
    "redshift",
]
# Schema name: standard identifier (no spaces / dots / quotes).
_SCHEMA_PATTERN = r"^[A-Za-z_][A-Za-z0-9_$]{0,62}$"


class ConnectionCreate(BaseModel):
    """
    Connection saved by the user (UI / API), never created by the LLM. Passwords are encrypted at
    rest and never returned. SQLite/DuckDB take a file name inside DB_SOURCE_FILES_DIR. Host-based
    SQL sources must match DB_SOURCE_SQL_ALLOWED_HOSTS; MongoDB hosts must match
    DB_SOURCE_MONGO_ALLOWED_HOSTS. BigQuery optional credential files must live in
    DB_SOURCE_FILES_DIR.
    """
    model_config = ConfigDict(extra="forbid")

    name: str = Field(..., min_length=1, max_length=100)
    db_type: ConnectionDbType
    database: str = Field(..., min_length=1, max_length=255)
    host: str | None = Field(None, max_length=255)
    port: int | None = Field(None, ge=1, le=65535)
    username: str | None = Field(None, max_length=255)
    password: SecretStr | None = None
    schema_name: str | None = Field(None, pattern=_SCHEMA_PATTERN)
    extra_params: dict[str, Any] | None = None
    description: str | None = Field(None, max_length=1000)


class ConnectionUpdate(BaseModel):
    """Leave `password` empty/omitted to keep the stored password."""
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(None, min_length=1, max_length=100)
    database: str | None = Field(None, min_length=1, max_length=255)
    host: str | None = Field(None, max_length=255)
    port: int | None = Field(None, ge=1, le=65535)
    username: str | None = Field(None, max_length=255)
    password: SecretStr | None = None
    schema_name: str | None = Field(None, pattern=_SCHEMA_PATTERN)
    extra_params: dict[str, Any] | None = None
    description: str | None = Field(None, max_length=1000)


class ConnectionPublic(BaseModel):
    """Thông tin kết nối an toàn để trả ra (không host, username, đường dẫn thật hay mật khẩu)."""
    id: str
    name: str
    db_type: str
    database_label: str
    description: str | None = None
    version: int
    created_at: float
    updated_at: float


class DescribeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    table: str = Field(..., min_length=1, max_length=255)
    sample_rows: int = Field(5, ge=1, le=10)


class SqlQuerySpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["sql"]
    sql: str = Field(..., min_length=1, max_length=20_000)
    params: dict[str, Any] = Field(default_factory=dict)
    row_limit: int = Field(20, ge=1, le=100)


class MongoFindSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["find"]
    collection: str = Field(..., min_length=1, max_length=255)
    filter: dict[str, Any] = Field(default_factory=dict)
    projection: dict[str, Any] = Field(default_factory=dict)
    sort: dict[str, int] = Field(default_factory=dict)
    row_limit: int = Field(20, ge=1, le=100)


class MongoAggregateSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["aggregate"]
    collection: str = Field(..., min_length=1, max_length=255)
    pipeline: list[dict[str, Any]] = Field(..., min_length=1, max_length=20)
    row_limit: int = Field(20, ge=1, le=100)


QuerySpec = Annotated[Union[SqlQuerySpec, MongoFindSpec, MongoAggregateSpec], Field(discriminator="kind")]


class PreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: QuerySpec


class PreviewResult(BaseModel):
    preview_id: str
    columns: list[str]
    rows: list[dict[str, Any]]
    row_count: int
    row_limit: int
    truncated: bool
    expires_at: float
    query: dict[str, Any]


class ImportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    preview_id: str = Field(..., min_length=1, max_length=64)
    data_name: str = Field(..., min_length=1, max_length=100)
    description: str | None = Field(None, max_length=1000)
    allow_truncated: bool = False


class ImportResult(BaseModel):
    dataset_id: str
    data_name: str
    row_count: int
    columns: list[str]
    truncated: bool
    already_imported: bool = False
    notes: list[str] = []


class TableImportItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    table_name: str = Field(..., min_length=1, max_length=255)
    data_name: str = Field(..., min_length=1, max_length=100)
    description: str | None = Field(None, max_length=1000)
    public: bool = False

    @field_validator("table_name", "data_name")
    @classmethod
    def _strip_non_empty(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("must not be empty")
        return cleaned


class ImportTablesRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tables: list[TableImportItem] = Field(..., min_length=1, max_length=50)
    allow_truncated: bool = False


class TableImportFailure(BaseModel):
    table_name: str
    data_name: str
    error: str


class ImportTablesResult(BaseModel):
    imported: list[DatasetResponse]
    failed: list[TableImportFailure]
    total_requested: int
    total_imported: int
    total_failed: int
