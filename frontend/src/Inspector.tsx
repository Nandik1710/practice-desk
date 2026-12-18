import { useEffect, useRef, useState } from 'react';
import { api, message } from './api';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import './inspection.css';

type Anchor = {pageNo:number; box:number[]; quote:string};
type Target = {documentId:string; pageNo:number; anchor?:Anchor};
type Match = Target & {filename:string; passage:string; anchors:Anchor[]};
type Field = {raw:string|null; anchor:Anchor};
type Sheet = {
  width:number; height:number; transcription:string; method:string;
  fields:Record<string,Field>; rows:{anchor:Anchor; cells:Record<string,Field>}[];
  warnings:{message:string; anchor:Anchor}[]; totals:Record<string,string|null>|null;
};
type Review = {filename:string; mime:string; pageCount:number; canExport:boolean; pages:Sheet[]};

export function Search({path,open}:{path:string;open:(target:Target)=>void}) {
  const [q,setQ] = useState('');
  const [hits,setHits] = useState<Match[]>();
  const [error,setError] = useState('');
  const current = useRef<AbortController|null>(null);
  useEffect(()=>()=>current.current?.abort(),[path]);
  async function search() {
    current.current?.abort();
    const c = current.current = new AbortController();
    setError('');
    setHits(undefined);
    try {
      const result = await api<{results:Match[]}>(path+'/search?q='+encodeURIComponent(q.trim()),{signal:c.signal});
      if (!c.signal.aborted) setHits(result.results);
    } catch(e) { if(!c.signal.aborted) setError(message(e)); }
  }
  return <>
    <form className="evidence-search" onSubmit={e=>{e.preventDefault();void search();}}>
      <input aria-label="Search ready documents" placeholder="Search text or invoice ID" value={q} maxLength={160}
        onChange={e=>{current.current?.abort();setQ(e.target.value);setHits(undefined);setError('');}}/>
      <button className="secondary" disabled={!q.trim()}>Search</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {hits && <div className="evidence-list hits">{!hits.length && <p>No matching Ready documents.</p>}
      {hits.map((h,i)=><button key={i} onClick={()=>open({...h,
        anchor:h.anchors.find(a=>a.quote.toUpperCase().includes(q.trim().toUpperCase())) ?? h.anchors[0]})}>
        <strong>{h.filename} · p. {h.pageNo}</strong>{h.passage.slice(0,170)}</button>)}</div>}
  </>;
}

export function Inspector({path,target,close}:{path:string;target:Target;close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [number,setNumber] = useState(target.pageNo);
  const [anchor,setAnchor] = useState(target.anchor);
  const [review,setReview] = useState<Review>();
  const [error,setError] = useState('');
  const base = path+'/'+target.documentId;
  const sheet = review?.pages[0];
  const [x,y,r,b] = anchor?.box ?? [];
  const [zoom,setZoom] = useState(1);
  const mark = useRef<HTMLElement>(null);
  useEffect(()=>{dialog.current?.showModal();},[]);
  useEffect(()=>{mark.current?.scrollIntoView({block:'center',inline:'center'});},[anchor,sheet,zoom]);
  useEffect(()=>{
    const c = new AbortController();
    let destroy = ()=>{};
    const signal = c.signal;
    async function load() {
      const data = await api<Review>(base+'/inspection?page='+number,{signal});
      if(signal.aborted) return;
      setReview(data);
      if (data.mime !== 'application/pdf') return;
      const res = await fetch('/api'+base+'/original',{signal,cache:'no-store'});
      if (!res.ok) throw new Error('Original unavailable.');
      const blob = await res.blob();
      const node = canvas.current;
      if(!node || signal.aborted) return;
      const ctx = node.getContext('2d')!;
      {
        const pdf = await import('pdfjs-dist');
        pdf.GlobalWorkerOptions.workerSrc = workerUrl;
        const bytes = await blob.arrayBuffer();
        if(signal.aborted) return;
        const task = pdf.getDocument({data:bytes});
        destroy = ()=>{void task.destroy();};
        const page = await (await task.promise).getPage(number);
        if(signal.aborted) return;
        const size = page.getViewport({scale:1});
        const viewport = page.getViewport({scale:Math.min(3,2600/Math.max(size.width,size.height))});
        node.width=viewport.width; node.height=viewport.height;
        await page.render({canvas:node,canvasContext:ctx,viewport}).promise;
      }
    }
    void load().catch(e=>{if(!signal.aborted)setError(message(e));});
    return ()=>{c.abort();destroy();};
  },[base,number]);
  function go(n:number) {
    setAnchor(undefined); setReview(undefined); setError(''); setNumber(n);
  }
  return <dialog className="inspector" ref={dialog} aria-label="Document inspection" onClose={close}>
    <div className="between review-bar"><strong>{review?.filename ?? 'Document inspection'}</strong>
      <button disabled={!review || number<=1} onClick={()=>go(number-1)}>Previous</button>
      <span>{number} / {review?.pageCount ?? '…'}</span>
      <button disabled={!review || number>=review.pageCount} onClick={()=>go(number+1)}>Next</button>
      <button onClick={()=>setZoom(zoom===1?2:1)}>{zoom===1?'Zoom in':'Fit'}</button>
      {review?.canExport && <a href={'/api'+base+'/inspection?export=json'} download>Export JSON</a>}
      <button className="primary" onClick={()=>dialog.current?.close()}>Close</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="review-grid">
      <div className="source"><div style={{width:zoom*100+'%',position:'relative'}}>
        {review && review.mime !== 'application/pdf'
          ? <img src={'/api'+base+'/original'} alt="Original scan" onError={()=>setError('Original unavailable.')}/>
          : <canvas key={number} ref={canvas} aria-label={'Original page '+number}/>}
        {sheet && anchor && <mark ref={mark} aria-label="Source region" title={anchor.quote}
          style={{left:x/sheet.width*100+'%',top:y/sheet.height*100+'%',width:(r-x)/sheet.width*100+'%',height:(b-y)/sheet.height*100+'%'}}/>}
      </div></div>
      {sheet && <div className="evidence-list">
        <strong>Page {number} · {sheet.method}</strong>
        {sheet.warnings.map((w,i)=><button className="flag" key={i} onClick={()=>setAnchor(w.anchor)}>{w.message}</button>)}
        {sheet.totals && <><h3>Reconciliation</h3>{Object.entries(sheet.totals).map(([k,v])=>
          <div className="between" key={k}>{k}<strong>{v ?? '—'}</strong></div>)}</>}
        <h3>Fields</h3>
        {Object.entries(sheet.fields).map(([k,v])=><button key={k} onClick={()=>setAnchor(v.anchor)}><strong>{k}</strong>{v.raw}</button>)}
        <details><summary>Transcription</summary><pre>{sheet.transcription}</pre></details>
        {!!sheet.rows.length && <h3>Rows · {sheet.rows.length}</h3>}
        {sheet.rows.map((row,i)=><button key={i} onClick={()=>setAnchor(row.anchor)}><strong>Row {i+1}</strong>
          {Object.entries(row.cells).filter(([,v])=>v.raw!==null).map(([k,v])=>k+' '+v.raw).join(' · ')}</button>)}
      </div>}
    </div>
  </dialog>;
}
export type {Target};
