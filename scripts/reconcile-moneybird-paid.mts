import { createClient } from "@supabase/supabase-js";
import { reconcileUnpaidShopifyOrdersWithMoneybirdPaid } from "../src/lib/moneybird.ts";

const sb = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);
const r = await reconcileUnpaidShopifyOrdersWithMoneybirdPaid(sb, { limit: 50 });
console.log(r);
