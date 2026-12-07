export function mountHealthRoutes(app, { rpc, checkDatabase, liveness }) {
  let databaseCheck;
  async function databaseHealth() {
    if (!databaseCheck) {
      databaseCheck = Promise.resolve().then(checkDatabase).then(ok => ({ status: ok ? 'ok' : 'unavailable' }),
        () => ({ status: 'unavailable' }));
      databaseCheck.then(() => { databaseCheck = undefined; });
    }
    const signal = AbortSignal.timeout(1500);
    const timeout = new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ status: 'unavailable' }), { once: true });
    });
    return Promise.race([databaseCheck, timeout]);
  }

  app.get(['/api/health', '/health'], (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ status: 'ok', service: 'bard-api', uptime: process.uptime(), ...liveness });
  });

  app.get('/api/health/rpc', async (_req, res) => {
    const result = await rpc.health();
    res.set('Cache-Control', 'no-store').status(result.status === 'ok' ? 200 : 503).json(result);
  });

  app.get('/api/health/ready', async (_req, res) => {
    // Every HTTP request has its own time bound, including requests that
    // arrive while another probe is waiting for a database connection.
    const [database, arc] = await Promise.all([databaseHealth(), rpc.health()]);
    const ready = database.status === 'ok' && arc.status === 'ok';
    res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({
      status: ready ? 'ok' : 'unavailable',
      dependencies: { database, rpc: arc },
    });
  });
}
