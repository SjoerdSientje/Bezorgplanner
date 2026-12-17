import { redirect } from "next/navigation";

/** Oude URL — doorverwijzen naar Afgeronde orders. */
export default function AfgerondeReparatiesRedirect() {
  redirect("/afgeronde-orders/reparaties");
}
