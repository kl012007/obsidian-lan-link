import { expect, test, vi } from "vitest";
import { drawQr, readFrame, toLink } from "../src/pairing";
import { encode } from "../src/signal";

vi.mock("obsidian", () => ({ Modal: class {} }));

type Picture = { data: Uint8ClampedArray; width: number; height: number };

/** The code as the plugin draws it, on just enough of a canvas for that. */
function draw(text: string): Picture {
  const pic: Picture = { data: new Uint8ClampedArray(), width: 0, height: 0 };
  const ctx = {
    fillStyle: "",
    fillRect(x: number, y: number, w: number, h: number) {
      if (!pic.data.length) Object.assign(pic, { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
      for (let r = y; r < y + h; r++) pic.data.fill(this.fillStyle === "#fff" ? 255 : 0, (r * pic.width + x) * 4, (r * pic.width + x + w) * 4);
    },
  };
  drawQr({ getContext: () => ctx } as unknown as HTMLCanvasElement, text);
  return pic;
}

/** The same picture with its pixels moved. */
function move({ data, width, height }: Picture, from: (x: number, y: number) => [number, number]): Picture {
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [fx, fy] = from(x, y);
      out.set(data.subarray((fy * width + fx) * 4, (fy * width + fx + 1) * 4), (y * width + x) * 4);
    }
  return { data: out, width, height };
}

function read(pic: Picture): string | null {
  const ctx = { canvas: {}, drawImage: () => undefined, getImageData: () => pic };
  return readFrame(ctx as unknown as CanvasRenderingContext2D, {} as CanvasImageSource, pic.width, pic.height, pic.width);
}

// Photos taken with a front camera can be mirrored.
test.each([1, 5])("reads a code with %i addresses, mirrored or not", (addresses) => {
  const link = toLink(
    encode({
      type: "offer",
      id: "k3x9ab",
      name: "Kitchen tablet",
      ufrag: "aB3d",
      pwd: "Zk1+9sQwErTyUiOpAsDfGhJk",
      fingerprint: Array.from({ length: 32 }, (_, i) => ((i * 73 + 11) % 256).toString(16).padStart(2, "0").toUpperCase()).join(":"),
      candidates: Array.from({ length: addresses }, (_, i) => ({ address: `a0df60c${i}-4e17-4dc1-bf37-8149e169e625.local`, port: 50000 + i })),
    })
  );
  const pic = draw(link);
  const end = pic.width - 1;
  expect(read(pic)).toBe(link);
  expect(read(move(pic, (x, y) => [end - x, y]))).toBe(link); // left to right
  expect(read(move(pic, (x, y) => [x, end - y]))).toBe(link); // upside down
  expect(read(move(pic, (x, y) => [y, end - x]))).toBe(link); // turned
  expect(read(move(pic, (x, y) => [y, x]))).toBe(link); // turned and mirrored
});
