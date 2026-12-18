// Static HTML for the same decoded service result as "explain". No active content.
import { safeText } from './errors.mjs';
const h = value => safeText(value ?? 'unknown', 2048).replaceAll('&','&amp;')
  .replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const list = rows => rows.length ? '<ul>' + rows.map(s => '<li>' + h(s) + '</li>').join('') + '</ul>' : '<p>None recorded.</p>';

export function tracePage({contract:c,reported,view,comparison:d,trace,requestSha256,receiptSha256,subject}) {
  const changes = (d?.closureChanges ?? []).map(x => [x.role, x.path, x.change].join(' · '));
  const steps = trace ? trace.states.map((state,i) =>
    '<tr><th scope="row">' + i + '</th><td>' + h(i ? trace.actions[i-1] : 'initial') +
    '</td><td>' + h(state) + '</td></tr>').join('') : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(c.propertyId)} | Recorded trace</title>
<style>
body{font:1.06rem/1.55 system-ui,sans-serif;max-width:48rem;margin:2rem auto;padding:0 1rem;color:#162d38;background:#fafaf7;overflow-wrap:anywhere}
h1,h2{line-height:1.18;letter-spacing:-.02em}h1{font-size:clamp(1.6rem,5vw,2.45rem)}
a{color:#005a69;text-underline-offset:.22em}nav{display:flex;gap:1rem;flex-wrap:wrap}
section{border-top:1px solid #94a5ad;margin-top:1.6rem;scroll-margin-top:1rem}
:focus-visible,:target{outline:3px solid #965008;outline-offset:.35rem}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td,caption{text-align:left;padding:.4rem;border-bottom:1px solid #b3c3c9}
thead{background:#d9ebe9}tbody tr:last-child{font-weight:bold}summary{cursor:pointer}
</style></head>
<body id="top"><main>
<nav aria-label="Report sections"><a href="#change">Changed inputs</a><a href="#trace">Trace</a><a href="#scope">Assumptions</a><a href="#id">Identity</a></nav>
<h1>${h(c.question)}</h1>
<p>Recorded result <strong>${h(reported.result)}</strong> · Review decision <strong>${h(view.decision)}</strong></p>
<p>${h(c.scope)} · ${h(c.coverage)} · <code>${h(c.post)}</code></p>
<section id="change" tabindex="-1"><h2>Changed inputs</h2>
<p>${d ? h(d.freshness) + ' · ' + h(d.firstChange ?? 'No recorded difference') : 'No comparison requested.'}</p>
<p>Source files feed the model. The model and contract determine the request.</p>
${list(changes)}<a href="#scope">Check the assumptions for this comparison</a></section>
<section id="trace" tabindex="-1"><h2>Recorded trace</h2>
${trace ? '<table><caption>State after each action</caption><thead><tr><th scope="col">Step</th><th scope="col">Action</th><th scope="col">Active</th></tr></thead><tbody>' + steps + '</tbody></table>' : '<p>No counterexample trace recorded.</p>'}
<p>Inspection does not execute a replay.</p></section>
<section id="scope" tabindex="-1"><h2>Assumptions</h2>${list(c.assumptions)}
<h3>Excluded claims</h3>${list(c.exclusions)}</section>
<section id="id" tabindex="-1"><h2>Identity</h2>
<details><summary>Show model, request and receipt digests</summary>
<p>Model <code>${h(subject.modelSha256)}</code></p><p>Base request <code>${h(requestSha256)}</code></p>
<p>Compared request <code>${h(d?.headRequestSha256)}</code></p><p>Receipt <code>${h(receiptSha256)}</code></p></details></section>
<p><a href="#top">Return to the question</a></p></main></body></html>`;
}
