/**
 * Deterministic Squarified Treemap layout (Bruls, Huizing, van Wijk, 2000)
 * for visualizing MeshHQ repository file locks, AST symbol claims, and contention zones.
 */

export interface TreemapItem<T> {
  id: string;
  weight: number;
  data: T;
}

export interface TreemapRect<T> {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  data: T;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface WeightedNode<T> {
  item: TreemapItem<T>;
  area: number;
}

function worstAspectRatio<T>(row: WeightedNode<T>[], sideLength: number): number {
  if (row.length === 0 || sideLength <= 0) return Infinity;
  let sum = 0;
  let max = 0;
  let min = Infinity;
  for (const node of row) {
    sum += node.area;
    if (node.area > max) max = node.area;
    if (node.area < min) min = node.area;
  }
  if (sum <= 0 || min <= 0) return Infinity;
  const s2 = sideLength * sideLength;
  const sum2 = sum * sum;
  return Math.max((s2 * max) / sum2, sum2 / (s2 * min));
}

export function layoutSquarifiedTreemap<T>(
  items: TreemapItem<T>[],
  width: number,
  height: number,
): TreemapRect<T>[] {
  if (items.length === 0 || width <= 0 || height <= 0) return [];

  const sanitized = items
    .map((item) => ({ item, weight: Math.max(1, item.weight) }))
    .sort((a, b) => b.weight - a.weight);

  const totalWeight = sanitized.reduce((acc, n) => acc + n.weight, 0);
  const totalArea = width * height;

  const remaining: WeightedNode<T>[] = sanitized.map((n) => ({
    item: n.item,
    area: (n.weight / totalWeight) * totalArea,
  }));

  const results: TreemapRect<T>[] = [];
  const box: Box = { x: 0, y: 0, w: width, h: height };
  let row: WeightedNode<T>[] = [];

  const flushRow = (currentRow: WeightedNode<T>[]) => {
    if (currentRow.length === 0) return;
    const rowArea = currentRow.reduce((acc, n) => acc + n.area, 0);
    const horizontal = box.w >= box.h;

    if (horizontal) {
      const stripW = box.h > 0 ? rowArea / box.h : 0;
      let cursorY = box.y;
      for (const node of currentRow) {
        const cellH = stripW > 0 ? node.area / stripW : 0;
        results.push({
          id: node.item.id,
          x: box.x,
          y: cursorY,
          w: Math.max(0, stripW),
          h: Math.max(0, cellH),
          data: node.item.data,
        });
        cursorY += cellH;
      }
      box.x += stripW;
      box.w = Math.max(0, box.w - stripW);
    } else {
      const stripH = box.w > 0 ? rowArea / box.w : 0;
      let cursorX = box.x;
      for (const node of currentRow) {
        const cellW = stripH > 0 ? node.area / stripH : 0;
        results.push({
          id: node.item.id,
          x: cursorX,
          y: box.y,
          w: Math.max(0, cellW),
          h: Math.max(0, stripH),
          data: node.item.data,
        });
        cursorX += cellW;
      }
      box.y += stripH;
      box.h = Math.max(0, box.h - stripH);
    }
  };

  for (const next of remaining) {
    const shortSide = Math.min(box.w, box.h);
    if (row.length === 0) {
      row.push(next);
      continue;
    }
    const currentWorst = worstAspectRatio(row, shortSide);
    const nextWorst = worstAspectRatio([...row, next], shortSide);
    if (nextWorst <= currentWorst) {
      row.push(next);
    } else {
      flushRow(row);
      row = [next];
    }
  }
  flushRow(row);

  return results;
}
