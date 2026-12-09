"use client";

import { FormEvent, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import {
  SURVEY_Q1_OPTIONS,
  SURVEY_Q3_OPTIONS,
} from "@/lib/winkelverkoop-survey-shared";

type Status =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "form"; firstname: string }
  | {
      kind: "done";
      firstname: string;
      bronzeCode: string;
      validUntil: string | null;
      alreadyCompleted?: boolean;
    }
  | { kind: "error"; message: string };

function formatValidUntil(iso: string | null): string {
  if (!iso) return "12 maanden";
  try {
    return new Intl.DateTimeFormat("nl-NL", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "Europe/Amsterdam",
    }).format(new Date(iso));
  } catch {
    return "12 maanden";
  }
}

export default function EnquetePage() {
  const params = useParams();
  const token = String(params?.token ?? "");
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [q1, setQ1] = useState("");
  const [q1Anders, setQ1Anders] = useState("");
  const [q2, setQ2] = useState("");
  const [q3, setQ3] = useState("");
  const [q3Anders, setQ3Anders] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setStatus({ kind: "missing" });
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/enquete/${encodeURIComponent(token)}`);
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          setStatus({ kind: "missing" });
          return;
        }
        if (data.completed && data.bronzeCode) {
          setStatus({
            kind: "done",
            firstname: data.firstname || "klant",
            bronzeCode: data.bronzeCode,
            validUntil: data.validUntil,
            alreadyCompleted: true,
          });
          return;
        }
        setStatus({ kind: "form", firstname: data.firstname || "klant" });
      } catch {
        if (!cancelled) {
          setStatus({
            kind: "error",
            message: "Kon de enquête niet laden. Probeer het later opnieuw.",
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);

    if (!q1 || !q2.trim() || !q3) {
      setFormError("Beantwoord alle drie de vragen.");
      return;
    }
    if (q1 === "Anders, namelijk" && !q1Anders.trim()) {
      setFormError("Vul in hoe je ons hebt gevonden.");
      return;
    }
    if (q3 === "Anders, namelijk" && !q3Anders.trim()) {
      setFormError("Vul in voor wie de fiets is.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch(`/api/enquete/${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          q1,
          q1_anders: q1Anders,
          q2: q2.trim(),
          q3,
          q3_anders: q3Anders,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFormError(data.error || "Versturen mislukt.");
        return;
      }
      const firstname =
        status.kind === "form" ? status.firstname : "klant";
      setStatus({
        kind: "done",
        firstname,
        bronzeCode: data.bronzeCode,
        validUntil: data.validUntil,
        alreadyCompleted: data.alreadyCompleted,
      });
    } catch {
      setFormError("Versturen mislukt. Probeer het opnieuw.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="enquete-page">
      <div className="enquete-shell">
        <p className="enquete-brand">Koopjefatbike</p>

        {status.kind === "loading" && (
          <p className="enquete-muted">Even laden…</p>
        )}

        {status.kind === "missing" && (
          <>
            <h1>Link niet geldig</h1>
            <p className="enquete-muted">
              Deze enquête bestaat niet of is verlopen. Neem contact op met de
              winkel als je denkt dat dit een fout is.
            </p>
          </>
        )}

        {status.kind === "error" && (
          <>
            <h1>Oeps</h1>
            <p className="enquete-muted">{status.message}</p>
          </>
        )}

        {status.kind === "done" && (
          <>
            <h1>Gelukt, {status.firstname}!</h1>
            <p>
              {status.alreadyCompleted
                ? "Je had de enquête al ingevuld. Hier is nogmaals je code:"
                : "Bedankt voor je antwoorden. Dit is jouw code voor het Bronzen Pakket:"}
            </p>
            <div className="enquete-code" aria-label="Bronzen Pakket code">
              {status.bronzeCode}
            </div>
            <p className="enquete-muted">
              Geldig tot {formatValidUntil(status.validUntil)}. Voeg{" "}
              <strong>Onderhoudspakket Bronze</strong> toe in de webshop en vul
              deze code in bij de checkout — eenmalig te gebruiken.
            </p>
          </>
        )}

        {status.kind === "form" && (
          <>
            <h1>Claim je Bronzen Pakket</h1>
            <p className="enquete-lead">
              Hoi {status.firstname}, 3 korte vragen (30 seconden) en je code
              staat klaar.
            </p>

            <form className="enquete-form" onSubmit={onSubmit}>
              <fieldset>
                <legend>1. Hoe heb je ons voor het eerst gevonden?</legend>
                <div className="enquete-options">
                  {SURVEY_Q1_OPTIONS.map((opt) => (
                    <label key={opt} className="enquete-option">
                      <input
                        type="radio"
                        name="q1"
                        value={opt}
                        checked={q1 === opt}
                        onChange={() => setQ1(opt)}
                      />
                      <span>{opt === "Anders, namelijk" ? "Anders, namelijk:" : opt}</span>
                    </label>
                  ))}
                </div>
                {q1 === "Anders, namelijk" && (
                  <input
                    className="enquete-input"
                    type="text"
                    value={q1Anders}
                    onChange={(e) => setQ1Anders(e.target.value)}
                    placeholder="Namelijk…"
                    maxLength={200}
                  />
                )}
              </fieldset>

              <fieldset>
                <legend>
                  2. Wat gaf de doorslag om naar de winkel te komen?
                </legend>
                <textarea
                  className="enquete-textarea"
                  value={q2}
                  onChange={(e) => setQ2(e.target.value)}
                  placeholder="In eigen woorden…"
                  rows={3}
                  maxLength={1000}
                  required
                />
              </fieldset>

              <fieldset>
                <legend>3. Voor wie is de fiets?</legend>
                <div className="enquete-options">
                  {SURVEY_Q3_OPTIONS.map((opt) => (
                    <label key={opt} className="enquete-option">
                      <input
                        type="radio"
                        name="q3"
                        value={opt}
                        checked={q3 === opt}
                        onChange={() => setQ3(opt)}
                      />
                      <span>{opt === "Anders, namelijk" ? "Anders, namelijk:" : opt}</span>
                    </label>
                  ))}
                </div>
                {q3 === "Anders, namelijk" && (
                  <input
                    className="enquete-input"
                    type="text"
                    value={q3Anders}
                    onChange={(e) => setQ3Anders(e.target.value)}
                    placeholder="Namelijk…"
                    maxLength={200}
                  />
                )}
              </fieldset>

              {formError && <p className="enquete-error">{formError}</p>}

              <button
                type="submit"
                className="enquete-submit"
                disabled={submitting}
              >
                {submitting ? "Bezig…" : "Claim mijn Bronzen Pakket"}
              </button>
            </form>
          </>
        )}
      </div>

      <style jsx>{`
        .enquete-page {
          min-height: 100vh;
          background:
            radial-gradient(ellipse 80% 50% at 50% -10%, #ffe2b8 0%, transparent 55%),
            linear-gradient(180deg, #fff8ef 0%, #f3f1ec 100%);
          padding: 32px 16px 64px;
          color: #111;
        }
        .enquete-shell {
          max-width: 560px;
          margin: 0 auto;
        }
        .enquete-brand {
          font-family: Georgia, "Times New Roman", serif;
          font-size: 1.35rem;
          font-weight: 700;
          letter-spacing: -0.02em;
          margin: 0 0 20px;
        }
        h1 {
          font-family: Georgia, "Times New Roman", serif;
          font-size: clamp(1.6rem, 4vw, 2rem);
          line-height: 1.2;
          margin: 0 0 12px;
        }
        .enquete-lead,
        .enquete-muted {
          color: #444;
          line-height: 1.5;
          margin: 0 0 20px;
        }
        .enquete-form {
          display: flex;
          flex-direction: column;
          gap: 28px;
        }
        fieldset {
          border: 0;
          margin: 0;
          padding: 0;
        }
        legend {
          font-weight: 700;
          margin-bottom: 12px;
          padding: 0;
        }
        .enquete-options {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .enquete-option {
          display: flex;
          gap: 10px;
          align-items: flex-start;
          padding: 10px 12px;
          background: rgba(255, 255, 255, 0.72);
          border: 1px solid #e5ddd0;
          border-radius: 10px;
          cursor: pointer;
        }
        .enquete-option input {
          margin-top: 3px;
        }
        .enquete-input,
        .enquete-textarea {
          width: 100%;
          margin-top: 10px;
          padding: 12px 14px;
          border: 1px solid #d9d0c3;
          border-radius: 10px;
          font: inherit;
          background: #fff;
        }
        .enquete-textarea {
          resize: vertical;
          min-height: 88px;
        }
        .enquete-submit {
          appearance: none;
          border: 0;
          background: #f7941d;
          color: #000;
          font-weight: 700;
          font-size: 1.05rem;
          padding: 14px 18px;
          border-radius: 10px;
          cursor: pointer;
        }
        .enquete-submit:disabled {
          opacity: 0.65;
          cursor: wait;
        }
        .enquete-error {
          color: #b42318;
          margin: 0;
        }
        .enquete-code {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
            monospace;
          font-size: 1.35rem;
          font-weight: 700;
          letter-spacing: 0.04em;
          background: #111;
          color: #f7941d;
          padding: 18px 16px;
          border-radius: 12px;
          text-align: center;
          margin: 16px 0;
        }
      `}</style>
    </main>
  );
}
