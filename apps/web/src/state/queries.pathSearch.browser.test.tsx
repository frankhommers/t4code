import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  type ProjectSearchContentsResult,
  type ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const searches = vi.hoisted(() => ({
  contentAtoms: new Map<string, unknown>(),
  contentRequested: [] as string[],
  entryAtoms: new Map<string, unknown>(),
  entryRequested: [] as string[],
}));

vi.mock(import("./filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("./projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectContentSearch: ((target: { input: { query: string } }) => {
      searches.contentRequested.push(target.input.query);
      return searches.contentAtoms.get(target.input.query);
    }) as unknown as typeof actual.projectContentSearch,
    projectEnvironment: {
      ...actual.projectEnvironment,
      searchEntries: ((target: { input: { query: string } }) => {
        searches.entryRequested.push(target.input.query);
        return searches.entryAtoms.get(target.input.query);
      }) as unknown as typeof actual.projectEnvironment.searchEntries,
    },
  };
});

import { render } from "../../test/render";
import { useProjectContentSearch, useProjectPathSearch } from "./queries";

function setup() {
  searches.contentAtoms.clear();
  searches.contentRequested.length = 0;
  searches.entryAtoms.clear();
  searches.entryRequested.length = 0;
  return AtomRegistry.make();
}

function contentSearchAtom(query: string) {
  const atom = Atom.make<AsyncResult.AsyncResult<ProjectSearchContentsResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  searches.contentAtoms.set(query, atom);
  return atom;
}

function entrySearchAtom(query: string) {
  const atom = Atom.make<AsyncResult.AsyncResult<ProjectSearchEntriesResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  searches.entryAtoms.set(query, atom);
  return atom;
}

function ContentMatches({ query }: { query: string }) {
  const { matches, isPending } = useProjectContentSearch({
    environmentId: EnvironmentId.make("primary"),
    cwd: "/repo",
    query,
    caseSensitive: false,
    wholeWord: false,
    useRegex: false,
  });
  const paths = matches.length === 0 ? "none" : matches.map((match) => match.path).join(",");
  return <span>{`${isPending ? "pending" : "settled"}:${paths}`}</span>;
}

function Entries({ query, cwd, environment }: { query: string; cwd: string; environment: string }) {
  const { entries, searchedTarget } = useProjectPathSearch(
    { environmentId: EnvironmentId.make(environment), cwd, query },
    20,
  );
  const paths = entries.length === 0 ? "none" : entries.map((entry) => entry.path).join(",");
  return <span>{`${searchedTarget.query}:${paths}`}</span>;
}

describe("useProjectContentSearch", () => {
  it("keeps the shown matches while a longer search is pending", async () => {
    const registry = setup();
    const first = contentSearchAtom("todo");
    const longer = contentSearchAtom("todo:");
    const ui = (query: string) => (
      <RegistryContext.Provider value={registry}>
        <ContentMatches query={query} />
      </RegistryContext.Provider>
    );
    await using screen = await render(ui("todo"), { router: false });
    await vi.waitFor(() => expect(searches.contentRequested).toContain("todo"));
    registry.set(
      first,
      AsyncResult.success({
        matches: [{ path: "src/app.ts", lineNumber: 1, lineContent: "// todo", matchRanges: [] }],
        truncated: false,
      }),
    );
    await expect.element(screen.getByText("settled:src/app.ts")).toBeInTheDocument();

    await screen.rerender(ui("todo:"));
    await vi.waitFor(() => expect(searches.contentRequested).toContain("todo:"));
    await expect.element(screen.getByText("pending:src/app.ts")).toBeInTheDocument();

    registry.set(
      longer,
      AsyncResult.success({
        matches: [{ path: "src/b.ts", lineNumber: 2, lineContent: "// todo: b", matchRanges: [] }],
        truncated: false,
      }),
    );
    await expect.element(screen.getByText("settled:src/b.ts")).toBeInTheDocument();
  });
});

describe("useProjectPathSearch", () => {
  it("keeps the shown entries while a narrower search is pending", async () => {
    const registry = setup();
    const first = entrySearchAtom("app");
    const narrower = entrySearchAtom("appv");
    const ui = (query: string, cwd = "/repo", environment = "primary") => (
      <RegistryContext.Provider value={registry}>
        <Entries query={query} cwd={cwd} environment={environment} />
      </RegistryContext.Provider>
    );
    await using screen = await render(ui("app"), { router: false });
    await vi.waitFor(() => expect(searches.entryRequested).toContain("app"));
    registry.set(
      first,
      AsyncResult.success({
        entries: [
          { path: "src/app.ts", kind: "file" },
          { path: "src/appView.tsx", kind: "file" },
        ],
        truncated: false,
      } as ProjectSearchEntriesResult),
    );
    await expect.element(screen.getByText("app:src/app.ts,src/appView.tsx")).toBeInTheDocument();

    await screen.rerender(ui("appv"));
    await vi.waitFor(() => expect(searches.entryRequested).toContain("appv"));
    // Kept entries still name the query they answered, so a stale pick is rejected.
    await expect.element(screen.getByText("app:src/app.ts,src/appView.tsx")).toBeInTheDocument();

    registry.set(
      narrower,
      AsyncResult.success({
        entries: [{ path: "src/appView.tsx", kind: "file" }],
        truncated: false,
      } as ProjectSearchEntriesResult),
    );
    await expect.element(screen.getByText("appv:src/appView.tsx")).toBeInTheDocument();
    entrySearchAtom("other");
    await screen.rerender(ui("other", "/other"));
    expect(screen.container.textContent).toContain(":none");
    await screen.rerender(ui("other", "/repo", "peer"));
    expect(screen.container.textContent).toContain(":none");
  });
});
