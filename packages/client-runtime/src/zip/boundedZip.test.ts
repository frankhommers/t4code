// @effect-diagnostics globalTimers:off - Queues an abort as a separate task, as a UI event would be.
import JSZip from "jszip";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { boundedZip } from "./boundedZip.ts";

// Writes each name as raw bytes with no UTF-8 flag, as legacy and macOS archivers do.
async function zipWithRawNames(entries: ReadonlyArray<readonly [number[], string]>) {
  const placeholders = entries.map(([raw], index) => String(index).padStart(raw.length, "_"));
  const bytes = new Uint8Array(
    await entries
      .reduce((zip, [, content], index) => zip.file(placeholders[index]!, content), new JSZip())
      .generateAsync({ type: "arraybuffer", compression: "STORE" }),
  );
  const text = new TextDecoder("latin1").decode(bytes);
  entries.forEach(([raw], index) => {
    for (const match of text.matchAll(new RegExp(placeholders[index]!, "g")))
      bytes.set(raw, match.index);
  });
  return bytes.buffer;
}

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

describe("boundedZip", () => {
  it("rejects an unencrypted ZIP with an already-aborted signal", async () => {
    const bytes = await new JSZip().file("a.txt", "hello").generateAsync({ type: "arraybuffer" });
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);

    await expect(boundedZip(bytes, undefined, { signal: controller.signal })).rejects.toBe(reason);
  });

  it("keeps an unencrypted ZIP entry paused when aborted before JSZip's deferred resume", async () => {
    const bytes = await new JSZip()
      .file("a.txt", "hello".repeat(10_000))
      .generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    const zip = await JSZip.loadAsync(bytes);
    const entry = zip.files["a.txt"] as JSZip.JSZipObject & {
      internalStream(type: "uint8array"): JSZip.JSZipStreamHelper<Uint8Array> & {
        _worker: { isPaused: boolean; resume(): boolean };
      };
    };
    const stream = entry.internalStream("uint8array");
    const workerResume = stream._worker.resume.bind(stream._worker);
    const { promise: resumed, resolve } = Promise.withResolvers<void>();
    using _resume = vi.spyOn(stream._worker, "resume").mockImplementation(() => {
      const result = workerResume();
      resolve();
      return result;
    });
    const controller = new AbortController();
    const reason = new Error("cancelled");
    using _internalStream = vi.spyOn(entry, "internalStream").mockImplementation(() => {
      queueMicrotask(() => controller.abort(reason));
      return stream;
    });
    using _loadAsync = vi.spyOn(JSZip, "loadAsync").mockResolvedValue(zip);

    await expect(
      boundedZip(bytes, undefined, { ratioFloor: 50_000, signal: controller.signal }),
    ).rejects.toBe(reason);
    await resumed;
    expect(stream._worker.isPaused).toBe(true);
  });

  it("lets an abort from another task land when setImmediate is a microtask, as in React Native", async () => {
    const bytes = await new JSZip()
      .file("a.txt", "hello".repeat(10_000))
      .generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    vi.stubGlobal("setImmediate", (callback: () => void) => queueMicrotask(callback));
    onTestFinished(() => void vi.unstubAllGlobals());
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => (now += 1_000));
    const controller = new AbortController();
    const reason = new Error("cancelled");
    setTimeout(() => controller.abort(reason));

    await expect(
      boundedZip(bytes, undefined, { ratioFloor: 50_000, signal: controller.signal }),
    ).rejects.toBe(reason);
  });

  it("decodes unflagged names as UTF-8, else CP437, without merging entries", async () => {
    const files = await boundedZip(
      await zipWithRawNames([
        [[...ascii("caf"), 0x82, ...ascii(".txt")], "CP437 e-acute"],
        [[...ascii("caf"), 0x8a, ...ascii(".txt")], "CP437 e-grave"],
        [[...ascii("na"), 0xc3, 0xaf, ...ascii("ve.txt")], "UTF-8"],
        [[0xef, 0xbb, 0xbf, ...ascii("a.txt")], "UTF-8 with BOM"],
        [ascii("a.txt"), "ASCII"],
      ]),
    );
    expect([...files].map(([name, file]) => [name, new TextDecoder().decode(file.bytes)])).toEqual([
      ["café.txt", "CP437 e-acute"],
      ["cafè.txt", "CP437 e-grave"],
      ["naïve.txt", "UTF-8"],
      ["\uFEFFa.txt", "UTF-8 with BOM"],
      ["a.txt", "ASCII"],
    ]);
  });
});
