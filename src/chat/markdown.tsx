// 够用的 Markdown：标题、列表、代码块、表格、粗体、行内代码。只生成 React 元素，不插 HTML。
import { Fragment, type ReactNode } from "react";

function inline(s: string, k = 0): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    const t = m[0];
    out.push(t.startsWith("**") ? <strong key={k++}>{t.slice(2, -2)}</strong> : <code key={k++} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">{t.slice(1, -1)}</code>);
    last = m.index + t.length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r/g, "").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0, key = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.trim().startsWith("```")) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) code.push(lines[i++]);
      i++;
      blocks.push(<pre key={key++} className="select-text overflow-x-auto whitespace-pre-wrap rounded-lg bg-muted p-2 font-mono text-xs">{code.join("\n")}</pre>);
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(l);
    if (h) { blocks.push(<div key={key++} className="pt-1 font-semibold">{inline(h[2])}</div>); i++; continue; }
    if (/^\s*\|.*\|\s*$/.test(l)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        if (!/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) rows.push(lines[i].trim().slice(1, -1).split("|").map((c) => c.trim()));
        i++;
      }
      blocks.push(
        <div key={key++} className="overflow-x-auto"><table className="w-full border-collapse text-xs">
          <tbody>{rows.map((r, ri) => <tr key={ri} className={ri === 0 ? "font-medium" : ""}>{r.map((c, ci) => <td key={ci} className="border px-1.5 py-1 align-top">{inline(c)}</td>)}</tr>)}</tbody>
        </table></div>,
      );
      continue;
    }
    if (/^\s*([-*•]|\d+[.、)])\s+/.test(l)) {
      const items: { n: string | null; t: string }[] = [];
      while (i < lines.length && /^\s*([-*•]|\d+[.、)])\s+/.test(lines[i])) {
        const m = /^\s*([-*•]|(\d+)[.、)])\s+(.*)$/.exec(lines[i])!;
        items.push({ n: m[2] ?? null, t: m[3] });
        i++;
      }
      blocks.push(<ul key={key++} className="space-y-0.5">{items.map((x, j) => <li key={j} className="flex gap-1.5"><span className="shrink-0 text-muted-foreground tabular-nums">{x.n ? `${x.n}.` : "•"}</span><span className="min-w-0">{inline(x.t)}</span></li>)}</ul>);
      continue;
    }
    if (!l.trim()) { i++; continue; }
    // 第一行一定收进来，保证往前走：流式时半截的表格行之类也不会卡死
    const para: string[] = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*([-*•]|\d+[.、)])\s+|\s*\|.*\|\s*$)/.test(lines[i])) para.push(lines[i++]);
    blocks.push(<p key={key++}>{para.map((p, j) => <Fragment key={j}>{j > 0 && <br />}{inline(p)}</Fragment>)}</p>);
  }
  return <div className="space-y-1.5 break-words">{blocks}</div>;
}
