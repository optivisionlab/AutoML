# Third-party Libraries
from fastapi import APIRouter, UploadFile, Depends, Query, Path, File, Form, Body
from pymongo.asynchronous.database import AsyncDatabase

# Local Libraries
from src.core import dependencies, responses
from src.config import databases
from src.shared import kafka_service
from src.modules.datasets.schemas import (
    DatasetResponse,
    DataTypeEnum,
    SortNameEnum,
    SortTimeEnum,
    ProblemMetricsResponse,
    DatasetAdminResponse,
    DatasetCreate,
    DatasetUpdate,
    TrainingConfig,
    DatabaseConnection,
    TableInfoRequest,
    ImportTableRequest,
    ImportMultipleTablesRequest,
    ImportMultipleTablesResponse
)
from src.modules.datasets.service import DatasetService
from src.modules.datasets.repository import DatasetRepository


# Router
router = APIRouter(prefix="/datasets", tags=["Datasets"])

def get_dataset_service(db: AsyncDatabase = Depends(databases.get_db)) -> DatasetService:
    return DatasetService(DatasetRepository(db))


@router.get("", response_model=responses.PaginatedResponse[DatasetResponse])
async def get_list_datasets(
    current_page: int = Query(1, ge=1),
    page_size: int = Query(10, ge=1, le=100),
    data_type: DataTypeEnum | None = Query(None, description="Filter by data format"),
    sort_name: SortNameEnum | None = Query(None, description="Sort by name (A-Z/Z-A)"),
    sort_time: SortTimeEnum | None = Query(SortTimeEnum.NEWEST, description="Schedule (Last updated)"),
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    data_type_value = data_type.value if data_type else None
    sort_name_value = sort_name.value if sort_name else None
    sort_time_value = sort_time.value if sort_time else None

    datasets, meta = await service.get_user_datasets(
        user_id=current_user["_id"],
        current_page=current_page,
        page_size=page_size,
        data_type=data_type_value,
        sort_name=sort_name_value,
        sort_time=sort_time_value
    )

    return responses.PaginatedResponse(
        message="Successfully retrieved the data list",
        data=datasets,
        meta=responses.PaginationMeta(**meta)
    )


@router.get("/metrics", response_model=responses.BaseResponse[ProblemMetricsResponse])
async def get_problem_metrics(
    problem_type: str = Query("classification", description="Problem type: classification, regression, time_series")
):
    data = DatasetService.get_metrics_by_problem_type(problem_type)
    return responses.BaseResponse(
        message="Metrics retrieved successfully",
        data=data
    )


@router.get("/default", response_model=responses.PaginatedResponse[DatasetResponse])
async def get_list_public_datasets(
    current_page: int = Query(1, ge=1),
    page_size: int = Query(10, ge=1, le=100),
    data_type: DataTypeEnum | None = Query(None, description="Filter by data format"),
    sort_name: SortNameEnum | None = Query(None, description="Sort by name (A-Z/Z-A)"),
    sort_time: SortTimeEnum | None = Query(SortTimeEnum.NEWEST, description="Schedule (Last updated)"),
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    data_type_value = data_type.value if data_type else None
    sort_name_value = sort_name.value if sort_name else None
    sort_time_value = sort_time.value if sort_time else None

    datasets, meta = await service.get_user_datasets(
        user_id=current_user["_id"],
        current_page=current_page,
        page_size=page_size,
        public=True,
        data_type=data_type_value,
        sort_name=sort_name_value,
        sort_time=sort_time_value
    )

    return responses.PaginatedResponse(
        message="Successfully retrieved the data list",
        data=datasets,
        meta=responses.PaginationMeta(**meta)
    )


@router.get("/all", dependencies=[Depends(dependencies.require_admin)], response_model=responses.PaginatedResponse[DatasetAdminResponse])
async def get_all_datasets_for_admin(
    current_page: int = Query(1, ge=1),
    page_size: int = Query(10, ge=1, le=100),
    data_type: DataTypeEnum | None = Query(None, description="Filter by data format"),
    sort_name: SortNameEnum | None = Query(None, description="Sort by name (A-Z/Z-A)"),
    sort_time: SortTimeEnum | None = Query(SortTimeEnum.NEWEST, description="Schedule (Last updated)"),
    service: DatasetService = Depends(get_dataset_service)
):
    data_type_value = data_type.value if data_type else None
    sort_name_value = sort_name.value if sort_name else None
    sort_time_value = sort_time.value if sort_time else None

    datasets, meta = await service.get_all_datasets(
        current_page=current_page,
        page_size=page_size,
        data_type=data_type_value,
        sort_name=sort_name_value,
        sort_time=sort_time_value
    )

    return responses.PaginatedResponse(
        message="Successfully retrieved all datasets for administration",
        data=datasets,
        meta=responses.PaginationMeta(**meta)
    )


@router.post("/database/connect", response_model=responses.BaseResponse[dict])
async def connect_database(
    payload: DatabaseConnection,
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    tables = await service.connect_database(payload)

    return responses.BaseResponse(
        message="Database connection successful",
        data={"tables": tables}
    )


@router.post("/database/table-info", response_model=responses.BaseResponse[dict])
async def get_database_table_info(
    payload: TableInfoRequest,
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    info = await service.get_database_table_info(payload)

    return responses.BaseResponse(
        message=f"Successfully retrieved information of table '{payload.table_name}'",
        data=info
    )


@router.post("/database/import", response_model=responses.BaseResponse[DatasetResponse])
async def import_database_table(
    payload: ImportTableRequest,
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    dataset = await service.import_database_table(current_user=current_user, payload=payload)

    return responses.BaseResponse(
        message=f"Table '{payload.table_name}' imported successfully",
        data=dataset
    )


@router.post("/database/import-multiple", response_model=responses.BaseResponse[ImportMultipleTablesResponse])
async def import_database_tables(
    payload: ImportMultipleTablesRequest,
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    result = await service.import_database_tables(current_user=current_user, payload=payload)

    return responses.BaseResponse(
        message=f"Imported {result.total_imported} of {result.total_requested} tables",
        data=result
    )


@router.get("/{id}", response_model=responses.BaseResponse[DatasetResponse])
async def get_dataset_by_id(
    id: str = Path(..., description="Dataset ID"),
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    dataset = await service.get_dataset_detail(
        current_user=current_user,
        dataset_id=id
    )

    return responses.BaseResponse(
        message="Successfully retrieved dataset details",
        data=dataset
    )


@router.post("", response_model=responses.BaseResponse[DatasetResponse])
async def upload_new_dataset(
    file: UploadFile = File(...),
    thumbnail_file: UploadFile | None = File(None, description="Image"),
    dataName: str = Form(...),
    dataType: DataTypeEnum = Form(...),
    description: str | None = Form(None),
    public: bool = Form(False, description="True if you want to share it publicly with the entire system"),
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    payload = DatasetCreate(
        dataName=dataName,
        dataType=dataType,
        description=description,
        public=public
    )

    dataset = await service.upload_and_process_dataset(
        current_user=current_user,
        payload=payload,
        file=file,
        thumbnail_file=thumbnail_file
    )

    return responses.BaseResponse(
        message="Data upload and processing successful",
        data=dataset
    )


@router.put("/{id}", response_model=responses.BaseResponse[DatasetResponse])
async def update_dataset(
    id: str = Path(..., description="Dataset ID"),
    dataName: str | None = Form(None),
    description: str | None = Form(None),
    public: bool | None = Form(None),
    thumbnail_file: UploadFile | None = File(None),
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    payload = DatasetUpdate(
        dataName=dataName,
        description=description,
        public=public
    )

    dataset = await service.update_dataset_info(
        current_user=current_user,
        dataset_id=id,
        payload=payload,
        thumbnail_file=thumbnail_file
    )

    return responses.BaseResponse(
        message="Dataset information updated successfully",
        data=dataset
    )


@router.delete("/{id}", response_model=responses.BaseResponse[None])
async def delete_dataset(
    id: str = Path(..., description="Dataset ID"),
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    await service.delete_dataset(
        current_user=current_user,
        dataset_id=id
    )

    return responses.BaseResponse(
        message="Dataset deleted successfully",
        data=None
    )


@router.get("/{id}/features", response_model=responses.BaseResponse[dict])
async def get_dataset_features(
    id: str = Path(..., description="Dataset ID"),
    problem_type: str = Query(..., description="Type of problem (classification, regression, time_series)"),
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    features = await service.get_dataset_features(
        current_user=current_user,
        dataset_id=id,
        problem_type=problem_type
    )

    return responses.BaseResponse(
        message="Features retrieved successfully",
        data=features
    )


@router.get("/{id}/data", response_model=responses.BaseResponse[dict])
async def get_dataset_data(
    id: str = Path(..., description="Dataset ID"),
    num_rows: int = Query(50, description="Number of rows to preview"),
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    records, total_rows = await service.get_data_preview(
        current_user=current_user,
        dataset_id=id,
        num_rows=num_rows
    )

    return responses.BaseResponse(
        message="Data retrieved successfully",
        data={
            "rows": total_rows,
            "records": records
        }
    )


@router.post("/{id}/training", response_model=responses.BaseResponse[dict])
async def create_training_job(
    id: str = Path(..., description="Dataset ID"),
    config: TrainingConfig = Body(..., description="Config Training"),
    current_user: dict = Depends(dependencies.get_current_user),
    service: DatasetService = Depends(get_dataset_service)
):
    config_dict = config.model_dump()
    job_id = await service.create_metadata_job(current_user, id, config_dict)

    # Publish training job to Kafka
    payload: dict = {
        "config": config_dict,
        "user_id": str(current_user["_id"]),
        "dataset_id": str(id)
    }

    await kafka_service.send_message(
        value=payload,
        key=str(job_id),
    )

    return responses.BaseResponse(
        message="Send job successfully",
        data={"job_id": str(job_id)}
    )
