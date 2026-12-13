export function checkOrder(nodes, edges) {
  const out = [], st = Object.fromEntries(nodes.map(n => [n.id, n.status]));
  const adj = {}; nodes.forEach(n => adj[n.id] = []); edges.forEach(e => adj[e.from]?.push(e.to));
  const color = {}, cyc = new Set();
  const dfs = (v, path) => { color[v] = 1; for (const w of adj[v] || []) {
    if (color[w] === 1) path.slice(path.indexOf(w)).forEach(x => cyc.add(x));
    else if (!color[w]) dfs(w, [...path, w]); } color[v] = 2; };
  nodes.forEach(n => { if (!color[n.id]) dfs(n.id, [n.id]); });
  if (cyc.size) out.push({ code: "cycle", ids: [...cyc] });
  const late = edges.filter(e => st[e.from] !== "done" && st[e.to] === "done").map(e => e.to);
  if (late.length) out.push({ code: "done_after_pending", ids: late });
  const linked = new Set(edges.flatMap(e => [e.from, e.to]));
  const orph = nodes.filter(n => !linked.has(n.id)).map(n => n.id);
  if (orph.length) out.push({ code: "orphan", ids: orph });
  return out;
}
