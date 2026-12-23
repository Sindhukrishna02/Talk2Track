export type WhiteboardTool =
  | "select"
  | "pen"
  | "eraser"
  | "rectangle"
  | "circle"
  | "line"
  | "arrow"
  | "text"
  | "sticky";

export type Point2D = { x: number; y: number };

export type WhiteboardStrokeElement = {
  id: string;
  kind: "pen" | "eraser";
  points: Point2D[];
  color: string;
  strokeWidth: number;
  authorId: string;
};

export type WhiteboardShapeElement = {
  id: string;
  kind: "rectangle" | "circle" | "line" | "arrow";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  strokeWidth: number;
  authorId: string;
};

export type WhiteboardTextElement = {
  id: string;
  kind: "text";
  x: number;
  y: number;
  text: string;
  color: string;
  fontSize: number;
  authorId: string;
};

export type WhiteboardStickyElement = {
  id: string;
  kind: "sticky";
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  fillColor: string;
  textColor: string;
  authorId: string;
};

export type WhiteboardElement =
  | WhiteboardStrokeElement
  | WhiteboardShapeElement
  | WhiteboardTextElement
  | WhiteboardStickyElement;

export const WHITEBOARD_WIDTH = 1600;
export const WHITEBOARD_HEIGHT = 960;

export function extractWhiteboardText(elements: WhiteboardElement[]): string {
  const lines: string[] = [];
  for (const el of elements) {
    if (el.kind === "sticky" && el.text.trim()) {
      lines.push(`[Sticky Note] ${el.text.trim()}`);
    } else if (el.kind === "text" && el.text.trim()) {
      lines.push(`[Note] ${el.text.trim()}`);
    }
  }
  return lines.join("\n");
}

export function mergeWhiteboardElements(
  saved: WhiteboardElement[],
  live: WhiteboardElement[]
): WhiteboardElement[] {
  if (live.length === 0) return saved;
  if (saved.length === 0) return live;
  const byId = new Map<string, WhiteboardElement>();
  for (const item of saved) {
    byId.set(item.id, item);
  }
  for (const item of live) {
    byId.set(item.id, item);
  }
  return Array.from(byId.values());
}

function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number
) {
  const paragraphs = text.split("\n");
  let curY = y;
  for (const paragraph of paragraphs) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      curY += lineHeight;
      continue;
    }
    let line = words[0];
    for (let i = 1; i < words.length; i += 1) {
      const testLine = `${line} ${words[i]}`;
      if (ctx.measureText(testLine).width > maxWidth) {
        ctx.fillText(line, x, curY);
        line = words[i];
        curY += lineHeight;
      } else {
        line = testLine;
      }
    }
    ctx.fillText(line, x, curY);
    curY += lineHeight;
  }
}

export function drawWhiteboardElements(
  ctx: CanvasRenderingContext2D,
  elements: WhiteboardElement[],
  width = WHITEBOARD_WIDTH,
  height = WHITEBOARD_HEIGHT
) {
  ctx.save();
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  // Subtle architectural grid
  ctx.strokeStyle = "#f1f5f9";
  ctx.lineWidth = 1;
  for (let gx = 40; gx < width; gx += 40) {
    ctx.beginPath();
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, height);
    ctx.stroke();
  }
  for (let gy = 40; gy < height; gy += 40) {
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(width, gy);
    ctx.stroke();
  }

  for (const el of elements) {
    ctx.save();
    if (el.kind === "pen" || el.kind === "eraser") {
      if (el.points.length > 0) {
        ctx.strokeStyle = el.kind === "eraser" ? "#ffffff" : el.color;
        ctx.lineWidth = el.strokeWidth;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        ctx.moveTo(el.points[0].x, el.points[0].y);
        for (let i = 1; i < el.points.length; i += 1) {
          ctx.lineTo(el.points[i].x, el.points[i].y);
        }
        if (el.points.length === 1) {
          ctx.lineTo(el.points[0].x + 0.1, el.points[0].y + 0.1);
        }
        ctx.stroke();
      }
    } else if (el.kind === "rectangle") {
      ctx.strokeStyle = el.color;
      ctx.lineWidth = el.strokeWidth;
      ctx.strokeRect(
        Math.min(el.x1, el.x2),
        Math.min(el.y1, el.y2),
        Math.abs(el.x2 - el.x1),
        Math.abs(el.y2 - el.y1)
      );
    } else if (el.kind === "circle") {
      ctx.strokeStyle = el.color;
      ctx.lineWidth = el.strokeWidth;
      const cx = (el.x1 + el.x2) / 2;
      const cy = (el.y1 + el.y2) / 2;
      const rx = Math.max(2, Math.abs(el.x2 - el.x1) / 2);
      const ry = Math.max(2, Math.abs(el.y2 - el.y1) / 2);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (el.kind === "line" || el.kind === "arrow") {
      ctx.strokeStyle = el.color;
      ctx.fillStyle = el.color;
      ctx.lineWidth = el.strokeWidth;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(el.x1, el.y1);
      ctx.lineTo(el.x2, el.y2);
      ctx.stroke();

      if (el.kind === "arrow") {
        const angle = Math.atan2(el.y2 - el.y1, el.x2 - el.x1);
        const headLen = Math.max(12, el.strokeWidth * 3.2);
        ctx.beginPath();
        ctx.moveTo(el.x2, el.y2);
        ctx.lineTo(
          el.x2 - headLen * Math.cos(angle - Math.PI / 6),
          el.y2 - headLen * Math.sin(angle - Math.PI / 6)
        );
        ctx.lineTo(
          el.x2 - headLen * Math.cos(angle + Math.PI / 6),
          el.y2 - headLen * Math.sin(angle + Math.PI / 6)
        );
        ctx.closePath();
        ctx.fill();
      }
    } else if (el.kind === "sticky") {
      ctx.fillStyle = el.fillColor;
      ctx.shadowColor = "rgba(15, 23, 42, 0.16)";
      ctx.shadowBlur = 12;
      ctx.shadowOffsetY = 4;
      ctx.fillRect(el.x, el.y, el.width, el.height);
      ctx.shadowColor = "transparent";
      ctx.strokeStyle = "rgba(15, 23, 42, 0.15)";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(el.x, el.y, el.width, el.height);

      ctx.fillStyle = el.textColor;
      ctx.font = "600 18px sans-serif";
      drawWrappedText(
        ctx,
        el.text || "Sticky Note",
        el.x + 14,
        el.y + 30,
        el.width - 28,
        24
      );
    } else if (el.kind === "text") {
      ctx.fillStyle = el.color;
      ctx.font = `600 ${el.fontSize}px sans-serif`;
      drawWrappedText(ctx, el.text, el.x, el.y, 480, el.fontSize * 1.3);
    }
    ctx.restore();
  }
  ctx.restore();
}

export function buildPdfBytesFromJpegDataUrl(
  jpegDataUrl: string,
  imgWidth: number,
  imgHeight: number
): Uint8Array {
  const base64 = jpegDataUrl.split(",")[1] || "";
  const binary = atob(base64);
  const imgBytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    imgBytes[i] = binary.charCodeAt(i);
  }

  // Fit inside A4 landscape (842 x 595 pt) with 24pt margin
  const pageW = 842;
  const pageH = 595;
  const maxW = pageW - 48;
  const maxH = pageH - 48;
  const scale = Math.min(maxW / imgWidth, maxH / imgHeight);
  const drawW = (imgWidth * scale).toFixed(2);
  const drawH = (imgHeight * scale).toFixed(2);
  const offsetX = ((pageW - imgWidth * scale) / 2).toFixed(2);
  const offsetY = ((pageH - imgHeight * scale) / 2).toFixed(2);

  const enc = new TextEncoder();
  const contentStream = `q\n${drawW} 0 0 ${drawH} ${offsetX} ${offsetY} cm\n/Im0 Do\nQ\n`;
  const contentBytes = enc.encode(contentStream);

  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let byteLength = 0;

  const pushStr = (s: string) => {
    const b = enc.encode(s);
    chunks.push(b);
    byteLength += b.length;
  };
  const pushBytes = (b: Uint8Array) => {
    chunks.push(b);
    byteLength += b.length;
  };

  pushStr("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

  const startObj = (id: number) => {
    offsets[id] = byteLength;
    pushStr(`${id} 0 obj\n`);
  };

  startObj(1);
  pushStr("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  startObj(2);
  pushStr("<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");

  startObj(3);
  pushStr(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] ` +
      `/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`
  );

  startObj(4);
  pushStr(
    `<< /Type /XObject /Subtype /Image /Width ${imgWidth} /Height ${imgHeight} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${imgBytes.length} >>\nstream\n`
  );
  pushBytes(imgBytes);
  pushStr("\nendstream\nendobj\n");

  startObj(5);
  pushStr(`<< /Length ${contentBytes.length} >>\nstream\n`);
  pushBytes(contentBytes);
  pushStr("endstream\nendobj\n");

  const xrefOffset = byteLength;
  pushStr("xref\n0 6\n0000000000 65535 f \n");
  for (let id = 1; id <= 5; id += 1) {
    pushStr(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  }
  pushStr(
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`
  );

  const out = new Uint8Array(byteLength);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}
