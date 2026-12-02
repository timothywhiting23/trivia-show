// Prove the public URL's WebSocket works end to end, from outside.
const url = process.argv[2] || 'wss://8c5f7625838f1b787a27.agent37.app/ws';
const ws = new WebSocket(url);
const t0 = Date.now();
const log = (...a) => console.log(`[${Date.now() - t0}ms]`, ...a);

ws.addEventListener('open', () => {
  log('open');
  ws.send(JSON.stringify({ type: 'hello', playerId: 'wstest0000001', name: 'WS Probe' }));
});
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  log('message', msg.type, msg.state ? `phase=${msg.state.phase} players=${msg.state.players.length}` : msg.code || '');
  if (msg.type === 'state' || msg.type === 'hello') {
    ws.send(JSON.stringify({ type: 'ping' }));
  }
  if (msg.type === 'pong') {
    log('pong — closing');
    ws.close();
    process.exit(0);
  }
});
ws.addEventListener('error', (e) => { log('error', e.message || ''); process.exit(2); });
ws.addEventListener('close', (e) => { log('closed', e.code, e.reason); });
setTimeout(() => { log('TIMEOUT — no pong'); process.exit(3); }, 12000);
