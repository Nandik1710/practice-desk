export type Role = 'owner' | 'admin' | 'accountant' | 'client';
export interface Firm { _id: string; name: string; role: Role }
export interface Profile { user: { id: string; email: string; name: string }; firms: Firm[] }
export interface Client { _id: string; name: string }
export interface Detail extends Client { firmId: string; createdAt: string }
export interface Member { _id: string; name: string; role: Role; assignedClientIds: string[] }

export function canManage(role: Role) {
  return role === 'admin' || role === 'owner';
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch('/api' + path, {
    cache: 'no-store', ...options, headers: options.headers ?? { 'Content-Type': 'application/json' },
  });
  if (response.status === 401 && !path.startsWith('/auth/')) {
    window.dispatchEvent(new Event('session-ended'));
    throw new Error('Sign in to continue.');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Please try again.');
  return data;
}

export function save<T>(path: string, data: unknown, method = 'POST') {
  return api<T>(path, { method, body: JSON.stringify(data) });
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : 'Please try again.';
}
