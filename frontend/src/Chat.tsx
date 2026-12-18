import {useEffect,useRef,useState} from 'react';
import {ArrowUpRight,MessagesSquare,SendHorizontal} from 'lucide-react';
import {api,message} from './api';
import type {Target} from './Inspector';
import './chat.css';

type Source={documentId:string;filename:string;revision:number};
type Citation=Source & Required<Target> & {heading:string;chunkId:string};
type Turn={_id:string;role:'user'|'assistant';body:string;citations:Citation[];cache?:string;mode?:string};
type History={history:Turn[];sources:Source[];limit:number;enabled:boolean};
const labels:Record<string,string>={gemini:'Gemini',extracts:'Local excerpts',unavailable:'Gemini unavailable',
  quota:'Generation limit reached',invalid:'Unverified response discarded',unsupported:'Insufficient evidence'};

export function Chat({path,open,readyKey}:{path:string;open:(target:Target)=>void;readyKey:string}) {
  const [filter,setFilter]=useState('');
  const [data,setData]=useState<History>();
  const [question,setQuestion]=useState('');
  const [pending,setPending]=useState('');
  const [external,setExternal]=useState(false);
  const [error,setError]=useState('');
  const [reload,setReload]=useState(0);
  const active=useRef<AbortController|null>(null);
  const end=useRef<HTMLDivElement>(null);
  const url=path+'/chat';
  useEffect(()=>{
    const c=new AbortController();
    active.current=c;
    setData(undefined);setError('');setPending('');setExternal(false);
    void api<History>(url+(filter?'?documentId='+filter:''),{signal:c.signal}).then(d=>{
      if(!c.signal.aborted)setData(d);
    }).catch(e=>{if(!c.signal.aborted)setError(message(e));});
    return ()=>active.current?.abort();
  },[url,filter,reload]);
  useEffect(()=>{
    const c=new AbortController();
    if (data) void api<History>(url,{signal:c.signal}).then(d=>{
      if(!c.signal.aborted)setData(old=>old&&{...old,sources:d.sources});
    }).catch(e=>{if(!c.signal.aborted)setError(message(e));});
    return ()=>c.abort();
  },[readyKey]);
  useEffect(()=>{if(end.current) end.current.scrollTop=end.current.scrollHeight;},[data?.history,pending]);
  async function send() {
    const text=question.trim();
    if(!text || !data || pending) return;
    const c=active.current=new AbortController();
    setPending(text);setError('');setQuestion('');
    try {
      const result=await api<{messages:Turn[]}>(url,{method:'POST',signal:c.signal,
        body:JSON.stringify({question:text,documentId:filter||undefined,external})});
      if(!c.signal.aborted)setData(old=>old&&{...old,history:[...old.history,...result.messages].slice(-40)});
    } catch(e) {
      if(!c.signal.aborted){setQuestion(text);setError(message(e));}
    } finally {if(!c.signal.aborted)setPending('');}
  }
  return <section className="chat" aria-label="Document chat">
    <div className="between chat-head">
      <strong><MessagesSquare size={19}/> Ask your documents</strong>
      <select value={filter} aria-label="Chat scope" onChange={e=>{
        active.current?.abort();setQuestion('');setData(undefined);setFilter(e.target.value);
      }}>
        <option value="">All Ready documents</option>
        {data?.sources.map(s=><option key={s.documentId} value={s.documentId}>{s.filename}</option>)}
      </select>
    </div>
    {error && <div role="alert">{error} <button onClick={()=>setReload(r=>r+1)}>Reload chat</button></div>}
    {data && <>
      <div className="thread" role="log" ref={end}>
        {!data.history.length && !pending && <small>{data.sources.length?
          'Ask a question, then select a citation to check the original.':'Questions become available when a document is Ready.'}</small>}
        {data.history.map(turn=><div key={turn._id} className={'turn '+turn.role}>
          {turn.role==='assistant' && <small>{labels[turn.mode??''] ?? 'Evidence'} · Retrieval cache {turn.cache}</small>}
          {turn.mode!=='gemini' && <div>{turn.body}</div>}
          {turn.citations.map((cite,i)=>{
            const current=data.sources.some(s=>s.documentId===cite.documentId && s.revision===cite.revision);
            return <div className="claim" key={i}>
              {turn.mode==='gemini' && <div>{turn.body.split('\n')[i]}</div>}
              <button disabled={!current} onClick={()=>open(cite)}>
                <b>{cite.filename} · p. {cite.pageNo} {current?<ArrowUpRight size={14}/>: '· Previous revision'}</b>
                {cite.heading && !cite.anchor.quote.startsWith(cite.heading) && <small>{cite.heading}</small>}
                <span>{cite.anchor.quote}</span>
              </button>
            </div>;
          })}
        </div>)}
        {pending && <><div className="turn user">{pending}</div><small>Checking the selected evidence…</small></>}
      </div>
      <form className="ask" onSubmit={e=>{e.preventDefault();void send();}}>
        <input aria-label="Question" maxLength={700} placeholder="Ask about a supplier, charge or clause" value={question}
          disabled={!data.sources.length || !!pending} onChange={e=>setQuestion(e.target.value)}/>
        {pending?<button type="button" onClick={()=>{active.current?.abort();setQuestion(pending);setPending('');}}>Cancel</button>:
          <button className="primary" disabled={!question.trim() || !data.sources.length}><SendHorizontal size={16}/> Ask</button>}
      </form>
      {data.enabled?<label className="vision-option"><input type="checkbox" checked={external} disabled={!!pending}
        onChange={e=>setExternal(e.target.checked)}/>Allow Gemini for synthetic questions and evidence in this chat. Google may use free-tier inputs for product improvement. Up to {data.limit} calls/min.</label>:
        <small>Local excerpts only · Gemini is disabled.</small>}
    </>}
  </section>;
}
