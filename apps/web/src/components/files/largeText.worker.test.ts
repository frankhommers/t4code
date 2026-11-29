import { expect, it, vi } from "vite-plus/test";

import { type TextPreviewRequest, type TextPreviewResult } from "./largeTextProtocol";

async function openWorker(input: Omit<Extract<TextPreviewRequest, { type: "open" }>, "type">) {
  const worker = new EventTarget();
  let resolvePage = (_rows: string[][]) => {};
  let pageIndex = 0;
  let complete = false;
  const loaded = Promise.withResolvers<void>();
  vi.stubGlobal(
    "self",
    Object.assign(worker, {
      postMessage: (result: TextPreviewResult) => {
        if (result.type === "error") throw new Error(result.code);
        if (result.type === "meta") complete = result.complete;
        if (result.type === "page") {
          if (complete) loaded.resolve();
          if (result.index === pageIndex) resolvePage(result.rows);
        }
      },
    }),
  );
  vi.resetModules();
  await import("./largeText.worker");
  worker.dispatchEvent(new MessageEvent("message", { data: { type: "open", ...input } }));
  await loaded.promise;
  return (index: number) =>
    new Promise<string[][]>((resolve) => {
      pageIndex = index;
      resolvePage = resolve;
      worker.dispatchEvent(new MessageEvent("message", { data: { type: "page", index } }));
    });
}

it("detects a semicolon CSV streamed with quotes and line breaks across chunks", async () => {
  const parts = [
    "Name, full;Role\r",
    '\nDoe, Jane;Engineer\r\nPri"nce;"Writer\r\nand "',
    '"artist"""',
  ];
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
  vi.stubGlobal("fetch", async () => new Response(body));
  try {
    const page = await openWorker({ src: "/people.csv", delimiter: "," });
    expect(await page(0)).toEqual([
      ["Name, full", "Role"],
      ["Doe, Jane", "Engineer"],
      ['Pri"nce', 'Writer\r\nand "artist"'],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
