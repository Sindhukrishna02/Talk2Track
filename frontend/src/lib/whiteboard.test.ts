import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPdfBytesFromJpegDataUrl,
  extractWhiteboardText,
  mergeWhiteboardElements,
  WhiteboardElement,
} from "./whiteboard";

test("extractWhiteboardText collects sticky notes and text boxes in order", () => {
  const elements: WhiteboardElement[] = [
    {
      id: "stroke-1",
      kind: "pen",
      points: [{ x: 10, y: 10 }, { x: 20, y: 20 }],
      color: "#000000",
      strokeWidth: 4,
      authorId: "u1",
    },
    {
      id: "sticky-1",
      kind: "sticky",
      x: 50,
      y: 60,
      width: 200,
      height: 150,
      text: "Decision: Launch on Friday",
      fillColor: "#fef08a",
      textColor: "#713f12",
      authorId: "u1",
    },
    {
      id: "text-1",
      kind: "text",
      x: 100,
      y: 250,
      text: "Action: Priya to verify CORS",
      color: "#0f172a",
      fontSize: 20,
      authorId: "u2",
    },
  ];

  const text = extractWhiteboardText(elements);
  assert.equal(
    text,
    "[Sticky Note] Decision: Launch on Friday\n[Note] Action: Priya to verify CORS"
  );
});

test("buildPdfBytesFromJpegDataUrl outputs valid PDF 1.4 binary framing", () => {
  const fakeJpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2w==";
  const pdf = buildPdfBytesFromJpegDataUrl(fakeJpeg, 1600, 960);
  const decoded = new TextDecoder("latin1").decode(pdf);

  assert.ok(decoded.startsWith("%PDF-1.4\n"));
  assert.ok(decoded.includes("/Subtype /Image /Width 1600 /Height 960"));
  assert.ok(decoded.includes("/Filter /DCTDecode"));
  assert.ok(decoded.includes("xref\n"));
  assert.ok(decoded.endsWith("%%EOF"));
});

test("mergeWhiteboardElements preserves live strokes while hydrating saved boards and empty states", () => {
  const saved: WhiteboardElement = {
    id: "saved-1",
    kind: "sticky",
    x: 10,
    y: 10,
    width: 200,
    height: 150,
    text: "Saved note",
    fillColor: "#fef08a",
    textColor: "#713f12",
    authorId: "u1",
  };
  const live: WhiteboardElement = {
    id: "live-1",
    kind: "pen",
    points: [{ x: 1, y: 1 }],
    color: "#000000",
    strokeWidth: 4,
    authorId: "u2",
  };

  assert.deepEqual(mergeWhiteboardElements([], []), []);
  assert.deepEqual(mergeWhiteboardElements([saved], []), [saved]);
  assert.deepEqual(mergeWhiteboardElements([], [live]), [live]);
  assert.deepEqual(mergeWhiteboardElements([saved], [live]), [saved, live]);
});
