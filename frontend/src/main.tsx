import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Account, Logo } from './Account';
import { Workspace } from './Workspace';
import { api, message, type Profile } from './api';
import '@fontsource-variable/dm-sans';
import './style.css';

function App() {
  const [session, setSession] = useState<Profile | null>();
  const [failure, setFailure] = useState('');
  async function load() {
    setFailure('');
    try {
      setSession(await api<Profile>('/session'));
    } catch (e) {
      if (message(e) !== 'Sign in to continue.') setFailure(message(e));
    }
  }
  useEffect(() => {
    const clear = () => setSession(null);
    window.addEventListener('session-ended', clear);
    void load();
    return () => window.removeEventListener('session-ended', clear);
  }, []);
  if (failure || session === undefined) return <main className="account">
    <div className="panel glass"><Logo/>{failure
      ? <><p role="alert">{failure}</p><button className="primary" onClick={load}>Try again</button></>
      : <p role="status">Opening Practice Desk…</p>}</div>
  </main>;
  return session ? <Workspace key={session.user.id} profile={session} onLogout={() => setSession(null)}/>
    : <Account onAuthenticated={load}/>;
}

createRoot(document.getElementById('root')!).render(<App />);
