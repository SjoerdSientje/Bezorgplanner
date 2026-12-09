/** Client-safe constanten voor de winkelverkoop-enquête. */

export const WINKELVERKOOP_KENMERK = "winkelverkoop";

export const SURVEY_Q1_OPTIONS = [
  "Instagram",
  "Facebook",
  "TikTok",
  "Snapchat",
  "YouTube",
  "Google",
  "Marktplaats",
  "Reviews (Trustpilot / Google-reviews)",
  "Advertentie op een andere website",
  "Via vrienden, familie of collega's",
  "Iemand op een fatbike van ons gezien",
  "Langs de winkel gekomen",
  "Flyer of poster",
  "Anders, namelijk",
] as const;

export const SURVEY_Q3_OPTIONS = [
  "Voor mezelf",
  "Voor mijn kind",
  "Voor mijn partner",
  "Als cadeau",
  "Anders, namelijk",
] as const;

export type SurveyAnswers = {
  q1: string;
  q1_anders?: string | null;
  q2: string;
  q3: string;
  q3_anders?: string | null;
};

export type SurveyProductLine = {
  description: string;
  amount: string | null;
  price: number | null;
};
