/**
 * Villa Happ — mail-outbox (server-only)
 *
 * Waarom dit bestaat: de orderbevestiging vertrok rechtstreeks vanuit de
 * Mollie-webhook met een `.catch(console.error)`. Was Resend even
 * onbereikbaar, dan was die mail definitief weg. De webhook had Mollie al
 * 200 teruggegeven, dus die probeerde het niet opnieuw, en de klant kreeg
 * nooit een bevestiging van een bestelling die hij wél betaald had.
 *
 * Nu gaat elke mail eerst de wachtrij in en pas daarna de deur uit:
 *
 *   1. `zetInWachtrij()` schrijft de mail weg. Lukt dat, dan is de mail
 *      veilig, ook als de rest van de request omvalt.
 *   2. Direct daarna proberen we hem te versturen (snelle route), zodat een
 *      klant niet op een cron hoeft te wachten. De mail staat dan al geclaimd,
 *      want een cron die op dat moment loopt, pakt alles wat vrij staat.
 *   3. Mislukt dat, dan blijft hij staan met oplopende backoff. De
 *      kwartiercron (/api/notify/run) leegt de wachtrij alsnog, en in
 *      het beheerportaal zit een knop om er niet op te hoeven wachten.
 *
 * Een outbox zonder backoff is een stille datavernietiger; die les komt uit
 * prWize Core, net als het atomair claimen met SKIP LOCKED zodat twee
 * gelijktijdige runs nooit dezelfde mail dubbel versturen.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from './supabase';
import { verstuurDirect, isMailConfigured, afzenderVoor, type VerzendUitslag } from './mail';

/** Minuten tot de volgende poging, per poging. Daarna opgeven. */
const BACKOFF_MINUTEN = [1, 5, 15, 60, 180, 720];
const MAX_POGINGEN = BACKOFF_MINUTEN.length;

/** Zo oud mag een claim worden voordat `claim_outbox_batch` hem teruggeeft. */
export const CLAIM_MINUTEN = 10;

/**
 * Ruim binnen de serverless-limiet. Die is 30 seconden op Vercel Hobby, dus
 * de 40 seconden die hier eerst stonden pasten er niet in: het platform kapte
 * de functie af vóór het budget op was, en de rijen die dan nog geclaimd
 * stonden bleven liggen tot de volgende run ze als verweesd terugpakte.
 *
 * 15 seconden past ook naast het voorraadwerk dat in dezelfde aanroep draait
 * (/api/notify/run doet eerst de outbox, dan de meldingen). Een batch van 20
 * mails kost bij Resend ongeveer een halve seconde per stuk, dus dit is geen
 * praktische rem — het is de bodem onder het opruimwerk.
 */
const TIJDSBUDGET_MS = 15_000;
const BATCH = 20;

export interface WachtrijMail {
  soort: string;
  ontvanger: string;
  onderwerp: string;
  html: string;
  replyTo?: string;
  /**
   * Voorkomt dubbele mail als dezelfde gebeurtenis opnieuw langskomt,
   * bijvoorbeeld een webhook die Mollie twee keer aanroept.
   */
  dedupeSleutel?: string;
  /**
   * Extra e-mailkopregels voor deze ene mail. Gebruikt door mailings voor
   * `List-Unsubscribe`, dat een token per ontvanger draagt. De outbox kijkt
   * niet naar de inhoud: hij vervoert ze en geeft ze door aan Resend.
   */
  kopregels?: Record<string, string>;
}

/**
 * Zet een mail in de wachtrij en probeer hem meteen te versturen.
 * Geeft terug of de mail veilig is vastgelegd, niet of hij al verstuurd is:
 * dat onderscheid is precies het punt van een outbox.
 */
export async function zetInWachtrij(mail: WachtrijMail): Promise<{ vastgelegd: boolean; verzonden: boolean }> {
  const sb = getSupabaseAdmin();
  if (!sb) {
    console.warn('[outbox] Geen database; mail niet vastgelegd:', mail.soort, mail.ontvanger);
    return { vastgelegd: false, verzonden: false };
  }

  /**
   * AL GECLAIMD NEERZETTEN, WANT WE VERSTUREN HEM HIERONDER ZELF.
   *
   * GEMETEN 28 DECEMBER 2026, met deze functie, een lokale database en een
   * nagemaakte verzender die wacht. De mail begon op `wacht` met een poging die
   * meteen aan de beurt was. Liep intussen de kwartiercron, of drukte iemand op
   * "Nu verwerken", dan was hij vrij te pakken en gingen er twee mails uit één
   * rij.
   *
   * Valt de functie hierna om, dan geeft `claim_outbox_batch` de claim terug bij
   * de eerste run na tien minuten. `geclaimd_op` komt van de klok hier en wordt
   * daar met de databaseklok vergeleken; op tien minuten maakt dat niets uit.
   *
   * Zonder mailkanaal versturen we niets. Dan blijft de mail op `wacht` staan,
   * zodat hij weggaat zodra de sleutel er is.
   */
  const wijVersturen = isMailConfigured();

  const { data, error } = await sb
    .from('uitgaande_mail')
    .insert({
      soort: mail.soort,
      ontvanger: mail.ontvanger,
      onderwerp: mail.onderwerp,
      html: mail.html,
      reply_to: mail.replyTo ?? null,
      dedupe_sleutel: mail.dedupeSleutel ?? null,
      kopregels: mail.kopregels ?? null,
      // Nu vastleggen en niet bij elke poging opnieuw afleiden: een herpoging
      // van morgen hoort dezelfde afzender te hebben als de eerste poging.
      afzender: afzenderVoor(mail.soort),
      status: wijVersturen ? 'bezig' : 'wacht',
      geclaimd_op: wijVersturen ? new Date().toISOString() : null,
    })
    .select('id, volgende_poging_op')
    .single();

  if (error) {
    // Unieke dedupe-sleutel: deze mail stond er al. Dat is geen fout.
    if (error.code === '23505') return { vastgelegd: true, verzonden: false };
    console.error('[outbox] Vastleggen mislukte:', error.message);
    return { vastgelegd: false, verzonden: false };
  }

  const verzonden = await probeerEen(
    sb, data.id, mail.ontvanger, mail.onderwerp, mail.html, mail.replyTo, 0,
    data.volgende_poging_op, mail.kopregels, afzenderVoor(mail.soort),
  );
  return { vastgelegd: true, verzonden };
}

/**
 * De sleutel waaraan Resend een herhaling herkent: de rij, plus het tijdstip
 * waarop deze poging gepland stond. Zelfde tijdstip, zelfde sleutel.
 *
 * WETEN WE NIET HOE EEN POGING AFLIEP, dan houdt de rij zijn tijdstip. Dat is zo
 * als de rij niet bijgewerkt kon worden, als de functie omviel, en als er geen
 * antwoord van Resend kwam. Had Resend de mail al, dan geeft het bij de herhaling
 * de id van de eerste mail terug en krijgt de klant hem één keer.
 *
 * WEIGERT RESEND HEM, dan krijgt de volgende poging een nieuw tijdstip. In het
 * schema dat Resend publiceerde, blijft een antwoord 24 uur onder de sleutel
 * bewaard, en een uitzondering voor weigeringen staat er niet bij. Met alleen de
 * rij-id kreeg elke herpoging dan dezelfde weigering terug, en was een
 * bestelbevestiging na één hapering alsnog weg.
 * https://resend.com/blog/engineering-idempotency-keys (gelezen 28 december 2026)
 *
 * WAT OVERBLIJFT. Nam Resend de mail aan en kregen wij dat antwoord niet, dan gaat
 * hij in twee gevallen alsnog dubbel weg:
 * - Resend weigert ook nog de herhaling. De oude sleutel houden is erger: blijft
 *   die weigering bewaard, dan gaat de mail nooit vanzelf weg.
 * - De herhaling komt pas na 24 uur, omdat de cron zo lang stillag. Dan kent Resend
 *   de sleutel niet meer.
 *
 * Zet je een rij met de hand terug, zet `volgende_poging_op` dan op NOW(). Een
 * verzonden mail die zijn oude tijdstip houdt, ziet Resend 24 uur lang als
 * herhaling: de rij komt op `verzonden` en er gaat niets de deur uit.
 */
function verzendSleutel(id: string, gepland: string): string {
  return `uitgaande-mail/${id}/${Date.parse(gepland)}`;
}

/** Eén mail versturen en het resultaat wegschrijven. */
async function probeerEen(
  sb: SupabaseClient,
  id: string,
  ontvanger: string,
  onderwerp: string,
  html: string,
  replyTo: string | null | undefined,
  pogingenTotNu: number,
  gepland: string,
  kopregels?: Record<string, string> | null,
  afzender?: string | null,
): Promise<boolean> {
  if (!isMailConfigured()) {
    // Geen mailkanaal: laat de rij staan, markeer niets. Zo gaat er geen
    // mail verloren zodra de sleutel er wel is.
    return false;
  }

  let uitslag: VerzendUitslag;
  try {
    uitslag = await verstuurDirect(
      ontvanger, onderwerp, html, replyTo ?? undefined, kopregels ?? undefined,
      afzender ?? undefined, verzendSleutel(id, gepland),
    );
  } catch (err) {
    uitslag = { ok: false, onzeker: true, fout: err instanceof Error ? err.message : String(err) };
  }

  if (uitslag.ok) {
    const { error: rijFout } = await sb
      .from('uitgaande_mail')
      .update({
        status: 'verzonden',
        verzonden_op: new Date().toISOString(),
        geclaimd_op: null,
        // LET OP het verschil tussen deze twee kolommen. `status` zegt dat de
        // mail de deur uit is; `aflevering` zegt wat de ontvangende server
        // ermee deed. Hier zetten we alleen de eerste, plus de koppelsleutel
        // waarmee de webhook straks de tweede invult. Ze hier allebei op
        // "goed" zetten is precies de fout die zes dagen zoeken kostte bij
        // VH-2026-00001.
        provider_id: uitslag.id ?? null,
        aflevering: 'verstuurd',
      })
      .eq('id', id);
    // De mail is weg en de rij weet het niet. Dat herstelt zichzelf via
    // `verzendSleutel`, maar het hoort wel een spoor na te laten.
    if (rijFout) console.error('[outbox] Mail verstuurd, rij bijwerken mislukte:', id, rijFout.message);
    return true;
  }

  const pogingen = pogingenTotNu + 1;
  const opgegeven = pogingen >= MAX_POGINGEN;
  const wachtMin = BACKOFF_MINUTEN[Math.min(pogingen, BACKOFF_MINUTEN.length - 1)];
  const over = (minuten: number) => new Date(Date.now() + minuten * 60_000).toISOString();

  // Volgende poging op basis van de klok hier; de selectie vergelijkt met de
  // databaseklok, dus we zetten hem ruim genoeg. Moet de rij zijn tijdstip
  // houden (zie `verzendSleutel`), dan laten we de claim aflopen als het zover is.
  const uitstel = uitslag.onzeker
    ? { status: 'bezig', geclaimd_op: over(wachtMin - CLAIM_MINUTEN) }
    : { status: 'wacht', geclaimd_op: null, volgende_poging_op: over(wachtMin) };

  const { error: rijFout } = await sb
    .from('uitgaande_mail')
    .update({
      ...uitstel,
      ...(opgegeven ? { status: 'opgegeven', geclaimd_op: null } : {}),
      pogingen,
      laatste_fout: (uitslag.fout || 'Resend gaf geen bevestiging').slice(0, 500),
    })
    .eq('id', id);
  if (rijFout) console.error('[outbox] Mislukte poging niet vastgelegd:', id, rijFout.message);

  if (opgegeven) {
    console.error('[outbox] Mail definitief opgegeven na', pogingen, 'pogingen:', ontvanger, onderwerp);
  }
  return false;
}

export interface OutboxUitslag extends Achterstand {
  verzonden: number;
  mislukt: number;
  /**
   * Of de batch geclaimd kon worden. False betekent: deze run heeft niets
   * geprobeerd, en `verzonden: 0` zegt dan niets over de wachtrij.
   *
   * GEMETEN 14 SEPTEMBER 2026. `claim_outbox_batch` kreeg op 11 september 19:00,
   * 12 september 12:00 en 13 september 20:00 UTC een 504 van Supabase. Deze
   * functie gaf dan nul verzonden en nul mislukt terug, zonder foutregel, en de
   * cronroute antwoordde 200. Een run die niets deed, was niet te onderscheiden
   * van een run waarin niets te doen was.
   */
  claimGelukt: boolean;
}

/** Verwerkt de wachtrij. Aangeroepen door de cron en door het beheerportaal. */
export async function verwerkWachtrij(): Promise<OutboxUitslag> {
  const start = Date.now();
  const leeg: OutboxUitslag = {
    verzonden: 0, mislukt: 0, ...NIET_GEMETEN, claimGelukt: false,
  };

  const sb = getSupabaseAdmin();
  if (!sb) return leeg;

  // METEN VOOR HET VERWERKEN. Meet je achteraf, dan stuurt deze run zijn
  // eigen achterstand weg en meldt hij keurig nul terwijl er uren niets ging.
  const achterstand = await leesAchterstand(sb);

  const { data: batch, error } = await sb.rpc('claim_outbox_batch', { p_limiet: BATCH });
  if (error || !batch) {
    console.error('[outbox] Batch claimen mislukte:', error?.message ?? 'geen data teruggekregen');
    return { ...leeg, ...achterstand, claimGelukt: false };
  }

  let verzonden = 0;
  let mislukt = 0;
  for (const rij of batch as any[]) {
    if (Date.now() - start > TIJDSBUDGET_MS) {
      // Tijd op: claim teruggeven zodat de volgende run hem oppakt.
      await sb.from('uitgaande_mail').update({ status: 'wacht', geclaimd_op: null }).eq('id', rij.id);
      continue;
    }
    const ok = await probeerEen(
      sb, rij.id, rij.ontvanger, rij.onderwerp, rij.html, rij.reply_to, rij.pogingen,
      rij.volgende_poging_op, rij.kopregels, rij.afzender,
    );
    ok ? verzonden++ : mislukt++;
  }

  return { verzonden, mislukt, ...achterstand, claimGelukt: true };
}

/**
 * De achterstand van de wachtrij.
 *
 * `gemeten` is geen sierveld. Deze functie negeerde de fout van de RPC en gaf
 * dan vier keer nul terug, en vier keer nul leest als "alles in orde". Dat is
 * precies de fout die deze site op 11 september een week stille cron kostte:
 * het bewakingsscherm dat niet kón meten, meldde rust. Faalt de meting, dan
 * staat dat er nu bij en toont het beheerscherm dat er niets gemeten is.
 */
export interface Achterstand {
  /**
   * Wachtend vóór deze run; achteraf meten wist het bewijs van een uitval uit.
   * Mail die tien minuten geleden weg had moeten zijn telt mee, ook geclaimd.
   */
  wachtendVooraf: number;
  oudsteSecondenVooraf: number;
  opgegeven: number;
  /**
   * Mail die wél de deur uit ging en aantoonbaar niet is aangekomen: gebounced
   * of als spam gemarkeerd. Staat los van `mislukt`, want dat telt alleen
   * mislukte verzendpogingen. Dit onderscheid bestaat sinds de webhook er is;
   * daarvoor was zulke mail onzichtbaar en telde hij mee als geslaagd.
   */
  nietAfgeleverd: number;
  /** False betekent: deze getallen zeggen niets, de query kwam er niet door. */
  gemeten: boolean;
}

const NIET_GEMETEN: Achterstand = {
  wachtendVooraf: 0, oudsteSecondenVooraf: 0, opgegeven: 0, nietAfgeleverd: 0, gemeten: false,
};

async function leesAchterstand(sb: SupabaseClient): Promise<Achterstand> {
  const { data, error } = await sb.rpc('outbox_achterstand');
  if (error) {
    console.error('[outbox] Achterstand meten mislukte:', error.message);
    return NIET_GEMETEN;
  }
  const rij = Array.isArray(data) ? data[0] : data;
  return {
    wachtendVooraf: Number(rij?.wachtend ?? 0),
    oudsteSecondenVooraf: Number(rij?.oudste_seconden ?? 0),
    opgegeven: Number(rij?.opgegeven ?? 0),
    nietAfgeleverd: Number(rij?.niet_afgeleverd ?? 0),
    gemeten: true,
  };
}

/** Status voor het beheerportaal, zonder iets te verwerken. */
export async function wachtrijStatus(): Promise<Achterstand> {
  const sb = getSupabaseAdmin();
  if (!sb) return NIET_GEMETEN;
  return leesAchterstand(sb);
}
