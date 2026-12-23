"""Unit tests for MSSQLAdapter connection URL generation."""

import pytest

from src.adapters.base import DatabaseConfig
from src.adapters.mssql import MSSQLAdapter


@pytest.mark.parametrize(
    ("raw_value", "expected"),
    [
        (True, "yes"),
        (False, "no"),
        ("true", "yes"),
        ("false", "no"),
        ("YES", "yes"),
        ("NO", "no"),
        ("1", "yes"),
        ("0", "no"),
    ],
)
def test_trust_server_certificate_uses_odbc_yes_no(raw_value, expected):
    adapter = MSSQLAdapter(
        DatabaseConfig(
            db_type="mssql",
            host="mssql.example.internal",
            database="testdb",
            user="sa",
            password="secret",
            extra_params={"trust_server_certificate": raw_value},
        )
    )

    assert f"TrustServerCertificate={expected}" in adapter.get_connection_url()


def test_trust_server_certificate_omitted_when_unset():
    adapter = MSSQLAdapter(
        DatabaseConfig(
            db_type="mssql",
            host="mssql.example.internal",
            database="testdb",
            user="sa",
            password="secret",
        )
    )

    assert "TrustServerCertificate" not in adapter.get_connection_url()
