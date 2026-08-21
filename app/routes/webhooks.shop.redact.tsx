// Mandatory GDPR webhook for App Store distribution (REBUILD-PROMPT.md
// §11.9), fired ~48h after uninstall. This app's only shop-scoped data in
// its own systems is the Session table — app-owned product/variant
// metafields live in Shopify's data, not ours, and are deliberately left
// in place on uninstall (§11.7: they're the merchant's configuration, and
// leaving them makes a reinstall seamless). Re-deleting sessions here is
// defensive in case the app/uninstalled webhook was missed.
import type { ActionFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import db from "../db.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  await db.session.deleteMany({ where: { shop } });
  console.log(`Received ${topic} webhook for ${shop} — sessions cleared; metafields are left as the merchant's data.`);
  return new Response();
};
