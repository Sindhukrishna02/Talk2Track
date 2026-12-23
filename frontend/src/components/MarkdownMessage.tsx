"use client";

import { Fragment, ReactNode } from "react";

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key++}
          className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-xs text-blue-200"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key++} className="font-semibold text-white">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={key++} className="italic text-gray-200">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes.length > 0 ? nodes : [text];
}

export default function MarkdownMessage({ content }: { content: string }) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const elements: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    if (line.trim().startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      elements.push(
        <pre
          key={blockKey++}
          className="my-2 overflow-x-auto rounded-lg border border-white/10 bg-[#070b16] p-3 font-mono text-xs text-gray-200"
        >
          <code>{codeLines.join("\n")}</code>
        </pre>
      );
      continue;
    }

    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      const cls =
        level === 1
          ? "mt-3 mb-1.5 text-base font-bold text-white"
          : level === 2
          ? "mt-3 mb-1 text-sm font-bold text-blue-300"
          : "mt-2.5 mb-1 text-sm font-semibold text-indigo-200";
      elements.push(
        <h3 key={blockKey++} className={cls}>
          {renderInline(text)}
        </h3>
      );
      i += 1;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
        i += 1;
      }
      elements.push(
        <ul key={blockKey++} className="my-1.5 list-disc space-y-1 pl-5 text-sm leading-6 text-gray-200">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item)}</li>
          ))}
        </ul>
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      elements.push(
        <ol key={blockKey++} className="my-1.5 list-decimal space-y-1 pl-5 text-sm leading-6 text-gray-200">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item)}</li>
          ))}
        </ol>
      );
      continue;
    }

    if (line.trim().startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      elements.push(
        <blockquote
          key={blockKey++}
          className="my-2 border-l-2 border-blue-400/60 pl-3 text-xs italic leading-5 text-gray-300"
        >
          {quoteLines.map((q, idx) => (
            <Fragment key={idx}>
              {renderInline(q)}
              {idx < quoteLines.length - 1 && <br />}
            </Fragment>
          ))}
        </blockquote>
      );
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith("```") &&
      !/^(#{1,3})\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !lines[i].trim().startsWith(">")
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    elements.push(
      <p key={blockKey++} className="my-1.5 text-sm leading-6 text-gray-200">
        {paraLines.map((pLine, idx) => (
          <Fragment key={idx}>
            {renderInline(pLine)}
            {idx < paraLines.length - 1 && <br />}
          </Fragment>
        ))}
      </p>
    );
  }

  return <div className="space-y-1">{elements}</div>;
}
