// 中文换行：优先在标点处断，词语不拆成两半，不留单个字
import { Children, isValidElement, type ComponentProps, type ReactNode } from "react";
import { cn } from "@/lib/utils";

const seg = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter("zh", { granularity: "word" }) : null;
/** 把一句切成不该拆开的小块；单字并到前一块 */
export function words(s: string): string[] {
  const out: string[] = [];
  for (const x of seg ? [...seg.segment(s)].map((i) => i.segment) : [s]) {
    const solo = [...x].length === 1 && x !== " ", last = out[out.length - 1];
    if (last !== undefined && last !== " " && (solo || ([...last].length === 1 && x !== " ")) && [...last].length < 6) out[out.length - 1] = last + x;
    else out.push(x);
  }
  return out;
}
export const clauses = (s: string) => s.split(/(?<=[，。；！？])/).filter(Boolean);

export function zh(children: ReactNode): ReactNode {
  const parts: ReactNode[] = [];
  Children.forEach(children, (c) => {
    if (typeof c === "number") c = String(c);
    if (c === null || c === undefined || typeof c === "boolean") return;
    const last = parts[parts.length - 1];
    if (typeof c === "string" && typeof last === "string") parts[parts.length - 1] = last + c;
    else parts.push(c);
  });
  let k = 0;
  return parts.map((c) => {
    if (typeof c !== "string") return isValidElement(c) ? <span key={k++}>{c}</span> : c;
    if (c.length < 8) return c;
    return clauses(c).map((s) => (
      <span key={k++} className="inline-block max-w-full">{[...s].length < 9 ? s : words(s).map((w, i) => (w === " " ? " " : <span key={i} className="whitespace-nowrap">{w}</span>))}</span>
    ));
  });
}
export function Zh({ className, children, ...props }: ComponentProps<"p">) {
  return <p className={cn("text-pretty", className)} {...props}>{zh(children)}</p>;
}
