import { useEffect, useRef, useState } from 'react';
import { CloudUpload, Download, FileImage, FileText, RefreshCw, X } from 'lucide-react';
import { api, message } from './api';
import { Inspector, Search, type Target } from './Inspector';
import { Chat } from './Chat';

interface DocumentRow {
  documentId: string;
  jobId: string;
  filename: string;
  mime: string;
  size: number;
  createdAt: string;
  state: 'Queued' | 'Processing' | 'Ready' | 'Failed';
  stage: 'extraction' | 'indexing';
  failure?: string;
  review?: {methods:string[]; warnings:number; fallback:boolean; printed?:string; calculated?:string; difference?:string};
  needsOcr?: boolean;
}
interface Page {
  documents: DocumentRow[];
  next: string | null;
  pdfCount: number;
  limits: {fileBytes: number; pdfPages: number; pdfCount: number; imagePixels: number; budgetMiB: number};
}
interface Result { file: string; description: string; problem: boolean }

function size(bytes: number) {
  return bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KiB'
    : (bytes / 1048576).toFixed(1) + ' MiB';
}

function Uploader({path, limits, onFinish}: {path: string; limits: Page['limits']; onFinish: () => void}) {
  const [vision, setVision] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<AbortController | null>(null);
  const [drag, setDrag] = useState(false);
  const [total, setTotal] = useState(0);
  const [results, setResults] = useState<Result[]>([]);
  const busy = total > results.length;
  const rejected = results.filter(r => r.problem).length;
  useEffect(() => () => current.current?.abort(), []);

  async function upload(files: File[]) {
    if (!files.length || current.current) return;
    const controller = new AbortController();
    current.current = controller;
    const {signal} = controller;
    setTotal(files.length);
    setResults([]);
    let index = 0;
    async function consume() {
      while (!signal.aborted && index < files.length) {
        const file = files[index++];
        let result: Result;
        try {
          if (file.size > limits.fileBytes) throw new Error('File exceeds the ' + size(limits.fileBytes) + ' limit.');
          const row = await api<DocumentRow & {duplicate: boolean}>(path + '?filename=' + encodeURIComponent(file.name) +
            (vision ? '&vision=synthetic' : ''), {
            method:'POST', body:file, signal, headers:{'Content-Type':'application/octet-stream'},
          });
          result = {file:file.name, problem:false,
            description:row.duplicate ? 'Already uploaded as ' + row.filename : row.state};
        } catch (e) {
          result = {file:file.name, problem:true, description:message(e)};
        }
        if (!signal.aborted) setResults(old => [...old, result]);
      }
    }
    await Promise.all([consume(), consume()]);
    if (signal.aborted) return;
    setVision(false);
    current.current = null;
    onFinish();
  }

  return <>
    <label className="vision-option">
      <input type="checkbox" checked={vision} disabled={busy} onChange={e => setVision(e.target.checked)}/>
      I confirm this batch is synthetic and allow Google Gemini to read difficult scan pages. Google may use free-tier inputs to improve its products.
    </label>
    <input type="file" hidden multiple ref={input} aria-label="Select documents"
      accept=".pdf,.png,.jpg,.jpeg" onChange={e => {
        void upload(Array.from(e.target.files ?? []));
        e.target.value = '';
      }}/>
    <div className={'drop' + (drag ? ' active' : '')} onDragOver={e => {
      e.preventDefault(); if (!busy) setDrag(true);
    }} onDragLeave={() => setDrag(false)} onDrop={e => {
      e.preventDefault(); setDrag(false);
      if (!busy) void upload(Array.from(e.dataTransfer.files));
    }}>
      <CloudUpload size={30}/>
      <div><strong>{busy ? 'Uploading ' + results.length + ' of ' + total : 'Drop files here'}</strong>
        <small>{busy ? 'Stay in this workspace until all files finish.' : 'PDF, PNG or JPEG · ' + limits.fileBytes / 1048576 + ' MiB each'}</small>
      </div>
      <button className="primary" disabled={busy} onClick={() => input.current?.click()}>Choose files</button>
    </div>
    <div className="limits">{limits.pdfPages} pages per PDF · {limits.imagePixels / 1000000} MP per image · {limits.budgetMiB} MiB shared storage</div>
    {total > 0 && <div className="batch">
      <div className="between">
        <strong role="status">{busy ? 'Upload in progress' : 'Batch complete'} · {results.length}/{total}
          {rejected > 0 && <span className="problem"> · {rejected} rejected</span>}
        </strong>
        {!busy && <button className="icon" aria-label="Dismiss results" onClick={() => {setResults([]); setTotal(0);}}><X/></button>}
      </div>
      <ul>{results.map((r,i) => <li key={i} className={r.problem ? 'problem' : ''}>
        <bdi>{r.file}</bdi> — {r.description}</li>)}</ul>
    </div>}
  </>;
}

function Retry({path, reload}: {path:string; reload:()=>void}) {
  const [error, setError] = useState('');
  const [visionAllowed, setVisionAllowed] = useState(false);
  const [sending, setSending] = useState(false);
  async function retry() {
    setSending(true);
    setError('');
    try {
      await api(path + '/retry', {method:'POST', body:JSON.stringify({visionAllowed})});
      reload();
    } catch (e) { setError(message(e)); }
    finally { setSending(false); }
  }
  return <div className="retry">
    <label className="vision-option"><input type="checkbox" checked={visionAllowed} disabled={sending}
      onChange={e => setVisionAllowed(e.target.checked)}/>Synthetic file · allow Gemini on retry</label>
    <button className="secondary" disabled={sending} onClick={retry}>{sending ? 'Retrying…' : 'Retry'}</button>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function Library({path}: {path: string}) {
  const [target, setTarget] = useState<Target>();
  const [data, setData] = useState<Page>();
  const [failure, setFailure] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const before = history.at(-1);

  useEffect(() => {
    const c = new AbortController();
    let timer: number;
    async function load() {
      try {
        const page = await api<Page>(path + (before ? '?before=' + before : ''), {signal:c.signal});
        if (c.signal.aborted) return;
        setFailure('');
        setData(page);
        if (page.documents.some(d => d.state === 'Queued' || d.state === 'Processing')) {
          timer = window.setTimeout(() => void load(), 5000);
        }
      } catch (e) {
        if (c.signal.aborted) return;
        setData(undefined);
        setFailure(message(e));
      }
    }
    void load();
    return () => { c.abort(); window.clearTimeout(timer); };
  }, [path, before, refresh]);

  const reload = () => setRefresh(n => n + 1);
  return <div className="library">
    <div className="between library-title">
      <strong>Documents</strong>
      {data && <span>{data.pdfCount} / {data.limits.pdfCount} PDFs</span>}
      <button className="icon" aria-label="Refresh documents" title="Refresh documents" onClick={reload}><RefreshCw/></button>
    </div>
    {failure ? <p role="alert">{failure}</p> : !data ? <p>Loading documents…</p> : <>
      <Uploader path={path} limits={data.limits} onFinish={() => {setHistory([]); reload();}}/>
      <Search key={path} path={path} open={setTarget}/>
      <Chat path={path} open={setTarget} readyKey={data.documents.filter(d=>d.state==='Ready').map(d=>d.documentId).join(',')}/>
      {target && <Inspector path={path} target={target} close={()=>setTarget(undefined)}/>}
      {data.documents.length === 0 ? <div className="no-files">No documents yet. Upload files to start this library.</div>
        : <ul className="files" aria-label="Document library">
          {data.documents.map(row => <li key={row.documentId}>
            {row.mime === 'application/pdf' ? <FileText/> : <FileImage/>}
            <div><bdi>{row.filename}</bdi>
              {row.state === 'Ready' && <button className="secondary" onClick={()=>setTarget({documentId:row.documentId,pageNo:1})}>Inspect</button>}
              <small>{size(row.size)} · {new Date(row.createdAt).toLocaleString('en-GB',
                {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'})} · {row.documentId.slice(-6)}</small>
              {row.review && <>
                <small>{row.review.methods.join(' + ')}{row.review.fallback && ' · Printed fallback only'}
                  {row.review.warnings > 0 && ' · Review flags ' + row.review.warnings}</small>
                {row.review.printed != null && <small className={Number(row.review.difference) ? 'problem' : ''}>
                  Printed {row.review.printed} · Calculated {row.review.calculated ?? 'unavailable'} · Difference {row.review.difference ?? 'unknown'}
                </small>}
              </>}
              {row.state !== 'Ready' && <small className={row.failure ? 'problem' : ''}>
                {row.needsOcr ? 'Awaiting OCR' : row.stage === 'indexing'
                  ? (row.state === 'Queued' ? 'Awaiting indexing' : 'Indexing') : 'Extraction'}{row.failure && ' · ' + row.failure}
              </small>}
              {row.state === 'Failed' && <Retry path={path + '/' + row.documentId} reload={reload}/>}
            </div>
            <span className="badge" data-state={row.state}>{row.state}</span>
            <a className="icon" href={'/api' + path + '/' + row.documentId + '/original'}
              aria-label={'Download original ' + row.filename} title="Download original" download><Download size={18}/></a>
          </li>)}
        </ul>}
      {(before || data.next) && <div className="between pages">
        <button disabled={!before} onClick={() => setHistory(history.slice(0,-1))}>Newer</button>
        <span>Page {history.length + 1}</span>
        <button disabled={!data.next} onClick={() => data.next && setHistory([...history, data.next])}>Older</button>
      </div>}
      <div className="notice">Use synthetic files. Tesseract reads print locally. Check handwriting and flagged totals against the original.</div>
    </>}
  </div>;
}
