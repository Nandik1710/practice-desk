// Wakes are hints. The durable job is always committed first.
export function createWake(url: string, secret: string) {
  let next = 0;
  return () => {
    if (Date.now() < next) return;
    next = Date.now() + 15_000;
    void fetch(url, {
      method: 'POST', headers: {Authorization: 'Bearer ' + secret},
      redirect: 'error', signal: AbortSignal.timeout(5000),
    }).then(response => {
      if (!response.ok) next = Date.now() + 3000;
    }).catch(() => { next = Date.now() + 3000; });
  };
}
