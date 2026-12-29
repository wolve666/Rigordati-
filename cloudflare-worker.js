// Rigordati!! - Worker Cloudflare v0.4.2 (avviso unico per la spesa, telefoni tolti solo se non esistono più)
// Variabili segrete da impostare in Cloudflare:
//   SA_JSON  = tutto il contenuto del file JSON dell'account di servizio Firebase
//   API_KEY  = apiKey di firebaseConfig
//   AMMESSI  = le due email separate da virgola
// sito web + APK (Capacitor usa https://localhost)
const ORIGINI = ['https://wolve666.github.io', 'https://localhost'];
let cors = {};
const preparaCors = req => {
  const o = req.headers.get('Origin');
  cors = { 'Access-Control-Allow-Origin': ORIGINI.includes(o) ? o : ORIGINI[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
};

export default {
  async fetch(req, env) {
    preparaCors(req);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method !== 'POST') return new Response('Rigordati!! postino attivo', { headers: cors });
    try {
      const { idToken, id, evento, mioToken, coll } = await req.json();
      const email = await chiEra(idToken, env);
      if (!email) return risposta({ ok: false, errore: 'accesso non verificato, controlla il segreto API_KEY' }, 403);
      if (!ammessi(env).includes(email)) return risposta({ ok: false, errore: `${email} non è in AMMESSI` }, 403);
      let msg;
      if (coll === 'progetti') {
        const p = await leggiProgetto(id, env);
        if (!p) return risposta({ ok: false, errore: 'progetto non trovato' }, 404);
        msg = testoProgetto(p, evento, email);
      } else {
        const voce = await leggiVoce(id, env);
        if (!voce) return risposta({ ok: false, errore: 'voce non trovata' }, 404);
        msg = testoNotifica(voce, evento, email);
      }
      const inviati = await inviaATutti(msg, env, mioToken, false);
      return risposta({ ok: true, inviati });
    } catch (e) { return risposta({ ok: false, errore: String(e) }, 500); }
  },

  // Sveglia: ogni minuto cerca i promemoria scaduti
  async scheduled(_, env, ctx) { ctx.waitUntil(sveglia(env)); }
};

const risposta = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const ammessi = env => String(env.AMMESSI || '').replace(/["']/g, '').split(/[,;\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean);

/* ---------- chi ha scritto ---------- */
async function chiEra(idToken, env) {
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.API_KEY}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) });
  if (!r.ok) return null;
  const j = await r.json();
  return j.users?.[0]?.email?.toLowerCase() || null;
}

/* ---------- accesso a Google con l'account di servizio ---------- */
let gettone = null, scadenza = 0;
async function accesso(env) {
  if (gettone && Date.now() < scadenza) return gettone;
  const sa = JSON.parse(env.SA_JSON);
  const ora = Math.floor(Date.now() / 1000);
  const b64 = o => btoa(typeof o === 'string' ? o : String.fromCharCode(...new Uint8Array(o))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const testa = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = b64(JSON.stringify({
    iss: sa.client_email, aud: 'https://oauth2.googleapis.com/token', iat: ora, exp: ora + 3600,
    scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging'
  }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const chiave = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const firma = b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', chiave, new TextEncoder().encode(`${testa}.${corpo}`)));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${testa}.${corpo}.${firma}`
  });
  const j = await r.json();
  gettone = j.access_token; scadenza = Date.now() + 50 * 60 * 1000;
  return gettone;
}

/* ---------- Firestore ---------- */
const base = env => `https://firestore.googleapis.com/v1/projects/${JSON.parse(env.SA_JSON).project_id}/databases/(default)/documents`;
const valore = v => v == null ? null : v.stringValue ?? v.integerValue ?? v.booleanValue ?? v.doubleValue ?? null;
const campi = d => Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, valore(v)]));

async function leggiVoce(id, env) {
  const r = await fetch(`${base(env)}/voci/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${await accesso(env)}` } });
  if (!r.ok) return null;
  const d = await r.json();
  const v = campi(d);
  const risp = d.fields?.risposte?.arrayValue?.values || [];
  v.ultimaRisposta = risp.length ? campi(risp[risp.length - 1].mapValue) : null;
  v.id = id;
  return v;
}

async function leggiProgetto(id, env) {
  const r = await fetch(`${base(env)}/progetti/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${await accesso(env)}` } });
  if (!r.ok) return null;
  const d = await r.json();
  const p = campi(d);
  const note = d.fields?.note?.arrayValue?.values || [];
  p.ultimaNota = note.length ? campi(note[note.length - 1].mapValue) : null;
  p.id = id;
  return p;
}

async function dispositivi(env) {
  const r = await fetch(`${base(env)}/dispositivi?pageSize=100`, { headers: { Authorization: `Bearer ${await accesso(env)}` } });
  const j = await r.json();
  return (j.documents || []).map(d => ({ nome: d.name, ...campi(d) }));
}

/* ---------- testi ---------- */
const MESI = ['gen','feb','mar','apr','mag','giu','lug','ago','set','ott','nov','dic'];
const quando = v => {
  if (!v.data) return '';
  const [y, m, g] = v.data.split('-').map(Number);
  return ` (${g} ${MESI[m - 1]}${v.ora ? ' ore ' + v.ora : ''})`;
};
function testoNotifica(v, evento, email) {
  if (evento === 'risposta' && v.ultimaRisposta) {
    const r = v.ultimaRisposta;
    return { titolo: `${r.nome} ha risposto: ${r.testo}`, corpo: v.testo, tag: v.id, id: v.id, canale: 'domande' };
  }
  const chi = v.autoreNome || email;
  if (v.tipo === 'domanda') return { titolo: `${chi} ti chiede`, corpo: v.testo + quando(v), tag: v.id, id: v.id, canale: 'domande' };
  if (v.tipo === 'impegno') return { titolo: `Nuovo impegno da ${chi}`, corpo: v.testo + quando(v), tag: v.id, id: v.id, canale: 'impegni' };
  if (v.tipo === 'spesa') return { titolo: `${chi} ha aggiunto alla spesa`, corpo: v.annuncio || v.testo, tag: 'spesa', id: v.id, canale: 'dafare' };
  return { titolo: `${chi} ha aggiunto da fare`, corpo: v.testo, tag: v.id, id: v.id, canale: 'dafare' };
}

function testoProgetto(p, evento, email) {
  const base = { tag: 'pr-' + p.id, id: p.id, coll: 'progetti', canale: 'progetti' };
  if (evento === 'nota' && p.ultimaNota) {
    const n = p.ultimaNota;
    return { ...base, titolo: `${n.autore || 'Nota'} ha scritto su ${p.titolo}`, corpo: n.t };
  }
  const chi = p.autoreNome || email;
  if (p.stato === 'idea') return { ...base, titolo: `${chi} ha un'idea`, corpo: p.titolo + (p.prossimo ? ' · ' + p.prossimo : '') };
  return { ...base, titolo: `Nuovo progetto da ${chi}`, corpo: p.titolo + (p.prossimo ? ' · prossimo: ' + p.prossimo : '') };
}

/* ---------- invio ---------- */
// soloWeb: i promemoria sull'APK li programma il telefono da solo
async function inviaATutti(msg, env, escludi, soloWeb) {
  // salto solo il dispositivo da cui si scrive
  const lista = (await dispositivi(env)).filter(d => (!escludi || d.token !== escludi) && (!soloWeb || d.piattaforma !== 'android'));
  const progetto = JSON.parse(env.SA_JSON).project_id;
  const tok = await accesso(env);
  let n = 0;
  await Promise.all(lista.map(async d => {
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${progetto}/messages:send`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: messaggio(d, msg) })
    });
    if (r.ok) n++;
    else if (await telefonoSparito(r)) {
      // telefono che non esiste più: lo tolgo
      await fetch(`https://firestore.googleapis.com/v1/${d.nome}`, { method: 'DELETE', headers: { Authorization: `Bearer ${tok}` } });
    }
  }));
  return n;
}

// Google conferma che il telefono non esiste più (UNREGISTERED); un 400 generico può essere solo un messaggio sbagliato
async function telefonoSparito(r) {
  const testo = await r.text();
  console.warn('Notifica rifiutata', r.status, testo.slice(0, 300));
  try { return (JSON.parse(testo).error?.details || []).some(x => x.errorCode === 'UNREGISTERED'); }
  catch { return false; }
}

function messaggio(d, msg) {
  const data = Object.fromEntries(Object.entries(msg).map(([k, v]) => [k, String(v ?? '')]));
  if (d.piattaforma === 'android') return {
    token: d.token,
    notification: { title: msg.titolo, body: msg.corpo },
    data,
    android: {
      priority: 'HIGH', ttl: '86400s',
      notification: { channel_id: msg.canale || 'domande', tag: msg.tag, icon: 'ic_stat_rigordati', color: '#FF6B5B', default_sound: true, notification_count: 1 }
    }
  };
  return { token: d.token, data, webpush: { headers: { Urgency: 'high', TTL: '86400' } } };
}

async function sveglia(env) {
  const tok = await accesso(env);
  const r = await fetch(`${base(env)}:runQuery`, {
    method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'voci' }],
      where: { fieldFilter: { field: { fieldPath: 'avvisoAt' }, op: 'LESS_THAN_OR_EQUAL', value: { integerValue: String(Date.now()) } } },
      limit: 20
    } })
  });
  const righe = (await r.json()).filter(x => x.document);
  for (const { document: d } of righe) {
    const v = campi(d);
    // tolgo subito avvisoAt, così non riparte
    await fetch(`https://firestore.googleapis.com/v1/${d.name}?updateMask.fieldPaths=avvisoAt`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: {} })
    });
    if (v.fatto === true) continue;
    const titolo = v.ora ? `Tra un'ora: ${v.testo}` : `Oggi: ${v.testo}`;
    await inviaATutti({ titolo, corpo: v.ora ? `Alle ${v.ora}` : 'Promemoria di Rigordati!!', tag: 'p-' + d.name.split('/').pop(), id: d.name.split('/').pop(), canale: 'promemoria' }, env, null, true);
  }
}
