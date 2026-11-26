(function (root, factory) {
  const model = factory();
  if (typeof module === 'object' && module.exports) module.exports = model;
  else root.ExperimentCanvas = model;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const minimumZoom = 0.5, maximumZoom = 6;
  const clamp = (value, lower, upper) => Math.min(upper, Math.max(lower, value));
  const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;

  // Ranks come from the directed relationships supplied by the workflow model.
  // They arrange the explanation; they do not establish runtime order.
  function layout(graph) {
    const nodes = graph.nodes || [], ids = new Set(nodes.map(node => node.id));
    const edges = (graph.edges || []).filter(edge => ids.has(edge.from) && ids.has(edge.to) && edge.from !== edge.to);
    const indegrees = new Map(nodes.map(node => [node.id, 0]));
    const outgoing = new Map(nodes.map(node => [node.id, []]));
    const ranks = new Map(nodes.map(node => [node.id, 0]));
    for (const edge of edges) {
      outgoing.get(edge.from).push(edge.to);
      indegrees.set(edge.to, indegrees.get(edge.to) + 1);
    }
    const queue = nodes.filter(node => indegrees.get(node.id) === 0).map(node => node.id), visited = new Set();
    while (queue.length) {
      const id = queue.shift();
      if (visited.has(id)) continue;
      visited.add(id);
      for (const target of outgoing.get(id)) {
        ranks.set(target, Math.max(ranks.get(target), ranks.get(id) + 1));
        indegrees.set(target, indegrees.get(target) - 1);
        if (indegrees.get(target) === 0) queue.push(target);
      }
    }
    // Recursive/cyclic relationships still get bounded, distinct locations.
    let fallbackRank = Math.max(0, ...ranks.values());
    for (const node of nodes) if (!visited.has(node.id)) ranks.set(node.id, ++fallbackRank);
    const columns = new Map();
    for (const node of nodes) {
      const rank = ranks.get(node.id);
      if (!columns.has(rank)) columns.set(rank, []);
      columns.get(rank).push(node);
    }
    const positions = {}, nodeWidth = 250, nodeHeight = 106;
    const maximumRank = Math.max(0, ...ranks.values()), wrapped = maximumRank >= 5, gap = wrapped ? 100 : 150;
    const top = wrapped ? 60 : 86 + Math.min(edges.length, 24) * 5;
    const bandSizes = new Map(), bandTops = new Map();
    for (const [rank, column] of columns) {
      const band = wrapped ? Math.floor(rank / 3) : 0;
      bandSizes.set(band, Math.max(bandSizes.get(band) || 1, column.length));
    }
    let nextTop = top;
    for (let band = 0; band <= Math.floor(maximumRank / 3); band++) {
      bandTops.set(band,nextTop);
      nextTop += (bandSizes.get(band) || 1) * 166 + 80;
    }
    let maximumRows = 1;
    for (const [rank, column] of columns) {
      // Keep operations in the upper lane and result folders underneath.
      column.sort((a, b) => Number(a.kind === 'output') - Number(b.kind === 'output'));
      maximumRows = Math.max(maximumRows, column.length);
      const band = wrapped ? Math.floor(rank / 3) : 0;
      const columnIndex = wrapped ? (band % 2 ? 2 - rank % 3 : rank % 3) : rank;
      column.forEach((node, row) => { positions[node.id] = {x: 30 + columnIndex * (nodeWidth + gap), y: (wrapped ? bandTops.get(band) : top) + row * 166, rank, row, band}; });
    }
    return {positions, nodeWidth, nodeHeight, wrapped, width: wrapped ? 3 * nodeWidth + 2 * gap + 60 : Math.max(700, 60 + (maximumRank + 1) * (nodeWidth + gap) - gap), height: wrapped ? nextTop : Math.max(350, top + maximumRows * 166), edges};
  }

  function blocked(a, b, obstacles) {
    return obstacles.some(rect => a.x === b.x ?
      a.x > rect.left && a.x < rect.right && Math.max(a.y,b.y) > rect.top && Math.min(a.y,b.y) < rect.bottom :
      a.y > rect.top && a.y < rect.bottom && Math.max(a.x,b.x) > rect.left && Math.min(a.x,b.x) < rect.right);
  }

  // Small orthogonal grid router. Expanded node boxes keep wrapped and skip
  // connections outside every block, including result branches below a step.
  function gridRoute(start, end, arrangement) {
    const obstacles = Object.values(arrangement.positions).map(point=>({left:point.x-12,right:point.x+arrangement.nodeWidth+12,top:point.y-12,bottom:point.y+arrangement.nodeHeight+12}));
    const xs = new Set([0,arrangement.width,start.x,end.x]), ys = new Set([0,arrangement.height,start.y,end.y]);
    for (const point of Object.values(arrangement.positions)) {
      xs.add(point.x-24); xs.add(point.x+arrangement.nodeWidth+24);
      ys.add(point.y-24); ys.add(point.y+arrangement.nodeHeight+24);
    }
    const columns = [...xs].sort((a,b)=>a-b), rows = [...ys].sort((a,b)=>a-b);
    const key = (x,y)=>`${x},${y}`, startKey = key(start.x,start.y), endKey = key(end.x,end.y);
    const best = new Map([[startKey,0]]), previous = new Map(), open = [{...start,cost:0,score:Math.abs(end.x-start.x)+Math.abs(end.y-start.y)}];
    while (open.length) {
      let selected = 0;
      for (let index=1;index<open.length;index++) if (open[index].score < open[selected].score) selected=index;
      const current = open.splice(selected,1)[0], currentKey = key(current.x,current.y);
      if (current.cost !== best.get(currentKey)) continue;
      if (currentKey === endKey) {
        const points = [{x:current.x,y:current.y}];
        let cursor = currentKey;
        while (previous.has(cursor)) { const parent = previous.get(cursor); points.push(parent); cursor=key(parent.x,parent.y); }
        return points.reverse().filter((point,index,all)=>index === 0 || index === all.length-1 || !(all[index-1].x === point.x && point.x === all[index+1].x || all[index-1].y === point.y && point.y === all[index+1].y));
      }
      const column = columns.indexOf(current.x), row = rows.indexOf(current.y);
      const neighbours = [[columns[column-1],current.y],[columns[column+1],current.y],[current.x,rows[row-1]],[current.x,rows[row+1]]];
      for (const [x,y] of neighbours) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const next = {x,y};
        if (blocked(current,next,obstacles)) continue;
        const cost = current.cost+Math.abs(x-current.x)+Math.abs(y-current.y), nextKey = key(x,y);
        if (cost >= (best.get(nextKey) ?? Infinity)) continue;
        best.set(nextKey,cost); previous.set(nextKey,{x:current.x,y:current.y});
        open.push({x,y,cost,score:cost+Math.abs(end.x-x)+Math.abs(end.y-y)});
      }
    }
    return null;
  }

  function wrappedRoute(edge, arrangement) {
    const from = arrangement.positions[edge.from], to = arrangement.positions[edge.to], w = arrangement.nodeWidth, h = arrangement.nodeHeight;
    let first, start, end, last;
    if (from.band === to.band) {
      const forward = to.x > from.x;
      first = {x:from.x+(forward ? w : 0),y:from.y+h/2};
      start = {x:first.x+(forward ? 24 : -24),y:first.y};
      end = {x:to.x+(forward ? -24 : w+24),y:to.y+h/2};
      last = {x:to.x+(forward ? -7 : w+7),y:end.y};
    } else {
      const down = to.y > from.y;
      first = {x:from.x+w/2,y:from.y+(down ? h : 0)};
      start = {x:first.x,y:first.y+(down ? 24 : -24)};
      end = {x:to.x+w/2,y:to.y+(down ? -24 : h+24)};
      last = {x:end.x,y:to.y+(down ? -7 : h+7)};
    }
    const routed = gridRoute(start,end,arrangement);
    if (!routed) return null;
    const points = [first,...routed,last];
    let longest = {length:-1,a:first,b:start};
    for (let index=1;index<points.length;index++) {
      const a=points[index-1],b=points[index],length=Math.abs(a.x-b.x)+Math.abs(a.y-b.y);
      if (length > longest.length) longest={a,b,length};
    }
    return {path:points.map((point,index)=>`${index ? 'L' : 'M'} ${point.x} ${point.y}`).join(' '),points,labelX:(longest.a.x+longest.b.x)/2,labelY:(longest.a.y+longest.b.y)/2-9};
  }

  function route(edge, arrangement, index = 0) {
    const from = arrangement.positions[edge.from], to = arrangement.positions[edge.to];
    if (!from || !to) return null;
    if (arrangement.wrapped) return wrappedRoute(edge,arrangement);
    const x1 = from.x + arrangement.nodeWidth, y1 = from.y + arrangement.nodeHeight / 2;
    const x2 = to.x - 7, y2 = to.y + arrangement.nodeHeight / 2;
    if (to.rank === from.rank + 1) {
      const middle = (x1 + x2) / 2;
      return {path: `M ${x1} ${y1} C ${middle} ${y1}, ${middle} ${y2}, ${x2} ${y2}`, labelX: middle, labelY: (y1 + y2) / 2 - 9};
    }
    // Skip/back edges run through a separate top channel instead of through
    // intermediate blocks, so an output cannot appear attached to those blocks.
    const lane = 24 + (index % 24) * 5, exit = x1 + 24, enter = x2 - 24;
    return {path: `M ${x1} ${y1} L ${exit} ${y1} L ${exit} ${lane} L ${enter} ${lane} L ${enter} ${y2} L ${x2} ${y2}`, labelX: (exit + enter) / 2, labelY: lane - 7};
  }

  function viewSize(viewport, bounds) {
    const zoom = clamp(finite(viewport.zoom, 1), minimumZoom, maximumZoom);
    return {width: bounds.width / zoom, height: bounds.height / zoom};
  }
  function constrain(viewport, bounds) {
    const zoom = clamp(finite(viewport.zoom, 1), minimumZoom, maximumZoom);
    const size = viewSize({zoom}, bounds);
    return {zoom, x: clamp(finite(viewport.x, 0), -size.width * .8, bounds.width - size.width * .2), y: clamp(finite(viewport.y, 0), -size.height * .8, bounds.height - size.height * .2)};
  }
  function viewBox(viewport, bounds) {
    const current = constrain(viewport, bounds), size = viewSize(current, bounds);
    return `${current.x} ${current.y} ${size.width} ${size.height}`;
  }
  // Account for SVG's default xMidYMid meet letterboxing when mapping a cursor.
  function coordinate(viewport, bounds, rect, clientX, clientY) {
    const size = viewSize(viewport, bounds);
    const scale = Math.min(rect.width / size.width, rect.height / size.height) || 1;
    const left = rect.left + (rect.width - size.width * scale) / 2;
    const top = rect.top + (rect.height - size.height * scale) / 2;
    return {x: viewport.x + (clientX - left) / scale, y: viewport.y + (clientY - top) / scale, scale};
  }
  function zoomAt(viewport, bounds, rect, clientX, clientY, factor) {
    const current = constrain(viewport, bounds);
    const before = coordinate(current, bounds, rect, clientX, clientY);
    const next = {...current, zoom: clamp(current.zoom * finite(factor, 1), minimumZoom, maximumZoom)};
    const after = coordinate(next, bounds, rect, clientX, clientY);
    next.x += before.x - after.x;
    next.y += before.y - after.y;
    return constrain(next, bounds);
  }
  function pan(viewport, bounds, rect, dx, dy) {
    const current = constrain(viewport, bounds), origin = coordinate(current, bounds, rect, rect.left, rect.top);
    return constrain({...current, x: current.x - dx / origin.scale, y: current.y - dy / origin.scale}, bounds);
  }
  return {layout, route, constrain, viewBox, coordinate, zoomAt, pan, minimumZoom, maximumZoom};
});
