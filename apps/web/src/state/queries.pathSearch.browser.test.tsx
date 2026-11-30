import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type ProjectSearchContentsResult } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const searches = vi.hoisted(() => ({
  atoms: new Map<string, unknown>(),
  requested: [] as string[],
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
      searches.requested.push(target.input.query);
      return searches.atoms.get(target.input.query);
    }) as unknown as typeof actual.projectContentSearch,
  };
});

import { render } from "../../test/render";
import { useProjectContentSearch } from "./queries";

function setup() {
  searches.atoms.clear();
  searches.requested.length = 0;
  return AtomRegistry.make();
}

function searchAtom(query: string) {
  const atom = Atom.make<AsyncResult.AsyncResult<ProjectSearchContentsResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  searches.atoms.set(query, atom);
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

describe("useProjectContentSearch", () => {
  it("keeps the shown matches while a longer search is pending", async () => {
    const registry = setup();
    const first = searchAtom("todo");
    const longer = searchAtom("todo:");
    const ui = (query: string) => (
      <RegistryContext.Provider value={registry}>
        <ContentMatches query={query} />
      </RegistryContext.Provider>
    );
    await using screen = await render(ui("todo"), { router: false });
    await vi.waitFor(() => expect(searches.requested).toContain("todo"));
    registry.set(
      first,
      AsyncResult.success({
        matches: [{ path: "src/app.ts", lineNumber: 1, lineContent: "// todo", matchRanges: [] }],
        truncated: false,
      }),
    );
    await expect.element(screen.getByText("settled:src/app.ts")).toBeInTheDocument();

    await screen.rerender(ui("todo:"));
    await vi.waitFor(() => expect(searches.requested).toContain("todo:"));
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
