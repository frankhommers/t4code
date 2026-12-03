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

it("converts SVG absolute length units to pixels", () => {
  expect(resolveSvgImageSize({ width: "2in", height: "72pt" })).toEqual({ width: 192, height: 96 });
  expect(resolveSvgImageSize({ width: "2.54cm", height: "3pc" })).toEqual({
    width: 96,
    height: 48,
  });
  expect(resolveSvgImageSize({ width: "25.4MM", height: "101.6Q" })).toEqual({
    width: 96,
    height: 96,
  });
  expect(resolveSvgImageSize({ width: "10em", height: "50%", viewBox: "0 0 200 100" })).toEqual({
    width: 200,
    height: 100,
  });
});
