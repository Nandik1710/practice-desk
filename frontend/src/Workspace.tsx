import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Building2, ChevronRight, FolderOpen, LogOut, Plus, Users, X } from 'lucide-react';
import { Access, initials } from './Access';
import { Logo, Status } from './Account';
import { Library } from './Library';
import { api, canManage, message, save, type Client, type Detail, type Firm, type Profile } from './api';

function Current({ firm, id }: { firm: Firm; id: string }) {
  const [client, setClient] = useState<Detail>();
  const [error, setError] = useState('');
  useEffect(() => {
    const c = new AbortController();
    api<Detail>('/firms/' + firm._id + '/clients/' + id, { signal: c.signal }).then(row => {
      if (!c.signal.aborted && row._id === id && row.firmId === firm._id) setClient(row);
    }).catch(e => { if (!c.signal.aborted) setError(message(e)); });
    return () => c.abort();
  }, [firm._id, id]);
  return <article aria-label="Active workspace" className="glass panel detail">
    {error ? <p role="alert">{error}</p> : !client ? <p>Opening workspace…</p> : <>
      <div className="banner"><FolderOpen size={30}/>
        <div><span>{firm.name} · {firm.role}</span><h2>{client.name}</h2></div>
      </div>
      <Library key={firm._id+id} path={'/firms/' + firm._id + '/clients/' + id + '/documents'}/>
    </>}
  </article>;
}

function Practice({ firm }: {firm: Firm}) {
  const base = '/firms/' + firm._id;
  const manager = canManage(firm.role);
  const [clients, setClients] = useState<Client[]>();
  const [selected, select] = useState('');
  const [team, setTeam] = useState(false);
  const [error, setError] = useState('');
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const c = new AbortController();
    api<Client[]>(base + '/clients', {signal: c.signal}).then(rows => {
      if (c.signal.aborted) return;
      setClients(rows);
      select(rows[0]?._id ?? '');
    }).catch(e => { if (!c.signal.aborted) setError(message(e)); });
    return () => c.abort();
  }, [base]);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    setBusy(true); setFailure('');
    try {
      const row = await save<Client>(base + '/clients', Object.fromEntries(new FormData(form)));
      setClients(old => [...(old ?? []), row].sort((a, b) => a.name.localeCompare(b.name)));
      select(row._id);
      setTeam(false);
      dialog.current?.close();
      form.reset();
    } catch(e) { setFailure(message(e)); }
    finally { setBusy(false); }
  }

  return <main>
    <div className="between bar">
      <div><small className="eyebrow">{firm.name}</small><h1>{team ? 'Team access' : 'Client workspaces'}</h1></div>
      {manager && clients && <div className="actions">
        <button className="secondary" onClick={() => setTeam(!team)}>
          {team ? <><ArrowLeft/>Workspaces</> : <><Users/>Team access</>}
        </button>
        <button className="primary" onClick={() => {setFailure(''); dialog.current?.showModal();}}>
          <Plus/>New client</button>
      </div>}
    </div>
    {error ? <p role="alert">{error}</p> : !clients ? <p role="status">Loading clients…</p>
      : team ? <Access base={base} clients={clients}/>
      : clients.length ? <div className="split">
        <section className="glass panel"><h2>Clients <span className="count">{clients.length}</span></h2>
          {clients.map(client => <button className="list-item" key={client._id}
            aria-pressed={selected === client._id} onClick={() => select(client._id)}>
            <span className="avatar">{initials(client.name)}</span>{client.name}<ChevronRight/>
          </button>)}
        </section>
        <Current key={selected} firm={firm} id={selected}/>
      </div> : <section className="glass panel empty">
        <FolderOpen size={42}/><h2>{manager ? 'Add your first client' : 'No clients assigned'}</h2>
        <p>{manager ? 'Choose New client to create a private workspace for each business.'
          : 'Ask a practice administrator to give you access to a workspace.'}</p>
      </section>}
    {manager && <dialog ref={dialog} aria-labelledby="create-title" onCancel={e => { if (busy) e.preventDefault(); }}>
      <form onSubmit={create}>
        <div className="between"><h2 id="create-title">New client</h2>
          <button type="button" className="icon" aria-label="Close" disabled={busy} onClick={() => dialog.current?.close()}><X/></button>
        </div>
        <p>{firm.name}</p>
        <label>Client name<input name="name" required pattern=".*\S.*" autoFocus maxLength={90}/></label>
        {failure && <p role="alert">{failure}</p>}
        <button className="primary" disabled={busy}>{busy ? 'Creating…' : 'Create workspace'}</button>
      </form>
    </dialog>}
  </main>;
}

export function Workspace({ profile, onLogout }: {profile: Profile; onLogout: () => void}) {
  const {user, firms} = profile;
  const [active, setActive] = useState(firms[0]?._id);
  const [error, setError] = useState('');
  const firm = firms.find(f => f._id === active);
  async function logout() {
    try { await save('/auth/logout', {}); onLogout(); }
    catch(e) { setError(message(e)); }
  }
  return <div className="desk">
    <header className="between glass">
      <div className="brand"><Logo/>Practice Desk</div>
      {firm && <div className="chooser"><Building2/>
        <select aria-label="Practice" value={active} onChange={e => setActive(e.target.value)}>
          {firms.map(f => <option key={f._id} value={f._id}>{f.name}</option>)}
        </select>
      </div>}
      <div className="actions">
        <span className="avatar" title={user.name}>{initials(user.name)}</span>
        <span className="identity">{user.name}<small className="role">{firm?.role}</small></span>
        <button className="icon" title="Sign out" aria-label="Sign out" onClick={logout}><LogOut/></button>
      </div>
    </header>
    {error && <p role="alert">{error}</p>}
    {firm ? <Practice key={firm._id} firm={firm}/> : <p>No active practice membership.</p>}
    <footer><Status/></footer>
  </div>;
}
