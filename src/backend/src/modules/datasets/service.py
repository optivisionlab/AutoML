# Standard Libraries
import io
import re
import csv
import zipfile
import uuid
import math
import asyncio
import pandas as pd
from bson import ObjectId
from typing import Any
from datetime import datetime, timezone
from bson.errors import InvalidId

# Third-party Libraries
import numpy as np
import pyarrow.csv as pv
import pyarrow.parquet as pq
from fastapi import status, UploadFile

# Local Libraries
from src.core import exceptions, constants, search_space
from src.shared import minio_service, backblaze_service
from src.adapters import DatabaseAdapterError, DatabaseConfig, DatabaseAdapterFactory
from src.modules.datasets.schemas import (
    DatasetResponse,
    DatasetAdminResponse,
    DatasetCreate,
    DataTypeEnum,
    DatasetUpdate,
    DatabaseConnection,
    TableInfoRequest,
    ImportTableRequest,
    TableImportItem,
    ImportMultipleTablesRequest,
    TableImportFailure,
    ImportMultipleTablesResponse,
    ProblemMetricsResponse
)
from src.modules.datasets.repository import DatasetRepository


class DatasetService:
    def __init__(self, repo: DatasetRepository):
        self.repo = repo

    @staticmethod
    def _is_dataset_public(dataset: dict) -> bool:
        """
        Check if dataset is public (public is True or legacy dataset with userId '0')
        """
        return dataset.get("public") is True or dataset.get("userId") == "0"

    def _has_read_permission(self, dataset: dict, current_user: dict) -> bool:
        """
        Check if user has permission to read/view/preview/train dataset
        """
        if current_user.get("role") == "admin":
            return True
        if dataset.get("userId") == current_user.get("_id"):
            return True
        return self._is_dataset_public(dataset)

    def _has_write_permission(self, dataset: dict, current_user: dict) -> bool:
        """
        Check if user has permission to update/delete dataset.
        Only dataset creator has permission.
        For legacy dataset (userId '0'), only admin has permission.
        """
        if current_user.get("role") == "admin":
            return True
        return dataset.get("userId") == current_user.get("_id") and dataset.get("userId") != "0"

    """
    Get All Datasets For A User
    """
    async def get_user_datasets(self, user_id: str, current_page: int, page_size: int, public: bool = False, data_type: str | None = None, sort_name: str | None = None, sort_time: str | None = None) -> tuple[list[DatasetResponse], dict]:
        skip = (current_page - 1) * page_size

        db_sort = []

        # Sort by dataName
        if sort_name:
            db_sort.append(("dataName", 1 if sort_name == "asc" else -1))

        # Sort by latestUpdate
        if sort_time:
            db_sort.append(("latestUpdate", 1 if sort_time == "asc" else -1))

        raw_datasets, total_items = await self.repo.get_datasets_with_count(
            user_id=user_id,
            skip=skip,
            limit=page_size,
            public=public,
            data_type=data_type,
            sort_params=db_sort
        )

        for doc in raw_datasets:
            if doc.get("userId") == "0":
                doc["public"] = True
            doc["_id"] = str(doc["_id"])

        formatted_datasets = [DatasetResponse(**doc) for doc in raw_datasets]

        total_pages = math.ceil(total_items / page_size) if total_items > 0 else 0
        meta = {
            "total_items": total_items,
            "current_page": current_page,
            "page_size": page_size,
            "total_pages": total_pages
        }

        return formatted_datasets, meta

    """
    Get All Datasets
    """
    async def get_all_datasets(self, current_page: int, page_size: int, data_type: str | None = None, sort_name: str | None = None, sort_time: str | None = None) -> tuple[list[DatasetResponse], dict]:
        skip = (current_page - 1) * page_size

        db_sort = []

        # Sort by dataName
        if sort_name:
            db_sort.append(("dataName", 1 if sort_name == "asc" else -1))

        # Sort by latestUpdate
        if sort_time:
            db_sort.append(("latestUpdate", 1 if sort_time == "asc" else -1))

        raw_datasets, total_items = await self.repo.get_all_datasets_with_count(
            skip=skip,
            limit=page_size,
            data_type=data_type,
            sort_params=db_sort
        )

        for doc in raw_datasets:
            if doc.get("userId") == "0":
                doc["public"] = True
            doc["_id"] = str(doc["_id"])

        formatted_datasets = [DatasetAdminResponse(**doc) for doc in raw_datasets]

        total_pages = math.ceil(total_items / page_size) if total_items > 0 else 0
        meta = {
            "total_items": total_items,
            "current_page": current_page,
            "page_size": page_size,
            "total_pages": total_pages
        }

        return formatted_datasets, meta

    """
    Retrieve Detail Dataset
    """
    async def get_dataset_detail(self, current_user: dict, dataset_id: str) -> DatasetResponse:
        try:
            oid = ObjectId(dataset_id)
        except InvalidId:
            raise exceptions.CustomException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid dataset ID format",
                error_code=constants.ErrorCode.BAD_REQUEST,
            )

        dataset = await self.repo.get_dataset_by_id(dataset_id=oid)

        if not dataset or not self._has_read_permission(dataset, current_user):
            raise exceptions.CustomException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Dataset not found or access denied",
                error_code=constants.ErrorCode.NOT_FOUND
            )

        if dataset.get("userId") == "0":
            dataset["public"] = True

        dataset['_id'] = str(dataset['_id'])

        if dataset.get("thumbnail"):
            dataset["thumbnail"] = await backblaze_service.get_url(dataset.get("thumbnail"))

        return DatasetResponse(**dataset)

    @staticmethod
    def _detect_csv_delimiter(file_input: Any) -> str:
        if isinstance(file_input, bytes):
            sample_str = file_input[:4096].decode('utf-8', errors='ignore')
        else:
            current_pos = file_input.tell() if hasattr(file_input, "tell") else 0
            sample_bytes = file_input.read(4096)
            if hasattr(file_input, "seek"):
                file_input.seek(current_pos)
            sample_str = sample_bytes.decode('utf-8', errors='ignore') if isinstance(sample_bytes, bytes) else str(sample_bytes)
        try:
            sniffer = csv.Sniffer()
            dialect = sniffer.sniff(sample_str, delimiters=[',', ';', '\t', '|'])
            return dialect.delimiter
        except csv.Error:
            # Fallback
            return ','

    # .xlsx là file ZIP: vài MB nén có thể giải ra hàng GB XML (zip bomb) và làm tiến trình API hết RAM khi
    # pandas/openpyxl đọc. zipfile không giải quá kích thước khai trong central directory, nên chặn theo đó.
    XLSX_MAX_UNCOMPRESSED_BYTES = 300 * 1024 * 1024
    XLSX_MAX_ENTRIES = 10_000

    @classmethod
    def _check_xlsx_archive(cls, file_stream: Any) -> None:
        position = file_stream.tell() if hasattr(file_stream, "tell") else 0
        try:
            with zipfile.ZipFile(file_stream) as archive:
                entries = archive.infolist()
        except zipfile.BadZipFile as error:
            raise ValueError("File .xlsx hỏng (không phải file ZIP hợp lệ).") from error
        finally:
            if hasattr(file_stream, "seek"):
                file_stream.seek(position)
        total = sum(entry.file_size for entry in entries)
        if len(entries) > cls.XLSX_MAX_ENTRIES or total > cls.XLSX_MAX_UNCOMPRESSED_BYTES:
            raise ValueError(
                f"File Excel giải nén ra quá lớn ({total // (1024 * 1024)} MB, {len(entries)} thành phần) - "
                f"tối đa {cls.XLSX_MAX_UNCOMPRESSED_BYTES // (1024 * 1024)} MB. Lưu lại dạng CSV hoặc chia nhỏ file."
            )

    def _process_stream_to_parquet(self, file_obj: Any, filename: str) -> io.BytesIO:
        if isinstance(file_obj, bytes):
            file_stream = io.BytesIO(file_obj)
        else:
            file_stream = file_obj
            if hasattr(file_stream, "seek"):
                file_stream.seek(0)

        parquet_buffer = io.BytesIO()

        try:
            if filename.endswith(('.xls', '.xlsx')):
                # Theo nội dung, không theo đuôi: XLSX đặt tên .xls vẫn được pandas nhận ra và giải nén.
                head = file_stream.read(4) if hasattr(file_stream, "read") else b""
                if hasattr(file_stream, "seek"):
                    file_stream.seek(0)
                if filename.endswith('.xlsx') or head == b"PK\x03\x04":
                    self._check_xlsx_archive(file_stream)
                df = pd.read_excel(file_stream)
                df = df.loc[:, ~df.columns.str.contains('Unnamed')]
                df.dropna(axis=1, how='all', inplace=True)
                df.columns = df.columns.astype(str).str.strip()
                df.to_parquet(parquet_buffer, index=False)
            else:
                detected_delimiter = self._detect_csv_delimiter(file_stream)
                try:
                    # High performance & memory efficient PyArrow reading
                    parse_options = pv.ParseOptions(delimiter=detected_delimiter)
                    table = pv.read_csv(file_stream, parse_options=parse_options)
                    clean_cols = [c for c in table.column_names if not c.startswith("Unnamed")]
                    if clean_cols:
                        table = table.select(clean_cols)
                    pq.write_table(table, parquet_buffer)
                except Exception:
                    # Fallback to pandas
                    if hasattr(file_stream, "seek"):
                        file_stream.seek(0)
                    df = pd.read_csv(
                        file_stream,
                        sep=detected_delimiter,
                        engine='python',
                        on_bad_lines='skip'
                    )
                    df = df.loc[:, ~df.columns.str.contains('Unnamed')]
                    df.dropna(axis=1, how='all', inplace=True)
                    df.columns = df.columns.astype(str).str.strip()
                    df.to_parquet(parquet_buffer, index=False)
        except Exception as e:
            raise ValueError(f"Unable to read data file: {str(e)}")

        parquet_buffer.seek(0)
        return parquet_buffer

    """
    Upload Dataset
    """
    async def upload_and_process_dataset(self, current_user: dict, payload: DatasetCreate, file: UploadFile, thumbnail_file: UploadFile | None = None) -> DatasetResponse:
        username = current_user.get("username", "unknown")
        role = current_user.get("role", "user")
        user_id = str(current_user["_id"])

        # Handle thumbnail
        thumbnail_url = None
        if thumbnail_file:
            if not thumbnail_file.content_type or not thumbnail_file.content_type.startswith("image/"):
                raise exceptions.CustomException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Only image file uploads are supported for thumbnail",
                    error_code=constants.ErrorCode.BAD_REQUEST
                )
            thumb_ext = thumbnail_file.filename.split(".")[-1] if thumbnail_file.filename and "." in thumbnail_file.filename else "png"
            thumb_object_name = f"thumbnails/{user_id}/{uuid.uuid4().hex[:8]}.{thumb_ext}"

            if hasattr(thumbnail_file.file, "seek"):
                thumbnail_file.file.seek(0)

            await backblaze_service.upload_file_stream(
                object_name=thumb_object_name,
                file_obj=thumbnail_file.file,
                content_type=thumbnail_file.content_type
            )
            thumbnail_url = await backblaze_service.get_url(thumb_object_name)

        storage_place = uuid.uuid4()
        bucket_name = "dataset"

        if payload.dataType == DataTypeEnum.TABLE:
            try:
                parquet_buffer = await asyncio.to_thread(
                    self._process_stream_to_parquet,
                    file_obj=file.file,
                    filename=file.filename or "data.csv"
                )
            except ValueError as e:
                raise exceptions.CustomException(
                    status_code=status.HTTP_400_BAD_REQUEST, 
                    detail=str(e),
                    error_code=constants.ErrorCode.BAD_REQUEST
                )

            # Upload MinIO
            object_name = f"{user_id}/{storage_place}.parquet"
            await minio_service.upload_dataset(bucket_name, object_name, parquet_buffer)
        else:
            # Handle IMAGE or TEXT types with stream upload directly
            file_extension = file.filename.split(".")[-1] if file.filename and "." in file.filename else "bin"
            object_name = f"{user_id}/{storage_place}.{file_extension}"

            if hasattr(file.file, "seek"):
                file.file.seek(0)
            await minio_service.upload_file_stream(
                bucket_name=bucket_name,
                object_name=object_name,
                file_obj=file.file,
                content_type=file.content_type or "application/octet-stream"
            )

        # Save Database
        now = datetime.now(timezone.utc).timestamp()
        data_doc = {
            "dataName": payload.dataName,
            "dataType": payload.dataType.value,
            "public": payload.public,
            "data_link": {
                "bucket_name": bucket_name,
                "object_name": object_name
            },
            "latestUpdate": now,
            "createDate": now,
            "userId": user_id,
            "username": username,
            "role": role,
            "activate": 1,
            "thumbnail": thumbnail_url,
            "description": payload.description
        }

        inserted_doc = await self.repo.create_dataset(data_doc)
        inserted_doc["_id"] = str(inserted_doc["_id"])

        return DatasetResponse(**inserted_doc)

    """
    Update Dataset Info
    """
    async def update_dataset_info(self, current_user: dict, dataset_id: str, payload: DatasetUpdate, thumbnail_file: UploadFile | None = None) -> DatasetResponse:
        try:
            oid = ObjectId(dataset_id)
        except InvalidId:
            raise exceptions.CustomException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid dataset ID format",
                error_code=constants.ErrorCode.BAD_REQUEST,
            )

        dataset = await self.repo.get_dataset_by_id(dataset_id=oid)
        if not dataset:
            raise exceptions.CustomException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Dataset not found",
                error_code=constants.ErrorCode.NOT_FOUND
            )

        if not self._has_write_permission(dataset, current_user):
            raise exceptions.CustomException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You do not have permission to update this dataset",
                error_code=constants.ErrorCode.FORBIDDEN
            )

        update_data = payload.model_dump(exclude_none=True)

        if thumbnail_file:
            if not thumbnail_file.content_type or not thumbnail_file.content_type.startswith("image/"):
                raise exceptions.CustomException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Only image file uploads are supported for thumbnail",
                    error_code=constants.ErrorCode.BAD_REQUEST
                )
            user_id = str(dataset.get("userId", current_user["_id"]))
            thumb_ext = thumbnail_file.filename.split(".")[-1] if thumbnail_file.filename and "." in thumbnail_file.filename else "png"
            thumb_object_name = f"thumbnails/{user_id}/{uuid.uuid4().hex[:8]}.{thumb_ext}"

            if hasattr(thumbnail_file.file, "seek"):
                thumbnail_file.file.seek(0)

            await backblaze_service.upload_file_stream(
                object_name=thumb_object_name,
                file_obj=thumbnail_file.file,
                content_type=thumbnail_file.content_type
            )
            update_data["thumbnail"] = await backblaze_service.get_url(thumb_object_name)

        if not update_data:
            raise exceptions.CustomException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="No data is provided for updating",
                error_code=constants.ErrorCode.BAD_REQUEST
            )

        update_data["latestUpdate"] = datetime.now(timezone.utc).timestamp()

        is_updated = await self.repo.update_dataset(oid, update_data)

        if not is_updated:
            raise exceptions.CustomException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Dataset not found or access denied",
                error_code=constants.ErrorCode.NOT_FOUND
            )

        return await self.get_dataset_detail(current_user, dataset_id)

    """
    Soft Delete Dataset
    """
    async def delete_dataset(self, current_user: dict, dataset_id: str) -> None:
        try:
            oid = ObjectId(dataset_id)
        except InvalidId:
            raise exceptions.CustomException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid dataset ID format",
                error_code=constants.ErrorCode.BAD_REQUEST,
            )

        dataset = await self.repo.get_dataset_by_id(dataset_id=oid)
        if not dataset:
            raise exceptions.CustomException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Dataset not found",
                error_code=constants.ErrorCode.NOT_FOUND
            )

        if not self._has_write_permission(dataset, current_user):
            raise exceptions.CustomException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You do not have permission to delete this dataset",
                error_code=constants.ErrorCode.FORBIDDEN
            )

        is_deleted = await self.repo.delete_dataset(oid)

        if not is_deleted:
            raise exceptions.CustomException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Dataset not found or access denied",
                error_code=constants.ErrorCode.NOT_FOUND
            )

    @staticmethod
    def analyze_column_for_target(series: pd.Series, threshold_unique=50) -> str:
        try:
            clean_series = series.dropna()
            if clean_series.empty: return "none"

            if pd.api.types.is_datetime64_any_dtype(clean_series) or pd.api.types.is_timedelta64_dtype(clean_series):
                return "none"

            series_numeric = pd.to_numeric(clean_series, errors='coerce').dropna()
            is_numeric_column = len(series_numeric) >= 0.5 * len(clean_series)

            if not is_numeric_column:
                return "classification"
            else:
                clean_series = series_numeric

            if clean_series.nunique() <= 2:
                return "classification"

            is_float = not np.all(np.isclose(clean_series % 1, 0))
            if is_float:
                return "regression"

            num_unique = clean_series.nunique()

            if num_unique > 0.9 * len(clean_series):
                return "regression"

            if num_unique <= threshold_unique:
                return "both"

            return "regression"
        except Exception as e:
            return "none"

    """
    Get Dataset Features
    """
    async def get_dataset_features(self, current_user: dict, dataset_id: str, problem_type: str, num_row: int = 1000) -> dict:
        try:
            oid = ObjectId(dataset_id)
        except InvalidId:
            raise exceptions.CustomException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid dataset ID format",
                error_code=constants.ErrorCode.BAD_REQUEST,
            )

        dataset = await self.repo.get_dataset_by_id(oid, include_data_link=True)
        if not dataset or not self._has_read_permission(dataset, current_user):
            raise exceptions.CustomException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Dataset not found or access denied",
                error_code=constants.ErrorCode.NOT_FOUND
            )

        data_link = dataset.get("data_link")
        if not data_link:
            raise exceptions.CustomException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Dataset not found, access denied, or data link missing",
                error_code=constants.ErrorCode.NOT_FOUND
            )

        bucket_name = data_link.get("bucket_name")
        object_name = data_link.get("object_name")

        pattern = r"^(?i:id|stt|no|key|code|uuid|guid)$|(?i:.*_id)$|^ID_.*$"
        features = {}

        try:
            response_buffer = await minio_service.get_object(bucket_name, object_name)
            
            parquet_file = pq.ParquetFile(response_buffer)
            schema_names = parquet_file.schema.names

            table = parquet_file.read_row_group(0)
            df_preview = table.to_pandas().head(num_row)

            for col_name in schema_names:
                if re.match(pattern, col_name):
                    features[col_name] = False
                    continue

                series = df_preview[col_name]

                if series.isnull().all() or series.nunique() <= 1:
                    features[col_name] = False
                    continue

                suggested_type = self.analyze_column_for_target(series)

                if problem_type == constants.ProblemType.CLASSIFICATION:
                    if suggested_type in ["classification", "both"]:
                        features[col_name] = True
                    else:
                        features[col_name] = False
                elif problem_type in (constants.ProblemType.REGRESSION, constants.ProblemType.TIME_SERIES):
                    if suggested_type in ["regression", "both"]:
                        features[col_name] = True
                    else:
                        features[col_name] = False
                else:
                    features[col_name] = False

            return features
        except Exception as e:
            print(f"Exception when getting dataset features: {str(e)}")
            raise exceptions.CustomException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Failed to process features: {str(e)}",
                error_code=constants.ErrorCode.INTERNAL_SERVER_ERROR
            )

    """
    Get Data To Preview
    """
    async def get_data_preview(self, current_user: dict, dataset_id: str, num_rows: int = 50) -> tuple[list[dict], int]:
        try:
            oid = ObjectId(dataset_id)
        except InvalidId:
            raise exceptions.CustomException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid dataset ID format",
                error_code=constants.ErrorCode.BAD_REQUEST,
            )

        dataset = await self.repo.get_dataset_by_id(oid, include_data_link=True)
        if not dataset or not self._has_read_permission(dataset, current_user):
            raise exceptions.CustomException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Dataset not found or access denied",
                error_code=constants.ErrorCode.NOT_FOUND
            )

        data_link = dataset.get("data_link")
        if not data_link:
            raise exceptions.CustomException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Dataset not found, access denied, or data link missing",
                error_code=constants.ErrorCode.NOT_FOUND
            )

        bucket_name = data_link.get("bucket_name")
        object_name = data_link.get("object_name")

        try:
            response_buffer = await minio_service.get_object(bucket_name, object_name)
            df_retrieved = pd.read_parquet(response_buffer)

            total_rows = len(df_retrieved)
            df_preview = df_retrieved.head(num_rows)

            # replace NaN with None for JSON serialization
            df_preview = df_preview.replace({np.nan: None})

            return df_preview.to_dict(orient='records'), total_rows
        except Exception as e:
            print(f"Exception when getting dataset preview: {str(e)}")
            raise exceptions.CustomException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Failed to read dataset: {str(e)}",
                error_code=constants.ErrorCode.INTERNAL_SERVER_ERROR
            )

    """
    External Database Import
    """
    @staticmethod
    def _list_database_tables(config: DatabaseConfig) -> list[str]:
        with DatabaseAdapterFactory.create(config) as adapter:
            adapter.test_connection()
            return adapter.get_tables()

    @staticmethod
    def _dataframe_to_parquet_bytes(df: pd.DataFrame, table_name: str) -> io.BytesIO:
        if df.empty:
            raise ValueError(f"Table '{table_name}' is empty.")

        df.columns = df.columns.astype(str).str.strip()
        buffer = io.BytesIO()
        df.to_parquet(buffer, index=False)
        buffer.seek(0)
        return buffer

    @staticmethod
    def _read_database_table_info(config: DatabaseConfig, table_name: str, limit: int) -> dict[str, Any]:
        with DatabaseAdapterFactory.create(config) as adapter:
            df = adapter.fetch_table_to_dataframe(table_name, limit=limit)
            columns = adapter.get_table_schema(table_name).get("columns", [])

        # NaN / NaT / None are not JSON serializable
        preview = [
            {key: (None if pd.isna(value) else value) for key, value in row.items()}
            for row in df.to_dict(orient="records")
        ]
        return {
            "table_name": table_name,
            "columns": columns,
            "preview_data": preview,
            "preview_count": len(preview),
        }

    @staticmethod
    def _read_database_table_to_parquet(config: DatabaseConfig, table_name: str, limit: int) -> io.BytesIO:
        with DatabaseAdapterFactory.create(config) as adapter:
            df = adapter.fetch_table_to_dataframe(table_name, limit=limit)
        return DatasetService._dataframe_to_parquet_bytes(df, table_name)

    @staticmethod
    def _open_verified_adapter(config: DatabaseConfig):
        adapter = DatabaseAdapterFactory.create(config)
        try:
            adapter.test_connection()
            return adapter
        except Exception:
            adapter.dispose()
            raise

    @staticmethod
    def _read_adapter_table_to_parquet(adapter, table_name: str, limit: int) -> io.BytesIO:
        return DatasetService._dataframe_to_parquet_bytes(
            adapter.fetch_table_to_dataframe(table_name, limit=limit),
            table_name,
        )

    @staticmethod
    async def _run_database_call(func, *args) -> Any:
        """
        Run a blocking SQLAlchemy call off the event loop and map adapter errors to HTTP 400
        """
        try:
            return await asyncio.to_thread(func, *args)
        except (DatabaseAdapterError, ValueError) as e:
            raise exceptions.CustomException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=str(e),
                error_code=constants.ErrorCode.BAD_REQUEST
            )

    async def connect_database(self, payload: DatabaseConnection) -> list[str]:
        return await self._run_database_call(
            self._list_database_tables,
            payload.to_config()
        )

    async def get_database_table_info(self, payload: TableInfoRequest) -> dict[str, Any]:
        return await self._run_database_call(
            self._read_database_table_info,
            payload.to_config(),
            payload.table_name,
            payload.limit
        )

    async def import_database_table(self, current_user: dict, payload: ImportTableRequest, limit: int = 50000) -> DatasetResponse:
        parquet_buffer = await self._run_database_call(
            self._read_database_table_to_parquet,
            payload.to_config(),
            payload.table_name,
            limit
        )
        return await self._persist_parquet_dataset(
            current_user=current_user,
            parquet_buffer=parquet_buffer,
            data_name=payload.data_name,
            description=payload.description,
            public=payload.public,
        )

    async def _persist_parquet_dataset(
        self,
        current_user: dict,
        parquet_buffer: io.BytesIO,
        data_name: str,
        description: str | None,
        public: bool = False,
        provenance: dict | None = None,
        dataset_id: ObjectId | None = None,
    ) -> DatasetResponse:
        """
        Lưu một bảng (parquet) thành dataset của người dùng: MinIO + bản ghi tbl_Data.
        Dùng chung cho nhập bảng từ database và nhập KẾT QUẢ TRUY VẤN qua kết nối đã lưu.

        _id được cấp TRƯỚC khi ghi: ghi metadata báo lỗi (vd mất phản hồi sau khi Mongo đã ghi) thì
        tra lại theo _id - đã có thì coi là thành công; chỉ khi chắc chắn CHƯA có mới xoá file.
        """
        user_id = str(current_user["_id"])
        dataset_id = dataset_id or ObjectId()
        bucket_name = "dataset"
        # File riêng cho MỖI lần thử: hai lượt nhập chồng nhau (lượt cũ quá hạn) không ghi đè file
        # của nhau; chỉ file của lượt ghi được metadata (_id duy nhất) được dataset trỏ tới.
        object_name = f"{user_id}/{dataset_id}-{uuid.uuid4().hex[:12]}.parquet"
        await minio_service.upload_dataset(bucket_name, object_name, parquet_buffer)

        now = datetime.now(timezone.utc).timestamp()
        data_doc = {
            "dataName": data_name,
            "dataType": DataTypeEnum.TABLE.value,
            "public": public,
            "data_link": {
                "bucket_name": bucket_name,
                "object_name": object_name
            },
            "latestUpdate": now,
            "createDate": now,
            "userId": user_id,
            "username": current_user.get("username", "unknown"),
            "role": current_user.get("role", "user"),
            "activate": 1,
            "thumbnail": None,
            "description": description
        }
        if provenance:
            data_doc["source"] = provenance
        data_doc["_id"] = dataset_id

        try:
            inserted_doc = await self.repo.create_dataset(data_doc)
        except Exception:
            try:
                existing = await self.repo.get_dataset_by_id(dataset_id, include_data_link=True)
            except Exception:  # noqa: BLE001 - không kiểm được thì KHÔNG xoá file (có thể đã ghi)
                raise
            if existing:
                # Có metadata rồi: hoặc lần ghi này thật ra đã thành công (mất phản hồi), hoặc một
                # lượt khác thắng. Thua thì file của lần này không ai trỏ tới - xoá nó.
                linked = (existing.get("data_link") or {}).get("object_name")
                if linked and linked != object_name:
                    try:
                        await minio_service.remove_object(bucket_name, object_name)
                    except Exception:  # noqa: BLE001 - dọn dẹp thất bại không che kết quả
                        pass
                inserted_doc = {k: v for k, v in existing.items() if k != "data_link"}
            else:
                try:
                    await minio_service.remove_object(bucket_name, object_name)
                except Exception:  # noqa: BLE001 - dọn dẹp thất bại không che lỗi gốc
                    pass
                raise
        inserted_doc["_id"] = str(inserted_doc["_id"])

        return DatasetResponse(**inserted_doc)

    async def import_database_tables(
        self,
        current_user: dict,
        payload: ImportMultipleTablesRequest,
        limit: int = 50000,
    ) -> ImportMultipleTablesResponse:
        adapter = await self._run_database_call(
            self._open_verified_adapter,
            payload.to_config(),
        )
        imported: list[DatasetResponse] = []
        failed: list[TableImportFailure] = []
        try:
            for item in payload.tables:
                try:
                    buffer = await asyncio.to_thread(
                        self._read_adapter_table_to_parquet,
                        adapter,
                        item.table_name,
                        limit,
                    )
                except Exception as exc:
                    failed.append(
                        TableImportFailure(
                            table_name=item.table_name,
                            data_name=item.data_name,
                            error=str(exc) or type(exc).__name__,
                        )
                    )
                    continue

                try:
                    imported.append(
                        await self._persist_parquet_dataset(
                            current_user=current_user,
                            parquet_buffer=buffer,
                            data_name=item.data_name,
                            description=item.description,
                            public=item.public,
                        )
                    )
                except Exception as exc:
                    failed.append(
                        TableImportFailure(
                            table_name=item.table_name,
                            data_name=item.data_name,
                            error=getattr(exc, "detail", None) or str(exc) or type(exc).__name__,
                        )
                    )
                finally:
                    buffer.close()
        finally:
            await asyncio.to_thread(adapter.dispose)

        return ImportMultipleTablesResponse(
            imported=imported,
            failed=failed,
            total_requested=len(payload.tables),
            total_imported=len(imported),
            total_failed=len(failed),
        )

    async def find_dataset(self, dataset_id: str) -> DatasetResponse | None:
        """Dataset theo _id (đối soát lần nhập trước) - None nếu chưa có."""
        try:
            doc = await self.repo.get_dataset_by_id(ObjectId(dataset_id))
        except InvalidId:
            return None
        if not doc:
            return None
        doc["_id"] = str(doc["_id"])
        return DatasetResponse(**doc)

    async def import_dataframe(
        self,
        current_user: dict,
        df: pd.DataFrame,
        data_name: str,
        description: str | None,
        provenance: dict | None = None,
        dataset_id: str | None = None,
    ) -> DatasetResponse:
        """Kết quả truy vấn (DataFrame) -> dataset riêng tư của người dùng (luôn private)."""
        if df.empty:
            raise exceptions.CustomException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Kết quả truy vấn rỗng - không có gì để nhập.",
                error_code=constants.ErrorCode.BAD_REQUEST,
            )
        df = df.copy()
        df.columns = df.columns.astype(str).str.strip()
        buffer = io.BytesIO()
        await asyncio.to_thread(df.to_parquet, buffer, index=False)
        buffer.seek(0)
        return await self._persist_parquet_dataset(
            current_user=current_user,
            parquet_buffer=buffer,
            data_name=data_name,
            description=description,
            public=False,
            provenance=provenance,
            dataset_id=ObjectId(dataset_id) if dataset_id else None,
        )

    """
    Create Metadata Of Job
    """
    async def create_metadata_job(self, current_user: dict, dataset_id: str, config: dict) -> str:
        try:
            oid = ObjectId(dataset_id)
        except InvalidId:
            raise exceptions.CustomException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid dataset ID format",
                error_code=constants.ErrorCode.BAD_REQUEST,
            )

        data_doc = await self.repo.get_dataset_by_id(oid)
        if not data_doc or not self._has_read_permission(data_doc, current_user):
            raise exceptions.CustomException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Dataset not found or access denied",
                error_code=constants.ErrorCode.NOT_FOUND
            )

        # Save Job
        now = datetime.now(timezone.utc).timestamp()
        job_doc = {
            "config": config,
            "data": {
                "id": dataset_id,
                "name": data_doc.get("dataName")
            },
            "user": {
                "id": str(current_user.get("_id")),
                "name": current_user.get("username")
            },
            "status": constants.JobStatus.RUNNING,
            "activate": 0,
            "create_at": now
        }

        inserted_doc = await self.repo.create_job(job_doc)
        inserted_doc["_id"] = str(inserted_doc["_id"])

        return inserted_doc["_id"]

    """
    Get metrics base on problem type
    """
    @staticmethod
    def get_metrics_by_problem_type(problem_type: str = constants.ProblemType.CLASSIFICATION) -> ProblemMetricsResponse:
        raw_type = problem_type.value if hasattr(problem_type, "value") else problem_type
        clean_type = (raw_type or "").lower().strip()
        match clean_type:
            case constants.ProblemType.REGRESSION:
                metrics = search_space.REGRESSION_METRIC_LIST
            case constants.ProblemType.TIME_SERIES:
                metrics = search_space.TIME_SERIES_METRIC_LIST
            case _:
                metrics = search_space.CLASSIFICATION_METRIC_LIST

        return ProblemMetricsResponse(
            problem_type=problem_type,
            metrics=metrics
        )
