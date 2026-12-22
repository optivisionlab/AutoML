# Standard Libraries
from urllib.parse import quote_plus

# Third-party Libraries
from sqlalchemy import create_engine
from sqlalchemy.engine import Engine

# Local Libraries
from src.adapters.base import BaseDatabaseAdapter, DatabaseConfig


class MSSQLAdapter(BaseDatabaseAdapter):
    """Microsoft SQL Server adapter (pyodbc)."""

    def __init__(self, config: DatabaseConfig):
        super().__init__(config)
        if not self.config.port:
            self.config.port = 1433

    @staticmethod
    def _detect_odbc_driver() -> str:
        """Pick the newest installed SQL Server ODBC driver, falling back to Driver 17."""
        try:
            import pyodbc

            installed = pyodbc.drivers()
            for candidate in (
                "ODBC Driver 18 for SQL Server",
                "ODBC Driver 17 for SQL Server",
            ):
                if candidate in installed:
                    return candidate
        except Exception:
            pass
        return "ODBC Driver 17 for SQL Server"

    def get_connection_url(self) -> str:
        user = quote_plus(self.config.user or "")
        password = quote_plus(self.config.password or "")
        db = quote_plus(self.config.database)

        # ODBC driver name comes from extra_params, otherwise auto-detected
        driver = (
            self.config.extra_params.get("driver")
            or self.config.extra_params.get("odbc_driver")
            or self._detect_odbc_driver()
        )
        driver_param = quote_plus(str(driver))

        url = f"mssql+pyodbc://{user}:{password}@{self.config.host}:{self.config.port}/{db}?driver={driver_param}"

        # Add TrustServerCertificate when provided (ODBC Driver 18 requires yes/no)
        if "trust_server_certificate" in self.config.extra_params:
            trust_cert = self.config.extra_params["trust_server_certificate"]
        else:
            trust_cert = self.config.extra_params.get("TrustServerCertificate")
        if trust_cert is not None:
            normalized = str(trust_cert).strip().lower()
            if normalized in ("true", "yes", "1"):
                url += "&TrustServerCertificate=yes"
            elif normalized in ("false", "no", "0"):
                url += "&TrustServerCertificate=no"
            else:
                url += f"&TrustServerCertificate={quote_plus(normalized)}"

        return url

    def create_engine(self) -> Engine:
        url = self.get_connection_url()
        return create_engine(
            url,
            connect_args={"connect_timeout": self.config.connect_timeout},
            pool_pre_ping=True,
        )

    def quote_identifier(self, identifier: str) -> str:
        escaped = identifier.replace("]", "]]")
        return f"[{escaped}]"

    def build_select_query(self, table_name: str, limit: int = 50000) -> str:
        """MSSQL uses SELECT TOP instead of LIMIT."""
        safe_table = self.get_full_table_name(table_name)
        return f"SELECT TOP ({int(limit)}) * FROM {safe_table}"
