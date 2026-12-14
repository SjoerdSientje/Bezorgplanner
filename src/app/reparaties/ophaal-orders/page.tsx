import { redirect } from "next/navigation";

/** Ophaalorders staan nu op Winkelreparaties. */
export default function OphaalOrdersRedirectPage() {
  redirect("/reparaties/winkelreparaties");
}
