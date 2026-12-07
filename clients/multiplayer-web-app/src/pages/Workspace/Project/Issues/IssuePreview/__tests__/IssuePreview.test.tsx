/// <reference types="@types/jest" />
import { render, screen, waitFor, act } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { MetricName } from "@multiplayer/types";

import { getIssueMetrics, getIssues } from "shared/services/radar.service";
import IssuePreview from "../IssuePreview";
import IssueMetrics from "../IssueMetrics";

jest.mock("shared/services/radar.service", () => ({
  getIssues: jest.fn(),
  getIssueMetrics: jest.fn(),
}));
jest.mock("shared/hooks/useMessage", () => {
  // The same object on every render, as the real hook gives
  const message = { handleError: () => undefined };
  return () => message;
});
jest.mock("@chakra-ui/react", () => {
  const passthrough = ({ children }: any) => <div>{children}</div>;
  return {
    Box: passthrough,
    Flex: passthrough,
    Tab: passthrough,
    TabList: passthrough,
    TabPanel: passthrough,
    TabPanels: passthrough,
    Tabs: passthrough,
    Button: passthrough,
    Menu: passthrough,
    MenuButton: passthrough,
    MenuItem: ({ children, onClick }: any) => (
      <button onClick={onClick}>{children}</button>
    ),
    MenuList: passthrough,
    useBreakpointValue: () => true,
    useDisclosure: () => ({}),
  };
});
jest.mock("@chakra-ui/icons", () => ({ ChevronDownIcon: () => null }));
jest.mock("shared/components/EmptyScreen", () => () => <div>empty</div>);
jest.mock("shared/components/EventDetailsDrawer", () => () => null);
jest.mock("shared/components/PageLoading", () => () => <div>loading</div>);
jest.mock("shared/components/CheckFeature", () => ({
  WidthFeatureCheck: () => null,
}));
jest.mock("shared/components/IssueRateChart", () => ({ data }: any) => (
  <div data-testid="chart">{JSON.stringify(data.map((d: any) => d.series))}</div>
));
jest.mock("shared/providers/IssuesContext", () => ({
  useIssuesOptional: () => null,
}));
jest.mock("vscode/VsCodeContext", () => ({
  useVsCode: () => ({ sendMessage: jest.fn() }),
}));
jest.mock("../IssueComponentList", () => ({ issues, onSelect }: any) => (
  <div>
    {issues.map((issue: any) => (
      <button key={issue.componentHash} onClick={() => onSelect(issue.componentHash)}>
        component {issue.componentHash}
      </button>
    ))}
  </div>
));
jest.mock("../IssueDetails", () => () => null);
jest.mock("../IssueEndUsers", () => () => null);
jest.mock("../IssueHeader", () => () => null);
jest.mock("../IssueSessions", () => () => <div>sessions</div>);

const mockedGetIssues = getIssues as jest.Mock;
const mockedGetIssueMetrics = getIssueMetrics as jest.Mock;

const deferred = <T,>() => {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const issue = (componentHash: string) => ({
  _id: `id-${componentHash}`,
  title: "Error",
  titleHash: "title-1",
  componentHash,
});

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={["/ws/proj/issues/issue/title-1"]}>
      <Routes>
        <Route
          path="/:workspaceId/:projectId/issues/issue/:path"
          element={<IssuePreview />}
        />
      </Routes>
    </MemoryRouter>
  );

describe("IssuePreview", () => {
  beforeEach(() => {
    mockedGetIssues.mockReset();
    mockedGetIssueMetrics.mockReset();
  });

  test("asks for the metrics together with the issues, not after them", async () => {
    const issues = deferred<any>();
    mockedGetIssues.mockReturnValue(issues.promise);
    mockedGetIssueMetrics.mockResolvedValue({ [MetricName.ISSUE_RATE]: [{ value: 7 }] });

    renderPage();

    // The issues have not been answered yet
    expect(mockedGetIssues).toHaveBeenCalledTimes(1);
    expect(mockedGetIssueMetrics).toHaveBeenCalledTimes(1);
    expect(mockedGetIssueMetrics.mock.calls[0].slice(0, 2)).toEqual(["ws", "proj"]);
    expect(mockedGetIssueMetrics.mock.calls[0][2]).toMatchObject({
      issueTitleHash: "title-1",
    });
    expect(screen.queryByTestId("chart")).toBeNull();

    await act(async () => {
      issues.resolve({ data: [issue("c1"), issue("c2")] });
    });

    // The chart shows what was already loaded, and nothing was asked again
    await waitFor(() =>
      expect(screen.getByTestId("chart").textContent).toContain('"value":7')
    );
    expect(mockedGetIssueMetrics).toHaveBeenCalledTimes(1);
  });

  test("keeps the metrics when another component of the group is selected", async () => {
    mockedGetIssues.mockResolvedValue({ data: [issue("c1"), issue("c2")] });
    mockedGetIssueMetrics.mockResolvedValue({ [MetricName.ISSUE_RATE]: [{ value: 7 }] });

    renderPage();
    await waitFor(() => screen.getByTestId("chart"));

    await act(async () => {
      screen.getByText("component c2").click();
    });

    await waitFor(() => screen.getByTestId("chart"));
    expect(mockedGetIssueMetrics).toHaveBeenCalledTimes(1);
  });
});

describe("IssueMetrics outside the issue page", () => {
  test("fetches its own metrics", async () => {
    mockedGetIssueMetrics.mockReset();
    mockedGetIssueMetrics.mockResolvedValue({ [MetricName.ISSUE_RATE]: [{ value: 3 }] });
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { IssueProvider } = require("shared/providers/IssueContext");

    render(
      <MemoryRouter initialEntries={["/ws/proj/x"]}>
        <Routes>
          <Route
            path="/:workspaceId/:projectId/x"
            element={
              <IssueProvider
                identity="id-c1"
                identityKey="_id"
                initialIssue={issue("c1")}
              >
                <IssueMetrics />
              </IssueProvider>
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() =>
      expect(screen.getByTestId("chart").textContent).toContain('"value":3')
    );
    expect(mockedGetIssueMetrics).toHaveBeenCalledTimes(1);
    expect(mockedGetIssueMetrics.mock.calls[0][2]).toMatchObject({
      issueTitleHash: "title-1",
    });
  });
});
