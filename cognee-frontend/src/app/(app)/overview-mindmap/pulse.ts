import type { Adjacency } from "./graphLayout";

/** Arrival time of nodes a pulse never reaches. The shaders treat it as "not yet". */
export const NEVER = 1e6;

/**
 * Shortest-latency spread of one pulse. Writes the absolute arrival time of every node into
 * `out[node * stride + slot]` and returns the time the last reached node lights up.
 */
export function propagatePulse(
  graph: Adjacency,
  origin: number,
  startTime: number,
  reach: number,
  out: Float32Array,
  stride = 1,
  slot = 0,
): number {
  const count = graph.offsets.length - 1;
  for (let i = 0; i < count; i += 1) out[i * stride + slot] = NEVER;
  if (origin < 0 || origin >= count) return startTime;

  const heapNode: number[] = [origin];
  const heapTime: number[] = [0];
  const settled = new Uint8Array(count);
  const best = new Float32Array(count).fill(Infinity);
  best[origin] = 0;
  let last = 0;

  const push = (node: number, time: number) => {
    let i = heapNode.length;
    heapNode.push(node);
    heapTime.push(time);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heapTime[parent] <= time) break;
      heapNode[i] = heapNode[parent];
      heapTime[i] = heapTime[parent];
      i = parent;
    }
    heapNode[i] = node;
    heapTime[i] = time;
  };

  const removeTop = () => {
    const node = heapNode.pop() as number;
    const time = heapTime.pop() as number;
    const size = heapNode.length;
    if (size === 0) return;
    let i = 0;
    for (;;) {
      let child = i * 2 + 1;
      if (child >= size) break;
      if (child + 1 < size && heapTime[child + 1] < heapTime[child]) child += 1;
      if (heapTime[child] >= time) break;
      heapNode[i] = heapNode[child];
      heapTime[i] = heapTime[child];
      i = child;
    }
    heapNode[i] = node;
    heapTime[i] = time;
  };

  while (heapNode.length > 0) {
    const node = heapNode[0];
    const time = heapTime[0];
    removeTop();
    if (settled[node]) continue;
    settled[node] = 1;
    out[node * stride + slot] = startTime + time;
    last = time;
    for (let k = graph.offsets[node]; k < graph.offsets[node + 1]; k += 1) {
      const next = graph.neighbors[k];
      const arrival = time + graph.latency[k];
      if (settled[next] || arrival > reach || arrival >= best[next]) continue;
      best[next] = arrival;
      push(next, arrival);
    }
  }
  return startTime + last;
}
