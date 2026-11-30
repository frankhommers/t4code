import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type ButtonProps = { label: string; loading?: boolean; onPress: () => void };
const mocks = vi.hoisted(() => ({
  flush: vi.fn<() => Promise<void>>(),
  goBack: vi.fn(),
  isFocused: vi.fn(() => true),
  button: null as ButtonProps | null,
  changeText: (_text: string) => {},
}));
vi.mock("./usePullRequestReviewDraft", () => ({
  usePullRequestReviewDraft: () => ({
    ready: true,
    draft: { comments: [] },
    update: () => {},
    flush: mocks.flush,
  }),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "comment-1" }));
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove() {} }) },
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: mocks.goBack, isFocused: mocks.isFocused }),
  useFocusEffect: () => {},
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: () => {} }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  AppTextInput: (props: { onChangeText: (text: string) => void }) => {
    mocks.changeText = props.onChangeText;
    return null;
  },
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: ButtonProps) => {
    mocks.button = props;
    return null;
  },
}));
vi.mock("./PullRequestSheetContent", () => ({
  PullRequestSheetContent: (props: { children: ReactNode; footer: ReactNode }) => (
    <>
      {props.children}
      {props.footer}
    </>
  ),
}));
vi.mock("../../state/pull-requests", () => ({ composerPullRequests: { detail: () => null } }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { headSha: "head", capabilities: null },
    isPending: false,
    error: null,
    refresh: () => {},
  }),
}));
vi.mock("./usePullRequestDiff", () => ({ pullRequestTarget: () => null }));
vi.mock("./usePullRequestPermissions", () => ({
  usePullRequestPermissions: () => ({ canInlineComment: true }),
}));
vi.mock("./PullRequestCompletionSuggestions", () => ({
  PullRequestCompletionSuggestions: () => null,
}));
vi.mock("./usePullRequestCompletions", () => ({ usePullRequestCompletions: () => ({}) }));

import { PullRequestInlineCommentScreen } from "./PullRequestInlineCommentScreen";

function renderScreen() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const params = {
    environmentId: "environment",
    projectId: "project",
    repository: "owner/repo",
    number: 1,
    path: "src/a.ts",
    position: { kind: "added" as const, newLine: 3 },
    headSha: "head",
    code: "const a = 1;",
  };
  act(() => root.render(<PullRequestInlineCommentScreen route={{ params } as never} />));
  return { container, [Symbol.dispose]: () => act(() => root.unmount()) };
}

it.each([false, true])("checks focus after the draft flush (focused: %s)", async (focused) => {
  mocks.goBack.mockClear();
  mocks.isFocused.mockReturnValue(true);
  using _screen = renderScreen();
  act(() => mocks.changeText("Rename this"));
  const write = Promise.withResolvers<void>();
  mocks.flush.mockReturnValueOnce(write.promise);
  act(() => mocks.button?.onPress());
  expect(mocks.button?.loading).toBe(true);
  expect(mocks.goBack).not.toHaveBeenCalled();
  mocks.isFocused.mockReturnValue(focused);
  await act(async () => write.resolve());
  expect(mocks.button?.loading).toBe(false);
  expect(mocks.goBack).toHaveBeenCalledTimes(focused ? 1 : 0);
});
