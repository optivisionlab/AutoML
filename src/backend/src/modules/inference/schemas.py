# Standard Libraries
from typing import Any
from datetime import datetime

# Third-party Libraries
from pydantic import BaseModel, Field, field_serializer


class ModelActivationUpdate(BaseModel):
    activate: int = Field(..., ge=0, le=1, description="1 to deploy/activate API, 0 to undeploy/deactivate")


class FeatureSchemaItem(BaseModel):
    name: str
    data_type: str = "float"
    sample_value: Any = 0.0


class CodeSnippets(BaseModel):
    curl: str
    python: str
    javascript: str
    csharp: str
    php: str


class DeploymentInfoResponse(BaseModel):
    job_id: str
    dataset_id: str | None = None
    model_name: str
    status: str
    activate: int
    best_score: float | None = None
    endpoint_url: str
    features: list[str]
    features_schema: list[FeatureSchemaItem]
    sample_payload: dict[str, Any]
    code_snippets: CodeSnippets


class PredictRequest(BaseModel):
    data: list[dict[str, Any]] = Field(..., min_length=1, description="List of feature records for prediction")


class PredictResponse(BaseModel):
    job_id: str
    model_name: str
    predictions: list[Any]
    latency_ms: float
    total_samples: int


class ExplainRequest(BaseModel):
    data: list[dict[str, Any]] = Field(
        ..., min_length=1, max_length=20, description="Feature records to explain (same shape as predict)"
    )
    n_samples: int = Field(64, ge=1, le=200, description="Permutation samples per record; more is slower but steadier")
    top_k: int = Field(8, ge=1, le=50, description="Columns returned individually; the rest are summed in other_features")


class ExplainedOutput(BaseModel):
    type: str
    description: str


class FeatureContribution(BaseModel):
    feature: str
    value: Any = None
    contribution: float


class ExplanationItem(BaseModel):
    prediction: Any
    explained_class: str | None = None
    base_value: float
    output_value: float
    contributions: list[FeatureContribution]
    other_features: float


class ExplainResponse(BaseModel):
    job_id: str
    model_name: str
    explained_output: ExplainedOutput
    items: list[ExplanationItem]
    n_samples: int
    latency_ms: float


class CounterfactualRequest(BaseModel):
    data: dict[str, Any] = Field(..., description="The record to change (same shape as one predict record)")
    desired_class: str | None = Field(
        None, description="Class to reach (classification). Default: the other class of a binary model"
    )
    desired_min: float | None = Field(None, description="Lowest acceptable prediction (regression)")
    desired_max: float | None = Field(None, description="Highest acceptable prediction (regression)")
    features_to_vary: list[str] | None = Field(
        None, description="Columns that may change (default: all). Leave out columns the user cannot change"
    )
    max_changes: int = Field(2, ge=1, le=3, description="Most columns changed in one suggestion")


class CounterfactualChange(BaseModel):
    feature: str
    from_: Any = Field(None, alias="from")
    to: Any = None

    model_config = {"populate_by_name": True}


class CounterfactualSuggestion(BaseModel):
    changes: list[CounterfactualChange]
    prediction: Any
    score: float


class CounterfactualOriginal(BaseModel):
    prediction: Any
    score: float


class CounterfactualResponse(BaseModel):
    job_id: str
    model_name: str
    explained: str
    target: dict[str, Any]
    original: CounterfactualOriginal
    counterfactuals: list[CounterfactualSuggestion]
    already_satisfied: bool
    found: bool
    evaluated: int
    latency_ms: float


class JobDataInfo(BaseModel):
    id: str | None = None
    name: str | None = None


class JobUserInfo(BaseModel):
    id: str | None = None
    name: str | None = None


class JobItemResponse(BaseModel):
    id: str = Field(alias="_id")
    status: int
    activate: int
    data: JobDataInfo | dict[str, Any] | None = None
    user: JobUserInfo | dict[str, Any] | None = None
    config: dict[str, Any] | None = None
    best_model_id: int | None = None
    best_model: str | None = None
    best_score: float | None = None
    best_params: dict[str, Any] | None = None
    orther_model_scores: list[Any] | None = None
    create_at: float | datetime | None = None
    infor: str | None = None

    model_config = {
        "populate_by_name": True,
        "from_attributes": True,
        "arbitrary_types_allowed": True,
    }

    @field_serializer("create_at")
    def serialize_dt_to_float(self, dt: datetime | float | None) -> float | None:
        if isinstance(dt, datetime):
            return dt.timestamp()
        return dt
