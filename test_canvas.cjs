'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const canvas = require('./media/canvas.js');

const graph = {
  nodes:[{id:'entry'},{id:'load'},{id:'train'},{id:'save'},{id:'output',kind:'output'}],
  edges:[{from:'entry',to:'load'},{from:'load',to:'train'},{from:'train',to:'save'},{from:'save',to:'output'},{from:'entry',to:'save'}]
};
const arrangement = canvas.layout(graph);
for (let index=1;index<graph.nodes.length;index++) {
  assert.ok(arrangement.positions[graph.nodes[index].id].x > arrangement.positions[graph.nodes[index-1].id].x,'workflow nodes follow their directed relationships');
}
const outputRoute = canvas.route(graph.edges[3],arrangement,3);
assert.ok(outputRoute.path.startsWith(`M ${arrangement.positions.save.x+250} `),'result connector starts at its producer');
assert.ok(outputRoute.path.endsWith(`${arrangement.positions.output.x-7} ${arrangement.positions.output.y+53}`),'arrow ends immediately before the output block');
const skipRoute = canvas.route(graph.edges[4],arrangement,4);
assert.ok(skipRoute.path.includes(' L '),'skip edge uses an external channel');
assert.ok(skipRoute.labelY < arrangement.positions.load.y,'skip connection is visibly outside intermediate blocks');
const cyclic = canvas.layout({nodes:[{id:'a'},{id:'b'}],edges:[{from:'a',to:'b'},{from:'b',to:'a'}]});
assert.notDeepEqual(cyclic.positions.a,cyclic.positions.b,'recursive relationships have bounded distinct positions');

const wrappedGraph = {
  nodes:[...Array.from({length:10},(_,index)=>({id:`step${index}`})),...Array.from({length:3},(_,index)=>({id:`folder${index}`,kind:'output'}))],
  edges:[...Array.from({length:9},(_,index)=>({from:`step${index}`,to:`step${index+1}`})),...Array.from({length:3},(_,index)=>({from:'step2',to:`folder${index}`})),{from:'step0',to:'step7'}]
};
const wrapped = canvas.layout(wrappedGraph);
assert.equal(wrapped.wrapped,true);
assert.equal(new Set(Object.values(wrapped.positions).map(point=>point.x)).size,3,'long workflows wrap into three columns');
assert.ok(wrapped.width<=1050,'wrapped canvas fits a practical panel width');
assert.ok(wrapped.positions.step2.x===wrapped.positions.step3.x && wrapped.positions.step3.y>wrapped.positions.step2.y,'pipeline turns down at the end of a row');
assert.ok(wrapped.positions.step4.x<wrapped.positions.step3.x,'next row continues in the opposite direction');
for (const point of Object.values(wrapped.positions)) {
  assert.ok(point.x>=0 && point.y>=0 && point.x+wrapped.nodeWidth<wrapped.width && point.y+wrapped.nodeHeight<wrapped.height,'every wrapped node is within graph bounds');
}
function crossesBlock(a,b,point) {
  return a.x===b.x ? a.x>point.x && a.x<point.x+wrapped.nodeWidth && Math.max(a.y,b.y)>point.y && Math.min(a.y,b.y)<point.y+wrapped.nodeHeight :
    a.y>point.y && a.y<point.y+wrapped.nodeHeight && Math.max(a.x,b.x)>point.x && Math.min(a.x,b.x)<point.x+wrapped.nodeWidth;
}
for (const edge of [...wrappedGraph.edges,{from:'step8',to:'step1'}]) {
  const routed = canvas.route(edge,wrapped);
  assert.ok(routed && routed.points.length>=2,'each wrapped connection has a visible route');
  for (let index=1;index<routed.points.length;index++) {
    const a=routed.points[index-1],b=routed.points[index];
    assert.ok(a.x===b.x || a.y===b.y,'wrapped connections are orthogonal');
    assert.ok(a.x>=0 && a.x<=wrapped.width && a.y>=0 && a.y<=wrapped.height,'connector is within graph bounds');
    for (const [id,point] of Object.entries(wrapped.positions)) if (id!==edge.from && id!==edge.to) assert.ok(!crossesBlock(a,b,point),`connection ${edge.from} → ${edge.to} avoids ${id}`);
  }
}

const bounds = {width:1400,height:500}, rect = {left:30,top:50,width:800,height:480};
const viewport = {zoom:1.5,x:100,y:50}, cursor = {x:275,y:300};
const before = canvas.coordinate(viewport,bounds,rect,cursor.x,cursor.y);
const zoomed = canvas.zoomAt(viewport,bounds,rect,cursor.x,cursor.y,1.4);
const after = canvas.coordinate(zoomed,bounds,rect,cursor.x,cursor.y);
assert.ok(Math.abs(before.x-after.x) < 1e-8 && Math.abs(before.y-after.y) < 1e-8,'zoom preserves the point under the cursor with SVG letterboxing');
const panned = canvas.pan(viewport,bounds,rect,40,-25);
assert.ok(Math.abs(panned.x-(viewport.x-40/before.scale)) < 1e-8);
assert.ok(Math.abs(panned.y-(viewport.y+25/before.scale)) < 1e-8,'pointer movement maps to SVG coordinates');
assert.equal(canvas.constrain({zoom:100,x:0,y:0},bounds).zoom,canvas.maximumZoom);
assert.equal(canvas.constrain({zoom:0,x:0,y:0},bounds).zoom,canvas.minimumZoom);
assert.ok(Number.isFinite(canvas.constrain({zoom:NaN,x:Infinity,y:-Infinity},bounds).x));
assert.ok(canvas.constrain({zoom:1,x:1e9,y:1e9},bounds).x < bounds.width,'panning cannot lose the whole graph');

// Exercise the actual webview event handlers without re-rendering or a browser.
const listeners = {}, attributes = {}, classes = new Set(), captures = new Set();
const app = {innerHTML:'retained DOM',addEventListener(type,handler){listeners[type]=handler;}};
const svg = {id:'workflow-svg',getBoundingClientRect:()=>rect,setAttribute:(key,value)=>{attributes[key]=value;},setPointerCapture:id=>captures.add(id),hasPointerCapture:id=>captures.has(id),releasePointerCapture:id=>captures.delete(id),classList:{add:name=>classes.add(name),remove:name=>classes.delete(name)}};
const label = {textContent:'100%'};
let blockCaptured = false;
const node = {dataset:{workflowNode:'operation:0'},
  setPointerCapture(id){blockCaptured=true;captures.add(id);},
  hasPointerCapture:id=>captures.has(id),releasePointerCapture:id=>captures.delete(id)};
const target = {closest:selector=>selector === '#workflow-svg' ? svg : selector === '[data-workflow-node]' ? node : null};
const outside = {closest:()=>null};
const browser = vm.createContext({
  document:{getElementById:id=>id === 'app' ? app : id === 'workflow-svg' ? svg : id === 'workflow-zoom' ? label : null},
  window:{addEventListener(){},scrollTo(){}},
  acquireVsCodeApi:()=>({getState:()=>({}),postMessage(){},setState(){}}),
  ExperimentCanvas:canvas,ExperimentWorkflow:{},ExperimentVisibility:{sanitize:()=>({}),memberIds:group=>group.members},
  ExperimentOrganization:require('./media/organization.js'),ExperimentDescriptions:require('./media/descriptions.js'),
  ExperimentOutputs:require('./media/outputs.js'),ExperimentComparison:require('./media/comparison.js'),ExperimentCoverage:require('./media/coverage.js'),ExperimentLaunchLinks:require('./media/launch_links.js'),console
});
vm.runInContext(fs.readFileSync(path.join(__dirname,'media/app.js'),'utf8'),browser);
vm.runInContext('workflowBounds={width:1400,height:500}; workflowViewport={zoom:1.5,x:100,y:50}; workflowNodes=[{id:"entry"},{id:"operation:0"}];',browser);
const state = () => JSON.parse(vm.runInContext('JSON.stringify(workflowViewport)',browser));
let prevented = 0;
const event = overrides => ({target,pointerId:7,isPrimary:true,button:0,clientX:200,clientY:200,preventDefault(){prevented++;},...overrides});
listeners.pointerdown(event());
assert.ok(captures.has(7));
assert.equal(blockCaptured,true,'the block owns capture so native click retargeting preserves node selection');
listeners.pointermove(event({clientX:260,clientY:225}));
assert.ok(classes.has('dragging'));
assert.ok(attributes.viewBox && label.textContent.endsWith('%'));
assert.equal(app.innerHTML,'retained DOM','drag updates the SVG without replacing captured DOM');
listeners.pointerup(event());
assert.ok(!captures.has(7) && !classes.has('dragging'));
listeners.click(event());
assert.equal(vm.runInContext('workflowSelection',browser),'entry','ending a drag on a block does not select it');
listeners.pointerdown(event());
listeners.pointerup(event());
listeners.click(event());
assert.equal(vm.runInContext('workflowSelection',browser),'operation:0','ordinary block click still selects');

const wheelBefore = state(), anchorBefore = canvas.coordinate(wheelBefore,bounds,rect,275,300);
listeners.wheel(event({clientX:275,clientY:300,deltaY:-90,deltaMode:0}));
const wheelAfter = state(), anchorAfter = canvas.coordinate(wheelAfter,bounds,rect,275,300);
assert.ok(wheelAfter.zoom>wheelBefore.zoom);
assert.ok(Math.abs(anchorBefore.x-anchorAfter.x)<1e-8 && Math.abs(anchorBefore.y-anchorAfter.y)<1e-8);
assert.equal(app.innerHTML,'retained DOM','wheel zoom preserves the DOM');
const unchanged = state(), previousPrevented = prevented;
listeners.wheel(event({target:outside,deltaY:100,deltaMode:0}));
assert.deepEqual(state(),unchanged);
assert.equal(prevented,previousPrevented,'wheel scrolling outside the canvas is untouched');
listeners.pointerdown(event());
listeners.pointercancel(event());
assert.ok(!captures.has(7));
const cancelled = state();
listeners.pointermove(event({clientX:600}));
assert.deepEqual(state(),cancelled,'cancelled pointer cannot continue panning');

vm.runInContext(`runById=new Map([
  ['wrapper',{id:'wrapper',path:'wrapper.sh',commands:[{delegated:true,source:{path:'base.sh'}}]}],
  ['mismatch',{id:'mismatch',path:'other.sh',commands:[{source:{path:'base.sh'}}]}],
  ['base',{id:'base',path:'base.sh',commands:[{source:{path:'base.sh'}}]}]
]); stageIndex=0;`,browser);
const author = vm.runInContext(`authorContext({id:'group',members:['wrapper','mismatch','base'],stages:[{combinations:[{occurrences:[{run:'wrapper',command:0},{run:'mismatch',command:0},{run:'base',command:0}]}]}]})`,browser);
assert.equal(author.runs.length,1);
assert.equal(author.run.id,'base','delegated commands are excluded from shell-edit templates');
console.log('Canvas layout, routing, cursor zoom, pointer lifecycle and delegated-template checks passed.');
