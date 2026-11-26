'use strict';
const host = acquireVsCodeApi();
const input = document.getElementById('experiment-search');
const summary = document.getElementById('search-summary');
const sort = document.getElementById('sidebar-sort');
let root = null, timer, dirty = false, composing = false;
const normalized = value => value.slice(0,512).trim().replace(/\s+/g,' ');
function cancelPending() { if (timer !== undefined) clearTimeout(timer); timer=undefined; }
function send() {
  cancelPending();
  if (composing) return;
  dirty=false;
  host.postMessage({type:'search',root,query:input.value.slice(0,512)});
}
function schedule() {
  dirty=true; cancelPending();
  if (!composing) timer=setTimeout(send,150);
}
function clear() { composing=false; input.value=''; send(); input.focus(); }
input.addEventListener('input',schedule);
input.addEventListener('compositionstart',()=>{composing=true; dirty=true; cancelPending();});
input.addEventListener('compositionend',()=>{composing=false; schedule();});
input.addEventListener('keydown',event=>{
  if (event.key==='Escape' && !event.isComposing) { event.preventDefault(); clear(); }
});
document.getElementById('search-form').addEventListener('submit',event=>{event.preventDefault(); send();});
document.getElementById('clear-search').addEventListener('click',clear);
sort.addEventListener('change',()=>host.postMessage({type:'sort',root,sortBy:sort.value}));
window.addEventListener('message',event=>{
  const message=event.data;
  if (message?.type==='searchState' && typeof message.query==='string') {
    if (root!==message.root) {
      // Initial null -> repository messages keep text entered during the scan.
      const switched=root!==null;
      root=message.root;
      if (switched) { cancelPending(); dirty=false; input.value=message.query; }
      else if (dirty || normalized(input.value)!==message.query) schedule();
    }
    if (!dirty && normalized(input.value)!==message.query) input.value=message.query;
    if (typeof message.sortBy==='string') sort.value=message.sortBy;
    summary.textContent=String(message.summary || '');
  }
  if (message?.type==='focusSearch') { input.focus(); input.select(); }
});
host.postMessage({type:'ready'});
