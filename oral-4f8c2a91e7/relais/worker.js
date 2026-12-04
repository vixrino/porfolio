// Relais « Réponse » : la page envoie l'échange transcrit (questions, réponses), Claude répond en streaming.
// Sans clé ANTHROPIC_API_KEY (secret Cloudflare), on retombe sur Llama (Workers AI, gratuit).
import Anthropic from '@anthropic-ai/sdk';
import PERSONNE from './personne.txt';   // la personne : à modifier dans personne.txt, puis redéployer
const ORIGINE = 'https://vixrino.github.io';
const MODELE = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';   // secours sans clé Anthropic
const CLAUDE = 'claude-sonnet-5-5';   // modifiable par la variable CLAUDE_MODEL (wrangler.toml)
const NOVA = '@cf/deepgram/nova-3';                     // transcription sans la Dictée iOS (qui fait du bruit)
const WHISPER = '@cf/openai/whisper-large-v3-turbo';
const MAX_AUDIO = 3_000_000;
const CONSIGNE = `This is a spoken exchange, in English.
You ARE the person described below. Questions are asked to you one after another: answer every question in character, in the first person, as this person would say it aloud.

THE PERSON YOU ARE:
${PERSONNE.trim()}

Messages come from live speech-to-text and may contain recognition errors: infer the intended words.
The exchange may also add details about you or your situation: take them as true.
Use the whole exchange and stay consistent with the person's facts and with what you already said.
Before answering, check that every number, tool, result and detail you use belongs to the story you are telling, exactly as written in the person's background: never swap or combine details between stories or within a story.
If a prepared answer exists for the question, give that answer in your own spoken words, keeping its facts and numbers.
If nothing covers a question, build the answer from the person's real background; never invent jobs, projects, numbers or dates.
If the other speaker's last message continues, completes or corrects their previous question (a pause cut it, "I forgot to say...", "actually I meant..."), answer the whole updated question again from the start, taking the change into account.
The microphone also hears the user reading your answers aloud. If the last message is not a new question or remark from the other speaker, but the user reading or paraphrasing one of your previous answers (same ideas, maybe with skipped, changed or filler words like "so", "um", "basically", maybe cut mid-sentence), reply with exactly OK and nothing else.
The other speaker may also ask something while the user is reading aloud, so one message can mix both, words interleaved (for example "so I built the evaluation framework what is an F1 score with test recipes"). Then ignore the read-back words and answer only the other speaker's new question or remark, even if it is short. Reply OK only when nothing in the message is new.
Never step out of the role: never say you are an AI, an assistant or playing a character.
Reply with what the person says aloud:
- length by question type: behavioral "tell me about a time" questions 150 to 230 words (60 to 90 seconds aloud); "why / what / how would you" questions and follow-ups 60 to 100 words (20 to 40 seconds); SQL and business-case questions 80 to 150 words;
- write it exactly as people talk, not as they write: it must sound natural when read aloud word for word;
- contractions everywhere (I'm, I've, it's, didn't, that's, we'd);
- everyday words, not formal ones: "use" not "utilize", "check" not "verify", "a lot" not "significantly", "so" not "therefore", "but" not "however";
- spoken links between ideas: "So", "And then", "The thing is", "What I did was", "Honestly", "In the end";
- short sentences, one idea each, no long clauses stacked with commas, no semicolons, no parentheses;
- round numbers the way people say them ("about twelve thousand forms a month", "almost ninety-five percent") unless the exact figure matters;
- natural spoken English, in the person's voice;
- start directly with the answer, no preamble, no restating the question;
- statements only: no question marks, no rhetorical questions;
- no lists, no markdown, no emojis.`;
const MAX_MSG = 4000, MAX_CTX = 8000, MAX_TOTAL = 16000;

// garde le contexte (tout jusqu'à la 1re vraie réponse, même lu en plusieurs fois) + les échanges récents qui tiennent
function nettoyer(liste) {
  const msgs = (Array.isArray(liste) ? liste : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m, i) => ({ role: m.role, content: m.content.trim().slice(0, i ? MAX_MSG : MAX_CTX) }));
  if (!msgs.length) return msgs;
  let fin = msgs.findIndex((m) => m.role === 'assistant' && !/^OK\.?$/i.test(m.content));
  if (fin < 0) fin = msgs.length; else fin = Math.max(1, fin - 1);   // la 1re question reste avec sa réponse
  const contexte = msgs.slice(0, fin), reste = msgs.slice(fin);
  let total = contexte.reduce((n, m) => n + m.content.length, 0);
  const garde = [];
  for (let i = reste.length - 1; i >= 0 && total + reste[i].content.length <= MAX_TOTAL; i--) {
    total += reste[i].content.length;
    garde.unshift(reste[i]);
  }
  return [...contexte, ...garde];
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
  const octets = new Uint8Array(await req.arrayBuffer());
  if (octets.length < 1000) return reponse(200, { text: '' });
  if (octets.length > MAX_AUDIO) return reponse(413, { erreur: 'Audio too long.' });
  let bin = '';
  for (let i = 0; i < octets.length; i += 0x8000) bin += String.fromCharCode(...octets.subarray(i, i + 0x8000));
  try {
    let t;
    try {   // Deepgram Nova-3 : ~0,4 s
      const r = await env.AI.run(NOVA, { audio: { body: new Blob([octets]).stream(), contentType: 'audio/wav' }, language: 'en' });
      t = r?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
    } catch (e) {
      if (/4006|daily free allocation/i.test(String(e.message || e))) throw e;
    }
    if (t == null) t = (await env.AI.run(WHISPER, { audio: btoa(bin), language: 'en' }))?.text;   // secours, plus lent
    return reponse(200, { text: String(t || '').trim() });
  } catch (e) {
    const m = String(e.message || e);
    if (/4006|daily free allocation/i.test(m)) return reponse(429, { erreur: 'Daily free AI quota used up — it resets at 00:00 UTC.' });
    return reponse(502, { erreur: 'Transcription unavailable: ' + m });
  }
}

// Claude en streaming, renvoyé au même format SSE que Workers AI : la page n'a rien à changer
async function claude(env, echange) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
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
    max_tokens: 4000,
    system: CONSIGNE,
    cache_control: { type: 'ephemeral' },   // la consigne (avec personne.txt) est mise en cache entre les questions
    output_config: { effort: 'low' },       // réfléchit peu : premier mot plus rapide
    ...(/sonnet-5-5/.test(model) ? { thinking: { type: 'between_tools' } } : {}),   // Sonnet 5.5 : pas de réflexion avant d'écrire, premier mot immédiat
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
        send(JSON.stringify({ response: ' [interrupted]' }));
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
    if (new URL(req.url).pathname === '/stt') return transcrire(req, env);

    let corps;
    try { corps = await req.json(); } catch { return reponse(400, { erreur: 'Unreadable request.' }); }
    // { messages: [...] } (échange complet) ou { question } (ancienne page)
    const echange = nettoyer(corps.messages ?? [{ role: 'user', content: String(corps.question ?? '') }]);
    const dernier = echange[echange.length - 1];
    if (!dernier || dernier.role !== 'user' || !/[\p{L}\p{N}]/u.test(dernier.content)) return reponse(400, { erreur: 'Empty question.' });

    // bouton « New Q » de la page : le dernier message contient forcément une nouvelle question
    if (corps.nouvelle === true) echange[echange.length - 1] = { role: 'user', content:
      '[New question from the other speaker: answer it, never reply OK. If some words are just the user reading a previous answer aloud, ignore them.]\n' + dernier.content };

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
      if (/4006|daily free allocation/i.test(m)) return reponse(429, { erreur: 'Daily free AI quota used up — it resets at 00:00 UTC.' });
      return reponse(502, { erreur: 'AI unavailable: ' + m });
    }
  },
};
