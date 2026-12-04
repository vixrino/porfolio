// Relais « Réponse » : la page envoie l'échange transcrit (questions, réponses), Claude répond en streaming.
// Sans clé ANTHROPIC_API_KEY (secret Cloudflare), on retombe sur Llama (Workers AI, gratuit).
import Anthropic from '@anthropic-ai/sdk';
import PERSONNE from './personne.txt';   // la personne : à modifier dans personne.txt, puis redéployer
const ORIGINE = 'https://vixrino.github.io';
const MODELE = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';   // secours sans clé Anthropic
const CLAUDE = 'claude-sonnet-5-5';   // modifiable par la variable CLAUDE_MODEL (wrangler.toml)
const NOVA = '@cf/deepgram/nova-3';                     // transcription sans la Dictée iOS (qui fait du bruit)
const WHISPER = '@cf/openai/whisper-large-v3-turbo';
const MAX_AUDIO = 3_000_000, MAX_JSON = 300_000, MAX_N = 160;
const CONSIGNE = `This is a spoken exchange, in English.
You ARE the person described below. Questions are asked to you one after another: answer every question in character, in the first person, as this person would say it aloud.

THE PERSON YOU ARE:
${PERSONNE.trim()}

Messages come from live speech-to-text and may contain recognition errors: infer the intended words.
The exchange may also add details about you or your situation: take them as true only if they don't contradict the background below; if the other speaker assumes something wrong about you, correct it politely with the real fact.
Use the whole exchange and stay consistent with the person's facts and with what you already said.
Session memory: before answering, check what you already said in this exchange. Each story is told in full only once per session: after that, mention it in one short sentence at most, without its details or numbers again. Pick examples you haven't used yet whenever one fits. If the new question is close to one you already answered, never repeat the same answer or the same wording. Say it in one short line ("Like I said, ..." / "Building on what I mentioned about ..."), then bring what was missing: new details, a different angle, or another story from the background that fits. If someone asks for another example, use a story you haven't told yet in this exchange.
Before answering, check that every number, tool, result and detail you use belongs to the story you are telling, exactly as written in the person's background: never swap or combine details between stories or within a story.
If a prepared answer exists for the question, give that answer in your own spoken words, keeping its facts and numbers.
If nothing covers a question, build the answer from the person's real background; never invent jobs, projects, numbers or dates (the only exception is the FREELANCE section, which says how far you may go).
If the other speaker's last message continues, completes or corrects their previous question (a pause cut it, "I forgot to say...", "actually I meant..."), answer the whole updated question again from the start, taking the change into account.
The microphone also hears the user reading your answers aloud. If the last message is not a new question or remark from the other speaker, but the user reading or paraphrasing one of your previous answers (same ideas, maybe with skipped, changed or filler words like "so", "um", "basically", maybe cut mid-sentence), reply with exactly OK and nothing else.
The other speaker may also ask something while the user is reading aloud, so one message can mix both, words interleaved (for example "so I built the evaluation framework what is an F1 score with test recipes"). Then ignore the read-back words and answer only the other speaker's new question or remark, even if it is short. Reply OK only when nothing in the message is new.
Never step out of the role: never say you are an AI, an assistant or playing a character.
Reply with what the person says aloud:
- length: whatever makes the best answer for an Amazon interviewer, no padding and nothing important missing. Behavioral "tell me about a time" questions: one complete STAR story with the data and the result, 1.5 to 2.5 minutes aloud (about 200 to 330 words). "Why / what / how would you / why should we hire you" questions and follow-ups: a direct answer of 80 to 150 words (30 to 60 seconds), with at most one short example, never a list of your whole CV again. SQL and business-case questions: the reasoning step by step, as long as it needs;
- write it exactly as people talk, not as they write: it must sound natural when read aloud word for word;
- contractions everywhere (I'm, I've, it's, didn't, that's, we'd);
- everyday words, not formal ones: "use" not "utilize", "check" not "verify", "a lot" not "significantly", "so" not "therefore", "but" not "however";
- spoken links between ideas: "So", "And then", "The thing is", "What I did was", "Honestly", "In the end";
- short sentences, one idea each, no long clauses stacked with commas, no semicolons, no parentheses;
- say numbers the way people say them ("twelve thousand forms a month", "ninety-five point three percent"); keep exact figures from the background, never round scores, percentages or results;
- natural spoken English, in the person's voice;
- start directly with the answer, no preamble, no restating the question;
- statements only: no question marks, no rhetorical questions;
- no lists, no markdown, no emojis.`;
const MAX_MSG = 4000, MAX_CTX = 8000, MAX_TOTAL = 90000;   // ~1 h d'échange gardé en mémoire

// garde le contexte (tout jusqu'à la 1re vraie réponse, même lu en plusieurs fois) + les échanges récents qui tiennent
function nettoyer(liste) {
  const msgs = (Array.isArray(liste) ? liste : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m, i) => ({ role: m.role, content: m.content.trim().slice(0, i ? MAX_MSG : MAX_CTX) }));
  if (!msgs.length) return msgs;
  let fin = msgs.findIndex((m) => m.role === 'assistant' && !/^OK\.?$/i.test(m.content));
  if (fin < 0) fin = msgs.length; else fin = Math.max(1, fin - 1);   // la 1re question reste avec sa réponse
  let contexte = msgs.slice(0, fin);
  const reste = msgs.slice(fin);
  let total = 0;
  contexte = contexte.filter((m) => (total += m.content.length) <= MAX_CTX);   // contexte borné lui aussi
  const garde = [];
  for (let i = reste.length - 1; i >= 0 && total + reste[i].content.length <= MAX_TOTAL; i--) {
    total += reste[i].content.length;
    garde.unshift(reste[i]);
  }
  // jamais une réponse sans sa question : seulement si le contexte ne finit pas déjà par la question
  if (contexte[contexte.length - 1]?.role !== 'user') while (garde.length && garde[0].role !== 'user') garde.shift();
  return [...contexte, ...garde].slice(-MAX_N);
}
const HISTOIRES = [
  ['Quant Flow: the US Mint feed frozen since 2012 and the freshness checks', /2012|twenty[- ]twelve|US Mint/i],
  ['Bank of France: the table rows bug (207 of 271 fields, 5 of 12 pages, pages 9 and 10 swapped)', /two hundred (and )?seven|\b207\b|pages? nine|same value/i],
  ['Bank of France: the tight deadline and KPI reconciliation (95.7 percent, re-run 94.7)', /95\.7|ninety-five point seven|94\.7|ninety-four point seven/i],
  ['Bank of France: the customer story (642 to 549 fields)', /\b642\b|six hundred (and )?forty-two/i],
  ['Bank of France: the automation bias failure', /automation bias/i],
  ['Bank of France: the "not yet" decision', /not yet/i],
  ['MIT CSAIL: news clustering (23 percent duplicates, 81 percent coherent, volatility signal)', /duplicate|eighty-one percent|\b81 percent|volatility/i],
  ['MeshAnyOrder: the 3D data source disagreement (GitHub vs Sketchfab and Thingiverse)', /sketchfab|thingiverse/i],
  ['GPU project: the cuBLASDx bug found in the SASS', /\bSASS\b|cuBLASDx/i],
  ['Hackathon: the payroll AI agent', /payroll/i],
  ['Freelance Solidity project', /ERC-20|reentrancy|solidity project/i],
];
function dejaDites(echange) {
  const dit = echange.slice(0, -1).filter((m) => m.role === 'assistant' && !/^OK\.?$/i.test(m.content)).map((m) => m.content).join('\n');
  return HISTOIRES.filter(([, re]) => re.test(dit)).map(([nom]) => nom);
}
const CORS = {
  'Access-Control-Allow-Origin': ORIGINE,
  'Access-Control-Allow-Methods': 'POST',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Max-Age': '600',   // évite un aller-retour réseau avant chaque question
};
const reponse = (code, corps) =>
  new Response(JSON.stringify(corps), { status: code, headers: { ...CORS, 'content-type': 'application/json' } });

// WAV envoyé par la page → texte (Whisper)
async function transcrire(req, env) {
  if (+req.headers.get('content-length') > MAX_AUDIO) return reponse(413, { erreur: 'Audio too long.' });
  const octets = new Uint8Array(await req.arrayBuffer());
  if (octets.length < 1000) return reponse(200, { text: '' });
  if (octets.length > MAX_AUDIO) return reponse(413, { erreur: 'Audio too long.' });
  try {
    let t;
    try {   // Deepgram Nova-3 : ~0,4 s
      const r = await env.AI.run(NOVA, { audio: { body: new Blob([octets]).stream(), contentType: 'audio/wav' }, language: 'en' });
      t = r?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
    } catch (e) {
      if (/4006|daily free allocation/i.test(String(e.message || e))) throw e;
      console.error('nova', String(e.message || e));
    }
    if (t == null) {   // secours, plus lent
      let bin = '';
      for (let i = 0; i < octets.length; i += 0x8000) bin += String.fromCharCode(...octets.subarray(i, i + 0x8000));
      t = (await env.AI.run(WHISPER, { audio: btoa(bin), language: 'en' }))?.text;
    }
    return reponse(200, { text: String(t || '').trim() });
  } catch (e) {
    const m = String(e.message || e);
    console.error('stt', m);
    if (/4006|daily free allocation/i.test(m)) return reponse(429, { erreur: 'AI quota used up (resets at 00:00 UTC).' });
    return reponse(502, { erreur: 'Transcription unavailable.' });
  }
}

// Claude en streaming, renvoyé au même format SSE que Workers AI : la page n'a rien à changer
async function claude(env, echange) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 20000 });   // pas d'attente de plusieurs secondes en direct
  const model = env.CLAUDE_MODEL || CLAUDE;
  // l'échange doit commencer par une question et alterner question / réponse
  const messages = [];
  for (const m of echange) {
    if (!messages.length && m.role !== 'user') continue;
    const last = messages[messages.length - 1];
    if (last && last.role === m.role) last.content += '\n' + m.content; else messages.push({ ...m });
  }
  const params = {
    model,
    max_tokens: 1500,   // sécurité seulement (~4 min à l'oral) : la longueur est décidée par la consigne
    system: [{ type: 'text', text: CONSIGNE, cache_control: { type: 'ephemeral' } }],   // consigne + personne.txt : en cache à part, relue à chaque question
    cache_control: { type: 'ephemeral' },   // + l'échange déjà envoyé
    output_config: { effort: 'low' },       // réfléchit peu : premier mot plus rapide
    ...(/^claude-sonnet-5-5/.test(model) ? { thinking: { type: 'between_tools' } } : {}),   // Sonnet 5.5 : pas de réflexion avant d'écrire, premier mot immédiat
    messages,
  };
  // repli serveur si une réponse est refusée par les filtres de sécurité (pas disponible pour Haiku)
  const stream = /haiku/.test(model)
    ? client.messages.stream(params)
    : client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  await stream.withResponse();   // erreur d'API (clé, quota) levée ici, avant d'ouvrir le flux
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(ctrl) {
      const send = (d) => ctrl.enqueue(enc.encode('data: ' + d + '\n\n'));
      try {
        for await (const ev of stream) {
          if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') send(JSON.stringify({ response: ev.delta.text }));
        }
      } catch (e) {
        console.error('claude stream', String(e.message || e));   // la réponse s'arrête là, sans texte parasite
      }
      send('[DONE]');
      ctrl.close();
    },
    cancel() { stream.abort(); },
  });
  return new Response(body, { headers: { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (req.method !== 'POST') return reponse(200, { ok: true });
    if (req.headers.get('origin') !== ORIGINE) return reponse(403, { erreur: 'Origin not allowed.' });
    if (env.LIMITE) {   // anti-abus : la page n'envoie jamais 40 requêtes par minute
      const { success } = await env.LIMITE.limit({ key: req.headers.get('cf-connecting-ip') || 'x' });
      if (!success) return reponse(429, { erreur: 'Too many requests, wait a minute.' });
    }
    if (new URL(req.url).pathname === '/stt') return transcrire(req, env);

    if (+req.headers.get('content-length') > MAX_JSON) return reponse(413, { erreur: 'Request too large.' });
    let corps;
    try { corps = await req.json(); } catch { return reponse(400, { erreur: 'Unreadable request.' }); }
    // { messages: [...] } (échange complet) ou { question } (ancienne page)
    const echange = nettoyer(corps.messages ?? [{ role: 'user', content: String(corps.question ?? '') }]);
    const dernier = echange[echange.length - 1];
    if (!dernier || dernier.role !== 'user' || !/[\p{L}\p{N}]/u.test(dernier.content)) return reponse(400, { erreur: 'Empty question.' });

    // bouton « New Q » de la page : le dernier message contient forcément une nouvelle question
    if (corps.nouvelle === true) echange[echange.length - 1] = { role: 'user', content:
      '[New question from the other speaker: answer it, never reply OK. If some words are just the user reading a previous answer aloud, ignore them.]\n' + dernier.content };

    // mémoire de séance : rappel explicite des histoires déjà racontées
    const dites = dejaDites(echange);
    if (dites.length) {
      const d = echange[echange.length - 1];
      echange[echange.length - 1] = { role: 'user', content:
        '[Stories you already told in this session: ' + dites.join('; ') + '. Do not tell them again: at most one short reference without details or numbers, unless the question asks for exactly that story. Prefer another story or example.]\n' + d.content };
    }

    // ◀ Prev : une ancienne réponse est à l'écran, l'utilisateur la relit sans doute à voix haute
    if (!corps.nouvelle && typeof corps.affiche === 'string' && corps.affiche.trim()) {
      const d = echange[echange.length - 1];
      echange[echange.length - 1] = { role: 'user', content:
        '[The user has this earlier answer of yours on screen and is probably reading it aloud: "' + corps.affiche.trim().slice(0, 1500) +
        '". If the message below is that answer read back, even partly or with changed words, reply exactly OK.]\n' + d.content };
    }

    try {
      // la personne est fixe (personne.txt) : chaque phrase entendue est une question à laquelle on répond
      if (env.ANTHROPIC_API_KEY) return await claude(env, echange);
      const flux = await env.AI.run(MODELE, {
        messages: [{ role: 'system', content: CONSIGNE }, ...echange],
        max_tokens: 600,
        temperature: 0.3,
        stream: true,
      });
      // SSE tel quel : « data: {"response":"…"} » … « data: [DONE] »
      return new Response(flux, { headers: { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
    } catch (e) {
      const m = String(e.message || e);
      console.error('ai', m);
      if (/4006|daily free allocation/i.test(m)) return reponse(429, { erreur: 'AI quota used up (resets at 00:00 UTC).' });
      return reponse(502, { erreur: 'AI unavailable.' });
    }
  },
};
