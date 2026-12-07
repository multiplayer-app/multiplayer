import {
  createContext,
  Dispatch,
  SetStateAction,
  useContext,
  useEffect,
  useState,
} from "react";
import { MetricName } from "@multiplayer/types";

import { IssueRateChartPeriod } from "shared/models/enums";
import { IssueRateChartData } from "shared/models/interfaces";
import { MetricsGranularityMap } from "shared/hooks/useIssuesFilters";
import { getIssueMetrics } from "shared/services/radar.service";

export interface IIssueMetrics {
  data: IssueRateChartData;
  period: IssueRateChartPeriod;
  setPeriod: Dispatch<SetStateAction<IssueRateChartPeriod>>;
}

const emptyData = (): IssueRateChartData => [
  { metricName: "Events", series: [] },
  { metricName: "Sessions", series: [], color: "blue" },
];

/**
 * The event and session rates of an issue group (title hash). They depend on nothing but the
 * group, so a page that knows it can ask for them before the issue itself has loaded.
 * Without a title hash nothing is fetched.
 */
export const useIssueMetrics = (
  workspaceId?: string,
  projectId?: string,
  titleHash?: string
): IIssueMetrics => {
  const [period, setPeriod] = useState<IssueRateChartPeriod>(
    IssueRateChartPeriod.DAY_30
  );
  const [data, setData] = useState<IssueRateChartData>(emptyData);

  // Another group: its chart starts empty, not with the previous group's rates
  useEffect(() => {
    setData(emptyData());
  }, [workspaceId, projectId, titleHash]);

  useEffect(() => {
    const range = MetricsGranularityMap[period];

    if (!workspaceId || !projectId || !titleHash || !range) return;

    // A slower answer for the previous group or period must not replace this one
    let cancelled = false;

    getIssueMetrics(workspaceId, projectId, {
      from: range.from(),
      to: range.to(),
      granularity: range.granularity,
      issueTitleHash: titleHash,
      metricName: [
        MetricName.ISSUE_RATE,
        MetricName.SESSION_RECORDING_WITH_ERROR_RATE,
      ],
    })
      .then((res) => {
        if (cancelled) return;
        setData([
          { metricName: "Events", series: res[MetricName.ISSUE_RATE] || [] },
          {
            color: "blue",
            metricName: "Sessions",
            series: res[MetricName.SESSION_RECORDING_WITH_ERROR_RATE] || [],
          },
        ]);
      })
      // As before: the chart stays as it is when its metrics cannot be loaded
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [workspaceId, projectId, titleHash, period]);

  return { data, period, setPeriod };
};

const IssueMetricsContext = createContext<IIssueMetrics | null>(null);

/** Metrics that a page has already asked for; `IssueMetrics` shows these when there are any. */
export const IssueMetricsProvider = IssueMetricsContext.Provider;

export const useProvidedIssueMetrics = (): IIssueMetrics | null =>
  useContext(IssueMetricsContext);
