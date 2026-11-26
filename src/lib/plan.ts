// 批量运行的排序，纯函数方便测试
export type Dep = { from: string; to: string };

/** 按连线排出先后；环里的节点（正常不会有）排在最后 */
export function order(ids: string[], edges: Dep[]): string[] {
  const set = new Set(ids), out: string[] = [], state = new Map<string, number>();
  const visit = (id: string) => {
    if (state.has(id)) return;
    state.set(id, 1);
    edges.filter((e) => e.to === id && set.has(e.from)).forEach((e) => visit(e.from));
    out.push(id);
  };
  ids.forEach(visit);
  return out;
}
export function upstream(id: string, edges: Dep[]): string[] {
  const seen = new Set<string>(), q = [id];
  while (q.length) {
    const c = q.pop()!;
    if (seen.has(c)) continue;
    seen.add(c);
    edges.filter((e) => e.to === c).forEach((e) => q.push(e.from));
  }
  return [...seen];
}
/** 需要更新的节点，以及受它们影响的全部下游（限定在 ids 内） */
export function affected(ids: string[], edges: Dep[], needs: (id: string) => boolean): string[] {
  const hit = new Set<string>(), all = order(ids, edges);
  for (const id of all) if (needs(id) || edges.some((e) => e.to === id && hit.has(e.from))) hit.add(id);
  return all.filter((id) => hit.has(id));
}
