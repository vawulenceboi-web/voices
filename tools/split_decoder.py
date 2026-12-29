"""Split Chatterbox's conditional_decoder.onnx into head / step / tail graphs.

The published export unrolls the 10 diffusion steps into ~24k nodes, which takes
minutes to load in a browser. The steps share weights and differ only in small
timestep constants, so one step graph can be run 10 times instead.

The graphs written here hold no model weights: they still point into the original
conditional_decoder.onnx_data file.

Usage: python split_decoder.py conditional_decoder.onnx OUT_DIR [--seed]
(--seed fixes the noise so outputs can be compared with the original.)
"""
import json
import os
import sys
from collections import defaultdict

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

src, out_dir = sys.argv[1:3]
model = onnx.load(src, load_external_data=False)
graph = model.graph
nodes = list(graph.node)
inits = {i.name: i for i in graph.initializer}
if "--seed" in sys.argv:
    for n in nodes:
        if n.op_type.startswith("RandomNormal"):
            n.attribute.append(helper.make_attribute("seed", 7.0))


def reads(node):
    """Every name a node reads, including names captured by subgraphs (If)."""
    names = [x for x in node.input if x]
    for a in node.attribute:
        if a.type == onnx.AttributeProto.GRAPH:
            local = {o for n in a.g.node for o in n.output} | {i.name for i in a.g.initializer}
            for n in a.g.node:
                names += [x for x in reads(n) if x not in local]
            names += [o.name for o in a.g.output if o.name not in local]
    return names


producer = {o: i for i, n in enumerate(nodes) for o in n.output if o}
users = defaultdict(list)
for i, n in enumerate(nodes):
    for x in reads(n):
        users[x].append(i)


def ancestors(targets, stop=()):
    seen, stack = set(), [t for t in targets if t not in stop]
    while stack:
        i = producer.get(stack.pop())
        if i is None or i in seen:
            continue
        seen.add(i)
        stack += [x for x in reads(nodes[i]) if x not in stop]
    return seen


def descendants(name):
    seen, stack = set(), list(users[name])
    while stack:
        i = stack.pop()
        if i in seen:
            continue
        seen.add(i)
        for o in nodes[i].output:
            stack += users[o]
    return seen


# x[k+1] = x[k] + dt[k] * velocity: follow each final projection to its Euler update.
finals = [i for i, n in enumerate(nodes) if n.op_type == "Conv" and "/final_proj" in n.name]
adds = []
for f in finals:
    name = nodes[f].output[0]
    while True:
        nxt = next(i for i in users[name] if nodes[i].op_type in ("Slice", "Mul", "Sub", "Add"))
        name = nodes[nxt].output[0]
        if nodes[nxt].op_type == "Add":
            adds.append(nxt)
            break
states = [next(x for x in nodes[adds[0]].input if nodes[producer[x]].op_type != "Mul" or "Mul_5" in x)]
states += [nodes[a].output[0] for a in adds]
steps = len(adds)
if "--seed" in sys.argv:
    debug = onnx.ModelProto()
    debug.CopyFrom(model)
    debug.graph.output.append(helper.make_tensor_value_info(states[1], TensorProto.FLOAT, None))
    onnx.save(debug, f"{out_dir}/full_seeded.onnx")
for k in range(steps):
    assert states[k] in nodes[adds[k]].input, f"step {k} does not continue the previous state"
print("steps", steps, "initial state", states[0])

# Use the second step as the template: the first also computes masks shared by all.
T = 1
body = ancestors([states[T + 1]], stop={states[T]}) & descendants(states[T])
crossing = {x for i in body for x in reads(nodes[i]) if x not in inits and producer.get(x) not in body} - {states[T]}

# Walk the template and every other step together; record constants that differ.
varying = {}
aliases = []
for k in range(steps):
    pairs, stack = {}, [(states[T + 1], states[k + 1])]
    while stack:
        a, b = stack.pop()
        if a in pairs:
            assert pairs[a] == b, (k, a, b, pairs[a])
            continue
        pairs[a] = b
        if a == states[T]:
            assert b == states[k], (k, a, b)
            continue
        if a in inits:
            assert b in inits, (k, a, b)
            if a != b:
                varying.setdefault(a, {})[k] = b
            continue
        if a == b:
            continue  # the same shared tensor
        # Otherwise keep walking: steps hold duplicate copies of some shared masks,
        # and this proves the copies are computed identically.
        na, nb = nodes[producer[a]], nodes[producer[b]]
        if k == 0 and na.op_type != nb.op_type:
            aliases.append((a, b))  # the export's first step zero-fills half its input
            continue
        assert na.op_type == nb.op_type and len(na.input) == len(nb.input), (k, na.name, nb.name)
        if na.op_type == "Shape":
            continue  # buffers have the same shape in every step
        # ScatterND's data input is a scratch buffer that every step overwrites in
        # full, so it legitimately chains back to the previous step's buffer.
        first = 1 if na.op_type == "ScatterND" else 0
        stack += list(zip(na.input[first:], nb.input[first:]))
        if na.op_type == "If":
            stack += list(zip(reads(na), reads(nb)))
for a, b in aliases:
    print("  step 0 uses", b, "in place of", a)
print("step nodes", len(body), "shared inputs", len(crossing), "varying constants", len(varying))

shape_info = {v.name: v for v in list(graph.value_info) + list(graph.input) + list(graph.output)}


def value(name):
    if name in shape_info and shape_info[name].type.tensor_type.elem_type:
        return helper.make_tensor_value_info(name, shape_info[name].type.tensor_type.elem_type, None)
    raise KeyError(name)


def save(name, idx, inputs, outputs, extra_nodes=(), extra_inits=(), extra_inputs=(), skip=()):
    chosen = [nodes[i] for i in sorted(idx)]
    used = {x for n in chosen for x in reads(n)}
    g = helper.make_graph(
        list(extra_nodes) + chosen, name,
        [value(x) for x in inputs] + list(extra_inputs), [value(x) for x in outputs],
        [inits[x] for x in sorted(used) if x in inits and x not in skip] + list(extra_inits))
    m = helper.make_model(g, opset_imports=model.opset_import, ir_version=model.ir_version)
    # Repack: keep only the byte ranges this graph needs, and point it at them.
    ranges, moved = [], []
    ext = [i for i in m.graph.initializer if i.data_location == TensorProto.EXTERNAL]
    info = lambda i: {e.key: e.value for e in i.external_data}
    for i in sorted(ext, key=lambda i: int(info(i).get("offset", 0))):
        off, length = int(info(i).get("offset", 0)), int(info(i)["length"])
        if ranges and off <= ranges[-1][0] + ranges[-1][1] + 65536:
            ranges[-1][1] = max(ranges[-1][1], off + length - ranges[-1][0])
        else:
            ranges.append([off, length])
        base = sum(r[1] for r in ranges[:-1])
        moved.append((i, base + off - ranges[-1][0], length))
    for i, off, length in moved:
        del i.external_data[:]
        for k, v in (("location", f"{name}.data"), ("offset", off), ("length", length)):
            i.external_data.add(key=k, value=str(v))
    onnx.save(m, f"{out_dir}/decoder_{name}.onnx")
    if "--seed" in sys.argv:
        with open(src + "_data", "rb") as f, open(f"{out_dir}/{name}.data", "wb") as o:
            for off, length in ranges:
                f.seek(off)
                o.write(f.read(length))
    print(name, "nodes", len(chosen), "ranges", len(ranges), "weights MB", round(sum(r[1] for r in ranges) / 1e6, 1))
    return ranges


if any(x not in shape_info for x in crossing | set(states)):
    # Types only: element types are what session creation needs at the cut points.
    inferred = onnx.shape_inference.infer_shapes(model)
    for v in inferred.graph.value_info:
        shape_info.setdefault(v.name, v)

crossing = sorted(crossing)
last = states[steps]
out_name = graph.output[0].name
tail = ancestors([out_name], stop={last}) & descendants(last)
tail_in = sorted({x for i in tail for x in reads(nodes[i]) if x not in inits and producer.get(x) not in tail} - {last})
graph_inputs = {i.name for i in graph.input}
passthrough = [x for x in tail_in if x in graph_inputs]
head_out = [states[0]] + sorted((set(crossing) | set(tail_in)) - graph_inputs)
head = ancestors(head_out)

extra_nodes, extra_inits = [], []
for a, others in sorted(varying.items()):
    parts = [numpy_helper.to_array(inits[others.get(k, a)], base_dir=os.path.dirname(src)) for k in range(steps)]
    extra_inits.append(numpy_helper.from_array(np.stack(parts), a + "__all"))
    extra_nodes.append(helper.make_node("Gather", [a + "__all", "step"], [a], axis=0))
step_input = helper.make_tensor_value_info("step", TensorProto.INT64, [])

ranges = {
    "head": save("head", head, [i.name for i in graph.input], head_out),
    "step": save("step", body, [states[T]] + crossing, [states[T + 1]], extra_nodes, extra_inits, [step_input], skip=set(varying)),
    "tail": save("tail", tail, [last] + tail_in, [out_name]),
}
json.dump({
    "steps": steps, "initial": states[0], "stepIn": states[T], "stepOut": states[T + 1], "stepShared": crossing,
    "tailIn": last, "tailShared": tail_in, "output": out_name,
    "ranges": ranges,
}, open(f"{out_dir}/decoder.json", "w"))
