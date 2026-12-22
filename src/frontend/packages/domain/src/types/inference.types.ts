import { BaseResponse, PaginatedResponse, UniversalFile } from "./common.types";
import { TrainingJob } from "./job.types";

export interface PredictionFile {
  blob: Blob;
  fileName: string;
}

export interface InferencePayload {
  jobId: string;
  file: UniversalFile;
}

export interface ActivateModelPayload {
  jobId: string;
  activate: 0 | 1;
}

export interface FeatureSchemaItem {
  name: string;
  data_type: string;
  sample_value: unknown;
}

export interface CodeSnippets {
  curl: string;
  python: string;
  javascript: string;
  csharp: string;
  php: string;
}

export interface DeploymentInfoResponseData {
  job_id: string;
  /** Dataset đã train job này (DeploymentInfoResponse.dataset_id của backend). */
  dataset_id?: string | null;
  model_name: string;
  status: "ACTIVE" | "INACTIVE" | string;
  activate: 0 | 1 | number;
  best_score: number;
  endpoint_url: string;
  features: string[];
  features_schema: FeatureSchemaItem[];
  sample_payload: {
    data: Array<Record<string, unknown>>;
  };
  code_snippets: CodeSnippets;
}

export type DeploymentInfoResponse = BaseResponse<DeploymentInfoResponseData>;

export interface RealtimePredictPayload {
  jobId: string;
  data: Array<Record<string, unknown>>;
}

export interface RealtimePredictResponseData {
  job_id: string;
  model_name: string;
  predictions: Array<number | string | boolean>;
  latency_ms: number;
  total_samples: number;
}

export type RealtimePredictResponse = BaseResponse<RealtimePredictResponseData>;

// POST /api/v1/inference/models/{id}/explain
export interface ExplainPredictPayload {
  jobId: string;
  data: Array<Record<string, unknown>>;
  n_samples?: number;
  top_k?: number;
}

export interface FeatureContribution {
  feature: string;
  value: unknown;
  contribution: number;
}

export interface ExplanationItem {
  prediction: unknown;
  explained_class: string | null;
  base_value: number;
  output_value: number;
  contributions: FeatureContribution[];
  other_features: number;
}

export interface ExplainPredictResponseData {
  job_id: string;
  model_name: string;
  explained_output: {
    type: "probability" | "label" | "prediction" | string;
    description: string;
  };
  items: ExplanationItem[];
  n_samples: number;
  latency_ms: number;
}

export type ExplainPredictResponse = BaseResponse<ExplainPredictResponseData>;

// POST /api/v1/inference/models/{id}/counterfactual
export interface CounterfactualPayload {
  jobId: string;
  data: Record<string, unknown>;
  /** Classification: class to reach (default: the other class of a binary model) */
  desired_class?: string;
  /** Regression: acceptable prediction range */
  desired_min?: number;
  desired_max?: number;
  /** Columns that may change (default: all) */
  features_to_vary?: string[];
  /** 1 to 3, default 2 */
  max_changes?: number;
}

export interface CounterfactualChange {
  feature: string;
  from: unknown;
  to: unknown;
}

export interface CounterfactualSuggestion {
  changes: CounterfactualChange[];
  prediction: unknown;
  /** Probability of the desired class (classification) or the predicted value's distance score */
  score: number;
}

export interface CounterfactualResponseData {
  job_id: string;
  model_name: string;
  explained: "probability" | "label" | "prediction" | string;
  target: { type: "class" | "range" | string; class?: string; min?: number | null; max?: number | null };
  original: { prediction: unknown; score: number };
  counterfactuals: CounterfactualSuggestion[];
  already_satisfied: boolean;
  found: boolean;
  evaluated: number;
  latency_ms: number;
}

export type CounterfactualResponse = BaseResponse<CounterfactualResponseData>;

export interface BatchPredictFilePayload {
  jobId: string;
  file: UniversalFile;
}

export interface CancelJobPayload {
  jobId: string;
}

export { type CancelJobResponse, type CancelJobResponseData } from "./job.types";

export type ActiveModelsResponse = PaginatedResponse<TrainingJob>;
