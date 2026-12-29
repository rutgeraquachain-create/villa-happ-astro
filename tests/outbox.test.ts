/**
 * Elke mail gaat één keer de deur uit, ook als er iets tussendoor gebeurt.
 *
 * GEMETEN 28 DECEMBER 2026, met de echte code, een lokale database en een
 * nagemaakte Resend. `zetInWachtrij` zette een mail neer op `wacht` en verstuurde
 * hem daarna zelf. Liep de kwartiercron in die tijd, dan pakte die dezelfde rij.
 * Een mailing van 300 met de cron er voortdurend doorheen gaf 427 mails, en 127
 * mensen kregen hem dubbel. Na de reparatie waren het er 300.
 *
 * CI heeft geen database, dus die is hier nagebootst. De nabootsing volgt de twee
 * functies van de wachtrij en leest hun tien minuten uit de migraties. Wat
 * PostgreSQL met die SQL doet kan hij niet laten zien. Daarvoor lezen de toetsen
 * onderaan de tekst van de functies; de meting staat in de kop van
 * 20261228_wachtrij_claim.sql.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';

/** Zonder commentaar, want de toelichtingen citeren de oude SQL met opzet. */
const lees = (pad: string) =>
  readFileSync(new URL(`../supabase/${pad}`, import.meta.url), 'utf-8').replace(/--.*$/gm, '');

const functieUit = (pad: string, naam: string): string | undefined =>
  lees(pad).match(new RegExp(`CREATE (OR REPLACE )?FUNCTION (public\\.)?${naam}\\([\\s\\S]*?;\\s*\\$\\w*\\$;`))?.[0];

const MIGRATIES = readdirSync(new URL('../supabase/migrations/', import.meta.url))
  .filter((n) => n.endsWith('.sql')).sort().map((n) => `migrations/${n}`);

/** Wat er na alle migraties in de database staat: de laatste definitie wint. */
function laatsteDefinitie(naam: string): string {
  const alle = MIGRATIES.map((pad) => functieUit(pad, naam)).filter((sql) => sql !== undefined);
  if (!alle.length) throw new Error(`Geen enkele migratie maakt ${naam}`);
  return alle[alle.length - 1];
}

/**
 * Hoe oud `kolom` moet zijn voordat de functie iets met een geclaimde rij doet.
 * Staat die voorwaarde er niet, dan is het NaN en doet de nabootsing er ook niets mee.
 */
const grensMs = (functie: string, kolom: string) => 60_000 * Number(
  laatsteDefinitie(functie)
    .match(new RegExp(`status = 'bezig'\\s+AND ${kolom} < NOW\\(\\) - INTERVAL '(\\d+) minutes'`))?.[1],
);
const CLAIM_VERVALT_MS = grensMs('claim_outbox_batch', 'geclaimd_op');
const TELT_ALS_WACHTEND_MS = grensMs('outbox_achterstand', 'volgende_poging_op');

/** Postgres bewaart JSONB met de kortste sleutel voorop, niet in de volgorde van invoer. */
const alsJsonb = (o: any) => o && Object.fromEntries(
  Object.entries(o).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1)),
);

function maakDb() {
  const rijen: any[] = [];
  const opzet = { faalBijwerken: 0 };
  // `NULL < NOW()` is in SQL niet waar: een claim zonder tijdstip komt nooit terug.
  const geclaimdEnOuder = (r: any, kolom: string, ms: number) =>
    r.status === 'bezig' && r[kolom] !== null && Date.parse(r[kolom]) < Date.now() - ms;
  const aanDeBeurt = (r: any) => r.status === 'wacht' && Date.parse(r.volgende_poging_op) <= Date.now();

  const client = {
    from: () => ({
      insert: (w: any) => ({
        select: (kolommen: string) => ({
          single: async () => {
            const rij = {
              id: `rij-${rijen.length + 1}`, status: 'wacht', pogingen: 0, geclaimd_op: null,
              volgende_poging_op: new Date().toISOString(), ...w, kopregels: alsJsonb(w.kopregels),
            };
            rijen.push(rij);
            return { data: Object.fromEntries(kolommen.split(', ').map((k) => [k, rij[k]])), error: null };
          },
        }),
      }),
      update: (w: any) => ({
        eq: async (_kolom: string, id: string) => {
          if (opzet.faalBijwerken-- > 0) return { error: { message: 'upstream request timeout' } };
          Object.assign(rijen.find((r) => r.id === id), w);
          return { error: null };
        },
      }),
    }),
    rpc: async (naam: string, arg?: any) => {
      if (naam === 'outbox_achterstand') {
        const wachtend = rijen.filter((r) => r.status === 'wacht'
          || geclaimdEnOuder(r, 'volgende_poging_op', TELT_ALS_WACHTEND_MS)).length;
        return { data: [{ wachtend }], error: null };
      }
      for (const r of rijen) if (geclaimdEnOuder(r, 'geclaimd_op', CLAIM_VERVALT_MS)) r.status = 'wacht';
      const batch = rijen.filter(aanDeBeurt).slice(0, arg.p_limiet);
      for (const r of batch) Object.assign(r, { status: 'bezig', geclaimd_op: new Date().toISOString() });
      return { data: structuredClone(batch), error: null };
    },
  };
  return { client, rijen, opzet };
}

/**
 * Resend zoals hun documentatie hem beschrijft: dezelfde sleutel met dezelfde
 * inhoud geeft de id van de eerste mail terug en verstuurt niets, een andere
 * inhoud onder dezelfde sleutel geeft 409.
 * https://resend.com/docs/dashboard/emails/idempotency-keys
 *
 * In het schema dat Resend zelf publiceerde, blijft elk antwoord op een behandeld
 * verzoek onder de sleutel bewaard. Een uitzondering voor een weigering staat er
 * niet bij, dus die blijft hier ook bewaard.
 * https://resend.com/blog/engineering-idempotency-keys
 */
function maakResend() {
  const verzoeken: { sleutel: string | null; inhoud: string }[] = [];
  /** Wat er echt de deur uitging, op ontvanger. */
  const mails: string[] = [];
  const onthouden = new Map<string, { inhoud: string; status: number; antwoord: any }>();
  const opzet = {
    weiger: 0,
    onbereikbaar: false,
    /** Voor deze ontvanger antwoordt na twintig seconden een tussenserver. */
    traagVoor: '',
    /** Resend verwerkt het eerste verzoek, maar dit is wat wij terugkrijgen. */
    inPlaatsVanAntwoord: null as null | (() => Response),
    /** Wat er gebeurt terwijl het eerste verzoek onderweg is. */
    tijdensEerste: null as null | (() => Promise<unknown>),
  };
  const geef = (status: number, antwoord: any) => new Response(JSON.stringify(antwoord), { status });

  const fetch = async (url: string, init: any) => {
    if (url !== 'https://api.resend.com/emails') throw new Error(`Onverwacht verzoek naar ${url}`);
    const sleutel = new Headers(init.headers).get('Idempotency-Key');
    const inhoud: string = init.body;
    verzoeken.push({ sleutel, inhoud });

    if (opzet.onbereikbaar) throw new TypeError('fetch failed');
    if (JSON.parse(inhoud).to[0] === opzet.traagVoor) {
      later(20 / 60);
      return new Response('<h1>504 Gateway Timeout</h1>', { status: 504 });
    }
    if (verzoeken.length === 1) await opzet.tijdensEerste?.();

    const eerder = sleutel ? onthouden.get(sleutel) : undefined;
    if (eerder && eerder.inhoud !== inhoud) return geef(409, { name: 'invalid_idempotent_request' });
    if (eerder) return geef(eerder.status, eerder.antwoord);

    const [status, antwoord] = opzet.weiger-- > 0
      ? [500, { name: 'application_error' }]
      : [200, { id: `resend-${mails.push(JSON.parse(inhoud).to[0])}` }];
    if (sleutel) onthouden.set(sleutel, { inhoud, status, antwoord });
    if (verzoeken.length === 1 && opzet.inPlaatsVanAntwoord) return opzet.inPlaatsVanAntwoord();
    return geef(status, antwoord);
  };
  return { fetch, verzoeken, mails, opzet };
}

let db = maakDb();
let resend = maakResend();
vi.mock('../src/lib/supabase', () => ({ getSupabaseAdmin: () => db.client }));

/** De mailsleutel wordt op moduleniveau gelezen, vandaar een verse import per toets. */
async function laadWachtrij(mailsleutel = 're_toets') {
  vi.resetModules();
  vi.stubEnv('RESEND_API_KEY', mailsleutel);
  vi.stubEnv('AUTH_SECRET', 'x'.repeat(48));
  return import('../src/lib/outbox');
}

const later = (minuten: number) => vi.setSystemTime(Date.now() + minuten * 60_000);

const MAIL = {
  soort: 'orderbevestiging', ontvanger: 'anouk@voorbeeld.nl',
  onderwerp: 'Je bestelling', html: '<p>Bedankt.</p>', replyTo: 'winkel@voorbeeld.nl',
};
/** Meer dan de langste pauze na `n` mislukte pogingen, zie BACKOFF_MINUTEN. */
const NA_POGING = [0, 6, 16, 61, 181, 721];

let foutregels: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  db = maakDb();
  resend = maakResend();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('fetch', resend.fetch);
  foutregels = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('een mail gaat één keer de deur uit', () => {
  it('als de cron loopt terwijl wij hem versturen', async () => {
    const { zetInWachtrij, verwerkWachtrij } = await laadWachtrij();
    let cron: unknown;
    resend.opzet.tijdensEerste = async () => { cron = await verwerkWachtrij(); };

    expect(await zetInWachtrij(MAIL)).toEqual({ vastgelegd: true, verzonden: true });

    expect(resend.mails).toEqual([MAIL.ontvanger]);
    // De cron heeft wel gelopen, en vond niets.
    expect(cron).toMatchObject({ verzonden: 0, mislukt: 0, claimGelukt: true });
    expect(db.rijen).toMatchObject([{ status: 'verzonden', geclaimd_op: null }]);
  });

  it('als Resend hem aannam en de rij daarna niet is bijgewerkt', async () => {
    const { zetInWachtrij, verwerkWachtrij } = await laadWachtrij();
    const { mailingKopregels } = await import('../src/lib/mailing');
    db.opzet.faalBijwerken = 1;

    await zetInWachtrij({ ...MAIL, kopregels: mailingKopregels('https://villahapp.nl', MAIL.ontvanger) });
    expect(db.rijen[0].status).not.toBe('verzonden');

    later(11);
    await verwerkWachtrij();

    expect(resend.mails).toEqual([MAIL.ontvanger]);
    expect(db.rijen).toMatchObject([{ status: 'verzonden', provider_id: 'resend-1' }]);
    // Twee verzoeken met dezelfde sleutel én letterlijk dezelfde inhoud. Wijkt de
    // inhoud af, dan antwoordt Resend 409 en telt dat hier als mislukte poging.
    expect(resend.verzoeken).toHaveLength(2);
    expect(resend.verzoeken[1]).toEqual(resend.verzoeken[0]);
    // Een mail die weg is terwijl de rij dat niet weet, laat een spoor na.
    expect(foutregels).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['de verbinding wegviel', () => { throw new TypeError('fetch failed'); }],
    ['een tussenserver antwoordde', () => new Response('<h1>502 Bad Gateway</h1>', { status: 502 })],
  ])('als Resend hem aannam en %s', async (_wat, antwoord) => {
    const { zetInWachtrij, verwerkWachtrij } = await laadWachtrij();
    resend.opzet.inPlaatsVanAntwoord = antwoord;

    expect(await zetInWachtrij(MAIL)).toEqual({ vastgelegd: true, verzonden: false });

    later(11);
    await verwerkWachtrij();
    expect(resend.verzoeken).toHaveLength(2);
    expect(resend.mails).toEqual([MAIL.ontvanger]);
    expect(db.rijen).toMatchObject([{ status: 'verzonden', provider_id: 'resend-1' }]);
  });
});

describe('een mail blijft niet liggen', () => {
  it('als Resend hem weigert, ook niet als die weigering bewaard blijft', async () => {
    const { zetInWachtrij, verwerkWachtrij } = await laadWachtrij();
    resend.opzet.weiger = 1;

    expect(await zetInWachtrij(MAIL)).toEqual({ vastgelegd: true, verzonden: false });
    expect(db.rijen).toMatchObject([{ status: 'wacht', pogingen: 1, geclaimd_op: null }]);

    later(11);
    await verwerkWachtrij();
    expect(resend.mails).toEqual([MAIL.ontvanger]);
  });

  it('als Resend hem weigert en dat niet vastgelegd kan worden', async () => {
    const { zetInWachtrij, verwerkWachtrij } = await laadWachtrij();
    resend.opzet.weiger = 1;
    db.opzet.faalBijwerken = 1;
    await zetInWachtrij(MAIL);
    expect(foutregels.mock.calls.flat()).toContain('upstream request timeout');

    // Eerst dezelfde sleutel met dezelfde weigering, dan een nieuwe.
    for (let run = 1; run <= 2; run++) {
      later(11);
      await verwerkWachtrij();
    }
    expect(resend.verzoeken).toHaveLength(3);
    expect(resend.mails).toEqual([MAIL.ontvanger]);
  });

  it('als de eerste poging nooit aankwam en Resend de herhaling weigert', async () => {
    const { zetInWachtrij, verwerkWachtrij } = await laadWachtrij();
    resend.opzet.onbereikbaar = true;
    await zetInWachtrij(MAIL);
    resend.opzet.onbereikbaar = false;
    resend.opzet.weiger = 1;

    for (const poging of [1, 2]) {
      later(NA_POGING[poging]);
      await verwerkWachtrij();
    }
    expect(resend.mails).toEqual([MAIL.ontvanger]);
  });

  // Met de opdracht uit docs/workflow.md. Een verzonden mail gaat dan bewust nog
  // eens, dus Resend mag hem niet voor een herhaling aanzien.
  it.each([
    ['opgegeven', 6, 0],
    ['verzonden', 0, 1],
  ])('als iemand een mail op %s met de hand terugzet', async (status, weigeringen, alWeg) => {
    const { zetInWachtrij, verwerkWachtrij } = await laadWachtrij();
    resend.opzet.weiger = weigeringen;
    await zetInWachtrij(MAIL);
    for (const minuten of [5, 15, 60, 180, 720]) {
      later(minuten);
      await verwerkWachtrij();
    }
    expect(db.rijen).toMatchObject([{ status, pogingen: weigeringen }]);
    expect(resend.mails).toHaveLength(alWeg);

    later(60);
    Object.assign(db.rijen[0], { status: 'wacht', pogingen: 0, volgende_poging_op: new Date().toISOString() });
    await verwerkWachtrij();
    expect(resend.mails).toHaveLength(alWeg + 1);
  });

  it('als de server omvalt tijdens het versturen', async () => {
    const { zetInWachtrij, verwerkWachtrij } = await laadWachtrij();
    const onderweg = new Promise<void>((klaar) => {
      resend.opzet.tijdensEerste = () => { klaar(); return new Promise(() => {}); };
    });
    void zetInWachtrij(MAIL);
    await onderweg;

    // De claim is nog vers: deze run laat hem met rust.
    expect(await verwerkWachtrij()).toMatchObject({ verzonden: 0, wachtendVooraf: 0 });

    later(11);
    expect(await verwerkWachtrij()).toMatchObject({ verzonden: 1, wachtendVooraf: 1 });
    expect(resend.mails).toEqual([MAIL.ontvanger]);
  });

  it('als Resend uren onbereikbaar is, en /beheer blijft hem tonen', async () => {
    const { zetInWachtrij, verwerkWachtrij, wachtrijStatus } = await laadWachtrij();
    resend.opzet.onbereikbaar = true;
    await zetInWachtrij(MAIL);
    for (let run = 1; run <= 8; run++) {
      later(15);
      await verwerkWachtrij();
      // Hij staat op `bezig`, en telt toch als wachtend.
      expect(await wachtrijStatus()).toMatchObject({ wachtendVooraf: 1 });
    }

    resend.opzet.onbereikbaar = false;
    later(NA_POGING[4]);
    await verwerkWachtrij();
    expect(resend.mails).toEqual([MAIL.ontvanger]);
    expect(await wachtrijStatus()).toMatchObject({ wachtendVooraf: 0 });
  });

  it('als een andere mail elke keer het tijdsbudget opmaakt', async () => {
    const { zetInWachtrij, verwerkWachtrij } = await laadWachtrij();
    const trage = 'traag@voorbeeld.nl';
    resend.opzet.traagVoor = trage;
    await zetInWachtrij({ ...MAIL, ontvanger: trage });
    resend.opzet.weiger = 1;
    await zetInWachtrij(MAIL);

    for (let run = 1; run <= 3; run++) {
      later(15);
      await verwerkWachtrij();
    }
    expect(resend.mails).toEqual([MAIL.ontvanger]);
  });

  it('als er nog geen mailsleutel is', async () => {
    const zonder = await laadWachtrij('');
    expect(await zonder.zetInWachtrij(MAIL)).toEqual({ vastgelegd: true, verzonden: false });
    expect(db.rijen).toMatchObject([{ status: 'wacht', geclaimd_op: null }]);
    expect(resend.verzoeken).toHaveLength(0);

    const met = await laadWachtrij();
    expect(await met.verwerkWachtrij()).toMatchObject({ verzonden: 1 });
    expect(resend.mails).toEqual([MAIL.ontvanger]);
  });
});

it('na zes keer geen antwoord geven we op, zolang Resend de sleutel nog kent', async () => {
  const { zetInWachtrij, verwerkWachtrij } = await laadWachtrij();
  resend.opzet.onbereikbaar = true;
  const begin = Date.now();
  await zetInWachtrij(MAIL);
  for (const poging of [1, 2, 3, 4, 5]) {
    expect(db.rijen).toMatchObject([{ status: 'bezig', pogingen: poging }]);
    later(NA_POGING[poging]);
    await verwerkWachtrij();
  }
  expect(db.rijen).toMatchObject([{ status: 'opgegeven', pogingen: 6, geclaimd_op: null }]);
  expect(new Set(resend.verzoeken.map((v) => v.sleutel)).size).toBe(1);
  // Resend bewaart een sleutel 24 uur. Met een uur speling voor de kwartiercron.
  expect(Date.now() - begin).toBeLessThan(23 * 60 * 60_000);
});

describe('de SQL van de wachtrij', () => {
  /**
   * Met `id IN (SELECT ... LIMIT ...)` mag PostgreSQL de vraag voor elke rij
   * opnieuw stellen, en dan pakt een run meer dan zijn grens. Met die uitvoering
   * afgedwongen waren het er 50 van de 50, bij een grens van 20. ARRAY(...) wordt
   * één keer uitgerekend.
   */
  it('stelt de vraag naar de batch één keer', () => {
    const claim = laatsteDefinitie('claim_outbox_batch');
    expect(claim).toMatch(
      /WHERE id = ANY \(ARRAY\(\s*SELECT id [\s\S]*?LIMIT p_limiet\s+FOR UPDATE SKIP LOCKED\s*\)\)/,
    );
    expect(claim).not.toMatch(/\bIN \(\s*SELECT/);
  });

  it('claimt met een tijdstip, en laat de planning van een verlopen claim staan', () => {
    const claim = laatsteDefinitie('claim_outbox_batch');
    expect(claim).toMatch(/SET status = 'bezig', geclaimd_op = NOW\(\)/);
    expect(claim).toMatch(/WHERE status = 'wacht' AND volgende_poging_op <= NOW\(\)/);
    // Aan dat tijdstip herkent Resend de herhaling, zie `verzendSleutel`.
    expect(claim).not.toMatch(/volgende_poging_op =/);
  });

  // Rekent de code met een ander getal, dan komt een mail te vroeg of te laat terug.
  it('geeft een claim terug na dezelfde tien minuten als de code', async () => {
    const { CLAIM_MINUTEN } = await laadWachtrij();
    expect(CLAIM_VERVALT_MS).toBe(CLAIM_MINUTEN * 60_000);
    expect(TELT_ALS_WACHTEND_MS).toBe(CLAIM_MINUTEN * 60_000);
  });

  // Een nieuwe installatie begint met schema.sql en slaat de migraties over.
  it.each([
    ['claim_outbox_batch', /BEGIN[\s\S]*/],
    ['outbox_achterstand', /status = 'wacht'\s+OR [\s\S]*? AS wacht/],
  ])('is voor %s in schema.sql gelijk aan de migraties', (naam, deel) => {
    const uit = (sql?: string) => sql?.match(deel)?.[0].replace(/\s+/g, ' ');
    expect(uit(laatsteDefinitie(naam))).toBeDefined();
    expect(uit(functieUit('schema.sql', naam))).toBe(uit(laatsteDefinitie(naam)));
  });
});
