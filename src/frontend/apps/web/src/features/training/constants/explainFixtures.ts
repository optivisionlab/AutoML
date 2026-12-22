import type {
  CounterfactualResponseData,
  ExplainOutput,
  ExplainParams,
  ExplainPredictResponseData,
  PipelineBaseNode,
} from "@automl/domain";

/**
 * Mock data for the "Giải thích mô hình" section, matching the backend contract
 * (src/backend/docs/explanations.md). Values are illustrative (Australian Credit Approval, columns A1-A14).
 *
 * TODO(frontend): once every job has a real `explain` node, turn the mock off with NEXT_PUBLIC_XAI_MOCK=false
 * or remove these fixtures.
 */
export const XAI_MOCK_ENABLED = process.env.NEXT_PUBLIC_XAI_MOCK !== "false";

export const mockExplainNode: PipelineBaseNode<ExplainParams, ExplainOutput> = {
  name: "Explain model",
  kind: "explanation",
  depends_on: ["select_best"],
  status: "succeeded",
  started_at: "2026-12-18T03:10:42Z",
  finished_at: "2026-12-18T03:10:45Z",
  error: null,
  params: {
    method: "permutation_importance",
    scoring: "accuracy",
    data: "train_sample",
    n_rows: 552,
    n_repeats: 5,
    random_state: 42,
  },
  output: {
    model_name: "LogisticRegression",
    baseline_score: 0.8732,
    features: [
      { name: "A8", importance: 0.184, std: 0.0121, share: 0.5526 },
      { name: "A9", importance: 0.0612, std: 0.0088, share: 0.1838 },
      { name: "A10", importance: 0.0287, std: 0.0064, share: 0.0862 },
      { name: "A14", importance: 0.0195, std: 0.0051, share: 0.0586 },
      { name: "A13", importance: 0.0119, std: 0.0047, share: 0.0357 },
      { name: "A7", importance: 0.0096, std: 0.0039, share: 0.0288 },
      { name: "A5", importance: 0.0071, std: 0.0033, share: 0.0213 },
      { name: "A3", importance: 0.0048, std: 0.003, share: 0.0144 },
      { name: "A6", importance: 0.0033, std: 0.0024, share: 0.0099 },
      { name: "A2", importance: 0.0019, std: 0.0021, share: 0.0057 },
      { name: "A12", importance: 0.0008, std: 0.0015, share: 0.0024 },
      { name: "A4", importance: 0.0002, std: 0.0009, share: 0.0006 },
      { name: "A1", importance: 0, std: 0.0007, share: 0 },
      { name: "A11", importance: -0.0011, std: 0.0013, share: 0 },
    ],
    effects: {
      explained: { type: "probability", class: "1" },
      n_rows: 300,
      features: [
        {
          name: "A8",
          kind: "numeric",
          trend: "decreasing",
          spread: 0.6215,
          max_at: 0,
          min_at: 1,
          points: [
            { value: 0, average: 0.8089 },
            { value: 1, average: 0.1874 },
          ],
        },
        {
          name: "A14",
          kind: "numeric",
          trend: "increasing",
          spread: 0.1932,
          max_at: 5000,
          min_at: 1,
          points: [
            { value: 1, average: 0.4108 },
            { value: 50, average: 0.4185 },
            { value: 200, average: 0.4311 },
            { value: 500, average: 0.4502 },
            { value: 1000, average: 0.4873 },
            { value: 2000, average: 0.5402 },
            { value: 5000, average: 0.604 },
          ],
        },
        {
          name: "A5",
          kind: "categorical",
          trend: null,
          spread: 0.0911,
          max_at: "9",
          min_at: "1",
          points: [
            { value: "8", average: 0.4655, share: 0.21 },
            { value: "9", average: 0.5208, share: 0.12 },
            { value: "1", average: 0.4297, share: 0.09 },
            { value: "4", average: 0.4431, share: 0.08 },
          ],
        },
      ],
    },
    errors: {
      source: "out_of_fold",
      n_rows: 552,
      metric: "error_rate",
      overall: 0.1359,
      slices: [
        { feature: "A9", slice: "1", n: 278, share: 0.5036, error: 0.2266, lift: 1.667 },
        { feature: "A14", slice: "1 – 6", n: 141, share: 0.2554, error: 0.1915, lift: 1.409 },
        { feature: "A3", slice: "2.5 – 5.08", n: 139, share: 0.2518, error: 0.1727, lift: 1.271 },
      ],
      confusion: { labels: ["0", "1"], matrix: [[262, 45], [30, 215]] },
      classes: [
        { label: "0", n: 307, error: 0.1466 },
        { label: "1", n: 245, error: 0.1224 },
      ],
    },
    warnings: [],
  },
};

export const mockExplainRecord: Record<string, unknown> = {
  A1: 1, A2: 22.08, A3: 11.46, A4: 2, A5: 4, A6: 4, A7: 1.585,
  A8: 0, A9: 0, A10: 0, A11: 1, A12: 2, A13: 100, A14: 1213,
};

export const mockExplainResponse: ExplainPredictResponseData = {
  job_id: "mock-job",
  model_name: "LogisticRegression",
  explained_output: { type: "probability", description: "probability of the predicted class" },
  items: [
    {
      prediction: "1",
      explained_class: "1",
      base_value: 0.4442,
      output_value: 0.903,
      contributions: [
        { feature: "A8", value: 0, contribution: 0.312 },
        { feature: "A9", value: 0, contribution: 0.0815 },
        { feature: "A14", value: 1213, contribution: 0.046 },
        { feature: "A10", value: 0, contribution: 0.0236 },
        { feature: "A7", value: 1.585, contribution: -0.0188 },
      ],
      other_features: 0.0145,
    },
  ],
  n_samples: 64,
  latency_ms: 184.6,
};

export const mockCounterfactualResponse: CounterfactualResponseData = {
  job_id: "mock-job",
  model_name: "LogisticRegression",
  explained: "probability",
  target: { type: "class", class: "0" },
  original: { prediction: "1", score: 0.097 },
  counterfactuals: [
    { changes: [{ feature: "A8", from: 0, to: 1 }], prediction: "0", score: 0.5821 },
    { changes: [{ feature: "A9", from: 0, to: 1 }, { feature: "A10", from: 0, to: 4 }], prediction: "0", score: 0.5133 },
  ],
  already_satisfied: false,
  found: true,
  evaluated: 152,
  latency_ms: 96.4,
};
