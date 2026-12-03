// Preview relay. The Runverse API connects here, sends "<port>\n", and the rest of the connection is
// piped to that port on this container's loopback, so dev servers that only listen on localhost
// (php artisan serve, flask run, vite, manage.py runserver) can still be previewed.
const net = require('node:net');

net.createServer(client => {
  let head = Buffer.alloc(0);
  client.setTimeout(10_000);
  client.on('timeout', () => client.destroy());
  client.on('error', () => {});
  const onData = chunk => {
    head = Buffer.concat([head, chunk]);
    const nl = head.indexOf(10);
    if (nl < 0) { if (head.length > 16) client.destroy(); return; }
    client.off('data', onData);
    client.pause();
    const port = Number(head.subarray(0, nl).toString());
    const rest = head.subarray(nl + 1);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 7070) return client.destroy();
    const tryHosts = ['127.0.0.1', '::1'];
    const attempt = () => {
      const host = tryHosts.shift();
      if (!host) { client.end('HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/plain\r\nconnection: close\r\nx-runverse-relay: no-server\r\n\r\nNothing is listening on port ' + port + ' yet.\n'); return; }
      const up = net.connect({ host, port });
      up.once('error', attempt);
      up.once('connect', () => {
        up.removeListener('error', attempt);
        up.on('error', () => client.destroy());
        client.setTimeout(0);
        if (rest.length) up.write(rest);
        client.pipe(up).pipe(client);
        client.resume();
        client.on('close', () => up.destroy());
        up.on('close', () => client.destroy());
      });
    };
    attempt();
  };
  client.on('data', onData);
}).listen(7070, '0.0.0.0');

// Memory guard. Under gVisor, going over the container's memory limit kills the whole sandbox (every
// shell and server). Like a kernel OOM killer, stop the biggest process first when memory runs low.
const fs = require('node:fs');
const meminfo = () => {
  const m = {};
  for (const line of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
    const [k, v] = line.split(':');
    if (v) m[k] = parseInt(v, 10) * 1024;
  }
  return m;
};
setInterval(() => {
  try {
    const m = meminfo();
    if (!m.MemTotal || m.MemAvailable > m.MemTotal * 0.12) return;
    let worst = null;
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid) || +pid === process.pid || +pid <= 2) continue;
      try {
        const rss = parseInt(fs.readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1], 10) * 4096;
        if (!worst || rss > worst.rss) worst = { pid: +pid, rss };
      } catch { /* gone */ }
    }
    if (!worst) return;
    const cmd = (() => { try { return fs.readFileSync(`/proc/${worst.pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(); } catch { return '?'; } })();
    process.kill(worst.pid, 'SIGKILL');
    fs.appendFileSync('/tmp/runverse-oom.log', `${new Date().toISOString()} out of memory: killed ${worst.pid} (${Math.round(worst.rss / 1048576)} MB) ${cmd.slice(0, 200)}\n`);
  } catch { /* keep guarding */ }
}, 150).unref?.();
