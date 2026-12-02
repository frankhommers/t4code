import { expect, it } from "vite-plus/test";

import { resolveSvgImageSize } from "./markdownImageSize";

it("reads SVG pixel lengths with a leading plus or decimal point", () => {
  expect(resolveSvgImageSize({ width: "+200px", height: "80px", viewBox: "0 0 100 100" })).toEqual({
    width: 200,
    height: 80,
  });
  expect(resolveSvgImageSize({ width: ".5e2px", height: "80px", viewBox: "0 0 100 100" })).toEqual({
    width: 50,
    height: 80,
  });
});
