import { useEffect, useState, type FormEvent } from 'react';
import { Eye, EyeOff, LockKeyhole, RefreshCw } from 'lucide-react';
import { message, save } from './api';

export function Logo() {
  return <svg className="logo" width="38" height="40" viewBox="0 0 40 40" aria-hidden="true">
    <path d="M2 28 20 19 38 28 20 37 2 28Z" fill="#ffd100"/>
    <path d="M2 20 20 11 38 20 20 29 2 20Z" fill="#ffee32"/>
    <path d="M2 12 20 3 38 12 20 21 2 12Z" fill="currentColor"/>
  </svg>;
}

export function Status() {
  const [status, setStatus] = useState('Checking');
  async function check() {
    setStatus('Checking');
    try {
      const response = await fetch('/ready', { cache: 'no-store', signal: AbortSignal.timeout(6000) });
      setStatus(response.ok && (await response.json()).status === 'ready' ? 'Ready' : 'Unavailable');
    } catch { setStatus('Unavailable'); }
  }
  useEffect(() => { void check(); }, []);
  return <div className="status">
    <span role="status" data-state={status}>System status · {status}</span>
    <button aria-label="Check again" title="Check again" onClick={check} disabled={status === 'Checking'}>
      <RefreshCw size={14}/>
    </button>
  </div>;
}

function Illustration() {
  return <div className="art" aria-hidden="true">
    <svg viewBox="0 0 560 500" fill="none">
      <defs>
        <linearGradient id="folder" x1="0" x2="1" y1="0" y2="1">
          <stop stopColor="#fff854"/><stop offset="1" stopColor="#ffc700"/>
        </linearGradient>
        <linearGradient id="paper" x2=".55" y2="1">
          <stop stopColor="white"/><stop offset="1" stopColor="#e1e1dc"/>
        </linearGradient>
        <linearGradient id="pocket" x1="0" x2=".75" y1="0" y2="1">
          <stop stopColor="white" stopOpacity=".86"/><stop offset=".6" stopColor="#fff" stopOpacity=".38"/>
          <stop offset="1" stopColor="#f1f1e8" stopOpacity=".65"/>
        </linearGradient>
        <filter id="shadow" x="-60%" width="220%" y="-50%" height="230%">
          <feDropShadow dx="3" dy="18" stdDeviation="15" floodColor="#181a0a" floodOpacity=".17"/>
        </filter>
      </defs>
      <g transform="rotate(-12 290 260)" filter="url(#shadow)">
        <path d="M99 130q0-22 22-22h95q15 0 24 12l20 25h183q21 0 21 23v216q0 24-25 24H122q-23 0-23-24Z" fill="url(#folder)"/>
        <rect x="132" y="137" width="274" height="229" rx="15" fill="#31322f" transform="rotate(-7 132 137)"/>
        <g transform="rotate(16 302 254)" filter="url(#shadow)">
          <rect x="185" y="63" width="249" height="293" rx="13" fill="url(#paper)" stroke="white" strokeWidth="2"/>
          <path d="M211 104h26m-26 10h46m-46 10h39" stroke="#242520" strokeWidth="5" strokeLinecap="round"/>
          <path d="M211 154h194m-194 35h194m-194 35h194m-194 35h194" stroke="#b9bab4"/>
          <path d="M212 173h69m-69 34h47m-47 35h96m46-69h52m-43 34h43m-55 35h55" stroke="#85867e" strokeWidth="5" strokeLinecap="round"/>
          <circle cx="382" cy="111" r="21" fill="#ffd100"/>
          <path d="m373 111 6 6 12-13" stroke="#202020" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round"/>
        </g>
        <path d="M99 380V220q0-19 19-19h125q15 0 24 12l15 18h165q20 0 20 20v132q0 26-28 26H124q-25 0-25-29Z" fill="url(#folder)" stroke="#fff05f" strokeWidth="2"/>
        <path d="M102 237h365l-6 146q-1 20-22 20H125q-22 0-22-24Z" fill="#ffe534"/>
        <g transform="rotate(6 291 341)">
          <rect x="86" y="256" width="393" height="164" rx="23" fill="url(#pocket)" stroke="white" strokeWidth="2"/>
          <path d="m124 364 25-13 25 13-25 13zm0 12 25 13 25-13" stroke="#272723" strokeWidth="4" strokeLinejoin="round"/>
          <path d="M372 383h68" stroke="#222320" strokeWidth="19" strokeDasharray="2 3 4 4 1 2 1 3 3 4"/>
        </g>
      </g>
    </svg>
  </div>;
}

export function Account({ onAuthenticated }: { onAuthenticated: () => Promise<void> }) {
  const [newUser, setNewUser] = useState(false);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const fields = Object.fromEntries(new FormData(e.currentTarget));
      await save(newUser ? '/auth/signup' : '/auth/login', fields);
      await onAuthenticated();
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }
  return <main className="account">
    <div className="login glass">
      <div className="login-side">
        <div className="brand"><Logo/>Practice Desk</div>
        <form key={String(newUser)} onSubmit={submit}>
          <h1>{newUser ? 'Create your practice' : 'Welcome back'}</h1>
          <p>{newUser ? 'Set up a separate workspace for your firm.' : 'Sign in to your accounting practice.'}</p>
          {newUser && <>
            <label>Full name<input name="name" autoComplete="name" required maxLength={90}/></label>
            <label>Practice name<input name="practiceName" autoComplete="organization" required maxLength={90}/></label>
          </>}
          <label>Email address<input type="email" name="email" autoComplete="email" placeholder="you@firm.com" required maxLength={254}/></label>
          <label htmlFor="password">Password</label>
          <div className="password">
            <input id="password" type={visible ? 'text' : 'password'} name="password" required minLength={10}
              maxLength={128} autoComplete={newUser ? 'new-password' : 'current-password'}
              placeholder={newUser ? 'At least 10 characters' : 'Enter your password'}/>
            <button type="button" className="icon" aria-label={visible ? 'Hide password' : 'Show password'}
              onClick={() => setVisible(!visible)}>{visible ? <EyeOff/> : <Eye/>}</button>
          </div>
          {error && <p role="alert">{error}</p>}
          <button type="submit" disabled={busy} className="primary">{busy ? 'Please wait…' : newUser ? 'Create practice' : 'Sign in'}</button>
          <div className="alternative">{newUser ? 'Already registered?' : 'New to Practice Desk?'}{' '}
            <button type="button" disabled={busy} onClick={() => { setNewUser(!newUser); setError(''); setVisible(false); }}>
              {newUser ? 'Sign in' : 'Create a practice'}
            </button>
          </div>
        </form>
        <Status/>
      </div>
      <div className="cover">
        <Illustration/>
        <div><LockKeyhole size={18}/>Private client workspaces</div>
      </div>
    </div>
  </main>;
}
