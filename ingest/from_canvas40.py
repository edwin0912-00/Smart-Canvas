import json, re, sys
h = open(sys.argv[1], encoding="utf-8").read()
d = json.loads(re.search(r"const D = (\{.*?\});\n", h, re.S).group(1))
nodes = [{k: n.get(k) for k in ("id", "type", "title", "sub", "path", "status")} | {"x": None, "y": None} for n in d["nodes"]]
edges = [{"from": e["a"], "to": e["b"], "why": ""} for e in d["edges"]]
json.dump({"nodes": nodes, "edges": edges}, open(sys.argv[2], "w"), ensure_ascii=False, indent=1)
print(len(nodes), len(edges))
