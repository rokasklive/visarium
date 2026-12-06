# Apps that are HTML documents

An app may instead be a whole HTML document, at most 256 KiB, starting with <!doctype html>. It speaks the MCP Apps bridge; scripts and styles inline, no network. Visarium dresses it in its app kit, themed to the board: plain HTML (headings, p, dl readouts, tables, buttons, inputs, select, range, progress) already looks right, so write semantic HTML and add few or no styles of your own. Kit classes: .figure (the key number), .unit, .label, .muted, .num, .row/.stack/.grid, .badge with .is-good/.is-pending/.is-bad, .notice, .empty, .field, .bars (li style="--v:0.6", .is-key), tables (th, td.num, caption, tfoot), svg.chart with .line/.area/.axis/.grid/.mark. Charts: give each series' marks .series-1 to .series-6 (the board's chart palette, in that order, the same series always the same number; a seventh folds into "Other") and name them in a ul.legend of li.series-N with a span.swatch; text stays in ink. Declare inputs in <script type="application/json" id="visarium-inputs">[{ "name": "age", "description": "…" }]</script>, keep the app's own data in <script type="application/json" id="data">, and never wait on requestAnimationFrame for a result (hidden views pause it).

A whole one, with every message it must handle. Outputs are published only in
answer to a run, and a run ends when they are:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Premium</title>
<script type="application/json" id="visarium-inputs">[{ "name": "age", "description": "Age in years" }]</script>
</head>
<body>
<p><span class="label">Premium</span><span class="figure" id="premium">–</span></p>
<script>
let n = 0;
const pending = new Map();
const send = (m) => parent.postMessage({ jsonrpc: '2.0', ...m }, '*');
const request = (method, params) =>
  new Promise((resolve) => { const id = ++n; pending.set(id, resolve); send({ id, method, params }); });
const compute = (inputs) => ({ premium: (inputs?.age ?? 0) * 30 });
const show = (inputs) => { document.getElementById('premium').textContent = compute(inputs).premium; };
addEventListener('message', (e) => {
  const m = e.data;
  if (m?.jsonrpc !== '2.0') return;
  if (m.id !== undefined && !m.method) { const reply = pending.get(m.id); pending.delete(m.id); if (typeof reply === 'function') reply(m); return; }
  if (m.method === 'ui/resource-teardown') return send({ id: m.id, result: {} });
  if (m.method === 'ui/notifications/tool-input' || m.method === 'visarium/notifications/inputs-changed') return show(m.params.arguments);
  if (m.method === 'visarium/notifications/run') {
    show(m.params.arguments);
    request('visarium/outputs/publish', { outputs: compute(m.params.arguments) });
  }
});
request('ui/initialize', { appInfo: { name: 'premium', version: '1' }, appCapabilities: {}, protocolVersion: '2026-01-26' })
  .then(() => send({ method: 'ui/notifications/initialized' }));
</script>
</body>
</html>
```

To set tasks of the one checklist it updates, after publishing:
`request('visarium/items/propose', { changes: [{ type: 'task.set', taskId: 't1', state: 'done' }] })`.
A run that fails publishes `{ outputs: {}, status: 'error', error: 'why' }`.
