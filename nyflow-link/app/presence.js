// NYFlow Link: tell the server which page on this workstation is really in front,
// so the NFC reader sends each tap to the page staff can see, never to a hidden,
// minimised or back/forward-cached tab that still holds a live connection.
window.nyPresence = function (view, ws, onOwner) {
  const cid = Math.random().toString(36).slice(2) + Date.now().toString(36);
  let es = null, mine = true;

  function beat(activate) {
    if (!es || es.readyState === 2) return;
    fetch('/api/presence', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({workstation_id: ws, client_id: cid, view, visible: !document.hidden, activate: !!activate}),
      keepalive: true,
    }).then(r => r.json()).then(r => { if (!r.ok) return; mine = r.mine !== false; if (onOwner) onOwner(r); }).catch(() => {});
  }

  function leave() {
    const body = JSON.stringify({workstation_id: ws, client_id: cid, view, visible: false, leave: true});
    try { navigator.sendBeacon('/api/presence', new Blob([body], {type: 'application/json'})); } catch {}
    if (es) es.close();
  }

  // Leaving the page (link, back, close): drop the connection now so a cached page cannot keep the reader.
  addEventListener('pagehide', leave);
  // Coming back from the back/forward cache: the old connection is closed, so load the page fresh.
  addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
  document.addEventListener('visibilitychange', () => beat(!document.hidden));
  addEventListener('focus', () => beat(true));
  // Another page (or another machine with the same workstation name) has the reader: a click here takes it back.
  addEventListener('pointerdown', () => { if (!mine) beat(true); }, true);
  setInterval(() => { if (!document.hidden) beat(false); }, 4000);

  return {
    cid,
    url: '/api/events?ws=' + encodeURIComponent(ws) + '&view=' + encodeURIComponent(view) + '&cid=' + encodeURIComponent(cid),
    attach(source) {
      es = source;
      es.addEventListener('open', () => beat(!document.hidden));
      return es;
    },
  };
};
