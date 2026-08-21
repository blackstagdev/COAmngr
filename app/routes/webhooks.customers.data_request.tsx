// Mandatory GDPR webhook for App Store distribution (REBUILD-PROMPT.md
// §11.9). This app stores no customer data — no PII, no order/customer
// records, nothing keyed to a customer at all — so there is nothing to
// gather and return. A trivial acknowledgement is correct here.
import type { ActionFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  console.log(`Received ${topic} webhook for ${shop} — no customer data is stored by this app.`);
  return new Response();
};
