-- Villa Happ, de mailwachtrij: een grens die houdt, en zicht op mail die blijft hangen
--
-- Twee functies, met dezelfde naam, argumenten en kolommen als voorheen. De code
-- van vóór en van na deze wijziging werkt met allebei. Draai hem zoals altijd
-- vóór de deploy (docs/workflow.md), en controleer hem daarna met de query
-- onderaan.
--
-- 1. claim_outbox_batch PAKTE SOMS MEER DAN p_limiet
--
-- GEMETEN 28 DECEMBER 2026, op een lokale PostgreSQL 16.4 met deze functie:
--
--   klaar | p_limiet | hoe PostgreSQL de vraag uitvoert  | oude vorm | nieuwe vorm
--   5     | 1        | per rij opnieuw, afgedwongen      | 5         | 1
--   50    | 20       | per rij opnieuw, afgedwongen      | 50        | 20
--   21    | 20       | eigen keuze, statistiek van 1 rij | 21        | 20
--   50    | 20       | eigen keuze, statistiek van 300   | 20        | 20
--
-- Bij eigen keuze ging het in 672 proeven tien keer mis, elke keer als de laatste
-- ANALYZE nog maar één rij had gezien. Vanaf vijf rijen gebeurde het niet meer. Met
-- de nieuwe vorm ging het nul keer mis.
--
-- De oude vorm was:
--
--     UPDATE uitgaande_mail SET status = 'bezig'
--      WHERE id IN (SELECT id ... LIMIT p_limiet FOR UPDATE SKIP LOCKED)
--
-- PostgreSQL mag de vraag tussen de haakjes voor elke rij opnieuw stellen. Een
-- rij die net op 'bezig' ging, doet in die vraag niet meer mee, dus komt er
-- elke keer een volgende uit en loopt de opdracht door zijn grens heen. Er ging
-- niets dubbel weg: ook dan pakt één run de rij.
--
-- ARRAY(...) rekent PostgreSQL één keer uit, voordat de UPDATE begint.
--
-- 2. MAIL DIE OP 'bezig' BLEEF HANGEN, WAS ONZICHTBAAR
--
-- `zetInWachtrij` (src/lib/outbox.ts) zet een mail voortaan geclaimd neer, op
-- 'bezig'. Valt de functie om of geeft Resend geen antwoord, dan blijft er een claim
-- op liggen tot de volgende poging. Zo'n mail telde outbox_achterstand() niet mee.
-- Lag de cron stil, zoals zeven dagen in september 2026, dan toonde /beheer geen
-- melding en dus ook de knop "Nu verwerken" niet.
--
-- Een mail die tien minuten geleden weg had moeten zijn, telt daarom als wachtend,
-- ook als er een claim op ligt.

CREATE OR REPLACE FUNCTION public.claim_outbox_batch(p_limiet INT DEFAULT 20)
RETURNS SETOF public.uitgaande_mail
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  -- Verlopen claims teruggeven aan de wachtrij: van een afgekapte run, of van een
  -- poging waarvan de afloop onbekend bleef. Het geplande tijdstip blijft staan,
  -- want daaraan herkent Resend de herhaling.
  UPDATE public.uitgaande_mail
     SET status = 'wacht'
   WHERE status = 'bezig'
     AND geclaimd_op < NOW() - INTERVAL '10 minutes';

  RETURN QUERY
  UPDATE public.uitgaande_mail
     SET status = 'bezig', geclaimd_op = NOW()
   WHERE id = ANY (ARRAY(
     SELECT id FROM public.uitgaande_mail
      WHERE status = 'wacht' AND volgende_poging_op <= NOW()
      ORDER BY volgende_poging_op
      LIMIT p_limiet
      FOR UPDATE SKIP LOCKED
   ))
  RETURNING *;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_outbox_batch(INT) FROM PUBLIC, anon;

-- `SET search_path` en de `public.`-prefixen horen bij de beveiliging van de
-- live functies en blijven dus staan. Zie 20260831_mail_traceerbaarheid.sql.
CREATE OR REPLACE FUNCTION public.outbox_achterstand()
RETURNS TABLE(wachtend INTEGER, oudste_seconden INTEGER, opgegeven INTEGER, niet_afgeleverd INTEGER)
LANGUAGE sql
SET search_path = ''
AS $$
  SELECT
    COUNT(*) FILTER (WHERE m.wacht)::INT,
    COALESCE(MAX(EXTRACT(EPOCH FROM NOW() - m.volgende_poging_op))
             FILTER (WHERE m.wacht), 0)::INT,
    COUNT(*) FILTER (WHERE m.status = 'opgegeven')::INT,
    COUNT(*) FILTER (WHERE m.aflevering IN ('gebounced', 'spamklacht'))::INT
  FROM (
    SELECT status, aflevering, volgende_poging_op,
           status = 'wacht'
           OR (status = 'bezig' AND volgende_poging_op < NOW() - INTERVAL '10 minutes') AS wacht
      FROM public.uitgaande_mail
  ) m;
$$;

-- CONTROLE, leest alleen. Beide kolommen horen `true` te zijn:
--
--   SELECT pg_get_functiondef('public.claim_outbox_batch(int)'::regprocedure) LIKE '%ANY (ARRAY(%' AS grens_houdt,
--          pg_get_functiondef('public.outbox_achterstand()'::regprocedure) LIKE '%10 minutes%'     AS hangende_mail_telt;
