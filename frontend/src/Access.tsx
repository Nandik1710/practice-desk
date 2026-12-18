import { useEffect, useState } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import { api, canManage, message, save, type Client, type Member } from './api';

export function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map(n => n[0]).join('').toUpperCase();
}

export function Access({ base, clients }: {base:string; clients:Client[]}) {
  const [people, setPeople] = useState<Member[]>([]);
  const [selected, select] = useState('');
  const [choice, choose] = useState<string[]>([]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  function edit(person: Member) {
    setNotice('');
    setError('');
    choose(person.assignedClientIds);
    select(person._id);
  }
  useEffect(() => {
    const c = new AbortController();
    api<Member[]>(base + '/members', {signal:c.signal}).then(rows => {
      if (c.signal.aborted) return;
      setPeople(rows);
      edit(rows.find(p => !canManage(p.role)) ?? rows[0]);
    }).catch(e => { if (!c.signal.aborted) setError(message(e)); });
    return () => c.abort();
  }, [base]);
  const member = people.find(p => p._id === selected);
  async function apply() {
    setBusy(true); setNotice(''); setError('');
    try {
      await save(base + '/members/' + selected + '/clients', {clientIds:choice}, 'PUT');
      setPeople(old => old.map(p => p._id === selected ? {...p, assignedClientIds:choice} : p));
      setNotice('Access saved.');
    } catch(e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  return <div className="split">
    <section className="panel glass">
      <h2>Practice members</h2>
      {people.map(p => <button className="list-item" disabled={busy} key={p._id}
        onClick={() => edit(p)} aria-pressed={selected === p._id}>
        <span className="avatar">{initials(p.name)}</span>
        <span>{p.name}<small className="role">{p.role}</small></span><ChevronRight/>
      </button>)}
    </section>
    <section className="panel glass">
      {error && <p role="alert">{error}</p>}
      {member ? <>
        <h2>{member.name}</h2>
        {canManage(member.role) ? <p>Practice owners and admins have access to all clients.</p> : <>
          <p>{member.role === 'client' ? 'Choose up to one client workspace.' : 'Select the workspaces this accountant can access.'}</p>
          {clients.length === 0 && <p>Create a client to start assigning access.</p>}
          {clients.map(client => <label key={client._id} className="grant">
            <input type="checkbox" disabled={busy} checked={choice.includes(client._id)} onChange={e => {
              setNotice('');
              choose(e.target.checked ? member.role === 'client' ? [client._id] : [...choice,client._id]
                : choice.filter(id => id !== client._id));
            }}/>
            {client.name}
          </label>)}
          <div className="between save"><button className="primary" disabled={busy} onClick={apply}>
            <Check/>{busy ? 'Saving…' : 'Save access'}</button><span role="status">{notice}</span></div>
        </>}
      </> : !error && <p>Loading members…</p>}
    </section>
  </div>;
}
