"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useDispatch } from "react-redux";
import type { PipelineBaseNode, PipelineData } from "@automl/domain";
import { baseApi } from "@/core/api/baseApi";
import { useGetJobDetailQuery } from "@/core/api/jobApi";
import { isJobTerminal, normalizePipelineFromJob } from "../utils/pipelineGraphBuilder";
import { usePipelineRealtime } from "./usePipelineRealtime";

/** The job is gone or not ours: asking again gives the same answer. */
const isPermanentError = (error: unknown) => {
  const status = (error as { status?: unknown } | undefined)?.status;
  return status === 403 || status === 404;
};

/** The backend stores errors as `{ message }`; every view renders `error` as text. */
const errorText = (error: unknown): string | null => {
  if (!error) return null;
  if (typeof error === "string") return error;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && message ? message : JSON.stringify(error);
};

const withTextErrors = (pipeline: PipelineData): PipelineData => {
  const result = { ...pipeline, error: errorText(pipeline.error) };
  for (const [key, value] of Object.entries(result)) {
    const node = value as PipelineBaseNode | null;
    if (node && typeof node === "object" && !Array.isArray(node) && node.error) {
      result[key] = { ...node, error: errorText(node.error) };
    }
  }
  const models = result.train?.output?.models;
  if (result.train && models && !Array.isArray(models)) {
    result.train = {
      ...result.train,
      output: {
        ...result.train.output,
        models: Object.fromEntries(
          Object.entries(models).map(([name, model]) => [name, model?.error ? { ...model, error: errorText(model.error) } : model]),
        ),
      },
    };
  }
  return result;
};

interface Options {
  /** false = API snapshot only. Every realtime caller opens its OWN MQTT connection. */
  realtime?: boolean;
  /** Always fetch on mount instead of showing the cached job (RTK Query keeps it for 60s). */
  fresh?: boolean;
  /** Another channel says the job has ended: keep asking until our copy says so too. */
  ended?: boolean;
}

/**
 * One job and its pipeline: API snapshot, live MQTT updates while it runs, 5s polling while MQTT delivers nothing.
 * Shared by the job detail page and the agent workspace.
 */
export function useJobPipeline(jobId: string | null, { realtime = true, fresh = false, ended = false }: Options = {}) {
  const dispatch = useDispatch();
  const [polling, setPolling] = useState(false);
  const {
    data: jobDetail,
    isLoading,
    isFetching,
    isError: lastFailed,
    error,
    refetch,
    fulfilledTimeStamp,
  } = useGetJobDetailQuery(jobId ?? "", {
    skip: !jobId,
    pollingInterval: polling ? 5000 : 0,
    refetchOnMountOrArgChange: fresh,
  });
  // A retry in flight is not a recovery yet
  const isError = lastFailed || (isFetching && Boolean(error));
  const permanentError = isError && isPermanentError(error);

  const initialPipeline: PipelineData | undefined = useMemo(
    () => (jobDetail ? normalizePipelineFromJob(jobDetail) : undefined),
    [jobDetail],
  );
  const isApiTerminal = Boolean(jobDetail) && isJobTerminal(jobDetail?.pipeline?.status ?? jobDetail?.status);

  const handleReconnect = useCallback(() => {
    if (jobId) refetch();
  }, [jobId, refetch]);

  const handleJobFinished = useCallback(() => {
    if (!jobId) return;
    refetch();
    dispatch(baseApi.util.invalidateTags(["Job", { type: "Job", id: jobId }]));
  }, [dispatch, jobId, refetch]);

  const {
    pipeline: realtimePipeline,
    mqttStatus,
    shouldPollFallback,
    lastSeq,
  } = usePipelineRealtime(jobId, initialPipeline, {
    enabled: realtime && Boolean(jobDetail) && !isApiTerminal && !permanentError,
    onReconnect: handleReconnect,
    onJobFinished: handleJobFinished,
  });

  const behind = ended && Boolean(jobDetail) && !isApiTerminal && !permanentError;
  useEffect(() => {
    setPolling(shouldPollFallback || behind);
  }, [shouldPollFallback, behind]);
  useEffect(() => {
    if (behind) refetch();
  }, [behind, refetch]);

  const latest = realtimePipeline ?? initialPipeline;
  const activePipeline = useMemo(() => (latest ? withTextErrors(latest) : undefined), [latest]);

  return {
    jobDetail,
    activePipeline,
    mqttStatus,
    polling,
    lastSeq,
    isLoading,
    isFetching,
    isError,
    permanentError,
    error,
    refetch,
    fulfilledTimeStamp,
  };
}
