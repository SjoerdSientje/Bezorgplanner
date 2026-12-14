import { redirect } from "next/navigation";

/** Reparatie aanmaken gebeurt vanaf Winkelreparaties. */
export default function ReparatieNieuwRedirectPage() {
  redirect("/reparaties/winkelreparaties?nieuw=1");
}
